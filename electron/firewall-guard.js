// «Мост» kill switch для TUN: правило Брандмауэра Windows, которое на время,
// пока ядра нет (перезапуск после падения, смена настроек, исчерпаны попытки при
// включённом Kill Switch), запрещает исходящий трафик на всё, кроме IP серверов
// VPN, DNS для резолва сервера, loopback и локальной сети.
//
// Пока sing-box жив, утечки закрывает его strict_route (динамический WFP-сеанс,
// снимается вместе с процессом) — поэтому правило включено только в окне без
// ядра и выключается сразу после готовности нового процесса. Само правило
// (выключенное) существует всё время, пока VPN в TUN включён: при падении ядра
// его остаётся включить одной синхронной командой.

const { execFile, execFileSync } = require('child_process')
// Если Брандмауэр Windows недоступен (служба отключена) — те же операции маршрутами.
const routes = require('./route-guard')

const RULE_NAME = 'LiptonVPN Kill Switch'

// ─── Арифметика диапазонов ───────────────────────────────────────────────────

function ipv4ToNum(ip) {
  const p = String(ip).split('.').map(Number)
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) throw new Error(`Некорректный IPv4: ${ip}`)
  return BigInt(((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3])
}

function numToIpv4(n) {
  const v = Number(n)
  return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.')
}

function ipv6ToNum(ip) {
  let s = String(ip).toLowerCase()
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (v4) {
    const n = Number(ipv4ToNum(v4[1]))
    s = s.slice(0, -v4[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16)
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, null]
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  if (groups.length !== 8) throw new Error(`Некорректный IPv6: ${ip}`)
  return groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g || '0', 16)), 0n)
}

function numToIpv6(n) {
  const g = []
  for (let i = 7; i >= 0; i--) g.push(((n >> BigInt(i * 16)) & 0xffffn).toString(16))
  return g.join(':')
}

function cidrRange(cidr, v6) {
  const [ip, bitsStr] = cidr.split('/')
  const total = v6 ? 128n : 32n
  const bits = BigInt(bitsStr === undefined ? total : Number(bitsStr))
  const start = v6 ? ipv6ToNum(ip) : ipv4ToNum(ip)
  const size = 1n << (total - bits)
  const base = (start / size) * size
  return [base, base + size - 1n]
}

// Дополнение множества разрешённых диапазонов до всего адресного пространства.
function complement(ranges, v6) {
  const max = v6 ? (1n << 128n) - 1n : (1n << 32n) - 1n
  const sorted = ranges.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const out = []
  let cur = 0n
  for (const [s, e] of sorted) {
    if (s > cur) out.push([cur, s - 1n])
    if (e + 1n > cur) cur = e + 1n
  }
  if (cur <= max) out.push([cur, max])
  return out
}

const ALLOWED_V4 = [
  '0.0.0.0/8', '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
  '169.254.0.0/16', '224.0.0.0/4', '240.0.0.0/4',
]
// «::» (неуказанный адрес) netsh одиночным адресом не принимает — не блокируем,
// как и петлю, link-local, ULA и multicast.
const ALLOWED_V6 = ['::/127', 'fe80::/10', 'fc00::/7', 'ff00::/8']

/**
 * Список адресов для блокирующего правила (remoteip у netsh).
 * @param {string[]} allowIps IP серверов VPN и DNS для их резолва
 */
function buildBlockList(allowIps = []) {
  const v4 = ALLOWED_V4.map(c => cidrRange(c, false))
  const v6 = ALLOWED_V6.map(c => cidrRange(c, true))
  for (const ip of allowIps) {
    if (!ip) continue
    try {
      if (ip.includes(':')) v6.push(cidrRange(ip.includes('/') ? ip : `${ip}/128`, true))
      else v4.push(cidrRange(ip.includes('/') ? ip : `${ip}/32`, false))
    } catch { /* не IP — пропускаем */ }
  }
  const fmt4 = ([s, e]) => (s === e ? numToIpv4(s) : `${numToIpv4(s)}-${numToIpv4(e)}`)
  const fmt6 = ([s, e]) => (s === e ? numToIpv6(s) : `${numToIpv6(s)}-${numToIpv6(e)}`)
  return [...complement(v4, false).map(fmt4), ...complement(v6, true).map(fmt6)]
}

