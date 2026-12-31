// Ядро sing-box: запуск, готовность, супервизор, смена сервера на лету, kill switch.
//
// Жизненный цикл:
//   connect()    — генерирует конфиг в папку данных приложения, проверяет его
//                  («sing-box check»), запускает процесс, ждёт clash_api и делает
//                  проверку ядра, а в режиме TUN — ещё и передачу через адаптер.
//                  Если ядро уже работает с тем же конфигом — только переключает
//                  selector через clash_api (без перезапуска и без окна утечки).
//   супервизор   — при падении или потере связи перезапускает с тем же конфигом
//                  (бэкофф, не больше MAX_RESTARTS за минуту). В TUN правило
//                  Брандмауэра (firewall-guard) создаётся выключенным при
//                  подключении; при падении ядра оно первым делом включается
//                  одной синхронной командой netsh и держится до перезапуска.
//                  Окно между смертью процесса и срабатыванием правила — время
//                  одного вызова netsh (~0,1–0,4 с).
//   disconnect() — останавливает процесс. auto_route/strict_route sing-box держит
//                  в Wintun-адаптере и динамическом WFP-сеансе процесса: они
//                  снимаются вместе с процессом, в т.ч. при аварийном завершении.

const { spawn, execFile, execFileSync } = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const net = require('net')
const http = require('http')
const crypto = require('crypto')
const dns = require('dns')
const { setTimeout: delay } = require('timers/promises')

const logger = require('./logger')
const systemProxy = require('./system-proxy')
const firewall = require('./firewall-guard')
const { generateSingboxConfig, configKey, DNS_DIRECT_IP } = require('./singbox-config')
const { measureServers, endpointKey } = require('./ping-utils')
const { waitOnline } = require('./tunnel-health')

const MAX_RESTARTS = 5
const RESTART_WINDOW_MS = 60_000
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000]
const READY_TIMEOUT_MS = 15_000
const PROBE_URLS = ['https://www.gstatic.com/generate_204', 'https://cp.cloudflare.com/generate_204']
const PROBE_TIMEOUT_MS = 6000
// Пинг серверов через ядро (в TUN прямое TCP-соединение из приложения попадает
// в туннель и «отвечает» за 0–2 мс). Проверяем HTTPS.
const PING_URL = 'https://cp.cloudflare.com/generate_204'
const PING_TIMEOUT_MS = 5000
const DOWNLOAD_INTERVAL = 300_000
const { detectVpnConflict, vpnConflictMessage } = require('./vpn-conflict')
const TUN_ERRORS = new Set(['TUN_TRANSFER', 'TUN_ROUTE', 'TUN_DNS', 'TUN_HTTPS'])

const st = {
  proc: null,
  startingProc: null,       // процесс, готовность которого сейчас проверяет startProc
  status: 'disconnected',   // disconnected | connecting | connected | reconnecting | disconnecting
  desired: false,           // VPN «должен быть включён»
  killSwitch: false,        // настройка Kill Switch
  killSwitchEngaged: false, // ядро не поднялось, трафик заблокирован
  lockIntent: null,          // сохраняем требуемый режим при частичном отказе системных команд
  onGuardFailure: null,     // для снятия блокировки после завершения сессии
  mode: null,               // 'tun' | 'proxy'
  httpPort: 10809,
  proxyPort: null,          // при смене режима порт старого прокси может отличаться
  workDir: null,
  configPath: null,
  key: null,
  clash: null,              // { port, secret }
  selectedTag: null,
  tags: {},                 // id сервера → тег outbound в работающем конфиге
  allowIps: [],
  session: null,            // проверенный конфиг и параметры текущего подключения
  restartTimes: [],
  lastError: '',
  gen: 0,                   // растёт при каждом disconnect() — отменяет начатое подключение
}

// ─── Пути ────────────────────────────────────────────────────────────────────

function findSingbox() {
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'resources', 'sing-box', 'sing-box.exe'),
    path.join(__dirname, '..', 'resources', 'sing-box', 'sing-box.exe'),
  ].filter(Boolean)
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  throw new Error('Ядро VPN не найдено (resources/sing-box/sing-box.exe). Переустановите приложение.')
}

function rulesDirFor(exe) {
  return path.join(path.dirname(exe), 'rules')
}

function defaultDataDir() {
  return process.env.LIPTON_DATA_DIR || path.join(os.homedir(), 'AppData', 'Local', 'LiptonVPN')
}

function pidFile(workDir) {
  return path.join(workDir || path.join(defaultDataDir(), 'sing-box'), 'core.pid')
}

// ─── Вспомогательное ─────────────────────────────────────────────────────────

const sleep = ms => new Promise(r => setTimeout(r, ms))

const stripAnsi = t => String(t || '').replace(/\x1b\[[0-9;]*m/g, '')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

// В TUN HTTP-входа нет, а в режиме прокси правила обхода могут увести
// контрольную загрузку мимо сервера. Для этих случаев нужен отдельный вход
// только на loopback. Его правило не затрагивает ни TUN, ни трафик браузеров.
async function addProbePort(config, opts, clash, previous) {
  const httpPort = Number(opts.httpPort) || 10809
  if (!opts.probeBody || (!opts.tunMode && opts.bypassRu === false && !opts.bypassDomains?.length)) return httpPort
  const tag = 'health-in'
  let port = previous?.inbounds.find(i => i.tag === tag)?.listen_port
  for (let i = 0; i < 3; i++) {
    if (!port || port === clash.port || port === httpPort) port = await freePort()
    if (port !== clash.port && port !== httpPort) {
      config.inbounds.push({ type: 'http', tag, listen: '127.0.0.1', listen_port: port })
      config.route.rules.unshift({ inbound: [tag], outbound: 'proxy' })
      return port
    }
  }
  throw new Error('Не удалось выбрать локальный порт для проверки VPN')
}

function clashRequest(method, urlPath, body, timeout = 3000, signal) {
  const clash = st.clash
  if (!clash || signal?.aborted) return Promise.resolve({ status: 0, body: '' })
  return new Promise(resolve => {
    const data = body ? JSON.stringify(body) : null
    const req = http.request({
      host: '127.0.0.1', port: clash.port, path: urlPath, method, timeout, signal,
      headers: {
        Authorization: `Bearer ${clash.secret}`,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, res => {
      let buf = ''
      res.on('error', () => resolve({ status: 0, body: '' }))
      res.on('data', c => { buf += c })
      res.on('end', () => resolve({ status: res.statusCode, body: buf }))
    })
    req.on('error', () => resolve({ status: 0, body: '' }))
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '' }) })
    if (data) req.write(data)
    req.end()
  })
}

