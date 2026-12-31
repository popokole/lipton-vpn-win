const { setTimeout: delay } = require('timers/promises')
const ROUTE_COOLDOWN = 15000

// One scheduler for both cores. A wake or network event supersedes an old sample.
// Never send a direct probe to decide whether to restart a protected session.
function createHealthMonitor({ getCore, online, onQuality, watchRoutes, interval = 45000, retry = 3000 }) {
  let timer, controller, failures = 0, lastSample = 0
  let issue = null, verifyPath = false
  let watcher, paused = false, routePending = false, lastVerified = -Infinity
  function report(next) {
    if (issue === next) return
    issue = next
    onQuality?.(next)
  }
  function cancelSample() {
    clearTimeout(timer)
    controller?.abort()
    controller = null
    failures = 0
    lastSample = 0
    routePending = false
  }
  function pause() {
    paused = true
    cancelSample()
    const old = watcher
    watcher = null
    old?.stop?.()
    lastVerified = -Infinity
  }
  function stop() {
    pause()
    verifyPath = false
    issue = null
  }
  function arm(ms) {
    clearTimeout(timer)
    timer = setTimeout(sample, ms)
    timer.unref?.()
  }
  function schedule(ms = interval) {
    paused = false
    const core = getCore()
    if (watchRoutes && !watcher && core?.getStatus() === 'connected' && core.getMode?.() === 'tun') {
      const owner = watcher = {}
      try {
        owner.stop = watchRoutes(() => {
          if (watcher === owner && getCore() === core && core.getMode() === 'tun') routeChanged()
        })
      } catch { /* Adapter changes and periodic checks remain available. */ }
    }
    if (!routePending) arm(ms)
  }
  function changed() {
    cancelSample()
    verifyPath = true
    schedule(retry)
  }
  function routeChanged() {
    if (paused || routePending || getCore()?.getStatus() !== 'connected') return
    cancelSample()
    verifyPath = true
    // Coalesce route and address signals without indefinitely deferring the
    // first probe. Limit repeated downloads after a successfully verified handoff.
    routePending = true
    const elapsed = Math.max(0, Date.now() - lastVerified)
    arm(Math.max(retry, ROUTE_COOLDOWN - elapsed))
  }
  async function sample() {
    routePending = false
    const core = getCore()
    if (!core || controller || core.getStatus() !== 'connected') return
    const run = controller = new AbortController()
    lastSample = Date.now()
    try {
      if (!online()) {
        failures = 0
        report('offline')
        return
      }
      let result
      try {
        result = await core.checkTunnel(run.signal, failures > 0 || !!issue || verifyPath)
      } catch {
        if (run.signal.aborted) return
        result = { ok: false, reason: 'tunnel' }
      }
      if (controller !== run || core !== getCore() || core.getStatus() !== 'connected') return
      if (result?.skipped) return
      if (result?.reason === 'network' || !online()) {
        failures = 0
        report('offline')
      } else if (result?.ok) {
        if (verifyPath) lastVerified = Date.now()
        verifyPath = false
        failures = 0
        report(null)
      } else {
        report(result?.reason === 'body' ? 'transfer' : 'checking')
        console.warn('[VPN] Нет ответа через туннель, проверка', ++failures)
        if (failures >= 3) core.recover?.('traffic')
      }
    } catch {
      if (!run.signal.aborted) console.warn('[VPN] Проверка туннеля не завершена')
    } finally {
      if (controller === run) {
        controller = null
        if (core === getCore() && core.getStatus() === 'connected') arm(failures || issue || verifyPath ? retry : interval)
      }
    }
  }
  return {
    stop, pause, changed, routeChanged, schedule, sample,
    issue: () => issue,
    hint() {
      if (!paused && !controller && !verifyPath && !failures && Date.now() - lastSample > 10000) arm(0)
    },
  }
}

function retryable(error, code) {
  if (['TUN_ROUTE', 'TUN_DNS', 'TUN_HTTPS', 'TUN_TRANSFER'].includes(code)) return true
  return /сервер не отвечает|не ответило вовремя|завершилось при запуске|enotfound|network|eai_again|через vpn-адаптер не проходит|определить ipv4-адрес|xray (завершился|остановился|не запустился)|остановились во время подключения/i.test(String(error))
}

function backupFor(subscriptions, current, backupId) {
  if (backupId == null || !Array.isArray(subscriptions) || !current?.address) return null
  const sub = subscriptions.find(s => s.servers?.some(v => v.id === current.id))
  const backup = sub?.servers.find(v => v.id === backupId)
  const host = s => String(s?.address || '').trim().toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1')
  if (!backup || backup.id === current.id || !host(backup) || host(backup) === host(current) ||
      backup.vpnTest === 'unavailable' || backup.vpnTest === 'incomplete') return null
  return backup
}

// Offline time does not consume any restart attempts. Disconnect cancels the wait.
async function waitOnline(online, signal) {
  while (online && !online()) await delay(3000, undefined, { signal })
  signal.throwIfAborted()
}
module.exports = { createHealthMonitor, retryable, backupFor, waitOnline }