// ─── netsh ───────────────────────────────────────────────────────────────────
//
// Правило создаётся заранее (выключенным) при подключении в TUN и живёт, пока
// VPN включён: при падении ядра его остаётся только включить одной командой
// netsh («set rule … enable=yes»), без delete/add. Все асинхронные операции идут
// через одну очередь, чтобы delete и add из разных вызовов не перемешивались.

function commandFailed(args, err) {
  // К моменту тайм-аута или отмены netsh уже мог создать правило.
  if (!rule && args[2] === 'add' && (err.killed || err.code === 'ETIMEDOUT' || err.code === 'ABORT_ERR')) {
    rule = 'unknown'
  }
  return false
}

function run(args, signal) {
  return new Promise((resolve, reject) => {
    execFile('netsh', args, { windowsHide: true, timeout: 10000, signal }, err => {
      if (err) reject(err)
      else resolve(true)
    })
  }).catch(err => commandFailed(args, err))
}

function runSync(args) {
  try {
    execFileSync('netsh', args, { windowsHide: true, stdio: 'ignore', timeout: 5000 })
    return true
  } catch (err) {
    return commandFailed(args, err)
  }
}

const RULE = `name=${RULE_NAME}`
const DELETE = ['advfirewall', 'firewall', 'delete', 'rule', RULE]

// При частичном отказе могут остаться и правило, и маршруты. 'unknown' требует
// очистки, но подтверждать защиту по такому состоянию нельзя.
let rule = null     // null | 'off' | 'on' | 'unknown'
let fallback = null // те же состояния, null — работаем через Брандмауэр
let pendingRelease = null

function blocked() { return rule === 'on' || (fallback === 'on' && routes.isActive()) }
// При падении ядра нельзя пропустить enableSync из-за уже запрошенного снятия.
function isActive() { return !pendingRelease && blocked() }

function useRoutes() {
  if (fallback) return
  fallback = 'off'
  console.warn('[KillSwitch] Правило брандмауэра недоступно, пробуем маршруты')
}

// Аварийная команда имеет приоритет над всей старой очередью. Отмена процесса
// не гарантирует отмену уже отправленной команды, особенно у route-guard.
let controller = new AbortController()
let restore = null
function interrupt(action) {
  controller.abort()
  controller = new AbortController()
  pendingRelease = null
  restore = action
  return action(false)
}

let queue = Promise.resolve()
function enqueue(fn, { preparing = false } = {}) {
  const { signal } = controller
  async function next() {
    if (signal.aborted) return false
    try {
      const ok = await fn(signal)
      // Команды идут по порядку, но устаревшая подготовка уже не подтверждает готовность.
      return !signal.aborted && ok && (!preparing || queue === tail)
    } finally {
      if (signal.aborted) restore(true)
    }
  }
  const p = queue.then(next, next)
  const tail = p.catch(() => {})
  queue = tail
  return p
}

function setArgs(enabled, remote) {
  const args = ['advfirewall', 'firewall', 'set', 'rule', RULE, 'new', `enable=${enabled ? 'yes' : 'no'}`]
  if (remote) args.push(`remoteip=${remote}`)
  return args
}

function addArgs(remote, enabled) {
  return ['advfirewall', 'firewall', 'add', 'rule', RULE, 'dir=out', 'action=block',
    `enable=${enabled ? 'yes' : 'no'}`, 'profile=any', `remoteip=${remote}`]
}

async function apply(allowIps, enabled, signal) {
  if (!fallback) {
    const remote = buildBlockList(allowIps).join(',')
    let ok = false
    if (rule) {
      ok = await run(setArgs(enabled, remote), signal)
      if (signal.aborted) return false
      if (!ok) rule = 'unknown'
    } else if (!enabled) {
      await run(DELETE, signal)
      if (signal.aborted) return false
    }
    // Ошибка set не означает, что правило пропало. Не удаляем действующую
    // блокировку до появления замены.
    if (!ok) {
      ok = await run(addArgs(remote, enabled), signal)
      if (ok && signal.aborted && !rule) rule = 'unknown'
    }
    if (signal.aborted) return false
    if (ok) {
      rule = enabled ? 'on' : 'off'
      return true
    }
    useRoutes()
  }
  if (!enabled) return routes.prepare(allowIps)
  fallback = 'unknown'
  const ok = await routes.enable(allowIps)
  if (signal.aborted || !ok || !routes.isActive()) return false
  fallback = 'on'
  return true
}

