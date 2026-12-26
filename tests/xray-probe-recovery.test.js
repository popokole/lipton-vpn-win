const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { createHealthMonitor } = require('../electron/tunnel-health')

const server = { id: 'one', address: '192.0.2.1', port: 443, protocol: 'vless', uuid: 'test' }
const local = port => '127.0.0.1:' + port
const file = size => new Response(new Uint8Array(size))

function mocked(name, mocks) {
  const filename = require.resolve('../electron/' + name)
  const saved = require.cache[filename]
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  try { return require(filename) } finally {
    Module._load = load
    if (saved) require.cache[filename] = saved
    else delete require.cache[filename]
  }
}

function fixture(t, download) {
  const ports = [], stopped = [], proxies = [], checks = [], bodies = [], events = []
  let nextPort = 51010, proxy = ''
  function createServer() {
    const port = ++nextPort
    return Object.assign(new EventEmitter(), {
      listen(requested, host, ready) { ready() },
      address: () => ({ port }), close: done => done(),
    })
  }
  function spawn() {
    const port = ports.at(-1)
    const child = Object.assign(new EventEmitter(), {
      pid: 123, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
      kill() {
        stopped.push(port)
        child.signalCode = 'SIGTERM'
        queueMicrotask(() => child.emit('exit', null, child.signalCode))
        return true
      },
    })
    queueMicrotask(() => child.stdout.write('Xray 26.3.27 started\n'))
    return child
  }
  const manager = mocked('vpn-manager', {
    net: { createServer }, child_process: { spawn },
    fs: {
      existsSync: () => true, mkdirSync() {},
      writeFileSync(_, json) { ports.push(JSON.parse(json).inbounds.find(i => i.tag === 'health-in').port) },
    },
    './xray-config': mocked('xray-config', { './subscription-manager': { SUBSCRIPTION_DOMAIN: 'sub.invalid' } }),
    './firewall-guard': {}, './tun-manager': {},
    './system-proxy': {
      setProxy(host, port) { proxy = host + ':' + port; proxies.push(proxy); return true },
      getProxyServer: () => proxy, clearProxy() { proxy = '' },
    },
  })
  const session = {
    fromPartition: name => ({
      async setProxy({ proxyRules }) {
        this.proxy = proxyRules
        if (name.startsWith('lipton-xray-probe-')) checks.push(proxyRules)
      },
      async closeAllConnections() {}, async clearHostResolverCache() {}, async clearCache() {},
      async fetch(url, { signal }) {
        if (url.endsWith('/generate_204')) return new Response(null, { status: 204 })
        bodies.push(this.proxy)
        return download(this.proxy, signal)
      },
    }),
  }
  const { probeLegacy, probeBody } = mocked('traffic-probe', { electron: { session } })
  const health = createHealthMonitor({ getCore: () => manager, online: () => true })
  t.after(async () => { health.stop(); await manager.disconnect() })
  async function connect(extra) {
    assert.deepEqual(await manager.connect(server, {
      dataDir: process.env.LIPTON_DATA_DIR, httpPort: 18181, socksPort: 18180,
      bypassDomains: ['gstatic.com', 'cloudflare.com', 'googleapis.com'], bypassRu: false,
      probeLegacy, probeBody, retryDelays: [0, 0],
      onReconnecting() { health.stop(); events.push('reconnecting') },
      onReconnected: () => events.push('reconnected'),
      onUnexpectedDisconnect: () => events.push('disconnected'),
      ...extra,
    }), { success: true })
  }
  return { manager, health, connect, ports, stopped, proxies, checks, bodies, events, proxy: () => proxy }
}

