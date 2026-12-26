const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')

const hang = () => new Promise(() => {})
const nextTurn = () => new Promise(resolve => setImmediate(resolve))
const size = 16384

// Подменяем только Electron при загрузке модуля, без сети и запуска приложения.
function mockProbe(...responses) {
  const calls = []
  const ses = {
    async setProxy(options) { this.proxy = options },
    async closeAllConnections() {},
    async clearHostResolverCache() {},
    async clearCache() {},
    async fetch(url, options) {
      const response = responses[calls.length]
      calls.push({ url, ...options })
      if (response instanceof Error) throw response
      return response
    },
  }
  const session = { fromPartition(name) { ses.partition = name; return ses } }
  const filename = require.resolve('../electron/traffic-probe')
  const original = Module._load
  const cached = require.cache[filename]
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (id === 'electron' && parent?.filename === filename) return { session }
    return original.call(this, id, parent, ...args)
  }
  try {
    return { ...require(filename), calls, ses }
  } finally {
    Module._load = original
    if (cached) require.cache[filename] = cached
    else delete require.cache[filename]
  }
}

function file(...chunks) {
  const reader = {
    reads: 0, cancelled: false, released: false,
    async read() {
      const chunk = chunks[this.reads++]
      if (chunk === undefined) return { done: true }
      if (typeof chunk === 'function') return chunk()
      return { value: new Uint8Array(chunk), done: false }
    },
    async cancel() { this.cancelled = true },
    releaseLock() { this.released = true },
  }
  return { ok: true, status: 200, body: { getReader: () => reader }, reader }
}

test('основной источник: ровно 16 КиБ до конца потока, один запрос через прокси', async () => {
  const primary = file(4096, size - 4096)
  const { probeBody, calls, ses } = mockProbe(primary)
  const controller = new AbortController()
  assert.equal(await probeBody(18181, controller.signal), undefined)
  assert.equal(controller.signal.aborted, false)
  assert.equal(ses.partition, 'lipton-body-watch')
  assert.equal(ses.proxy.mode, 'fixed_servers')
  assert.equal(ses.proxy.proxyRules, '127.0.0.1:18181')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://speed.cloudflare.com/__down?bytes=16384')
  assert.equal(calls[0].redirect, 'error')
  assert.equal(primary.reader.reads, 3)
  assert.ok(primary.reader.released)
})

test('лишний байт: резервный источник читаем только до порога и отменяем оба потока', async () => {
  const primary = file(size, 1, hang)
  const secondary = file(100, size, hang)
  const { probeBody, calls, ses } = mockProbe(primary, secondary)
  await probeBody(18181, new AbortController().signal, 'ping-1')
  assert.equal(ses.partition, 'lipton-body-ping-1')
  assert.equal(calls.length, 2)
  assert.equal(new URL(calls[1].url).protocol, 'https:')
  assert.notEqual(new URL(calls[0].url).hostname, new URL(calls[1].url).hostname)
  assert.ok(calls.every(call => call.redirect === 'error' && call.signal.aborted))
  for (const { reader } of [primary, secondary]) {
    assert.equal(reader.reads, 2)
    assert.ok(reader.cancelled && reader.released)
  }
})

test('после сетевой ошибки достаточно ровно 16 КиБ без ожидания конца резервного файла', async () => {
  const secondary = file(size, hang)
  const { probeBody, calls } = mockProbe(new Error('offline'), secondary)
  await probeBody(10809, new AbortController().signal)
  assert.equal(calls.length, 2)
  assert.equal(secondary.reader.reads, 1)
})

test('два коротких ответа дают ошибку, даже если заголовок обещает весь файл', async () => {
  const short = () => new Response(new Uint8Array(size - 1), { headers: { 'Content-Length': String(size) } })
  const { probeBody, calls } = mockProbe(short(), short())
  await assert.rejects(probeBody(10809, new AbortController().signal), /Неверный размер/)
  assert.equal(calls.length, 2)
})

