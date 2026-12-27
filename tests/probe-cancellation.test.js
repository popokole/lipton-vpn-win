const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const { setImmediate: tick } = require('node:timers/promises')

const hang = () => new Promise(() => {})
const ok = { ok: true, status: 204 }

function mockSession() {
  return {
    calls: [], closes: 0,
    setProxy(options) { this.proxy = options },
    closeAllConnections() { this.closes++ },
    clearHostResolverCache() {},
    clearCache() {},
    respond: () => ok,
    fetch(url, options) {
      this.calls.push({ url, ...options })
      return this.respond(url)
    },
  }
}

function fixture(ses = mockSession(), fromPartition = () => ses) {
  const filename = require.resolve('../electron/traffic-probe')
  const load = Module._load
  const cached = require.cache[filename]
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (id === 'electron' && parent?.filename === filename) return { session: { fromPartition } }
    return load.call(this, id, parent, ...args)
  }
  try {
    return { ...require(filename), ses }
  } finally {
    Module._load = load
    if (cached) require.cache[filename] = cached
    else delete require.cache[filename]
  }
}

test('ядро TUN принимает целый проверенный файл и закрывает неиспользованные запросы', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { probeTunCore, ses } = fixture()
  ses.respond = () => new Response(new Uint8Array(16384).fill(48))
  await probeTunCore(18900, new AbortController().signal)
  t.mock.timers.tick(13000)
  await tick()
  assert.equal(ses.proxy.proxyRules, '127.0.0.1:18900')
  assert.equal(ses.calls.length, 1)
  assert.ok(ses.calls[0].signal.aborted)
  assert.equal(ses.calls[0].redirect, 'error')
  assert.equal(ses.closes, 2)
})

test('ядро TUN отвергает подмену, усечённый резерв и код 204 вместо файла', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { probeTunCore, ses } = fixture()
  ses.respond = () => [null, new Response(new Uint8Array(16384)), new Response(new Uint8Array(16384)), ok][ses.calls.length]
  const failed = assert.rejects(probeTunCore(18900, new AbortController().signal), { name: 'AggregateError' })
  await tick()
  t.mock.timers.tick(3200)
  await failed
  assert.deepEqual(ses.calls.map(c => new URL(c.url).hostname), ['speed.cloudflare.com', 'code.jquery.com', 'ajax.googleapis.com'])
  assert.ok(ses.calls.every(call => call.signal.aborted))
})

test('ядро TUN запускает два резерва до истечения единого лимита в 12 секунд', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { probeTunCore, ses } = fixture()
  ses.respond = hang
  const p = assert.rejects(probeTunCore(18900, new AbortController().signal), /Истекло время/)
  await tick()
  assert.equal(ses.calls.length, 1)
  t.mock.timers.tick(1300)
  await tick()
  assert.equal(ses.calls.length, 2)
  t.mock.timers.tick(1900)
  await tick()
  assert.equal(ses.calls.length, 3)
  t.mock.timers.tick(8800)
  await p
  assert.ok(ses.calls.every(call => call.signal.aborted))
})

test('при отмене предварительной проверки ядра TUN резерв не запускается', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { probeTunCore, ses } = fixture()
  ses.respond = hang
  const ctrl = new AbortController()
  const p = assert.rejects(probeTunCore(18900, ctrl.signal), { name: 'AbortError' })
  await tick()
  ctrl.abort()
  await p
  t.mock.timers.tick(12001)
  await tick()
  assert.equal(ses.calls.length, 1)
  assert.ok(ses.calls[0].signal.aborted)
})

test('отмена до проверки 204 не создаёт сессию', async () => {
  let created = 0
  const { probeLegacy } = fixture(undefined, () => { created++; return mockSession() })
  await assert.rejects(probeLegacy('proxy', 10809, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(created, 0)
})

test('отмена в setProxy освобождает слот, поздняя настройка не трогает новую проверку', async () => {
  const first = mockSession(), next = mockSession()
  const setup = Promise.withResolvers()
  const response = Promise.withResolvers()
  first.setProxy = () => setup.promise
  next.respond = () => response.promise
  const { probeLegacy } = fixture(first, name => name === 'lipton-xray-probe-connect' ? first : next)
  const controller = new AbortController()
  const reason = new Error('Проверка отменена')
  const pending = probeLegacy('proxy', 18181, controller.signal)
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  assert.equal(first.closes, 1)

  const retry = probeLegacy('tun', 18181, new AbortController().signal)
  await tick()
  assert.deepEqual(next.proxy, { mode: 'direct' })
  assert.equal(next.calls.length, 2)
  setup.resolve()
  await tick()
  assert.equal(first.calls.length, 0)
  assert.equal(first.closes, 1)
  assert.equal(next.closes, 1)
  response.resolve(ok)
  assert.ok(await retry > 0)
  assert.equal(next.closes, 2)
})

test('общие пять секунд включают подготовку сессии и зависшие запросы 204', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const stage of ['setProxy', 'closeAllConnections', 'clearHostResolverCache', 'clearCache', 'respond']) {
    const { probeLegacy, ses } = fixture()
    const late = Promise.withResolvers()
    ses[stage] = () => {
      if (stage === 'closeAllConnections') ses.closes++
      return late.promise
    }
    const pending = probeLegacy('proxy', 10809, new AbortController().signal)
    await tick()
    t.mock.timers.tick(5000)
    await assert.rejects(pending, /Сервер не отвечает через VPN/)
    late.resolve(ok)
    await tick()
    assert.equal(ses.closes, stage === 'setProxy' ? 1 : 2)
    assert.equal(ses.calls.length, stage === 'respond' ? 2 : 0)
    assert.ok(ses.calls.every(call => call.signal.aborted))
  }
})

