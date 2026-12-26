import { useEffect, useState } from 'react'

// Данные для плиток из main-процесса.

const hidden = () =>
  document.visibilityState === 'hidden' || document.documentElement.hasAttribute('data-paused')

// Статистика сессии (скорость, байты, пинг, итоги дня и недели): опрос раз в
// intervalMs, пока enabled и окно видно. Итоги дня считает main и без окна.
export function useVpnStats(enabled = true, intervalMs = 1000) {
  const [stats, setStats] = useState(null)
  useEffect(() => {
    if (!enabled || !window.api?.vpnStats) return undefined
    let alive = true
    const tick = () => {
      if (hidden()) return
      window.api.vpnStats().then(s => { if (alive && s) setStats(s) }).catch(() => {})
    }
    tick()
    const id = setInterval(tick, intervalMs)
    return () => { alive = false; clearInterval(id) }
  }, [enabled, intervalMs])
  return stats
}

function matchesExposure(result, status, serverId, connectedAt) {
  if (!result || result.status !== status || !Number.isFinite(result.at)) return false
  if (status === 'disconnected') return true
  return status === 'connected' && !!serverId && !!connectedAt &&
    result.serverId === serverId && result.connectedAt === connectedAt && result.at >= connectedAt
}

// «Что видят сайты»: при смене сервера статус может остаться connected.
export function useExposure(vpnStatus, activeServerId, connectedAt) {
  const [check, setCheck] = useState(null)
  const serverId = vpnStatus === 'connected' ? activeServerId : null
  const since = vpnStatus === 'connected' ? connectedAt : null

  useEffect(() => {
    setCheck(null)
    if (vpnStatus !== 'disconnected' && (!serverId || !since)) return undefined
    let alive = true
    const accept = result => {
      if (!alive || !matchesExposure(result, vpnStatus, serverId, since)) return
      // Ответ из кэша может прийти позже свежего события.
      setCheck(prev => prev && prev.at >= result.at ? prev : result)
    }
    const off = window.api?.onCheckResult?.(accept)
    window.api?.vpnLastCheck?.().then(accept).catch(() => {})
    return () => { alive = false; off?.() }
  }, [vpnStatus, serverId, since])

  // Не показываем прежний IP даже на первом кадре до запуска эффекта.
  return matchesExposure(check, vpnStatus, serverId, since) ? check : null
}
