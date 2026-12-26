const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { generateConfig } = require('./xray-config')
const firewall = require('./firewall-guard')
const { setTimeout: delay } = require('timers/promises')
const { waitOnline } = require('./tunnel-health')
const tunManager = require('./tun-manager')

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
    if (!proc.kill()) finish()
  })
}

function clearOwnedProxy(httpPort) {
  if ([`127.0.0.1:${httpPort}`, '127.0.0.1:1'].includes(getProxyServer())) clearProxy()
}

let intent = null
let protectedTun = false
let protectedProxy = false
let prepared = false

function guard(session) {
  if (!killSwitchEnabled || !session) return
  if (session.mode === 'tun') {
    protectedTun = firewall.enableSync([session.endpoint])
  } else {
    protectedProxy = setProxy('127.0.0.1', 1, { bypassRu: false })
  }
  if (!(protectedTun || protectedProxy)) console.error('[VPN] Не удалось включить аварийную блокировку')
}

async function stopSession() {
  const session = active
  active = null
  if (session?.mode === 'tun') await tunManager.stop()
  if (session?.proxySet && !protectedProxy) clearOwnedProxy(session.httpPort)
  await stopChild(session?.proc)
}

async function releaseGuard() {
  if (prepared || protectedTun) await firewall.remove()
  if (protectedProxy) clearOwnedProxy()
  prepared = protectedTun = protectedProxy = killSwitchEngaged = false
}

async function tearDown() {
  await stopSession()
  await releaseGuard()
  status = 'disconnected'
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
  if (status !== 'connected' || !session) return { ok: true, skipped: true }
  try {
    const { opts } = session.job
    await opts.probeLegacy(session.mode, session.httpPort, signal, 'watch')
    if (session.mode === 'tun') {
      await opts.probeLegacy('proxy', session.httpPort, signal, 'watch-core')
    }
    if (opts.probeBody && (suspect || Date.now() >= session.nextDownload)) {
      session.nextDownload = Date.now() + 300000
      try {
        await opts.probeBody(session.httpPort, signal)
      } catch {
        // A single download service outage must not disconnect a working tunnel.
        if (signal.aborted) return { ok: true, skipped: true }
        console.warn('[VPN] Контрольная загрузка не завершена, перепроверяем HTTPS')
        await opts.probeLegacy('proxy', session.httpPort, signal, 'watch-recheck')
      }
    }
    return { ok: true }
  } catch {
    return { ok: signal.aborted || session !== active }
  }
}

function recover(reason) {
  if (!intent || status !== 'connected' || !active) return
  const job = intent
  const { opts, controller } = job
  const { signal } = controller
  const started = Date.now()
  status = 'reconnecting'
  guard(active)
  console.warn('[VPN] Восстановление:', reason)
  opts.onReconnecting?.()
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
        await startSession(job, server)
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
  if (intent !== job) return
  intent = null
  status = 'disconnected'
  killSwitchEngaged = !!(protectedTun || protectedProxy)
  if (killSwitchEngaged) job.opts.onKillSwitch?.()
  else job.opts.onUnexpectedDisconnect?.()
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
    if (active && !active.starting) guard(active)
    job.protect = protectedTun || protectedProxy
    status = 'connecting'
    await stopSession()
    try {
      await startSession(job, server)
      return { success: true }
    } catch (error) {
      if (job !== intent) return { success: false, error: 'Подключение отменено' }
      if (previous && previous.server.id !== server.id) {
        job.server = previous.server
        job.opts = previous.opts
        try {
          await startSession(job, job.server)
          return { success: false, keptPrevious: true, error: error.message }
        } catch { /* keep protection on failure */ }
      }
      if (job === intent) {
        intent = null
        status = 'disconnected'
        killSwitchEngaged = !!(protectedTun || protectedProxy)
        if (killSwitchEngaged) opts.onKillSwitch?.()
      }
      return { success: false, error: error.message }
    }
  })
}

