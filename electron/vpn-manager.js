const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const net = require('net')
const os = require('os')
const { generateConfig } = require('./xray-config')
const firewall = require('./firewall-guard')
const { setTimeout: delay } = require('timers/promises')
const { waitOnline } = require('./tunnel-health')
const tunManager = require('./tun-manager')
const { detectVpnConflict, vpnConflictMessage } = require('./vpn-conflict')

const DOWNLOAD_INTERVAL = 300000

let active = null
let operations = Promise.resolve()
let status = 'disconnected'
let killSwitchEnabled = false
let killSwitchEngaged = false

// ─── xray binary / geo-data paths ────────────────────────────────────────────

function findXray() {
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'resources', 'xray', 'xray.exe'),
    path.join(__dirname, '..', 'resources', 'xray', 'xray.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'LiptonVPN', 'xray', 'xray.exe'),
  ].filter(Boolean)
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  throw new Error('xray.exe не найден. Поместите xray.exe в папку resources/xray/ проекта.')
}

function findGeoDir() {
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'resources', 'xray'),
    path.join(__dirname, '..', 'resources', 'xray'),
    path.join(os.homedir(), 'AppData', 'Local', 'LiptonVPN', 'xray'),
  ].filter(Boolean)
  for (const p of candidates) {
    if (fs.existsSync(path.join(p, 'geoip.dat'))) return p
  }
  return path.dirname(findXray())
}

const { setProxy, clearProxy, getProxyServer } = require('./system-proxy')

async function selectProbePort(httpPort, socksPort, signal) {
  for (let i = 0; i < 3; i++) {
    signal.throwIfAborted()
    const port = await new Promise(resolve => {
      const listener = net.createServer(socket => socket.destroy())
      listener.once('error', () => resolve(0))
      listener.listen(0, '127.0.0.1', () => {
        const { port } = listener.address()
        listener.close(error => resolve(error ? 0 : port))
      })
    })
    if (port && port !== Number(httpPort) && port !== Number(socksPort)) return port
  }
  throw new Error('Не удалось выбрать локальный порт для проверки VPN')
}

function enqueue(run) {
  const operation = operations.then(run)
  operations = operation.catch(() => {})
  return operation
}

function stopChild(proc) {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      proc.removeListener('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, 2000)
    proc.once('exit', finish)
    try {
      if (!proc.kill()) finish()
    } catch {
      // A process can disappear between checking its exit code and kill().
      finish()
    }
  })
}

function clearOwnedProxy(httpPort) {
  if ([`127.0.0.1:${httpPort}`, '127.0.0.1:1'].includes(getProxyServer())) return clearProxy()
}

let intent = null
let protectedTun = false
// A failed Windows command may have changed only part of the rule. Track
// cleanup and the required lock independently from confirmed protection.
let tunTouched = false
let tunLockRequired = false
let protectedProxy = false
let prepared = false
let guardOwner = null
let guardChanges = Promise.resolve()

// Восстановление может ждать сети. Команды для правил должны выполняться
// по порядку, но независимо от очереди подключения.
function enqueueGuard(run) {
  const operation = guardChanges.then(run)
  guardChanges = operation.catch(() => {})
  return operation
}

function guardFailure(job) {
  killSwitchEngaged = false
  if (!job || job.guardFailed) return
  job.guardFailed = true
  console.error('[VPN] Ошибка аварийной блокировки')
  job.opts.onGuardFailure?.()
}

function guard({ mode, endpoint }, job) {
  // При ожидании сети активной сессии уже нет, но Kill Switch могут включить снова.
  job.guardTarget = { mode, endpoint }
  if (!killSwitchEnabled) return
  guardOwner = job
  if (mode === 'tun') tunTouched = tunLockRequired = true
  let ok = false
  try {
    ok = mode === 'tun' ? firewall.enableSync([endpoint]) : setProxy('127.0.0.1', 1, { bypassRu: false })
  } catch { /* ошибку и отказ обрабатываем одинаково */ }
  if (mode === 'tun') protectedTun = ok
  else protectedProxy = ok
  if (ok) job.guardFailed = false
  else guardFailure(job)
}

async function changeFirewall(job, action) {
  guardOwner = job
  tunTouched = true
  try {
    if (await action()) return true
  } catch { /* состояние правила не подтверждено */ }
  prepared ||= protectedTun
  protectedTun = false
  guardFailure(job)
  return false
}