function runCheck(exe, configPath, workDir) {
  return new Promise(resolve => {
    execFile(exe, ['check', '-c', configPath, '-D', workDir], { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true })
      resolve({ ok: false, error: stripAnsi(stderr || stdout || err.message).trim() })
    })
  })
}

// IP, которые блокировка Брандмауэра пропускает: серверы VPN, DNS для их резолва
// и служебные хосты приложения (API, подписка) — чтобы при включённом Kill Switch
// можно было обновить подписку и оплатить.
async function resolveAllowIps(servers, extraHosts = []) {
  const ips = new Set([DNS_DIRECT_IP])
  const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 })
  try { resolver.setServers([DNS_DIRECT_IP]) } catch {}
  const hosts = [...(servers || []).map(s => s && s.address), ...(extraHosts || [])]
  await Promise.all(hosts.map(async host => {
    if (!host) return
    if (net.isIP(host)) { ips.add(host); return }
    try { (await dns.promises.lookup(host, { all: true, family: 4 })).forEach(r => ips.add(r.address)) } catch {}
    try { (await resolver.resolve4(host)).forEach(ip => ips.add(ip)) } catch {}
  }))
  return [...ips]
}

function friendlyError(raw) {
  const t = String(raw || '')
  const low = t.toLowerCase()
  if (low.includes('access is denied') || low.includes('access denied') || low.includes('elevation') || low.includes('operation not permitted')) {
    return 'Для режима «Весь трафик» нужны права администратора — перезапустите приложение от имени администратора'
  }
  if (low.includes('address already in use') || low.includes('only one usage of each socket address')) {
    return `Порт ${st.httpPort} занят другой программой — закройте её или перезагрузите ПК`
  }
  if (low.includes('configure tun') || low.includes('wintun')) {
    return 'Не удалось создать сетевой адаптер VPN. Перезагрузите ПК или включите режим «Только браузеры»'
  }
  return t.split('\n').filter(Boolean).slice(-1)[0] || 'Не удалось запустить ядро VPN'
}

function ourProxyActive() {
  const cur = systemProxy.getProxyServer()
  return cur === `127.0.0.1:${st.httpPort}` || cur === '127.0.0.1:1' ||
    (st.proxyPort !== null && cur === `127.0.0.1:${st.proxyPort}`)
}

function proxyMatches(port) {
  try { return systemProxy.getProxyServer() === `127.0.0.1:${port}` } catch { return false }
}

function setLocalProxy(port, bypassRu) {
  try {
    if (systemProxy.setProxy('127.0.0.1', port, { bypassRu }) !== true) return false
    if (!proxyMatches(port)) return false
    st.proxyPort = port
    return true
  } catch { return false }
}

function clearOwnedProxy() {
  try {
    if (ourProxyActive() && (systemProxy.clearProxy() === false || ourProxyActive())) return false
    st.proxyPort = null
    return true
  } catch { return false }
}

// Старое состояние правила не заменяет подтверждение последней команды.
async function changeFirewall(action, expectActive = false) {
  try { return await action() === true && firewall.isActive() === expectActive } catch { return false }
}

function lockTunSync() {
  try { return firewall.enableSync(st.allowIps) === true && firewall.isActive() } catch { return false }
}

// После проверки адаптера блокировка уже снята. Перед остановкой TUN
// восстанавливаем её даже между попытками без постоянного Kill Switch.
async function restoreTunGuard(session, signal) {
  if (signal.aborted || st.session !== session) return false
  const locked = await changeFirewall(() => firewall.enable(st.allowIps), true)
  if (signal.aborted || st.session !== session) return false
  if (locked || lockTunSync()) return true
  // Windows не подтвердила защиту. Сохраняем маршруты до явного отключения
  // или следующей попытки подключения с подтверждённой блокировкой.
  st.lockIntent = 'tun'
  session.protectOnExit = true
  st.desired = false
  setStatus('disconnected')
  guardFailure(session)
  return false
}

function guardFailure(session) {
  st.killSwitchEngaged = false
  if (session.guardFailed) return
  session.guardFailed = true
  console.error('[Kill Switch] Не удалось подтвердить состояние блокировки')
  session.opts.onGuardFailure?.()
}

function setStatus(s) {
  st.status = s
}

// ─── Процесс ─────────────────────────────────────────────────────────────────

function writePid(pid) {
  try { fs.writeFileSync(pidFile(st.workDir), String(pid), 'utf-8') } catch {}
}

function removePid() {
  try { fs.unlinkSync(pidFile(st.workDir)) } catch {}
}

function pipeLogs(proc) {
  const onData = d => {
    for (const line of d.toString().split(/\r?\n/)) {
      const t = stripAnsi(line).trim()
      if (!t) continue

      if (/\b(ERROR|FATAL|PANIC)\b/.test(t)) {
        if (st.status === 'connected') {
          logger.verbose('[sing-box]', /dns/i.test(t) ? 'dns' : /timeout/i.test(t) ? 'timeout' : 'transport')
          continue
        }
        st.lastError = t
        // Ошибки отдельных соединений в рабочем режиме — только в файл.
        if (/\b(FATAL|PANIC)\b/.test(t) || st.status !== 'connected') console.warn('[sing-box]', t)
      }
    }
  }
  proc.stdout.on('data', onData)
  proc.stderr.on('data', onData)
}

function killProc(proc) {
  return new Promise(resolve => {
    if (!proc || proc.exitCode !== null) return resolve()
    let done = false
    let timer
    const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve() } }
    proc.once('exit', finish)
    timer = setTimeout(() => {
      if (done) return
      try { execFileSync('taskkill', ['/F', '/PID', String(proc.pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 }) } catch {}
      setTimeout(finish, 500)
    }, 3000)
    try { proc.kill() } catch { finish() }
  })
}

let stoppingProc
async function stopProc() {
  const proc = st.proc
  if (!proc && stoppingProc) return stoppingProc
  st.proc = null // выход этого процесса — намеренный, супервизор его игнорирует
  const stop = Promise.all([stoppingProc, proc ? killProc(proc) : null])
  stoppingProc = stop
  try { await stop } finally {
    if (stoppingProc === stop) {
      stoppingProc = null
      if (!st.proc) removePid()
    }
  }
}

