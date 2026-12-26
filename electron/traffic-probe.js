const { session } = require('electron')

// Транспорт для проверки: отдельная сессия в памяти, без кэша и старых соединений.
// TUN — напрямую через систему (трафик сам уходит в туннель), прокси — через
// локальный вход ядра, как у браузеров.
async function makeCheckFetcher(mode, {
  partition = 'lipton-connection-check',
  httpPort = 10809,
  signal,
  expectedStatus,
  fileSize,
} = {}) {
  const ses = session.fromPartition(partition)
  if (mode === 'proxy') {
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${httpPort}`, proxyBypassRules: '<-loopback>' })
  } else {
    await ses.setProxy({ mode: 'direct' })
  }
  await ses.closeAllConnections()
  await ses.clearHostResolverCache()
  await ses.clearCache()
  return async (url, timeoutMs) => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const res = await ses.fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      headers: { 'Cache-Control': 'no-cache' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!res.ok || (expectedStatus && res.status !== expectedStatus)) throw new Error(`HTTP ${res.status}`)
    if (fileSize) {
      const reader = res.body.getReader()
      let length = 0
      try {
        while (length <= fileSize) {
          const { value, done } = await reader.read()
          if (done && length === fileSize) return length
          if (done) break
          length += value.byteLength
        }
        throw new Error('Неверный размер контрольного ответа')
      } finally { await reader.cancel().catch(() => {}) }
    }
    return (await res.text()).slice(0, 4096)
  }
}

async function probeLegacy(mode, httpPort, signal, slot = 'connect') {
  const probe = new AbortController()
  const fetchText = await makeCheckFetcher(mode, {
    partition: 'lipton-xray-probe-' + slot,
    httpPort,
    signal: AbortSignal.any([signal, probe.signal]),
    expectedStatus: 204,
  })
  try {
    const start = performance.now()
    await Promise.any([
      fetchText('https://www.gstatic.com/generate_204', 5000),
      fetchText('https://cp.cloudflare.com/generate_204', 5000),
    ])
    signal.throwIfAborted()
    return Math.max(1, Math.round(performance.now() - start))
  } catch {
    signal.throwIfAborted()
    throw new Error(mode === 'tun'
      ? 'Через VPN-адаптер не проходит трафик. Проверьте настройки сети или выберите «Только браузер».'
      : 'Сервер не отвечает через VPN. Попробуйте другой сервер или обновите подписку.')
  } finally {
    probe.abort()
  }
}

async function probeBody(httpPort, signal, slot = 'watch') {
  const download = await makeCheckFetcher('proxy', {
    partition: 'lipton-body-' + slot, httpPort, signal, fileSize: 16384, expectedStatus: 200,
  })
  await download('https://speed.cloudflare.com/__down?bytes=16384', 7000)
}

module.exports = { probeLegacy, probeBody, makeCheckFetcher }