async function prepareGuard(job, endpoint) {
  prepared = await changeFirewall(job, () => firewall.prepare([endpoint]))
  // Пока создавалось выключенное правило, ядро могло упасть и включить блокировку.
  if (prepared && protectedTun && killSwitchEnabled && job === intent) {
    return changeFirewall(job, () => firewall.enable([endpoint]))
  }
  return prepared
}

function setKillSwitch(enabled) {
  killSwitchEnabled = !!enabled
  if (!enabled) killSwitchEngaged = false
  const job = intent || guardOwner
  if (!job) return
  return enqueueGuard(async () => {
    if (killSwitchEnabled !== !!enabled) return
    const retry = job.guardFailed
    job.guardFailed = false
    if (!enabled) return releaseGuard()
    if (job !== intent) return
    if (job.guardTarget && (retry || (!protectedTun && !protectedProxy))) {
      guard(job.guardTarget, job)
    } else if (active?.mode === 'tun' && (retry || !prepared) && !protectedTun && process.platform === 'win32') {
      await prepareGuard(job, active.endpoint)
    }
  })
}

function notifyDisconnect(job, unexpected) {
  killSwitchEngaged = !!(killSwitchEnabled && !job.guardFailed && (protectedTun || protectedProxy))
  if (!tunTouched && !prepared && !protectedTun && !protectedProxy) guardOwner = null
  if (killSwitchEngaged) job.opts.onKillSwitch?.()
  else if (killSwitchEnabled && (unexpected || job.guardTarget)) guardFailure(job)
  else if (unexpected && !job.guardFailed) job.opts.onUnexpectedDisconnect?.()
}

function releaseProxyGuard(job) {
  try {
    if (clearOwnedProxy() !== false && getProxyServer() !== '127.0.0.1:1') {
      protectedProxy = false
      return true
    }
  } catch { /* ошибка доступа к системному прокси */ }
  guardFailure(job)
  return false
}

async function stopSession() {
  const session = active
  active = null
  if (!session) return
  session.controller.abort()
  try {
    if (session.mode === 'tun') await tunManager.stop()
    if (session.proxySet && !protectedProxy) clearOwnedProxy(session.httpPort)
  } finally {
    await stopChild(session.proc)
  }
}

async function releaseGuard() {
  killSwitchEngaged = false
  if (tunTouched || prepared || protectedTun) {
    if (!await changeFirewall(guardOwner, () => firewall.remove())) return false
    tunTouched = tunLockRequired = prepared = protectedTun = false
  }
  if (protectedProxy && !releaseProxyGuard(guardOwner)) return false
  guardOwner = null
  return true
}

async function tearDown() {
  try {
    await stopSession()
  } finally {
    await enqueueGuard(releaseGuard)
    status = 'disconnected'
  }
}