// Проверяем только выбранный сервер ('proxy') или конкретный outbound ('srv-N').
async function probe(tag = 'proxy', urls = PROBE_URLS, timeout = PROBE_TIMEOUT_MS, signal) {
  for (const url of urls) {
    if (signal?.aborted) break
    const q = `/proxies/${encodeURIComponent(tag)}/delay?timeout=${timeout}&url=${encodeURIComponent(url)}`
    const r = await clashRequest('GET', q, null, timeout + 2000, signal)
    if (r.status === 200) {
      try {
        const { delay } = JSON.parse(r.body)
        if (Number.isFinite(delay) && delay >= 0) return { ok: true, delay }
      } catch { /* неполный ответ clash_api */ }
    }
  }
  return { ok: false }
}

function hasTunProbe(session) {
  return st.mode === 'tun' && typeof session.opts.probeTun === 'function'
}

// В TUN передача через health-in сама подтверждает работу ядра, даже
// если обе площадки generate_204 недоступны. Прокси сохраняет обе проверки.
async function checkCore(session, signal, slot) {
  const { opts } = session
  const checkBody = slot === 'recovery' || opts.verifyTransferOnConnect
  let delay
  if (!checkBody || !hasTunProbe(session)) {
    const p = await probe('proxy', PROBE_URLS, PROBE_TIMEOUT_MS, signal)
    if (!p.ok) {
      return { ok: false, error: 'Сервер не отвечает. Проверьте интернет, выберите другой сервер или проверьте, что время на ПК выставлено верно' }
    }
    delay = p.delay
  }
  if (checkBody && !signal.aborted) {
    if (typeof opts.probeBody !== 'function') return { ok: false, error: 'Проверка передачи данных недоступна' }
    try {
      await opts.probeBody(session.probePort, signal, slot)
      if (!signal.aborted) session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
    } catch {
      if (!signal.aborted) session.bodyFailed = true
      return { ok: false, error: 'Сервер не отвечает при загрузке данных' }
    }
  }
  return { ok: !signal.aborted, delay }
}

