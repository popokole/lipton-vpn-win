const { session } = require('electron')
const { createHash } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { files, BUDGET_MS, STAGGER } = require('./tun-targets')

function whenAborted(signal) {
  return new Promise(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', resolve, { once: true })
  })
}

// В Electron могут зависнуть и подготовка сессии, и чтение после заголовков.
async function withTimeout(signal, timeoutMs, run) {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(new Error('Истекло время контрольной загрузки')), timeoutMs)
  const stopped = whenAborted(active)
  try {
    const result = await Promise.race([run(active), stopped])
    active.throwIfAborted()
    return result
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

function redirected(res, url) {
  return res.redirected || (res.url && res.url !== url)
}

async function readCheckFile(res, signal, { url, fileSize, expectedStatus, prefix, digest }) {
  const reader = res.body?.getReader()
  // Сигнал срабатывает и при завершении попытки. Не ждём зависшего cancel().
  const close = () => {
    try { reader?.cancel().catch(() => {}) } catch {}
    try { reader?.releaseLock?.() } catch {}
  }
  if (signal.aborted) close()
  else signal.addEventListener('abort', close, { once: true })
  signal.throwIfAborted()
  if (!res.ok || (expectedStatus && res.status !== expectedStatus)) throw new Error(`HTTP ${res.status}`)
  const html = /^(text\/html|application\/xhtml\+xml)\b/i.test(res.headers?.get?.('content-type'))
  if (redirected(res, url) || html) {
    throw new Error('Вместо контрольного файла получена другая страница')
  }
  const hash = digest && createHash('sha256')
  let length = 0
  while (reader && length <= fileSize) {
    const { value, done } = await reader.read()
    signal.throwIfAborted()
    if (done && length === fileSize) {
      if (hash && hash.digest('base64') !== digest) throw new Error('Содержимое контрольного файла не совпало')
      return length
    }
    if (done || !value.byteLength) break
    length += value.byteLength
    if (hash) hash.update(value)
    if (!hash && prefix && length >= fileSize) return fileSize
  }
  throw new Error('Неверный размер контрольного ответа')
}

// Транспорт для проверки: отдельная сессия в памяти, без кэша и старых соединений.
// TUN — напрямую через систему (трафик сам уходит в туннель), прокси — через
// локальный вход ядра, как у браузеров.
async function makeCheckFetcher(mode, {
  partition = 'lipton-connection-check',
  httpPort = 10809,
  signal,
  expectedStatus,
  fileSize,
  ses = session.fromPartition(partition),
} = {}) {
  signal?.throwIfAborted()
  if (mode === 'proxy') {
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${httpPort}`, proxyBypassRules: '<-loopback>' })
  } else {
    await ses.setProxy({ mode: 'direct' })
  }
  signal?.throwIfAborted()
  await ses.closeAllConnections()
  signal?.throwIfAborted()
  await ses.clearHostResolverCache()
  signal?.throwIfAborted()
  await ses.clearCache()
  signal?.throwIfAborted()
  return async (url, timeoutMs, { prefix = false, file } = {}) => {
    signal?.throwIfAborted()
    const options = {
      cache: 'no-store',
      credentials: 'omit',
      headers: { 'Cache-Control': 'no-cache' },
    }
    if (fileSize || file) {
      return withTimeout(signal, timeoutMs, async active => {
        const res = await ses.fetch(url, { ...options, redirect: 'error', signal: active })
        return readCheckFile(res, active, { url, fileSize: file?.size || fileSize, expectedStatus, prefix, digest: file?.digest })
      })
    }
    if (expectedStatus === 204) options.redirect = 'error'
    const timeout = AbortSignal.timeout(timeoutMs)
    const res = await ses.fetch(url, { ...options, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (!res.ok || (expectedStatus && res.status !== expectedStatus)) throw new Error(`HTTP ${res.status}`)
    if (expectedStatus === 204) {
      if (redirected(res, url)) throw new Error('Контрольный запрос перенаправлен')
      return ''
    }
    return (await res.text()).slice(0, 4096)
  }
}

// Не переиспользуем сессию, пока старая настройка или закрытие могут затронуть
// следующую проверку. Для зависшей сессии достаточно одной запасной на слот.
const busy = new WeakMap()
function withProbe(mode, options, timeoutMs, run) {
  return withTimeout(options.signal, timeoutMs, async signal => {
    const primary = session.fromPartition(options.partition)
    let ses = primary
    if (busy.has(primary)) {
      const spare = session.fromPartition(options.partition + '-spare')
      while (busy.has(primary) && busy.has(spare)) {
        await whenAborted(AbortSignal.any([signal, busy.get(primary), busy.get(spare)]))
        signal.throwIfAborted()
      }
      if (busy.has(primary)) ses = spare
    }
    signal.throwIfAborted()
    const released = new AbortController()
    busy.set(ses, released.signal)
    // Сигнал срабатывает и в finally. Закрытие не задерживает отмену.
    const closed = whenAborted(signal).then(() => ses.closeAllConnections())
    const ready = makeCheckFetcher(mode, { ...options, signal, ses })
    Promise.allSettled([ready, closed]).then(() => {
      busy.delete(ses)
      released.abort()
    })
    const fetch = await ready
    signal.throwIfAborted()
    return run(fetch, signal)
  })
}

async function probeLegacy(mode, httpPort, signal, slot = 'connect') {
  const timeoutMs = 5000
  try {
    return await withProbe(mode, {
      partition: 'lipton-xray-probe-' + slot, httpPort, signal, expectedStatus: 204,
    }, timeoutMs, async fetchText => {
      const start = performance.now()
      await Promise.any([
        fetchText('https://www.gstatic.com/generate_204', timeoutMs),
        fetchText('https://cp.cloudflare.com/generate_204', timeoutMs),
      ])
      return Math.max(1, Math.round(performance.now() - start))
    })
  } catch {
    signal?.throwIfAborted()
    throw new Error(mode === 'tun'
      ? 'Через VPN-адаптер не проходит трафик. Проверьте настройки сети или выберите «Только браузеры».'
      : 'Сервер не отвечает через VPN. Попробуйте другой сервер или обновите подписку.')
  }
}

async function probeBody(httpPort, signal, slot = 'watch') {
  // Общий предел включает подготовку сессии. Отмена не запускает резервный запрос.
  await withProbe('proxy', {
    partition: 'lipton-body-' + slot, httpPort, signal, fileSize: 16384, expectedStatus: 200,
  }, 12000, async (download, active) => {
    try {
      await download('https://speed.cloudflare.com/__down?bytes=16384', 7000)
    } catch {
      active.throwIfAborted()
      await download('https://ajax.googleapis.com/ajax/libs/jquery/3.7.1/jquery.min.js', 5000, { prefix: true })
    }
  })
}

// Отдельный вход ядра проверяем до переключения маршрутов. На этом этапе
// тоже нельзя зависеть от одного сайта или считать усечённый файл успехом.
async function probeTunCore(httpPort, signal, slot = 'connect') {
  await withProbe('proxy', {
    partition: 'lipton-tun-core-' + slot, httpPort, signal, expectedStatus: 200,
  }, BUDGET_MS, async (fetchFile, active) => {
    await Promise.any(files.map(async (file, i) => {
      if (i) await delay(STAGGER[i], undefined, { signal: active })
      active.throwIfAborted()
      return fetchFile(file.url, BUDGET_MS, { file })
    }))
  })
}

module.exports = { probeLegacy, probeBody, probeTunCore, makeCheckFetcher }
