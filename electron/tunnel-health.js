const { setTimeout: delay } = require('timers/promises')

// One scheduler for both cores. A wake or network event supersedes an old sample.
// Never send a direct probe to decide whether to restart a protected session.
function createHealthMonitor({ getCore, online, interval = 45000, retry = 3000 }) {
  let timer, controller, failures = 0, lastSample = 0
  function stop() {
    clearTimeout(timer)
    controller?.abort()
    controller = null
    failures = 0
    lastSample = 0
  }
  function schedule(ms = interval) {
    clearTimeout(timer)
    timer = setTimeout(sample, ms)
    timer.unref?.()
  }
  function changed() {
    stop()
    schedule(retry)
  }
  async function sample() {
    const core = getCore()
    if (!core || controller || core.getStatus() !== 'connected') return
    const run = controller = new AbortController()
    lastSample = Date.now()
    try {
      if (!online()) {
        failures = 0
        return
      }
      const result = await core.checkTunnel(run.signal, failures > 0)
      if (controller !== run || core !== getCore() || core.getStatus() !== 'connected') return
      if (result?.ok || result?.reason === 'network') {
        failures = 0
      } else if (core.recover && online()) {
        console.warn('[VPN] Нет ответа через туннель, проверка', ++failures)
        if (failures >= 3) core.recover('traffic')
      }
    } catch {
      if (!run.signal.aborted) console.warn('[VPN] Проверка туннеля не завершена')
    } finally {
      if (controller === run) {
        controller = null
        if (core === getCore() && core.getStatus() === 'connected') schedule(failures ? retry : interval)
      }
    }
  }
  return {
    stop, changed, schedule, sample,
    hint() {
      if (!controller && !failures && Date.now() - lastSample > 10000) schedule(0)
    },
  }
}

function retryable(error) {
  return /сервер не отвечает|не ответило вовремя|завершилось при запуске|enotfound|network|eai_again|через vpn-адаптер не проходит|определить ipv4-адрес|xray (завершился|остановился|не запустился)|остановились во время подключения/i.test(String(error))
}

function backupFor(subscriptions, current, backupId) {
  const sub = subscriptions.find(s => s.servers?.some(v => v.id === current.id))
  const backup = sub?.servers.find(v => v.id === backupId)
  if (!backup || backup.id === current.id ||
      backup.address.toLowerCase() === current.address.toLowerCase()) return null
  return backup
}

// Offline time does not consume any restart attempts. Disconnect cancels the wait.
async function waitOnline(online, signal) {
  while (online && !online()) await delay(3000, undefined, { signal })
  signal.throwIfAborted()
}
module.exports = { createHealthMonitor, retryable, backupFor, waitOnline }
