// Замер пинга серверов без случайного разброса.
//
// Раньше каждый сервер мерился одним запросом, и все сразу: первые запросы
// тратили время на рукопожатие, параллельные мешали друг другу, и один и тот же
// сервер под разными названиями показывал то 124, то 438 мс. Теперь:
//   - серверы с одинаковым адресом, портом и маскировкой меряются один раз;
//   - на адрес несколько замеров подряд, берётся лучший;
//   - одновременно проверяется не больше нескольких адресов.

const SAMPLES = 3
const CONCURRENCY = 3

// Only display fields may differ. Never log the connection identity.
function endpointKey(server) {
  const { id, remark, ping, vpnTest, ...profile } = server
  return JSON.stringify(profile)
}

/**
 * @param {object[]} servers серверы подписки
 * @param {(server: object, signal?: AbortSignal) => Promise<number|null>} measureOnce один замер, мс или null
 * @param {{samples?: number, concurrency?: number, signal?: AbortSignal}} [options]
 * @returns {Promise<Object<string, number|null>>} id сервера → мс | null
 */
async function measureServers(servers, measureOnce, { samples = SAMPLES, concurrency = CONCURRENCY, signal } = {}) {
  signal?.throwIfAborted()
  const groups = new Map()
  for (const s of servers || []) {
    const key = endpointKey(s)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(s)
  }

  const results = new Map()
  const queue = groups.entries()
  const worker = async () => {
    if (signal?.aborted) return
    for (const [key, list] of queue) {
      let best = null
      for (let i = 0; i < samples; i++) {
        let ms = null
        try { ms = await measureOnce(list[0], signal) } catch { ms = null }
        if (signal?.aborted) return
        if (typeof ms === 'number' && (best === null || ms < best)) best = ms
      }
      results.set(key, best)
    }
  }
  // Передаём причину отмены после освобождения всех занятых слотов.
  await Promise.all(Array.from({ length: Math.min(concurrency, groups.size) }, worker))
  signal?.throwIfAborted()

  const out = {}
  for (const [key, list] of groups) for (const s of list) out[s.id] = results.get(key) ?? null
  return out
}

module.exports = { measureServers, endpointKey }
