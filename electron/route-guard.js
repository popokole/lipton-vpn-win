// Запасной «мост» kill switch, когда Брандмауэр Windows недоступен (служба
// mpssvc отключена — сборки Windows «без лишнего», сторонние антивирусы): netsh
// advfirewall тогда не создаёт правило, и при падении ядра трафик шёл напрямую.
//
// Вместо правила — маршруты: 0.0.0.0/1 и 128.0.0.0/1 (и ::/1, 8000::/1) в
// петлевой интерфейс. Они длиннее маршрута по умолчанию, поэтому весь трафик
// уходит «в никуда». Локальная сеть работает (у неё свои, ещё более длинные
// маршруты), а IP серверов VPN и DNS для их резолва получают /32 через настоящий
// шлюз — новое ядро может подключиться. store=active: после перезагрузки ПК
// маршрутов нет, человек не останется без сети навсегда.

const { execFile, execFileSync } = require('child_process')
const net = require('net')

const BLOCK_V4 = ['0.0.0.0/1', '128.0.0.0/1']
const BLOCK_V6 = ['::/1', '8000::/1']
// Виртуальные адаптеры (наш и чужие VPN) — их маршрут по умолчанию шлюзом не берём.
const VIRTUAL_IF_RE = /loopback|tun|tap|wintun|wireguard|wg\d|vpn|lipton|happ|tailscale|zerotier|hamachi|radmin/i

// ─── Разбор вывода netsh (заголовки локализованы — берём по колонкам) ─────────

// «netsh interface ipv4 show interfaces»: Инд  Мет  MTU  Состояние  Имя
function parseInterfaces(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+\d+\s+\S+\s+(.+?)\s*$/)
    if (m) out.push({ idx: Number(m[1]), metric: Number(m[2]), name: m[3] })
  }
  return out
}

// «netsh interface ipv4/ipv6 show route»: публикация, тип, метрика, префикс,
// индекс, затем адрес шлюза или имя интерфейса для прямого маршрута.
function parseRoutes(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*\S+\s+\S+\s+(\d+)\s+(\S+\/\d+)\s+(\d+)\s+(.+?)\s*$/)
    if (m) out.push({ metric: Number(m[1]), prefix: m[2], idx: Number(m[3]), via: m[4] })
  }
  return out
}

function parseDefaultRoutes(text) {
  return parseRoutes(text)
    .filter(r => r.prefix === '0.0.0.0/0' && net.isIPv4(r.via))
    .map(r => ({ metric: r.metric, idx: r.idx, gw: r.via }))
}

function hasRoute(rows, args) {
  const [, family, , , prefix, iface, hop] = args
  return rows.some(r => {
    if (r.prefix !== prefix || iface !== `interface=${r.idx}`) return false
    if (hop.startsWith('nexthop=')) return hop === `nexthop=${r.via}`
    if (net.isIP(r.via)) return r.via === (family === 'ipv4' ? '0.0.0.0' : '::')
    // У кэшированного индекса за время перезапуска мог смениться адаптер.
    return /^(?:loopback\b|on-link$)/i.test(r.via) || r.via === netInfo?.loopbackName
  })
}

/**
 * Петлевой интерфейс и настоящий шлюз (маршрут по умолчанию с наименьшей
 * метрикой, не через виртуальный адаптер).
 * @returns {{ loopback: number, gateway: { idx: number, gw: string } | null }}
 */
function pickNet(ifacesText, routesText) {
  const ifaces = parseInterfaces(ifacesText)
  return selectNet(ifaces, routesText)
}

function selectNet(ifaces, routesText) {
  const byIdx = new Map(ifaces.map(i => [i.idx, i]))
  const loopback = (ifaces.find(i => /loopback/i.test(i.name)) || { idx: 1 }).idx
  const candidates = parseDefaultRoutes(routesText)
    .filter(r => r.idx !== loopback && r.gw !== '0.0.0.0')
    .filter(r => !VIRTUAL_IF_RE.test(byIdx.get(r.idx)?.name || ''))
    .map(r => ({ ...r, total: r.metric + (byIdx.get(r.idx)?.metric || 0) }))
    .sort((a, b) => a.total - b.total)
  const best = candidates[0]
  return { loopback, gateway: best ? { idx: best.idx, gw: best.gw } : null }
}