test('Xray: после обрыва загрузки каждая попытка проверяет свой порт до восстановления', { timeout: 2500 }, async t => {
  const ready = Promise.withResolvers()
  const { manager, health, connect, ports, stopped, proxies, checks, bodies } =
    fixture(t, proxy => file(proxy === local(51013) ? 16384 : 1024))
  await connect({ onReconnected: ready.resolve, onUnexpectedDisconnect: () => ready.reject(Error('recovery')) })
  await health.sample()
  await health.sample()
  assert.equal(manager.currentProbePort(), 51011)
  await health.sample()
  assert.equal(manager.currentProbePort(), undefined)
  assert.equal(manager.currentHttpPort(), undefined)
  assert.equal(await ready.promise, server.id)
  assert.equal(manager.currentProbePort(), 51013)
  assert.equal(manager.currentHttpPort(), 18181)
  assert.deepEqual(await manager.checkTunnel(t.signal, true), { ok: true })
  assert.deepEqual(ports, [51011, 51012, 51013])
  assert.deepEqual(stopped, [51011, 51012])
  assert.deepEqual(proxies, [local(18181), local(18181)])
  assert.deepEqual(checks, [51011, 51011, 51011, 51011, 51012, 51013, 51013].map(local))
  // При коротком ответе основной и резервный источники идут через один вход.
  assert.deepEqual(bodies, [...Array(6).fill(51011), 51012, 51012, 51013, 51013].map(local))
})

test('Xray: после сна неполная загрузка повторяется на том же порту', { timeout: 2500 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = Promise.withResolvers(), pending = Promise.withResolvers()
  let size = 1024
  const { manager, health, connect, ports, stopped, checks, bodies, events } = fixture(t, (_, signal) => {
    if (size) return file(size)
    entered.resolve(signal)
    return pending.promise
  })
  await connect()
  await health.sample()
  await health.sample()
  size = 0
  const interrupted = health.sample()
  const signal = await entered.promise
  health.stop()
  assert.ok(signal.aborted)
  size = 1024
  health.changed()
  t.mock.timers.tick(3000)
  await tick()
  pending.resolve(file(1024))
  await interrupted
  assert.equal(manager.currentProbePort(), 51011)
  assert.deepEqual(bodies, Array(7).fill(local(51011)))
  size = 16384
  t.mock.timers.tick(3000)
  await tick()
  health.stop()
  t.mock.timers.tick(300000)
  await tick()
  assert.deepEqual(checks, Array(6).fill(local(51011)))
  assert.deepEqual(bodies, Array(8).fill(local(51011)))
  assert.deepEqual([ports, stopped, events], [[51011], [], []])
})

test('Xray: после ручного отключения файл проверяется на новом порту до включения прокси', { timeout: 2500 }, async t => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers()
  const { manager, connect, ports, stopped, proxy, checks, bodies } = fixture(t, () => {
    entered.resolve()
    return pending.promise
  })
  await connect()
  await manager.disconnect()
  const reconnecting = connect({ verifyTransferOnConnect: true })
  await entered.promise
  assert.equal(manager.currentProbePort(), undefined)
  assert.equal(proxy(), '')
  pending.resolve(file(16384))
  await reconnecting
  assert.deepEqual(ports, [51011, 51012])
  assert.deepEqual(stopped, [51011])
  assert.deepEqual(checks, ports.map(local))
  assert.deepEqual(bodies, [local(51012)])
  assert.equal(manager.currentProbePort(), 51012)
  assert.equal(proxy(), local(18181))
})

for (const recovery of [false, true]) {
  const phase = recovery ? 'восстановления' : 'проверки'
  test('Xray: ручное отключение во время ' + phase + ' отменяет загрузку и закрывает порт', { timeout: 2500 }, async t => {
    const entered = Promise.withResolvers(), pending = Promise.withResolvers()
    const { manager, connect, ports, stopped, checks, bodies, events, proxy } = fixture(t, (_, signal) => {
      entered.resolve(signal)
      return pending.promise
    })
    await connect()
    const task = recovery ? manager.recover('body') : manager.checkTunnel(t.signal)
    const signal = await entered.promise
    const disconnecting = manager.disconnect()
    assert.ok(signal.aborted)
    assert.equal(manager.currentProbePort(), undefined)
    assert.equal(manager.currentHttpPort(), undefined)
    pending.resolve(file(1024))
    await disconnecting
    if (!recovery) assert.deepEqual(await task, { ok: true, skipped: true })
    assert.deepEqual(await manager.checkTunnel(t.signal), { ok: true, skipped: true })
    assert.equal(manager.getStatus(), 'disconnected')
    assert.equal(proxy(), '')
    assert.deepEqual(ports, recovery ? [51011, 51012] : [51011])
    assert.deepEqual(stopped, ports)
    assert.deepEqual(checks, [local(51011), local(ports.at(-1))])
    assert.deepEqual(bodies, [local(ports.at(-1))])
    assert.deepEqual(events, recovery ? ['reconnecting'] : [])
  })
}
