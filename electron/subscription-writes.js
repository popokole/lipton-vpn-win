const { endpointKey } = require('./ping-utils')

// Network responses may arrive after removal, logout or a newer refresh.
// Re-read at commit time, never replace unrelated subscriptions from a snapshot.
function createSubscriptionWrites(manager, settings, notify) {
  const running = new Map()
  let session = 0
  const get = () => settings.get('subscriptions') || []
  const stale = () => ({ success: false, error: 'Список подписок изменился. Обновите его ещё раз.' })
  function commit(result, subscriptions) {
    settings.set('subscriptions', subscriptions)
    notify(subscriptions)
    return { ...result, subscriptions }
  }
  async function add(url) {
    const owner = session
    const result = await manager.add(url)
    if (!result.success) return result
    const latest = get()
    const entry = result.subscription
    if (owner !== session || latest.some(s => !s.isTrial ||
        manager.normalizeUrl(s.url) === entry.url)) return stale()
    return commit(result, [...latest, entry])
  }
  async function refresh(id) {
    const list = get()
    const sub = list.find(s => s.id === id)
    if (!sub) return { success: false, error: 'Подписка не найдена' }
    const token = Symbol()
    running.set(id, token)
    try {
      const result = await manager.refresh(sub, list)
      if (!result.success) return result
      const latest = get()
      const current = latest.find(s => s.id === id)
      if (running.get(id) !== token || !current || current.url !== sub.url ||
          current.addedAt !== sub.addedAt || current.lastUpdated !== sub.lastUpdated) return stale()
      const incoming = result.subscriptions.find(s => s.id === id)
      if (!incoming) return stale()
      const byId = new Map(current.servers.map(server => [server.id, server]))
      const servers = incoming.servers.map(server => {
        const measured = byId.get(server.id)
        if (!measured || endpointKey(measured) !== endpointKey(server)) return server
        const fresh = { ...server }
        for (const key of ['ping', 'vpnTest']) {
          if (Object.hasOwn(measured, key)) fresh[key] = measured[key]
          else delete fresh[key]
        }
        return fresh
      })
      const updated = {
        ...current, url: incoming.url, servers, userInfo: incoming.userInfo,
        lastUpdated: Math.max(incoming.lastUpdated || Date.now(), (current.lastUpdated || 0) + 1),
      }
      return commit(result, latest.map(s => s.id === id ? updated : s))
    } finally {
      if (running.get(id) === token) running.delete(id)
    }
  }
  function invalidate() {
    session++
    running.clear()
  }
  return { add, refresh, invalidate }
}

module.exports = { createSubscriptionWrites }