/**
 * Команды netsh для блокировки: сначала исключения (серверы VPN, DNS), потом
 * маршруты «в никуда» — чтобы в момент включения не оборвать подключение к серверу.
 * @param {string[]} allowIps
 * @param {{ loopback: number, gateway: { idx: number, gw: string } | null }} netInfo
 */
function buildPlan(allowIps, netInfo) {
  const allow = []
  if (netInfo.gateway) {
    for (const ip of new Set(allowIps || [])) {
      if (net.isIPv4(ip)) allow.push(`${ip}/32`)
    }
  }
  const add = [
    ...allow.map(p => ['interface', 'ipv4', 'add', 'route', p, `interface=${netInfo.gateway.idx}`, `nexthop=${netInfo.gateway.gw}`, 'store=active']),
    ...BLOCK_V4.map(p => ['interface', 'ipv4', 'add', 'route', p, `interface=${netInfo.loopback}`, 'store=active']),
    ...BLOCK_V6.map(p => ['interface', 'ipv6', 'add', 'route', p, `interface=${netInfo.loopback}`, 'store=active']),
  ]
  // Снимаем в обратном порядке: сначала «в никуда», потом исключения.
  const del = add.slice().reverse().map(a => a.map(x => (x === 'add' ? 'delete' : x)))
  return { add, del }
}

// Удаление маршрутов «в никуда» без знания исключений — для очистки после падения
// приложения. Оставшиеся /32 до серверов VPN безвредны и исчезнут при перезагрузке.
function blockDeleteArgs(loopback = 1) {
  return [
    ...BLOCK_V4.map(p => ['interface', 'ipv4', 'delete', 'route', p, `interface=${loopback}`, 'store=active']),
    ...BLOCK_V6.map(p => ['interface', 'ipv6', 'delete', 'route', p, `interface=${loopback}`, 'store=active']),
  ]
}

// ─── netsh ───────────────────────────────────────────────────────────────────

function failed(err) {
  // При тайм-ауте netsh мог уже изменить таблицу.
  return { ok: false, out: '', uncertain: err.killed || err.code === 'ETIMEDOUT' }
}

function run(args) {
  return new Promise(resolve => {
    execFile('netsh', args, { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      resolve(err ? failed(err) : { ok: true, out: String(stdout || '') })
    })
  }).catch(failed)
}

