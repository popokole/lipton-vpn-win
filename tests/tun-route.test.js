const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const dgram = require('node:dgram')
const os = require('node:os')
const { assertTunRoute } = require('../electron/tun-route')

const destination = '203.0.113.17'
const tun = { family: 'IPv4', address: '172.19.0.1' }
const lan = { family: 'IPv4', address: '192.0.2.3' }
const v6 = { family: 'IPv6', address: 'fdfe:dcba:9876::1' }
const systemError = new Error('private: ' + destination + ' via ' + lan.address)

function mockSocket(t) {
  const socket = new EventEmitter()
  socket.bind = t.mock.fn()
  socket.connect = t.mock.fn((port, ip, callback) => socket.once('connect', callback))
  socket.address = t.mock.fn(() => tun)
  socket.send = t.mock.fn()
  socket.sendto = t.mock.fn()
  socket.close = t.mock.fn(() => queueMicrotask(() => socket.emit('close')))
  t.after(() => {
    assert.equal(socket.send.mock.callCount(), 0)
    assert.equal(socket.sendto.mock.callCount(), 0)
    assert.deepEqual(socket.eventNames(), [])
  })
  return socket
}

function fixture(t) {
  const controller = new AbortController()
  const { signal } = controller
  const adapters = t.mock.method(os, 'networkInterfaces', () => ({
    Ethernet: [lan], LiptonTUN: [v6, tun],
  }))
  const socket = mockSocket(t)
  const create = t.mock.method(dgram, 'createSocket', () => socket)
  t.after(() => assert.equal(getEventListeners(signal, 'abort').length, 0))
  return { controller, signal, adapters, socket, create }
}

function fails(pending, stage = 'route') {
  return assert.rejects(pending, error => {
    assert.equal(error.code, 'TUN_ROUTE')
    assert.equal(error.stage, stage)
    assert.equal(error.message, 'Маршрут через VPN-адаптер не готов.')
    assert.equal(error.cause, undefined)
    assert.doesNotMatch(JSON.stringify(error), /private|203\.0\.113|192\.0\.2/)
    return true
  })
}

test('Windows выбирает исходный IPv4 для конкретной цели без отправки пакета', async t => {
  const { signal, adapters, socket, create } = fixture(t)
  const pending = assertTunRoute(destination, signal)
  assert.deepEqual(create.mock.calls.map(c => c.arguments), [['udp4']])
  assert.deepEqual(socket.bind.mock.calls[0].arguments, [{ port: 0, exclusive: true }])
  assert.equal(socket.connect.mock.callCount(), 0)
  socket.emit('listening')
  assert.deepEqual(socket.connect.mock.calls.map(c => c.arguments.slice(0, 2)), [[443, destination]])
  assert.equal(socket.address.mock.callCount(), 0)
  socket.emit('connect')
  assert.equal(await pending, tun.address)
  assert.equal(adapters.mock.callCount(), 1)
  assert.equal(socket.address.mock.callCount(), 1)
  assert.equal(socket.close.mock.callCount(), 1)
})

test('отсутствующий, чужой или неоднозначный адрес адаптера не открывает сокет', async t => {
  const { adapters, create, signal } = fixture(t)
  for (const snapshot of [
    {}, { LiptonTUN: [] }, { LiptonTUN: [v6, lan] }, { LiptonTUN2: [tun] },
    { LiptonTUN: [{ ...tun, family: 'IPv6' }] }, { LiptonTUN: [tun], Ethernet: [tun] },
  ]) {
    adapters.mock.mockImplementation(() => snapshot)
    await fails(assertTunRoute(destination, signal), 'adapter')
  }
  assert.equal(create.mock.callCount(), 0)
})

test('имя, URL, IPv6 и некорректный IPv4 не попадают в UDP connect и DNS', async t => {
  const { create } = fixture(t)
  for (const input of ['example.invalid', 'https://example.invalid/', '::1', '1.2.3.456', '', null]) {
    await fails(assertTunRoute(input))
  }
  assert.equal(create.mock.callCount(), 0)
})

test('наличия TUN недостаточно, если Windows выбрала адрес другой сети', async t => {
  const { signal, socket } = fixture(t)
  socket.address.mock.mockImplementation(() => lan)
  const pending = assertTunRoute(destination, signal)
  socket.emit('listening')
  socket.emit('connect')
  await fails(pending)
  assert.equal(socket.close.mock.callCount(), 1)
})