function waitForXray(proc, signal) {
  return new Promise((resolve, reject) => {
    let tail = ''
    const onData = chunk => {
      tail = (tail + chunk.toString()).slice(-2048)
      if (/\bXray [^\r\n]*\bstarted\b/i.test(tail)) finish()
    }
    const onError = error => finish(new Error('Не удалось запустить Xray: ' + error.message))
    const onExit = code => finish(new Error('Xray завершился до подключения, код: ' + code))
    const onAbort = () => finish(signal.reason)
    const timer = setTimeout(() => finish(new Error('Xray не запустился за 8 секунд')), 8000)

    function finish(error) {
      clearTimeout(timer)
      proc.stdout.removeListener('data', onData)
      proc.stderr.removeListener('data', onData)
      proc.removeListener('error', onError)
      proc.removeListener('exit', onExit)
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }

    if (signal.aborted) return onAbort()
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
    proc.once('error', onError)
    proc.once('exit', onExit)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function unexpectedExit(session, reason) {
  if (active !== session || session.job !== intent) return
  if (session.starting) {
    session.controller.abort(new Error('Ядро или виртуальный адаптер VPN остановились во время подключения'))
  } else {
    recover(reason)
  }
}

async function checkTunnel(signal, suspect) {
  const session = active
  if (status !== 'connected' || !session || session.job !== intent) return { ok: true, skipped: true }
  signal = signal ? AbortSignal.any([signal, session.signal]) : session.signal
  let checkingBody = false
  try {
    const { opts } = session.job
    signal.throwIfAborted()
    const verifyTun = session.mode === 'tun' && typeof opts.probeTun === 'function'
    const transfer = suspect || session.bodyFailed || Date.now() >= session.nextDownload
    if (verifyTun) {
      await opts.probeTun({ signal, slot: 'watch', transfer })
    } else {
      await opts.probeLegacy(session.mode, session.probePort, signal, 'watch')
    }
    signal.throwIfAborted()
    if (session.mode === 'tun') {
      try {
        await opts.probeLegacy('proxy', session.probePort, signal, 'watch-core')
      } catch (error) {
        signal.throwIfAborted()
        // Недоступность обоих сайтов с ответом 204 не означает отказ Xray.
        if (!verifyTun || !opts.probeBody) throw error
        checkingBody = true
        await opts.probeBody(session.probePort, signal, 'watch-core')
      }
      signal.throwIfAborted()
    }
    if (transfer && (verifyTun || opts.probeBody)) {
      // TUN уже проверил загрузку через всю цепочку, включая Xray.
      if (!verifyTun) {
        checkingBody = true
        await opts.probeBody(session.probePort, signal)
        signal.throwIfAborted()
      }
      session.bodyFailed = false
      session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
    }
    return { ok: true }
  } catch (error) {
    if (signal.aborted || session !== active || status !== 'connected') return { ok: true, skipped: true }
    if (!checkingBody && error?.code !== 'TUN_TRANSFER') return { ok: false }
    session.bodyFailed = true
    return { ok: false, reason: 'body' }
  }
}

function recover(reason) {
  if (!intent || status !== 'connected' || active?.job !== intent) return
  const job = intent
  // Монитор может передать общую причину после трёх неудачных проверок.
  if (reason === 'traffic' && active.bodyFailed) reason = 'body'
  const { opts, controller } = job
  const { signal } = controller
  const started = Date.now()
  status = 'reconnecting'
  guard(active, job)
  if (job !== intent) return
  console.warn('[VPN] Восстановление:', reason)
  if (!job.guardFailed) opts.onReconnecting?.()
  enqueue(async () => {
    if (job !== intent) return
    await stopSession()
    const schedule = opts.retryDelays || [1000, 3000, 5000, 10000, 20000]
    for (let i = 0; i < schedule.length; i++) {
      await delay(schedule[i], undefined, { signal })
      await waitOnline(opts.online, signal)
      // Bound repeated crashes even if each restart briefly succeeds.
      job.restarts = job.restarts.filter(t => Date.now() - t < 60000)
      if (job.restarts.length >= 5) break
      job.restarts.push(Date.now())
      const backup = i >= 2 && i % 2 === 0 && opts.backup?.(job.server)
      const server = backup || job.server
      try {
        await startSession(job, server, reason === 'body')
      } catch (error) {
        if (signal.aborted) return
        console.warn('[VPN] Попытка восстановления не удалась', i + 1)
        continue
      }
      if (job !== intent) return
      job.server = server
      console.log('[VPN] Связь восстановлена за', Date.now() - started, 'мс; попытка', i + 1)
      opts.onReconnected?.(server.id)
      return
    }
    await giveUp(job)
  }).catch(async error => {
    if (job !== intent) return
    console.error('[VPN] Ошибка восстановления', error.code || error.name)
    await giveUp(job)
  })
}

async function giveUp(job) {
  if (intent !== job) return
  await stopSession()
  await guardChanges
  if (intent !== job) return
  intent = null
  status = 'disconnected'
  notifyDisconnect(job, true)
  if (job.guardFailed) job.opts.onRecoveryFailed?.()
}

function newJob(server, opts) {
  intent?.controller.abort(new Error('Подключение отменено'))
  return intent = { server, opts, controller: new AbortController(), restarts: [] }
}

function connect(server, opts = {}) {
  const previous = active && status === 'connected' ? active.job : null
  const job = newJob(server, opts)
  return enqueue(async () => {
    if (intent !== job) return { success: false, error: 'Подключение отменено' }
    if (active && !active.starting) guard(active, job)
    job.protect = !!(job.guardTarget || protectedTun || tunLockRequired || protectedProxy)
    status = 'connecting'
    await stopSession()
    try {
      await startSession(job, server)
      return { success: true }
    } catch (error) {
      if (job !== intent) return { success: false, error: 'Подключение отменено' }
      const failure = { success: false, error: error.message }
      if (/^TUN_(ROUTE|DNS|HTTPS|TRANSFER|CONFLICT)$/.test(error.code)) failure.errorCode = error.code
      if (previous && previous.server.id !== server.id) {
        job.server = previous.server
        job.opts = previous.opts
        try {
          await startSession(job, job.server)
          return { ...failure, keptPrevious: true }
        } catch { /* keep protection on failure */ }
      }
      if (job === intent) {
        intent = null
        status = 'disconnected'
        notifyDisconnect(job, false)
      }
      return failure
    }
  })
}

async function startSession(job, server, requireBody = false) {
  const { opts } = job
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, job.controller.signal])
  const before = opts.tunMode && !signal.aborted ? detectVpnConflict() : null
  try {
    signal.throwIfAborted()
    const xrayPath = findXray()
    const geoDir = findGeoDir()
    const socksPort = opts.socksPort || 10808
    const httpPort = opts.httpPort || 10809
    const mode = opts.tunMode ? 'tun' : 'proxy'
    const dataDir = opts.dataDir || path.join(os.homedir(), 'AppData', 'Local', 'LiptonVPN')
    const configPath = path.join(dataDir, 'xray', 'config.json')
    const endpoint = mode === 'tun' || protectedTun || tunLockRequired ? await tunManager.resolveEndpoint(server.address) : null
    signal.throwIfAborted()
    if (mode === 'tun' || protectedTun || tunLockRequired) {
      await enqueueGuard(async () => {
        signal.throwIfAborted()
        if (protectedTun || tunLockRequired) {
          if (!await changeFirewall(job, () => firewall.enable([endpoint]))) throw new Error('Не удалось обновить блокировку VPN')
          protectedTun = true
          job.guardFailed = false
        } else if (mode === 'tun' && killSwitchEnabled && process.platform === 'win32') {
          if (!await prepareGuard(job, endpoint)) throw new Error('Не удалось подготовить блокировку VPN')
        }
      })
    }
    signal.throwIfAborted()
    // В TUN обход выполняет sing-box. В прокси CONNECT передаёт домен, а при IPIfNonMatch
    // последнее правило tcp,udp срабатывает до разрешения IP. В category-ru этих имён нет.
    const probePort = mode === 'proxy' && opts.bypassDomains?.length
      ? await selectProbePort(httpPort, socksPort, signal) : httpPort
    signal.throwIfAborted()
    const config = generateConfig(server, {
      socksPort,
      httpPort,
      probePort,
      tunFrontend: mode === 'tun',
      bypassRu: opts.bypassRu !== false,
      bypassDomains: opts.bypassDomains || [],
      adBlock: opts.adBlock === true,
    })
    if (endpoint) {
      const outbound = config.outbounds[0]
      const destination = (outbound.settings.vnext || outbound.settings.servers)[0]
      destination.address = endpoint
      if (outbound.streamSettings.tlsSettings) outbound.streamSettings.tlsSettings.serverName ||= server.address
      const xhttp = outbound.streamSettings.xhttpSettings || outbound.streamSettings.splithttpSettings
      if (xhttp) xhttp.host ||= server.address
    }
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8')
    console.log(`[VPN] Подключение через Xray (${mode})`)

    const proc = spawn(xrayPath, ['-config', configPath], {
      env: { ...process.env, XRAY_LOCATION_ASSET: geoDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const session = { proc, mode, httpPort, probePort, controller, signal, job, endpoint, starting: true, nextDownload: 0 }
    active = session
    for (const stream of [proc.stdout, proc.stderr]) {
      stream.resume() // Не сохраняем историю запросов и адреса сайтов
    }
    proc.once('error', error => console.error('[VPN] Ошибка запуска Xray:', error.message))
    await waitForXray(proc, signal)
    proc.once('exit', () => unexpectedExit(session, 'xray-exit'))

    const verifyTun = mode === 'tun' && typeof opts.probeTun === 'function'
    if (typeof opts.probeLegacy !== 'function') throw new Error('Проверка VPN недоступна')
    // В TUN перед изменением маршрутов проверяем Xray реальной загрузкой.
    // Успех двух отдельных сайтов с кодом 204 для неё не требуется.
    if (!verifyTun || !(requireBody || opts.verifyTransferOnConnect)) {
      await opts.probeLegacy('proxy', probePort, signal)
      signal.throwIfAborted()
    }
    if (requireBody || opts.verifyTransferOnConnect) {
      if (typeof opts.probeBody !== 'function') throw new Error('Проверка передачи данных недоступна')
      try {
        await opts.probeBody(probePort, signal, requireBody ? 'recovery' : 'connect')
      } catch {
        signal.throwIfAborted()
        const failure = new Error('Сервер не отвечает при загрузке данных')
        if (mode === 'tun') failure.code = 'TUN_CORE'
        throw failure
      }
      signal.throwIfAborted()
      session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
    }
    if (mode === 'tun') {
      await tunManager.start(endpoint, socksPort, {
        dataDir, signal, bypassRu: opts.bypassRu, bypassDomains: opts.bypassDomains, directDomains: opts.directDomains,
        onExit: () => unexpectedExit(session, 'tun-exit'),
      })
      // Пока адаптер не получил адрес, оставляем временную защиту на месте.
      signal.throwIfAborted()
      const deadline = protectedTun && verifyTun ? await opts.waitForTunAdapter?.(signal) : undefined
      signal.throwIfAborted()
      job.guardTarget = null
      if (protectedTun) {
        await enqueueGuard(async () => {
          if (!protectedTun) return
          if (!await changeFirewall(job, () => firewall.disable())) throw new Error('Не удалось снять блокировку VPN')
          protectedTun = tunLockRequired = false
        })
      }
      signal.throwIfAborted()
      if (verifyTun) {
        const slot = requireBody || status === 'reconnecting' ? 'recovery' : 'connect'
        await opts.probeTun({ signal, slot, transfer: true, deadline })
        session.nextDownload = Date.now() + DOWNLOAD_INTERVAL
      } else {
        await opts.probeLegacy('tun', httpPort, signal)
      }
    } else {
      protectedProxy = false
      session.proxySet = setProxy('127.0.0.1', httpPort, { bypassRu: opts.bypassRu !== false })
      if (!session.proxySet) throw new Error('Не удалось установить системный прокси Windows')
    }
    signal.throwIfAborted()
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error('Xray остановился во время подключения')
    if (protectedProxy && !releaseProxyGuard(job)) throw new Error('Не удалось снять блокировку прокси')
    if (protectedTun && !await enqueueGuard(releaseGuard)) throw new Error('Не удалось снять блокировку VPN')
    signal.throwIfAborted()
    job.protect = true
    job.guardTarget = null
    job.guardFailed = false
    session.starting = false
    killSwitchEngaged = false
    status = 'connected'
    console.log(`[VPN] Подключено (${mode})`)
  } catch (error) {
    if (intent && active && job.protect && !protectedTun && !protectedProxy) guard(active, intent)
    const message = opts.tunMode && !signal.aborted && vpnConflictMessage(error?.code, before, undefined, error?.reason)
    await stopSession()
    if (message) {
      const code = error.code === 'TUN_CORE' ? 'TUN_CONFLICT' : error.code
      throw Object.assign(new Error(message), { code })
    }
    throw error
  }
}

function disconnect() {
  intent?.controller.abort(new Error('Подключение отменено'))
  intent = null
  return enqueue(tearDown)
}

function emergencyCleanupSync() {
  if (active?.mode === 'tun') tunManager.emergencyCleanupSync()
  if (tunTouched || prepared || protectedTun) firewall.disableSync()
  if (active?.proxySet || protectedProxy) clearOwnedProxy(active?.httpPort)
  active?.proc.kill()
}

module.exports = {
  currentServer: () => active?.job.server,
  currentHttpPort: () => status === 'connected' && active?.job === intent ? active.httpPort : undefined,
  currentProbePort: () => status === 'connected' && active?.job === intent ? active.probePort : undefined,
  connect, disconnect, checkTunnel, recover, findXray, findGeoDir, waitForXray, stopChild, getStatus: () => status, getMode: () => active?.mode,
  isKillSwitchEngaged: () => killSwitchEngaged,
  clearProxy: () => enqueue(() => enqueueGuard(releaseGuard)),
  setKillSwitch,
  emergencyCleanupSync,
}
