const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const Module = require('node:module')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')

function childProcess() {
  return Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
    kill() {
      this.signalCode = 'SIGTERM'
      queueMicrotask(() => this.emit('exit', null, this.signalCode))
      return true
    },
  })
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const schedule = global.setTimeout
  const expired = []
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => schedule(() => {
    expired.push(ms)
    fn(...args)
  }, ms))
  const children = []
  let proxy = ''
  const mocks = {
    fs: { existsSync: () => true, mkdirSync() {}, writeFileSync() {} },
    child_process: {
      spawn() {
        const child = childProcess()
        children.push(child)
        queueMicrotask(() => child.stdout.write('Xray 26.3.27 started\n'))
        return child
      },
    },
    './xray-config': { generateConfig: () => ({}) },
    './tun-manager': {},
    './firewall-guard': {},
    './system-proxy': {
      setProxy(host, port) { proxy = host + ':' + port; return true },
      getProxyServer: () => proxy,
      clearProxy() { proxy = '' },
    },
  }
  const filename = require.resolve('../electron/vpn-manager')
  const saved = require.cache[filename]
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  let manager
  try { manager = require(filename) } finally {
    Module._load = load
    if (saved) require.cache[filename] = saved
    else delete require.cache[filename]
  }
  t.after(() => manager.disconnect())
  return { manager, children, expired }
}

function assertReleased(child, signal) {
  for (const stream of [child.stdout, child.stderr]) assert.equal(stream.listenerCount('data'), 0)
  assert.equal(child.listenerCount('exit'), 0)
  assert.equal(child.listenerCount('error'), 0)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
}

test('Xray снимает обработчики и отменяет таймеры после каждого запуска и остановки', async t => {
  const { manager, expired } = fixture(t)
  const { signal } = new AbortController()
  for (let i = 0; i < 12; i++) {
    const child = childProcess()
    const ready = manager.waitForXray(child, signal)
    child.stderr.write('Xray 26.3.27 started\n')
    await ready
    assertReleased(child, signal)
    await manager.stopChild(child)
    assert.equal(child.signalCode, 'SIGTERM')
    assertReleased(child, signal)
  }
  t.mock.timers.tick(10000)
  assert.deepEqual(expired, [])
})

test('ошибка kill() не прерывает остановку и не оставляет таймер или обработчик выхода', async t => {
  const { manager, expired } = fixture(t)
  const child = childProcess()
  const clearTimer = t.mock.method(global, 'clearTimeout')
  const removed = t.mock.fn()
  child.on('removeListener', removed)
  child.kill = t.mock.fn(() => { throw Error('EPERM') })

  await manager.stopChild(child)
  assert.equal(child.kill.mock.callCount(), 1)
  assert.equal(child.listenerCount('exit'), 0)
  child.emit('exit', 1)
  t.mock.timers.tick(10000)
  assert.deepEqual(expired, [])
  assert.equal(clearTimer.mock.callCount(), 1)
  assert.equal(removed.mock.callCount(), 1)
  assert.equal(removed.mock.calls[0].arguments[0], 'exit')

  const next = childProcess()
  await manager.stopChild(next)
  assert.equal(next.signalCode, 'SIGTERM')
})

test('Xray освобождает обработчики при ошибке, раннем выходе, отмене и таймауте запуска', async t => {
  const { manager, expired } = fixture(t)
  for (const [fail, expected] of [
    [child => child.emit('error', Error('ENOENT')), /ENOENT/],
    [child => child.emit('exit', 17), /17/],
    [(_, controller) => controller.abort(), { name: 'AbortError' }],
    [() => t.mock.timers.tick(8000), /8 секунд/],
  ]) {
    const child = childProcess()
    const controller = new AbortController()
    const ready = manager.waitForXray(child, controller.signal)
    fail(child, controller)
    await assert.rejects(ready, expected)
    assertReleased(child, controller.signal)
  }
  assert.deepEqual(expired, [8000])
})

test('поздний выход Xray после таймаута остановки не перезапускает новое подключение', async t => {
  const { manager, children, expired } = fixture(t)
  const opts = { dataDir: process.env.LIPTON_DATA_DIR, probeLegacy: async () => {}, onReconnecting: t.mock.fn() }
  const server = { id: 'one', address: 'one.invalid' }
  assert.deepEqual(await manager.connect(server, opts), { success: true })
  const [old] = children
  old.kill = () => true
  const stopped = manager.disconnect()
  await tick()
  t.mock.timers.tick(2000)
  await stopped
  assert.deepEqual(expired, [2000])
  assert.deepEqual(await manager.connect(server, opts), { success: true })
  old.emit('exit', 1)
  await tick()
  assert.equal(opts.onReconnecting.mock.callCount(), 0)
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(children.length, 2)
})