// Проверка идёт через системные маршруты. Не запускаем её без живого TUN
// или под блокировкой и не принимаем ответ после смены процесса.
async function checkTunPath(session, signal, slot, transfer = true, deadline, before) {
  const proc = st.proc
  const ready = () => !signal.aborted && proc && proc === st.proc &&
    proc.exitCode == null && proc.signalCode == null && !firewall.isActive()
  let abort
  try {
    if (ready()) {
      // Не держим очередь до таймаута, даже если проверка ещё закрывает сокет.
      const stopped = new Promise(resolve => {
        abort = resolve
        signal.addEventListener('abort', abort, { once: true })
      })
      const args = { signal, slot, transfer }
      if (deadline !== undefined) args.deadline = deadline
      await Promise.race([session.opts.probeTun(args), stopped])
      if (ready()) return { ok: true }
    }
  } catch (err) {
    const errorCode = TUN_ERRORS.has(err?.code) ? err.code : 'TUN_HTTPS'
    const hint = !signal.aborted && (slot === 'connect' || slot === 'switch') &&
      vpnConflictMessage(err?.code, before, undefined, err?.reason)
    const error = hint || (TUN_ERRORS.has(err?.code) && typeof err.message === 'string' && err.message.includes('VPN-адаптер')
      ? err.message : 'Через VPN-адаптер не проходит трафик')
    return { ok: false, reason: errorCode === 'TUN_TRANSFER' ? 'body' : 'tunnel', errorCode, error }
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
  return { ok: false, reason: 'tunnel', errorCode: 'TUN_ROUTE', error: 'VPN-адаптер не готов' }
}

// Запуск процесса по текущему configPath + ожидание реальной готовности.
async function startProc(requireBody = false, request) {
  const session = st.session
  const attempt = new AbortController()
  const signal = AbortSignal.any([session.controller.signal, attempt.signal, request].filter(Boolean))
  const exe = findSingbox()
  st.lastError = ''
  const proc = spawn(exe, ['run', '-c', st.configPath, '-D', st.workDir], {
    cwd: st.workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  st.proc = proc
  st.startingProc = proc
  let exited = false
  let spawnError = ''
  proc.on('error', e => { spawnError = e.message; exited = true; attempt.abort() })
  proc.on('exit', code => { exited = true; onExit(proc, code); attempt.abort() })
  pipeLogs(proc)
  if (proc.pid) writePid(proc.pid)

  const fail = async (msg) => {
    if (st.startingProc === proc) st.startingProc = null
    if (st.proc === proc) await stopProc()
    return { ok: false, error: msg }
  }

  // 1. clash_api поднялся
  const t0 = Date.now()
  let up = false
  while (Date.now() - t0 < READY_TIMEOUT_MS) {
    if (signal.aborted || exited || st.proc !== proc) return fail(friendlyError(spawnError || st.lastError || 'Ядро VPN завершилось при запуске'))
    const r = await clashRequest('GET', '/version', null, 1000, signal)
    if (r.status === 200) { up = true; break }
    await sleep(250)
  }
  if (!up) return fail('Ядро VPN не ответило вовремя')
  await sleep(300)
  if (exited || st.proc !== proc) return fail(friendlyError(st.lastError || 'Ядро VPN завершилось при запуске'))

  // 2. Проверяем ядро до снятия блокировки и проверки самого адаптера.
  const core = await checkCore(session, signal, requireBody ? 'recovery' : 'connect')
  if (signal.aborted || exited || st.proc !== proc) return fail(friendlyError(st.lastError || 'Ядро VPN завершилось при запуске'))
  if (!core.ok) return fail(core.error)
  let deadline
  if (hasTunProbe(session) && firewall.isActive() && session.opts.waitForTunAdapter) {
    try {
      deadline = await session.opts.waitForTunAdapter(signal)
    } catch {
      const failure = await fail('VPN-адаптер не получил адрес вовремя. Повторите подключение.')
      return { ...failure, errorCode: 'TUN_ROUTE' }
    }
    if (signal.aborted || exited || st.proc !== proc) return fail('Подключение отменено')
  }
  st.startingProc = null
  console.log(`[VPN] Ядро проверено${core.delay ? `, задержка ${core.delay} мс` : ''}`)
  // Сигнал попытки отменяется и при выходе ядра после снятия блокировки.
  return { ok: true, signal, deadline }
}

// ─── Супервизор ──────────────────────────────────────────────────────────────

function onExit(proc, code) {
  if (proc !== st.proc) return // намеренная остановка или устаревший процесс
  st.proc = null
  if (proc === st.startingProc) { removePid(); return } // ошибку запуска вернёт startProc
  const protecting = st.desired && (st.status === 'connected' || st.status === 'reconnecting')
  // В TUN вместе с процессом исчезли strict_route и маршруты Wintun — трафик уже
  // идёт напрямую. Первым делом (до статусов и колбэков) включаем заранее
  // созданное правило Брандмауэра одной синхронной командой.
  let failed = false
  if ((protecting || st.session?.protectOnExit) && st.mode === 'tun' && !firewall.isActive()) {
    failed = !lockTunSync()
  }
  removePid()
  if (!st.desired) { setStatus('disconnected'); return }
  if (!protecting) {
    if (failed && st.session) guardFailure(st.session)
    return
  }
  console.warn(`[VPN] Ядро неожиданно завершилось (код ${code})${st.lastError ? ': ' + st.lastError : ''}`)
  recover('exit')
  if (failed && st.session) guardFailure(st.session)
}

function recover(reason) {
  const session = st.session
  if (!session || !st.desired || st.status !== 'connected') return
  session.guardFailed = false
  if (reason === 'body') session.bodyFailed = true
  session.controller.abort()
  session.controller = new AbortController()
  setStatus('reconnecting')
  session.opts.onReconnecting?.()
  runRecovery(session)
}

function runRecovery(session) {
  const { signal } = session.controller
  restart(session, signal).catch(async () => {
    if (signal.aborted || st.status !== 'reconnecting') return
    if (st.proc && hasTunProbe(session) && !await restoreTunGuard(session, signal)) return
    if (signal.aborted) return
    await stopProc()
    if (!signal.aborted) await giveUp(session)
  })
}

function retryServer(session, attempt) {
  const { server, opts, servers } = session
  if (attempt < 2 || attempt % 2 !== 0) return server
  const backup = opts.backup?.(server)
  // В загруженном конфиге нет неподдерживаемых и недавно добавленных профилей.
  if (!backup || !Object.hasOwn(st.tags, backup.id)) return server
  const candidate = servers.find(s => s.id === backup.id)
  return candidate && endpointKey(candidate) === endpointKey(backup) ? candidate : server
}

async function restart(session, signal) {
  const { opts, config } = session
  const verifyTun = hasTunProbe(session)
  // В TUN сначала закрываем окно без ядра. Системный прокси остаётся на loopback.
  signal.throwIfAborted()
  if (verifyTun && st.proc) {
    // После прерванного восстановления это может быть ещё не проверенное
    // ядро. При отказе защиты его нельзя объявлять подключённым.
    if (!await restoreTunGuard(session, signal)) return
  } else if (st.mode === 'tun') {
    const locked = await changeFirewall(() => firewall.enable(st.allowIps), true)
    signal.throwIfAborted()
    if (!locked) {
      // Не снимаем маршруты работающего TUN без временной защиты.
      if (st.proc) setStatus('connected')
      guardFailure(session)
      if (st.proc) return
    }
  }
  signal.throwIfAborted()
  await stopProc()
  const selector = config.outbounds.find(o => o.type === 'selector' && o.tag === 'proxy')
  const attempts = opts.retryDelays?.length ?? MAX_RESTARTS
  for (let i = 0; i < attempts; i++) {
    const now = Date.now()
    st.restartTimes = st.restartTimes.filter(t => now - t < RESTART_WINDOW_MS)
    if (st.restartTimes.length >= MAX_RESTARTS) break
    await delay(opts.retryDelays?.[i] ?? BACKOFF_MS[st.restartTimes.length], undefined, { signal })
    await waitOnline(opts.online, signal)
    signal.throwIfAborted()
    st.restartTimes.push(Date.now())

    const server = retryServer(session, i)
    const tag = st.tags[server.id] || st.selectedTag
    if (selector.default !== tag) {
      selector.default = tag
      fs.writeFileSync(st.configPath, JSON.stringify(config, null, 2), 'utf-8')
    }
    const requireBody = (session.bodyFailed && (!verifyTun || !!opts.probeBody)) ||
      (server !== session.server && !!opts.probeBody)
    const r = await startProc(requireBody)
    signal.throwIfAborted()
    if (!r.ok) {
      console.warn('[VPN] Перезапуск не удался:', r.error)
      continue
    }
    const ready = st.mode === 'tun'
      ? !!st.proc && await changeFirewall(() => firewall.disable())
      : proxyMatches(st.httpPort)
    signal.throwIfAborted()
    const tun = ready && verifyTun ? await checkTunPath(session, r.signal, 'recovery', true, r.deadline) : null
    signal.throwIfAborted()
    if (!st.proc) {
      if (st.mode === 'tun' && !await changeFirewall(() => firewall.enable(st.allowIps), true)) {
        signal.throwIfAborted()
        guardFailure(session)
      }
      continue
    }
    if (!ready || (tun && (!tun.ok || r.signal.aborted))) {
      if (!ready) guardFailure(session)
      if (tun?.reason === 'body') session.bodyFailed = true
      if (verifyTun) {
        if (!await restoreTunGuard(session, signal)) return
        signal.throwIfAborted()
      } else if (st.killSwitch && st.mode === 'tun') {
        await changeFirewall(() => firewall.enable(st.allowIps), true)
        signal.throwIfAborted()
      }
      await stopProc()
      if (!ready) break
      console.warn('[VPN] Перезапуск не удался:', tun.error)
      continue
    }
    st.selectedTag = tag
    session.server = server
    session.guardFailed = false
    session.bodyFailed = false
    session.nextDownload = verifyTun || requireBody || opts.verifyTransferOnConnect ? Date.now() + DOWNLOAD_INTERVAL : 0
    setStatus('connected')
    console.log('[VPN] Ядро перезапущено, соединение восстановлено')
    opts.onReconnected?.(server.id)
    return
  }
  if (!signal.aborted) await giveUp(session)
}

async function giveUp(session) {
  console.error('[VPN] Ядро не удаётся перезапустить — VPN отключён')
  st.desired = false
  setStatus('disconnected')
  if (st.killSwitch) {
    await engageKillSwitch(session)
  } else {
    await releaseNetwork(session)
    if (st.session === session && !session.guardFailed) session.opts.onUnexpectedDisconnect?.()
  }
  if (st.session !== session) return
  if (session.guardFailed) {
    if (session.opts.onRecoveryFailed) session.opts.onRecoveryFailed()
    else if (!session.opts.onGuardFailure) session.opts.onUnexpectedDisconnect?.()
  }
  st.session = null
}

async function engageKillSwitch(session, mode = st.mode) {
  st.lockIntent = mode
  st.killSwitchEngaged = false
  st.onGuardFailure = session.opts.onGuardFailure
  const locked = mode === 'tun'
    ? await changeFirewall(() => firewall.enable(st.allowIps), true)
    : setLocalProxy(1, false)
  if (st.session !== session) return
  if (!st.killSwitch) return releaseNetwork(session)
  if (!locked) return guardFailure(session)
  session.guardFailed = false
  st.killSwitchEngaged = true
  console.log('[Kill Switch] Активирован — трафик заблокирован')
  session.opts.onKillSwitch?.()
}

async function releaseNetwork(session) {
  const gen = st.gen
  st.killSwitchEngaged = false
  // Снимаем обе защиты независимо. Позднее завершение netsh не должно
  // сбросить прокси, уже установленный следующим подключением.
  const cleared = clearOwnedProxy()
  const removed = await changeFirewall(() => firewall.remove())
  if (st.gen !== gen || (st.session && st.session !== session)) return
  if (cleared && removed) {
    st.lockIntent = null
    st.onGuardFailure = null
  }
  else if (session) guardFailure(session)
  else st.onGuardFailure?.()
}

// ─── Публичный API ───────────────────────────────────────────────────────────

/**
 * @param {object} server   выбранный сервер
 * @param {object} opts     { servers, tunMode, httpPort, bypassRu, bypassDomains,
 *                            strictRoute, dataDir, probeBody, probeTun, online, backup, onUnexpectedDisconnect,
 *                            onKillSwitch, onGuardFailure, onRecoveryFailed, onReconnecting, onReconnected }
 */
let connectChain = Promise.resolve()
let pendingTunConnect
const cancelled = { success: false, error: 'Подключение отменено' }

// Смена выбора отменяет проверку кандидата, но не работающую сессию:
// её сигнал ещё нужен для отката selector до следующей команды.
function connect(server, opts = {}) {
  const gen = st.gen
  pendingTunConnect?.abort()
  st.session?.watch?.abort()
  const command = opts.tunMode && typeof opts.probeTun === 'function' ? new AbortController() : null
  pendingTunConnect = command
  const recovering = st.status === 'reconnecting' && st.session && hasTunProbe(st.session) ? st.session : null
  recovering?.controller.abort()
  const run = connectChain.then(async () => {
    const current = () => gen === st.gen && !command?.signal.aborted
    try {
      if (!current()) return cancelled
      const result = await doConnect(server, opts, command?.signal)
      return current() ? result : cancelled
    } finally {
      if (pendingTunConnect === command) pendingTunConnect = null
      // Если новый конфиг отклонён до передачи управления новой сессии,
      // завершаем отменённый запуск или продолжаем прежнее восстановление.
      if (current() && st.session?.handoff) {
        await finishFailedConnect(st.session, st.session.handoff.protect, 'tun')
      } else if (current() && recovering && st.session === recovering && st.status === 'reconnecting') {
        recovering.controller = new AbortController()
        runRecovery(recovering)
      }
    }
  })
  connectChain = run.catch(() => {})
  return run
}

// Незавершённый запуск или selector без подтверждённого отката нельзя
// использовать как предыдущий сервер. Передаём следующей команде защиту.
async function handoffTun(session, { protect, lock }) {
  const { signal } = session.controller
  setStatus('connecting')
  session.protectOnExit = lock || !!st.proc
  if (session.protectOnExit && !firewall.isActive()) {
    if (!await restoreTunGuard(session, signal)) return
  }
  if (signal.aborted || st.session !== session) return
  session.controller.abort()
  if (st.proc) await stopProc()
  session.handoff = { protect }
}

async function switchServer(session, gen, request, before) {
  const previous = st.session
  const prevTag = st.selectedTag
  const active = previous.controller.signal
  const signal = request ? AbortSignal.any([active, request]) : active
  if (request) {
    previous.switching = true
    previous.watch?.abort()
  }
  try {
    const r = await clashRequest('PUT', '/proxies/proxy', { name: gen.selectedTag }, 3000, active)
    if (active.aborted) return cancelled
    if (![200, 204].includes(r.status) && !signal.aborted) return null
    const core = await checkCore(session, signal, 'switch')
    const tun = core.ok && !signal.aborted && hasTunProbe(session)
      ? await checkTunPath(session, signal, 'switch', true, undefined, before) : null
    if (active.aborted) return cancelled
    if (core.ok && !signal.aborted && (!tun || tun.ok)) {
      if (tun) session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
      previous.controller.abort()
      st.session = session
      st.selectedTag = gen.selectedTag
      st.tags = gen.tags
      fs.writeFileSync(st.configPath, JSON.stringify(gen.config, null, 2), 'utf-8')
      console.log(`[VPN] Сервер переключён без перезапуска ядра (${gen.selectedTag})`)
      return { success: true }
    }
    // При быстрой смене A → B → C не оставляем неподтверждённый B
    // ни в selector, ни в конфиге, из которого супервизор запустит ядро.
    const failure = tun?.errorCode
      ? connectFailure(tun)
      : { success: false, error: 'Сервер не отвечает. Выберите другой сервер' }
    if (prevTag && prevTag !== gen.selectedTag) {
      const rollback = await clashRequest('PUT', '/proxies/proxy', { name: prevTag }, 3000, active)
      if (active.aborted) return cancelled
      if (![200, 204].includes(rollback.status)) {
        if (request?.aborted) {
          await handoffTun(previous, { protect: true, lock: true })
          return cancelled
        }
        recover('traffic')
        const error = 'Не удалось вернуть прежний сервер. Восстанавливаем VPN'
        return { ...failure, error: tun?.errorCode ? tun.error + ' ' + error : error }
      }
    }
    if (signal.aborted) return cancelled
    console.warn('[VPN] Новый сервер не отвечает, оставлен прежний')
    return { ...failure, keptPrevious: true }
  } finally {
    previous.switching = false
  }
}

async function doConnect(server, opts, request) {
  const before = request ? detectVpnConflict() : null
  const exe = findSingbox()
  const gen0 = st.gen
  const mode = opts.tunMode ? 'tun' : 'proxy'
  const servers = Array.isArray(opts.servers) && opts.servers.length ? opts.servers.slice() : [server]
  if (server && !servers.some(s => s.id === server.id)) servers.unshift(server)

  // VPN сейчас защищает трафик (работает или перезапускается супервизором)
  const wasProtecting = st.desired && (st.status === 'connected' || st.status === 'reconnecting')
  const running = !!st.proc && wasProtecting
  const prevMode = st.mode
  const clash = running ? st.clash : { port: await freePort(), secret: crypto.randomBytes(16).toString('hex') }

  let gen, probePort
  try {
    gen = generateSingboxConfig(servers, {
      mode,
      selectedId: server?.id,
      httpPort: opts.httpPort || 10809,
      bypassRu: opts.bypassRu !== false,
      bypassDomains: opts.bypassDomains || [],
      directDomains: opts.directDomains || [],
      strictRoute: opts.strictRoute !== false,
      rulesDir: rulesDirFor(exe),
      clashApi: clash,
    })
    probePort = await addProbePort(gen.config, opts, clash, running ? st.session?.config : null)
  } catch (e) {
    return { success: false, error: e.message, keptPrevious: st.status === 'connected' }
  }
  if (gen.skipped.length) console.warn('[VPN] Пропущены неподдерживаемые серверы:', gen.skipped.map(s => `${s.remark} (${s.reason})`).join('; '))

  if (st.gen !== gen0 || request?.aborted) return cancelled
  const key = mode + '|' + configKey(gen.config)
  const workDir = path.join(opts.dataDir || defaultDataDir(), 'sing-box')
  const configPath = path.join(workDir, 'config.json')
  fs.mkdirSync(workDir, { recursive: true })
  const session = {
    server, servers, opts, config: gen.config, probePort,
    controller: new AbortController(), nextDownload: 0, bodyFailed: false,
  }

  console.log(`[VPN] Подключение к: ${server?.remark || server?.address} (${server?.protocol}), режим: ${mode === 'tun' ? 'весь трафик (TUN)' : 'только браузеры (прокси)'}`)
  console.log(`[VPN] Обход РФ: ${opts.bypassRu !== false ? 'вкл' : 'выкл'}, своих доменов: ${(opts.bypassDomains || []).length}`)

  // ── Смена сервера на лету: тот же конфиг, другой выбранный outbound ──
  if (running && st.status === 'connected' && key === st.key && workDir === st.workDir) {
    const result = await switchServer(session, gen, request, before)
    if (result) return result
    if (st.gen !== gen0 || request?.aborted) return cancelled
    console.warn('[VPN] Не удалось переключить сервер через API, перезапуск ядра')
  }

  // ── Проверка конфига до остановки текущего ядра ──
  // Пока проверяем новый конфиг, супервизор может запустить прежний.
  const checkPath = st.session ? path.join(workDir, `check-${process.pid}.json`) : configPath
  const content = JSON.stringify(gen.config, null, 2)
  let chk
  try {
    fs.writeFileSync(checkPath, content, 'utf-8')
    chk = await runCheck(exe, checkPath, workDir)
  } finally {
    if (checkPath !== configPath) {
      try { fs.unlinkSync(checkPath) } catch {}
    }
  }
  if (st.gen !== gen0 || request?.aborted) return cancelled
  if (!chk.ok) {
    console.error('[VPN] Конфиг не прошёл проверку:', chk.error)
    return { success: false, error: 'Ошибка конфигурации VPN: ' + friendlyError(chk.error), keptPrevious: st.status === 'connected' }
  }

  const allowIps = await resolveAllowIps(servers, opts.directDomains)
  if (st.gen !== gen0 || request?.aborted) return cancelled
  // Пока Windows не подтвердила защиту, сохраняем работающую сессию и её конфиг.
  // Повторное подключение при активном Kill Switch тоже требует защиты при отказе.
  const protect = wasProtecting || st.killSwitchEngaged || !!st.lockIntent || !!st.session?.handoff?.protect
  const lock = (protect && (st.lockIntent === 'tun' || prevMode === 'tun' || mode === 'tun')) || firewall.isActive()
  if (lock || mode === 'tun') {
    const ok = await changeFirewall(() => lock ? firewall.enable(allowIps) : firewall.prepare(allowIps), lock)
    if (st.gen !== gen0) return cancelled
    if (!ok) {
      if (request?.aborted) return cancelled
      guardFailure(session)
      if (!lock) await changeFirewall(() => firewall.remove())
      return { success: false, error: 'Не удалось подготовить блокировку VPN', keptPrevious: st.status === 'connected' }
    }
  }
  // Дальше подключением управляет этот вызов — отложенный перезапуск супервизора отменяем.
  if (checkPath !== configPath) fs.writeFileSync(configPath, content, 'utf-8')
  st.session?.controller.abort()
  st.session = session
  setStatus('connecting')
  st.killSwitchEngaged = false
  st.allowIps = allowIps
  st.desired = true
  st.restartTimes = []

  // При disconnect очисткой управляет сам disconnect. Следующий connect,
  // напротив, должен унаследовать защиту, а не неподтверждённый сервер.
  const stale = () => st.gen !== gen0 || st.session !== session || !st.desired
  const bail = async () => {
    if (!stale() && request?.aborted) await handoffTun(session, { protect, lock })
    return cancelled
  }

  if (st.proc || stoppingProc) await stopProc()
  if (stale() || request?.aborted) return bail()

  st.workDir = workDir
  st.configPath = configPath
  st.mode = mode
  st.httpPort = opts.httpPort || 10809
  st.clash = clash
  st.key = key
  st.selectedTag = gen.selectedTag
  st.tags = gen.tags
  const r = await startProc(false, request)
  if (stale() || request?.aborted) return bail()

  let guardError = false
  if (r.ok) {
    const verifyTun = hasTunProbe(session)
    session.protectOnExit = verifyTun && lock
    const proxyOk = mode === 'proxy' ? setLocalProxy(st.httpPort, opts.bypassRu !== false) : clearOwnedProxy()
    // TUN: правило остаётся выключенным — на случай падения ядра.
    const released = proxyOk && !!st.proc && await changeFirewall(() => mode === 'tun' ? firewall.disable() : firewall.remove())
    if (stale() || request?.aborted) return bail()
    const tun = released && verifyTun ? await checkTunPath(session, r.signal, 'connect', true, r.deadline, before) : null
    if (stale() || request?.aborted) return bail()
    if (released && st.proc && (!tun || (tun.ok && !r.signal.aborted))) {
      if (tun) session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
      st.lockIntent = null
      st.onGuardFailure = null
      setStatus('connected')
      console.log(`[VPN] Подключено (${mode === 'tun' ? 'TUN' : 'proxy'})`)
      return { success: true }
    }
    if (!released && st.proc) {
      guardError = true
      r.error = !proxyOk && mode === 'proxy' ? 'Не удалось установить системный прокси Windows' : 'Не удалось снять блокировку VPN'
    } else if (st.proc && tun?.errorCode) {
      r.error = tun.error
      r.errorCode = tun.errorCode
    } else r.error = 'Ядро VPN завершилось при запуске'
    if (verifyTun && lock) {
      if (!await restoreTunGuard(session, session.controller.signal)) {
        return st.gen !== gen0 ? cancelled : connectFailure(r)
      }
    } else if (!released && protect && st.killSwitch && lock) {
      await changeFirewall(() => firewall.enable(st.allowIps), true)
    }
    if (stale() || request?.aborted) return bail()
    if (st.proc) await stopProc()
    if (stale() || request?.aborted) return bail()
  }

  console.error('[VPN] Ошибка подключения:', r.error)
  await finishFailedConnect(session, protect, lock ? 'tun' : mode, guardError)
  return connectFailure(r)
}

function connectFailure({ error, errorCode }) {
  return errorCode ? { success: false, error, errorCode } : { success: false, error }
}

async function finishFailedConnect(session, protect, mode, guardError) {
  const { opts } = session
  st.desired = false
  setStatus('disconnected')
  if (guardError) guardFailure(session)
  if (protect && st.killSwitch) {
    // Защита была включена — не отпускаем трафик напрямую.
    await engageKillSwitch(session, mode)
    if (st.session === session && session.guardFailed && !opts.onGuardFailure) opts.onUnexpectedDisconnect?.()
  } else {
    await releaseNetwork(session)
  }
  if (st.session === session) st.session = null
}

function disconnect() {
  const waitForGuard = pendingTunConnect || (st.session && hasTunProbe(st.session))
  const stop = doDisconnect()
  // Быстрое повторное подключение не должно обогнать снятие старого правила.
  if (waitForGuard) connectChain = Promise.allSettled([connectChain, stop]).then(() => {})
  return stop
}

async function doDisconnect() {
  st.gen++
  pendingTunConnect?.abort()
  st.desired = false
  const session = st.session
  session?.controller.abort()
  st.session = null
  const hadProc = !!st.proc
  if (hadProc) {
    setStatus('disconnecting')
    console.log('[VPN] Отключение...')
  }
  await stopProc()
  await releaseNetwork(session)
  setStatus('disconnected')
  if (hadProc) console.log('[VPN] Отключено')
}

function getStatus() {
  return st.status
}

function getMode() {
  return st.mode
}

// Диагностика использует тот же вход, что и браузеры. В TUN его нет.
function currentHttpPort() {
  if (st.status !== 'connected' || !st.proc || st.mode !== 'proxy') return undefined
  return st.session?.config.inbounds.find(i => i.type === 'mixed')?.listen_port
}

function isKillSwitchEngaged() {
  return st.killSwitchEngaged
}

function setKillSwitch(enabled) {
  st.killSwitch = !!enabled
  if (!enabled && (st.killSwitchEngaged || st.lockIntent)) return clearProxy()
}

// Снимает блокировку (Kill Switch) и наш системный прокси, если VPN не включён.
let clearingProxy = null
function clearProxy() {
  if (st.desired) return
  if (st.proc && st.lockIntent === 'tun') return disconnect()
  if (clearingProxy) return clearingProxy
  const session = st.session
  st.session = null
  clearingProxy = releaseNetwork(session).finally(() => { clearingProxy = null })
  return clearingProxy
}

// ─── Проверка живого туннеля и пинг через ядро ───────────────────────────────

// Повторы и решение о перезапуске — в общем мониторе tunnel-health.
async function checkTunnel(signal, suspect) {
  const session = st.session
  const skipped = { ok: true, skipped: true }
  if (!session || session.switching || st.status !== 'connected' || !st.proc || signal?.aborted) return skipped
  const transferDue = () => !!suspect || session.bodyFailed || Date.now() >= session.nextDownload
  if (hasTunProbe(session)) {
    // В native TUN проверка адаптера проходит через то же ядро. Повторять
    // её через delay или скачивать второй файл через health-in не нужно.
    session.watch?.abort()
    const watch = new AbortController()
    session.watch = watch
    signal = AbortSignal.any([signal, session.controller.signal, watch.signal].filter(Boolean))
    try {
      const transfer = transferDue()
      const tun = await checkTunPath(session, signal, 'watch', transfer)
      if (signal.aborted) return skipped
      if (!tun.ok) {
        if (tun.reason === 'body') session.bodyFailed = true
        return { ok: false, reason: tun.reason }
      }
      if (transfer) {
        session.bodyFailed = false
        session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
      }
      return { ok: true }
    } finally {
      if (session.watch === watch) session.watch = null
    }
  }
  signal = signal ? AbortSignal.any([signal, session.controller.signal]) : session.controller.signal
  const p = await probe('proxy', PROBE_URLS, PROBE_TIMEOUT_MS, signal)
  if (signal.aborted) return skipped
  if (!p.ok) return { ok: false, reason: 'tunnel' }
  if (session.opts.probeBody && transferDue()) {
    try {
      // probeBody уже проверяет два источника. Успешный 204 не снимает ошибку загрузки.
      await session.opts.probeBody(session.probePort, signal, 'watch')
    } catch {
      if (signal.aborted) return skipped
      session.bodyFailed = true
      return { ok: false, reason: 'body' }
    }
    if (signal.aborted) return skipped
    session.bodyFailed = false
    session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
  }
  return { ok: true }
}

/**
 * Задержка до серверов через ядро (clash_api). null — нет подключения или замер отменён.
 * Одинаковые адреса меряются один раз, по несколько замеров (ping-utils).
 * @param {object[]} servers серверы подписки
 * @param {AbortSignal} [signal]
 * @returns {Promise<Object<string, number|{ping: number, vpnTest: string}|null>|null>}
 */
async function serverDelays(servers, signal) {
  const session = st.session
  if (!session || st.status !== 'connected' || !st.proc || !st.clash) return null
  signal = signal ? AbortSignal.any([signal, session.controller.signal]) : session.controller.signal
  if (signal.aborted) return null
  const profiles = new Map(session.servers.map(s => [endpointKey(s), st.tags[s.id]]))
  let pings
  try {
    pings = await measureServers(servers, async (s, signal) => {
      const tag = profiles.get(endpointKey(s))
      const r = tag ? await probe(tag, [PING_URL], PING_TIMEOUT_MS, signal) : { ok: false }
      return r.ok && typeof r.delay === 'number' ? r.delay : null
    }, { signal })
  } catch (err) {
    if (signal.aborted) return null
    throw err
  }
  if (signal.aborted) return null
  // Через локальный порт можно проверить только выбранный профиль.
  // Ради пинга других серверов не переключаем пользовательский трафик.
  const selected = endpointKey(session.server)
  const active = []
  for (const s of servers) {
    if (pings[s.id] == null) continue
    if (endpointKey(s) === selected && session.opts.probeBody) active.push(s)
    else if (s.vpnTest === 'incomplete') pings[s.id] = { ping: pings[s.id], vpnTest: 'incomplete' }
  }
  if (active.length) {
    try {
      await session.opts.probeBody(session.probePort, signal, 'ping-singbox')
    } catch {
      if (signal.aborted) return null
      session.bodyFailed = true // повторить при ближайшей проверке монитора
      for (const s of active) pings[s.id] = { ping: pings[s.id], vpnTest: 'incomplete' }
    }
  }
  return signal.aborted ? null : pings
}

/**
 * Пинг выбранного сервера через ядро (для спарклайна «Пинг за час»).
 * @returns {Promise<number|null>} мс или null, если ядро не подключено или сервер не ответил
 */
async function pingDelay() {
  const session = st.session
  if (!session || st.status !== 'connected' || !st.proc || !st.clash) return null
  const { signal } = session.controller
  const r = await probe('proxy', [PING_URL], PING_TIMEOUT_MS, signal)
  if (signal.aborted || session !== st.session || st.status !== 'connected') return null
  return r.ok && typeof r.delay === 'number' ? r.delay : null
}

/**
 * Поток скорости из clash_api: GET /traffic раз в секунду отдаёт строку
 * {"up":N,"down":N} — байт за последнюю секунду. Обрыв (перезапуск ядра
 * супервизором) — переоткрываем через 2 с, пока не вызван stop.
 * @param {(up: number, down: number) => void} onSample
 * @returns {() => void} stop
 */
function trafficStream(onSample) {
  // Скорость считаем опросом /connections раз в секунду: счётчики
  // downloadTotal/uploadTotal ядра растут монотонно, разница — байт за
  // секунду. Потоковый /traffic на части машин молчал (скорость всегда 0).
  let stopped = false
  let timer = null
  let prev = null // { up, down, t }

  const tick = () => {
    timer = null
    if (stopped) return
    const clash = st.clash
    if (!clash || !st.proc || (st.status !== 'connected' && st.status !== 'reconnecting')) {
      prev = null
      schedule(); return
    }
    const req = http.get({
      host: '127.0.0.1', port: clash.port, path: '/connections', timeout: 2000,
      headers: { Authorization: `Bearer ${clash.secret}` },
    }, res => {
      if (res.statusCode !== 200) { res.resume(); schedule(); return }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', c => { if (body.length < 4 * 1024 * 1024) body += c })
      res.on('end', () => {
        try {
          const j = JSON.parse(body)
          const up = Number(j.uploadTotal) || 0
          const down = Number(j.downloadTotal) || 0
          const t = Date.now()
          if (prev && up >= prev.up && down >= prev.down && t > prev.t) {
            const k = 1000 / (t - prev.t)
            try { onSample(Math.round((up - prev.up) * k), Math.round((down - prev.down) * k)) } catch { /* подписчик */ }
          }
          prev = { up, down, t }
        } catch { /* битый ответ — пропускаем */ }
        schedule()
      })
      res.on('error', schedule)
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => schedule())
  }
  const schedule = () => { if (!stopped && !timer) timer = setTimeout(tick, 1000) }

  schedule()
  return () => {
    stopped = true
    clearTimeout(timer)
    timer = null
  }
}

// Синхронная аварийная очистка — для process.on('exit').
function emergencyCleanupSync() {
  const proc = st.proc
  st.proc = null
  st.desired = false
  st.killSwitchEngaged = false
  st.session?.controller.abort()
  st.session = null
  if (proc && proc.exitCode === null) {
    try { execFileSync('taskkill', ['/F', '/PID', String(proc.pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 }) } catch {}
  }
  removePid()
  try {
    if (st.mode === 'tun' || st.lockIntent === 'tun' || firewall.isActive()) firewall.disableSync()
  } finally {
    if (st.mode === 'proxy' || st.proxyPort) clearOwnedProxy()
  }
}

// Очистка следов прошлого запуска (падение приложения, обновление поверх v2.0.x):
// осиротевший sing-box, правило блокировки, маршруты старого TUN (tun2socks), наш прокси.
async function cleanupStale({ dataDir, killSwitch = false, httpPort = 10809 } = {}) {
  st.workDir = path.join(dataDir || defaultDataDir(), 'sing-box')
  st.httpPort = httpPort
  const pf = pidFile(st.workDir)
  try {
    const pid = parseInt(fs.readFileSync(pf, 'utf-8'), 10)
    if (pid > 0) {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      if (/"sing-box\.exe"/i.test(out)) {
        execFileSync('taskkill', ['/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 })
        console.log(`[VPN] Остановлено ядро от прошлого запуска (PID ${pid})`)
      }
    }
  } catch { /* нет pid-файла */ }
  try { fs.unlinkSync(pf) } catch {}

  try { firewall.disableSync() } catch { console.warn('[VPN] Не удалось снять блокировку от прошлого запуска') }

  // Маршруты старого TUN-режима (tun2socks, шлюз 10.0.0.1) — если остались после v2.0.x.
  for (const net0 of ['0.0.0.0', '128.0.0.0']) {
    try { execFileSync('route', ['delete', net0, 'mask', '128.0.0.0', '10.0.0.1'], { stdio: 'ignore', windowsHide: true, timeout: 3000 }) } catch {}
  }

  // Наш прокси от прошлого запуска снимаем всегда, даже при включённом Kill
  // Switch: ядра сейчас нет, и прокси на 127.0.0.1 (или «блокирующий» :1)
  // просто оставляет человека без интернета — а если он к тому же вышел из
  // аккаунта, то и без способа подключиться. Защита вернётся при подключении.
  void killSwitch
  if (!clearOwnedProxy()) console.warn('[VPN] Не удалось снять прокси от прошлого запуска')
}

module.exports = {
  connect,
  disconnect,
  getStatus,
  getMode,
  currentHttpPort,
  setKillSwitch,
  clearProxy,
  isKillSwitchEngaged,
  emergencyCleanupSync,
  cleanupStale,
  findSingbox,
  checkTunnel,
  recover,
  serverDelays,
  pingDelay,
  trafficStream,
}
