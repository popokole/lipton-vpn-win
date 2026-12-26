const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const test = require('node:test')
const { measureServers, endpointKey } = require('../electron/ping-utils')

const servers = Array.from({ length: 8 }, (_, i) => ({
  id: 's' + i, address: '192.0.2.' + (i + 1), protocol: 'vless', port: 443, uuid: 'test',
}))

// Очередь настоящая. Ответы API можно доставить даже после отмены запроса.
function fixture(t) {
  const api = { hold: false, pending: [], starts: 0 }
  const scheduled = []
  let port = 22000, proxy = '', locked = false
  function request({ path, signal }, cb) {
    const req = new EventEmitter()
    req.write = () => {}
    req.end = () => {
      const reply = (delay = 17) => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200 })
        cb(res)
        res.emit('data', JSON.stringify({ delay }))
        res.emit('end')
      }
      if (api.hold && path.includes('/delay?')) api.pending.push({ signal, reply })
      else reply()
    }
    return req
  }
  const mocks = {
    fs: { existsSync: () => true, mkdirSync() {}, writeFileSync() {}, unlinkSync() {} },
    child_process: {
      execFile(exe, args, opts, cb) { cb(null) },
      spawn() {
        api.starts++
        return Object.assign(new EventEmitter(), {
          exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
          kill() { this.exitCode = 0; this.emit('exit', 0) },
        })
      },
    },
    dns: { promises: { Resolver: class { setServers() {} } } },
    net: {
      isIP: () => 4,
      createServer: () => ({
        unref() {}, on() {}, listen(p, host, cb) { cb() },
        address: () => ({ port: ++port }), close: cb => cb(),
      }),
    },
    http: { request },
    './logger': { verbose() {} },
    './system-proxy': {
      setProxy(host, port) { proxy = host + ':' + port; return true },
      getProxyServer: () => proxy,
      clearProxy() { proxy = '' },
    },
    './firewall-guard': {
      isActive: () => locked, prepare: async () => true,
      enable: async () => { locked = true; return true },
      disable: async () => { locked = false; return true },
      remove: async () => { locked = false; return true },
    },
    './ping-utils': {
      endpointKey,
      measureServers: (list, measure, options) => measureServers(list, (server, signal) => {
        scheduled.push(server.id)
        return measure(server, signal)
      }, options),
    },
  }
  const filename = require.resolve('../electron/singbox-manager')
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
  const timer = global.setTimeout
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 300 ? 0 : ms, ...args))
  t.after(() => manager.disconnect())
  async function connect(server = servers[0], opts = {}) {
    assert.deepEqual(await manager.connect(server, {
      servers, httpPort: 18181, dataDir: process.env.LIPTON_DATA_DIR, ...opts,
    }), { success: true })
  }
  return { manager, connect, api, scheduled }
}

test('отмена останавливает очередь без повторов и контрольной загрузки', async t => {
  const { manager, connect, api, scheduled } = fixture(t)
  let downloads = 0
  await connect(servers[0], { probeBody: async () => { downloads++ } })
  assert.equal(await manager.serverDelays(servers, AbortSignal.abort()), null)
  assert.deepEqual(scheduled, [])

  const controller = new AbortController()
  api.hold = true
  const result = manager.serverDelays(servers, controller.signal)
  assert.equal(api.pending.length, 3)
  controller.abort(new Error('Замер отменён'))
  for (const { signal, reply } of api.pending) {
    assert.equal(signal.reason, controller.signal.reason)
    reply()
  }
  assert.equal(await result, null)
  assert.deepEqual(scheduled, ['s0', 's1', 's2'])
  assert.equal(downloads, 0)
  api.hold = false
  assert.deepEqual(await manager.serverDelays([servers[0]]), { s0: 17 })
  assert.equal(downloads, 1)
})

test('смена сервера без перезапуска отменяет очередь и отбрасывает запоздалый пинг', async t => {
  const { manager, connect, api, scheduled } = fixture(t)
  await connect()
  api.hold = true
  const ping = manager.pingDelay()
  const list = manager.serverDelays(servers, new AbortController().signal)
  api.hold = false
  assert.equal(api.pending.length, 4)
  await connect(servers[1])
  assert.equal(api.starts, 1)
  for (const { signal, reply } of api.pending) {
    assert.ok(signal.aborted)
    reply(99)
  }
  assert.equal(await ping, null)
  assert.equal(await list, null)
  assert.equal(scheduled.length, 3)
  assert.equal(await manager.pingDelay(), 17)
})

test('после восстановления той же сессии пинг от старого процесса недействителен', { timeout: 2000 }, async t => {
  const { manager, connect, api } = fixture(t)
  const done = Promise.withResolvers()
  await connect(servers[0], { retryDelays: [0], onReconnected: done.resolve })
  api.hold = true
  const ping = manager.pingDelay()
  api.hold = false
  manager.recover('traffic')
  assert.equal(manager.currentHttpPort(), undefined)
  assert.equal(await manager.pingDelay(), null)
  await done.promise
  assert.equal(api.starts, 2)
  assert.equal(manager.currentHttpPort(), 18181)
  api.pending[0].reply(99)
  assert.equal(await ping, null)
  assert.equal(await manager.pingDelay(), 17)
})

test('диагностика видит только активный порт браузеров, без служебного входа и TUN', async t => {
  const { manager, connect, api } = fixture(t)
  const probes = []
  const probeBody = async port => probes.push(port)
  assert.equal(manager.currentHttpPort(), undefined)
  await connect(servers[0], { httpPort: '19292', probeBody })
  await manager.checkTunnel()
  assert.deepEqual(probes, [22002])
  assert.equal(manager.currentHttpPort(), 19292)

  api.hold = true
  const ping = manager.pingDelay()
  api.hold = false
  const stopping = manager.disconnect()
  assert.equal(manager.currentHttpPort(), undefined)
  await stopping
  assert.equal(manager.currentHttpPort(), undefined)
  api.pending[0].reply(99)
  assert.equal(await ping, null)
  await connect(servers[0], { tunMode: true, probeBody })
  assert.equal(manager.currentHttpPort(), undefined)
})