test('204, частичный ответ, редирект, HTML и ошибка HTTP не подтверждают загрузку', async () => {
  for (const invalid of [
    { status: 204 }, { status: 206 }, { status: 302, ok: false }, { status: 503, ok: false },
    { redirected: true }, { url: 'https://portal.example/login' },
    { headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8' }) },
  ]) {
    const bad = { ...file(size), ...invalid }
    const { probeBody, calls } = mockProbe(new Response(null, { status: 204 }), bad)
    await assert.rejects(probeBody(10809, new AbortController().signal))
    assert.equal(calls.length, 2)
    assert.equal(bad.reader.reads, 0)
    assert.ok(bad.reader.cancelled)
  }
})

test('отмена до старта не создаёт сессию', async () => {
  const { probeBody, calls, ses } = mockProbe()
  await assert.rejects(probeBody(10809, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(ses.partition, undefined)
  assert.equal(calls.length, 0)
})

test('общий таймаут останавливает подготовку сессии без позднего запроса', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { probeBody, calls, ses } = mockProbe()
  let ready
  ses.setProxy = () => new Promise(resolve => { ready = resolve })
  const pending = probeBody(10809, new AbortController().signal, 'recovery')
  t.mock.timers.tick(12000)
  await assert.rejects(pending, /Истекло время/)
  ready()
  await nextTurn()
  assert.equal(ses.partition, 'lipton-body-recovery')
  assert.equal(calls.length, 0)
})

test('отмена зависшего чтения сохраняет причину и не запускает резервный запрос', async () => {
  const primary = file(size, hang)
  const { probeBody, calls } = mockProbe(primary, file(size))
  const controller = new AbortController()
  const pending = probeBody(10809, controller.signal)
  await nextTurn()
  assert.equal(primary.reader.reads, 2)
  const reason = new Error('Проверка отменена')
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].signal.aborted && primary.reader.cancelled && primary.reader.released)
})

test('таймаут после заголовков запускает резерв, даже если cancel() завис', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const primary = file(1, hang)
  primary.reader.cancel = hang
  const { probeBody, calls } = mockProbe(primary, file(size))
  const pending = probeBody(10809, new AbortController().signal)
  await nextTurn()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(7000)
  await pending
  assert.equal(calls.length, 2)
  assert.ok(calls[0].signal.aborted && primary.reader.released)
})

test('зависание запроса и резервного потока ограничено общим таймаутом', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const secondary = file(1, hang)
  const { probeBody, calls } = mockProbe(hang(), secondary)
  const pending = probeBody(10809, new AbortController().signal)
  await nextTurn()
  t.mock.timers.tick(7000)
  await nextTurn()
  assert.equal(calls.length, 2)
  assert.equal(secondary.reader.reads, 2)
  t.mock.timers.tick(5000)
  await assert.rejects(pending, /Истекло время/)
  assert.ok(calls.every(call => call.signal.aborted))
  assert.ok(secondary.reader.cancelled && secondary.reader.released)
})

test('резервный поток освобождается, даже если отмена чтения возвращает ошибку', async () => {
  let cancelled = false
  const secondary = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(size)) },
    cancel() { cancelled = true; throw new Error('Поток закрыт') },
  }))
  const { probeBody } = mockProbe(new Error('offline'), secondary)
  await probeBody(10809, new AbortController().signal)
  assert.ok(cancelled)
  assert.equal(secondary.body.locked, false)
})

test('проверка 204 и текстовая диагностика сохраняют прежний контракт', async () => {
  const { probeLegacy, makeCheckFetcher } = mockProbe(
    new Response(null, { status: 204 }), new Response(null, { status: 503 }), new Response('trace'))
  assert.ok(await probeLegacy('proxy', 10809, new AbortController().signal) > 0)
  const fetchText = await makeCheckFetcher('proxy')
  assert.equal(await fetchText('https://probe.example/trace', 5000), 'trace')
})