test('204 после перенаправления или подмены адреса не подтверждает TUN', async () => {
  const { probeLegacy, ses } = fixture()
  const fake = { ...ok, text: async () => '' }
  ses.respond = url => url.includes('gstatic')
    ? { ...fake, url, redirected: true }
    : { ...fake, url: 'https://portal.example/login' }
  await assert.rejects(probeLegacy('tun', 10809, new AbortController().signal), /Через VPN-адаптер/)
  assert.equal(ses.calls.length, 2)
  assert.ok(ses.calls.every(call => call.redirect === 'error' && call.signal.aborted))
  assert.equal(ses.closes, 2)
})

test('достаточно одного прямого 204, второй запрос останавливается до повторного запуска', async () => {
  const { probeLegacy, ses } = fixture()
  const controller = new AbortController()
  ses.respond = url => url.includes('gstatic') ? hang() : { ...ok, url }
  assert.ok(await probeLegacy('proxy', 18181, controller.signal, 'watch-core') > 0)
  assert.equal(ses.proxy.proxyRules, '127.0.0.1:18181')
  assert.equal(ses.calls.length, 2)
  assert.ok(ses.calls.every(call => call.signal.aborted))
  assert.equal(controller.signal.aborted, false)
  controller.abort()
  assert.equal(ses.closes, 2)
})

test('отмена зависших запросов не ждёт закрытия и не закрывает повторно занятую сессию', async () => {
  const { probeLegacy, ses } = fixture()
  const closed = Promise.withResolvers()
  ses.closeAllConnections = () => { if (++ses.closes === 2) return closed.promise }
  ses.respond = hang
  const controller = new AbortController()
  const pending = probeLegacy('proxy', 10809, controller.signal)
  await tick()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(ses.closes, 2)
  assert.ok(ses.calls.every(call => call.signal.aborted))

  // Даже если Electron возвращает тот же объект для разных имён.
  ses.respond = () => ok
  const retry = probeLegacy('proxy', 18181, new AbortController().signal)
  await tick()
  assert.equal(ses.proxy.proxyRules, '127.0.0.1:10809')
  closed.resolve()
  assert.ok(await retry > 0)
  assert.equal(ses.proxy.proxyRules, '127.0.0.1:18181')
  assert.equal(ses.closes, 4)
})

test('ожидание свободной сессии можно отменить без закрытия чужих запросов', async () => {
  const primary = mockSession(), spare = mockSession()
  const { probeLegacy } = fixture(primary, name => name === 'lipton-xray-probe-connect' ? primary : spare)
  const first = Promise.withResolvers(), second = Promise.withResolvers()
  primary.respond = () => first.promise
  spare.respond = () => second.promise
  const controller = new AbortController()
  const a = probeLegacy('proxy', 10809, new AbortController().signal)
  const b = probeLegacy('proxy', 10810, new AbortController().signal)
  const cancelled = probeLegacy('proxy', 10811, controller.signal)
  const retry = probeLegacy('proxy', 10812, new AbortController().signal)
  await tick()
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  for (const ses of [primary, spare]) {
    assert.equal(ses.closes, 1)
    assert.equal(ses.calls.length, 2)
    assert.ok(ses.calls.every(call => !call.signal.aborted))
  }
  first.resolve(ok)
  await Promise.all([a, retry])
  assert.equal(primary.proxy.proxyRules, '127.0.0.1:10812')
  assert.equal(primary.calls.length, 4)
  assert.equal(spare.closes, 1)
  second.resolve(ok)
  await b
  assert.equal(spare.closes, 2)
})

test('закрытие после резерва не прерывает загрузку и не подменяет её результат', async () => {
  const { probeBody, ses } = fixture()
  const reserve = Promise.withResolvers()
  ses.respond = () => ses.calls.length === 1 ? ok : reserve.promise
  ses.closeAllConnections = async () => { if (++ses.closes === 2) throw Error('Уже закрыто') }
  const pending = probeBody(18181, new AbortController().signal, 'ping-singbox')
  await tick()
  assert.equal(ses.calls.length, 2)
  assert.equal(ses.closes, 1)
  assert.equal(ses.calls[1].signal.aborted, false)
  reserve.resolve(new Response(new Uint8Array(16384)))
  await pending
  assert.equal(ses.closes, 2)
  assert.ok(ses.calls.every(call => call.signal.aborted))
})

test('отмена загрузки закрывает соединения без резервного запроса', async () => {
  const { probeBody, ses } = fixture()
  ses.respond = hang
  const controller = new AbortController()
  const pending = probeBody(18181, controller.signal, 'recovery')
  await tick()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(ses.calls.length, 1)
  assert.ok(ses.calls[0].signal.aborted)
  assert.equal(ses.closes, 2)
})