async function startSession(job, server) {
  const { opts } = job
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, job.controller.signal])
  try {
    signal.throwIfAborted()
    const xrayPath = findXray()
    const geoDir = findGeoDir()
    const socksPort = opts.socksPort || 10808
    const httpPort = opts.httpPort || 10809
    const mode = opts.tunMode ? 'tun' : 'proxy'
    const dataDir = opts.dataDir || path.join(os.homedir(), 'AppData', 'Local', 'LiptonVPN')
    const configPath = path.join(dataDir, 'xray', 'config.json')
    const endpoint = mode === 'tun' || protectedTun ? await tunManager.resolveEndpoint(server.address) : null
    signal.throwIfAborted()
    if (protectedTun) {
      if (!await firewall.enable([endpoint])) throw new Error('Не удалось обновить блокировку VPN')
    } else if (mode === 'tun' && killSwitchEnabled && process.platform === 'win32') {
      prepared = await firewall.prepare([endpoint])
      if (!prepared) throw new Error('Не удалось подготовить блокировку VPN')
    }
    signal.throwIfAborted()
    const config = generateConfig(server, {
      socksPort,
      httpPort,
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
    console.log(`[VPN] Подключение к ${server.remark || server.address} через Xray (${mode})`)

    const proc = spawn(xrayPath, ['-config', configPath], {
      env: { ...process.env, XRAY_LOCATION_ASSET: geoDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const session = { proc, mode, httpPort, controller, job, endpoint, starting: true, nextDownload: 0 }
    active = session
    for (const stream of [proc.stdout, proc.stderr]) {
      stream.resume() // Не сохраняем историю запросов и адреса сайтов
    }
    proc.once('error', error => console.error('[VPN] Ошибка запуска Xray:', error.message))
    await waitForXray(proc, signal)
    proc.once('exit', () => unexpectedExit(session, 'xray-exit'))

    if (typeof opts.probeLegacy !== 'function') throw new Error('Проверка VPN недоступна')
    await opts.probeLegacy('proxy', httpPort, signal)
    signal.throwIfAborted()
    if (mode === 'tun') {
      await tunManager.start(endpoint, socksPort, {
        dataDir, signal, bypassRu: opts.bypassRu, bypassDomains: opts.bypassDomains, directDomains: opts.directDomains,
        onExit: () => unexpectedExit(session, 'tun-exit'),
      })
      // strict_route is in place. The transition guard would block our TUN probe.
      if (protectedTun) {
        await firewall.disable()
        protectedTun = false
      }
      signal.throwIfAborted()
      await opts.probeLegacy('tun', httpPort, signal)
    } else {
      session.proxySet = setProxy('127.0.0.1', httpPort, { bypassRu: opts.bypassRu !== false })
      if (!session.proxySet) throw new Error('Не удалось установить системный прокси Windows')
    }
    signal.throwIfAborted()
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error('Xray остановился во время подключения')
    if (protectedProxy) {
      if (mode === 'tun') clearOwnedProxy()
      protectedProxy = false
    }
    if (protectedTun) await releaseGuard()
    signal.throwIfAborted()
    job.protect = true
    session.starting = false
    killSwitchEngaged = false
    status = 'connected'
    console.log(`[VPN] Подключено (${mode})`)
  } catch (error) {
    if (active && job.protect && !protectedTun && !protectedProxy) guard(active)
    await stopSession()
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
  if (prepared || protectedTun) firewall.disableSync()
  if (active?.proxySet || protectedProxy) clearOwnedProxy(active?.httpPort)
  active?.proc.kill()
}

module.exports = {
  currentServer: () => active?.job.server,
  connect, disconnect, checkTunnel, recover, findXray, findGeoDir, waitForXray, stopChild, getStatus: () => status, getMode: () => active?.mode,
  isKillSwitchEngaged: () => killSwitchEngaged,
  clearProxy: () => enqueue(releaseGuard),
  setKillSwitch(enabled) {
    killSwitchEnabled = enabled
    if (!enabled && (prepared || protectedTun || protectedProxy)) return releaseGuard()
  },
  emergencyCleanupSync,
}