/** Создать правило заранее, выключенным (или обновить список, не меняя состояние). */
function prepare(allowIps = []) {
  return enqueue(signal => apply(allowIps, blocked(), signal), { preparing: true })
}

/** Включить блокировку трафика мимо VPN. */
function enable(allowIps = []) {
  return enqueue(async signal => {
    const wasActive = blocked()
    const ok = await apply(allowIps, true, signal)
    if (ok && !signal.aborted && !wasActive) console.log('[KillSwitch] Блокировка трафика включена')
    return ok
  })
}

async function release(removeRule, signal) {
  const wasActive = blocked()
  let ok = true
  if (!removeRule && rule && rule !== 'off') {
    const disabled = await run(setArgs(false), signal)
    if (signal.aborted) return false
    if (disabled) rule = 'off'
  }
  if (removeRule || (rule && rule !== 'off')) {
    const deleted = await run(DELETE, signal)
    if (signal.aborted) return false
    if (deleted) rule = null
    // Если своего правила не было, netsh может вернуть «нет совпадений».
    else if (rule) ok = false
  }
  if ((fallback && fallback !== 'off') || routes.isActive()) {
    // Удаление одной половины уже снимает защиту, остаток нужно убрать при повторе.
    fallback = 'unknown'
    const cleared = await routes.disable()
    if (signal.aborted) return false
    if (cleared) fallback = 'off'
    else ok = false
  }
  if (!ok) {
    console.error('[KillSwitch] Не удалось снять блокировку полностью')
    return false
  }
  if (removeRule) fallback = null
  if (wasActive) console.log('[KillSwitch] Блокировка трафика снята')
  return true
}

function enqueueRelease(removeRule) {
  const task = enqueue(signal => release(removeRule, signal))
  pendingRelease = task
  return task.finally(() => {
    if (pendingRelease === task) pendingRelease = null
  })
}

/** Выключить блокировку, оставив правило (ядро снова защищает трафик). */
function disable() { return enqueueRelease(false) }

/** Удалить правило совсем (VPN выключен). */
function remove() { return enqueueRelease(true) }

// Синхронно, одной командой — первым делом при падении ядра в TUN, пока
// strict_route и маршруты Wintun уже исчезли, а новое ядро ещё не поднято.
function lockSync(allowIps) {
  if (!fallback) {
    const remote = buildBlockList(allowIps).join(',')
    if ((rule && runSync(setArgs(true, remote))) || runSync(addArgs(remote, true))) {
      rule = 'on'
      return true
    }
    if (rule) rule = 'unknown'
    useRoutes()
  }
  fallback = 'unknown'
  if (!routes.enableSync(allowIps) || !routes.isActive()) return false
  fallback = 'on'
  return true
}

function enableSync(allowIps = []) {
  const ips = [...allowIps]
  return interrupt(retry => {
    const ok = lockSync(ips)
    if (!ok) console.error('[KillSwitch] Не удалось включить блокировку при падении ядра')
    else if (!retry) console.log('[KillSwitch] Ядро упало — трафик мимо VPN заблокирован')
    return ok
  })
}

// Синхронно — для аварийного выхода процесса и очистки при старте: удаляет правило.
function disableSync() {
  const hadRoutes = fallback && fallback !== 'off'
  interrupt(retry => {
    if (runSync(DELETE)) rule = null
    // В т.ч. маршруты, оставшиеся после падения приложения.
    if (!retry || hadRoutes || routes.isActive()) {
      fallback = 'unknown'
      if (routes.disableSync() !== false) fallback = null
    }
    if (rule || fallback) console.error('[KillSwitch] Не удалось снять блокировку полностью')
  })
}

module.exports = {
  prepare, enable, disable, remove, enableSync, disableSync, isActive, buildBlockList, RULE_NAME,
  _internal: { ipv4ToNum, ipv6ToNum, numToIpv6, cidrRange, complement },
}