test('каждый вызов заново проверяет адаптер и маршрут к тому же адресу', async t => {
  const { adapters, socket, create } = fixture(t)
  adapters.mock.mockImplementation(() => ({ LiptonTUN: [{ ...tun, family: 4 }] }))
  const first = assertTunRoute(destination)
  socket.emit('listening')
  socket.emit('connect')
  assert.equal(await first, tun.address)

  const next = mockSocket(t)
  create.mock.mockImplementation(() => next)
  next.address.mock.mockImplementation(() => ({ address: '0.0.0.0' }))
  const changed = assertTunRoute(destination)
  next.emit('listening')
  next.emit('connect')
  await fails(changed)
  adapters.mock.mockImplementation(() => ({}))
  await fails(assertTunRoute(destination), 'adapter')
  assert.equal(create.mock.callCount(), 2)
  assert.equal(adapters.mock.callCount(), 3)
  assert.equal(socket.close.mock.callCount(), 1)
  assert.equal(next.close.mock.callCount(), 1)
})

test('отмена одной проверки не закрывает параллельный сокет', async t => {
  const { controller, signal, socket, create } = fixture(t)
  const other = mockSocket(t)
  const cancelled = assertTunRoute(destination, signal)
  create.mock.mockImplementation(() => other)
  const otherSignal = new AbortController().signal
  const parallel = assertTunRoute('198.51.100.7', otherSignal)
  socket.emit('listening')
  other.emit('listening')
  controller.abort()
  await assert.rejects(cancelled, error => error === signal.reason)
  assert.equal(socket.close.mock.callCount(), 1)
  assert.equal(other.close.mock.callCount(), 0)
  other.emit('connect')
  assert.equal(await parallel, tun.address)
  assert.equal(other.close.mock.callCount(), 1)
  assert.equal(getEventListeners(otherSignal, 'abort').length, 0)
})

for (const step of ['adapters', 'create', 'bind', 'connect', 'address', 'close']) {
  test('синхронная ошибка ' + step + ' скрывает данные и освобождает ресурсы', async t => {
    const { adapters, create, signal, socket } = fixture(t)
    const method = { adapters, create }[step] || socket[step]
    method.mock.mockImplementation(() => { throw systemError })
    const pending = assertTunRoute(destination, signal)
    socket.emit('listening')
    socket.emit('connect')
    await fails(pending, step === 'adapters' ? 'adapter' : 'route')
    assert.equal(socket.close.mock.callCount(), ['adapters', 'create'].includes(step) ? 0 : 1)
  })
}

for (const step of ['bind', 'connect', 'callback', 'close']) {
  test('асинхронный сбой ' + step + ' не подтверждает маршрут', async t => {
    const { signal, socket } = fixture(t)
    const pending = assertTunRoute(destination, signal)
    if (step !== 'bind') socket.emit('listening')
    if (step === 'callback') socket.connect.mock.calls[0].arguments[2](systemError)
    else if (step === 'close') socket.emit('close')
    else socket.emit('error', systemError)
    await fails(pending)
    assert.equal(socket.address.mock.callCount(), 0)
    assert.equal(socket.close.mock.callCount(), step === 'close' ? 0 : 1)
  })
}

test('отмена заранее сохраняет причину и не читает даже список адаптеров', async t => {
  const { controller, signal, adapters, create } = fixture(t)
  controller.abort(systemError)
  await assert.rejects(assertTunRoute(destination, signal), error => error === systemError)
  assert.equal(adapters.mock.callCount(), 0)
  assert.equal(create.mock.callCount(), 0)
})

test('отмена при создании сокета не пропадает до установки обработчика', async t => {
  const { controller, signal, socket, create } = fixture(t)
  create.mock.mockImplementation(() => {
    controller.abort('отменено')
    return socket
  })
  await assert.rejects(assertTunRoute(destination, signal), error => error === signal.reason)
  assert.equal(socket.bind.mock.callCount(), 0)
  assert.equal(socket.close.mock.callCount(), 1)
})

for (const step of ['bind', 'connect', 'success', 'error']) {
  test('отмена на этапе ' + step + ' сохраняет причину при запоздалых событиях', async t => {
    const { controller, signal, socket } = fixture(t)
    const reason = { cancelled: true }
    socket.close.mock.mockImplementation(() => {})
    const pending = assertTunRoute(destination, signal)
    if (step !== 'bind') socket.emit('listening')
    const callback = socket.connect.mock.calls[0]?.arguments[2]
    if (step === 'success') socket.emit('connect')
    if (step === 'error') socket.emit('error', systemError)
    controller.abort(reason)
    await assert.rejects(pending, error => error === reason)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    socket.emit('listening')
    callback?.(systemError)
    callback?.()
    socket.emit('error', systemError)
    socket.emit('close')
    assert.equal(socket.connect.mock.callCount(), step === 'bind' ? 0 : 1)
    assert.equal(socket.address.mock.callCount(), step === 'success' ? 1 : 0)
    assert.equal(socket.close.mock.callCount(), 1)
  })
}