function runSync(args) {
  try {
    return { ok: true, out: String(execFileSync('netsh', args, { windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) || '') }
  } catch (err) {
    return failed(err)
  }
}

const SHOW_IFACES = ['interface', 'ipv4', 'show', 'interfaces']
const SHOW_ROUTES = {
  ipv4: ['interface', 'ipv4', 'show', 'route'],
  ipv6: ['interface', 'ipv6', 'show', 'route'],
}

let netInfo = null // кэш из prepare(): при падении ядра — без лишних вызовов netsh
const added = new Map() // что нужно снять, в т.ч. после частичного сбоя
let wanted = new Set()
let active = false

function cacheNet(i, r, keepGateway) {
  const ifaces = parseInterfaces(i.out)
  const fresh = selectNet(ifaces, r.out)
  fresh.loopbackName = ifaces.find(iface => iface.idx === fresh.loopback)?.name
  // Сеть могла смениться. Если шлюз временно пропал, используем прежний.
  if (keepGateway && !fresh.gateway && netInfo?.gateway) fresh.gateway = netInfo.gateway
  netInfo = fresh
}

function key(args) { return args.slice(4).join(' ') }
function isBlock(args) { return args[4].endsWith('/1') }

function remember(args) {
  const del = args.slice()
  del[2] = 'delete'
  added.set(key(del), del)
}

// Удаление могло не сработать и потому, что маршрута уже нет. При сомнении
// оставляем команду для следующей попытки, а не теряем её вместе со списком.
function* removeRoutes(cmds) {
  const pending = []
  for (const a of cmds) {
    if ((yield a).ok) added.delete(key(a))
    else pending.push(a)
  }
  const tables = {}
  let ok = true
  for (const a of pending) {
    const family = a[1]
    if (!(family in tables)) {
      const result = yield SHOW_ROUTES[family]
      tables[family] = result.ok ? parseRoutes(result.out) : null
    }
    const rows = tables[family]
    if (rows ? hasRoute(rows, a) : family === 'ipv4' || added.has(key(a))) {
      remember(a)
      ok = false
    } else added.delete(key(a))
  }
  return ok
}

// Одна последовательность команд для обычного и аварийного вызовов.
function* applyRoutes(plan) {
  wanted = new Set(plan.del.map(key))
  for (const a of plan.add) {
    const result = yield a
    // Чужое существующее исключение /32 не присваиваем.
    if (result.ok || result.uncertain) remember(a)
  }
  // Проверяем результат даже после успешного add. При повторном включении
  // netsh может вернуть ошибку «уже существует» для обеих половин.
  const v4 = parseRoutes((yield SHOW_ROUTES.ipv4).out)
  const v6 = parseRoutes((yield SHOW_ROUTES.ipv6).out)
  const blocks = plan.del.filter(isBlock)
  // IPv6 может быть отключён. Если есть выход через IPv6 или установлена
  // хотя бы одна половина, подтверждаем обе на том же петлевом интерфейсе.
  const needV6 = blocks.some(a => a[1] === 'ipv6' && added.has(key(a))) ||
    v6.some(r => r.prefix === '::/0' || BLOCK_V6.includes(r.prefix))
  let ok = true
  for (const a of blocks) {
    if (hasRoute(a[1] === 'ipv4' ? v4 : v6, a)) remember(a)
    else if (a[1] === 'ipv4' || needV6) ok = false
  }
  // Старые исключения снимаем лишь после установки новой блокировки.
  if (ok) ok = yield* removeRoutes([...added.values()].filter(a => !wanted.has(key(a))))
  active = ok
  if (!ok) console.error('[KillSwitch] Не удалось включить блокировку маршрутами')
  return ok
}

function* clearRoutes() {
  active = false
  wanted.clear()
  const cmds = added.size ? [...added.values()].reverse() : blockDeleteArgs(netInfo?.loopback)
  // После смены сервера в конце Map могут оказаться новые исключения.
  cmds.sort((a, b) => Number(isBlock(b)) - Number(isBlock(a)))
  return yield* removeRoutes(cmds)
}

let generation = 0
let queue = Promise.resolve()

function executeSync(steps) {
  let step = steps.next()
  while (!step.done) step = steps.next(runSync(step.value))
  return step.value
}

// В момент аварийного вызова одна старая команда уже могла уйти в netsh.
// Исправляем только её эффект, остальной отменённый план не выполняем.
function reconcile(a, result) {
  if (a[2] === 'show' || (!result.ok && !result.uncertain)) return
  if (a[2] === 'add') {
    remember(a)
    if (!wanted.has(key(a)) && !executeSync(removeRoutes([added.get(key(a))]))) active = false
  } else if (wanted.has(key(a))) {
    const add = a.slice()
    add[2] = 'add'
    runSync(add)
    if (!hasRoute(parseRoutes(runSync(SHOW_ROUTES[a[1]]).out), a)) active = false
    else remember(a)
  }
}

function enqueue(op, allowIps) {
  const version = generation
  async function next() {
    if (version !== generation) return false
    if (op !== 'disable') {
      const [i, r] = await Promise.all([run(SHOW_IFACES), run(SHOW_ROUTES.ipv4)])
      if (version !== generation) return false
      const prepareOnly = op === 'prepare' && !active
      cacheNet(i, r, !prepareOnly)
      if (prepareOnly) return true
    }
    const steps = op === 'disable' ? clearRoutes() : applyRoutes(buildPlan(allowIps, netInfo))
    let step = steps.next()
    while (!step.done) {
      const result = await run(step.value)
      if (version !== generation) {
        reconcile(step.value, result)
        return false
      }
      step = steps.next(result)
    }
    return step.value
  }
  queue = queue.then(next, next)
  return queue
}

function prepare(allowIps = []) { return enqueue('prepare', allowIps) }
function enable(allowIps = []) { return enqueue('enable', allowIps) }
function disable() { return enqueue('disable') }

function enableSync(allowIps = []) {
  generation++
  if (!netInfo) cacheNet(runSync(SHOW_IFACES), runSync(SHOW_ROUTES.ipv4))
  return executeSync(applyRoutes(buildPlan(allowIps, netInfo)))
}

function disableSync() {
  generation++
  return executeSync(clearRoutes())
}

function isActive() { return active }

module.exports = {
  prepare, enable, enableSync, disable, disableSync, isActive,
  _internal: { parseInterfaces, parseDefaultRoutes, pickNet, buildPlan, blockDeleteArgs },
}
