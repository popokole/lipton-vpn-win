const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { generateConfig } = require('../electron/xray-config')

const server = { id: 'one', address: '192.0.2.1', port: 443, protocol: 'vless', uuid: 'test' }
const httpPort = 18181
const socksPort = 18180
const bypassDomains = Object.freeze(['domain:gstatic.com', 'cloudflare.com', 'ajax.googleapis.com', 'corp.example'])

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

function fixture(t, ports = [], closePort = done => done()) {
  const configs = [], probes = [], listens = [], closed = [], proxies = [], tun = []
  let proxy = ''
  function createServer() {
    const port = ports.shift()
    return Object.assign(new EventEmitter(), {
      listen(requested, host, ready) {
        listens.push([requested, host])
        if (!port) this.emit('error', Error('bind'))
        else ready()
      },
      address: () => ({ port }),
      close(done) { closed.push(port); closePort(done) },
    })
  }
  function spawn() {
    const child = Object.assign(new EventEmitter(), {
      pid: 123, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
      kill() {
        child.signalCode = 'SIGTERM'
        queueMicrotask(() => child.emit('exit', null, child.signalCode))
        return true
      },
    })
    queueMicrotask(() => child.stdout.write('Xray 26.3.27 started\n'))
    return child
  }
  const manager = mocked('vpn-manager', {
    net: { createServer },
    fs: { existsSync: () => true, mkdirSync() {}, writeFileSync: (_, json) => configs.push(JSON.parse(json)) },
    child_process: { spawn },
    './firewall-guard': {},
    './system-proxy': {
      setProxy(host, port, opts) { proxy = host + ':' + port; proxies.push([proxy, opts]); return true },
      getProxyServer: () => proxy,
      clearProxy() { proxy = '' },
    },
    './tun-manager': {
      resolveEndpoint: async address => address,
      start: async (_, port, opts) => tun.push([port, opts.bypassDomains]),
      stop: async () => {},
    },
  })
  t.after(() => manager.disconnect())
  const connect = extra => manager.connect(server, {
    dataDir: process.env.LIPTON_DATA_DIR, httpPort, socksPort,
    probeLegacy: async (mode, port, signal, slot = 'connect') => probes.push([mode, port, slot]),
    probeBody: async (port, signal, slot = 'watch') => probes.push(['body', port, slot]),
    ...extra,
  })
  return { manager, connect, configs, probes, listens, closed, proxies, tun }
}

test('Xray: только четыре HTTPS-адреса проверок идут через отдельный вход', async t => {
  const { manager, connect, configs, probes, listens, closed, proxies } = fixture(t, [httpPort, socksPort, 51001])
  assert.equal(manager.currentProbePort(), undefined)
  assert.deepEqual(await connect({ bypassDomains }), { success: true })
  assert.deepEqual(listens, Array(3).fill([0, '127.0.0.1']))
  assert.deepEqual(closed, [httpPort, socksPort, 51001])
  assert.deepEqual(proxies, [['127.0.0.1:' + httpPort, { bypassRu: true }]])
  assert.equal(manager.currentProbePort(), 51001)
  assert.deepEqual(await manager.checkTunnel(t.signal), { ok: true })
  assert.deepEqual(probes, [['proxy', 51001, 'connect'], ['proxy', 51001, 'watch'], ['body', 51001, 'watch']])

  // Перехватываем запросы замера активного профиля, включая резервную загрузку.
  const requests = []
  const session = {
    fromPartition: () => ({
      async setProxy(opts) { this.proxy = opts.proxyRules },
      async closeAllConnections() {}, async clearHostResolverCache() {}, async clearCache() {},
      async fetch(url) {
        const { protocol, host, pathname } = new URL(url)
        requests.push([this.proxy, protocol, host])
        if (pathname === '/generate_204') return new Response(null, { status: 204 })
        if (host === 'speed.cloudflare.com') throw Error('timeout')
        return new Response(new Uint8Array(16384))
      },
    }),
  }
  const { probeLegacy, probeBody } = mocked('traffic-probe', { electron: { session } })
  const { measureProfiles } = mocked('profile-probes', { './vpn-manager': manager, child_process: {}, net: {} })
  const result = await measureProfiles([server], probeLegacy, t.signal, manager.currentServer(), manager.currentProbePort(), probeBody)
  assert.ok(result.one > 0)
  assert.equal(requests.length, 4)
  assert.ok(requests.every(([proxy, protocol]) => proxy === '127.0.0.1:51001' && protocol === 'https:'))

  const [config] = configs
  assert.deepEqual(config.inbounds.pop(), {
    tag: 'health-in', listen: '127.0.0.1', port: 51001, protocol: 'http', settings: { allowTransparent: false },
  })
  assert.deepEqual(config.routing.rules.splice(0, 2), [
    { type: 'field', inboundTag: ['health-in'], domain: requests.map(([, , host]) => 'full:' + host), port: 443, outboundTag: 'proxy' },
    { type: 'field', inboundTag: ['health-in'], outboundTag: 'block' },
  ])
  assert.equal(config.routing.rules[0].outboundTag, 'direct')
  assert.deepEqual(config.routing.rules[0].domain.slice(0, 4), [
    'domain:gstatic.com', 'domain:cloudflare.com', 'domain:ajax.googleapis.com', 'domain:corp.example',
  ])
  assert.deepEqual(config, generateConfig(server, { httpPort, socksPort, bypassDomains }))
  await manager.disconnect()
  assert.equal(manager.currentProbePort(), undefined)
})

test('Xray: восстановление проверяет передачу данных на новом порту даже без обхода РФ', { timeout: 2500 }, async t => {
  const { manager, connect, probes, proxies, configs } = fixture(t, [51002, 51003])
  const ready = Promise.withResolvers()
  assert.deepEqual(await connect({
    bypassRu: false, bypassDomains, retryDelays: [0],
    onReconnected: ready.resolve, onUnexpectedDisconnect: () => ready.reject(Error('recovery')),
  }), { success: true })
  manager.recover('body')
  assert.equal(manager.currentProbePort(), undefined)
  assert.equal(await ready.promise, server.id)
  assert.equal(manager.currentProbePort(), 51003)
  assert.deepEqual(configs.map(config => config.inbounds.at(-1).port), [51002, 51003])
  assert.deepEqual(probes, [['proxy', 51002, 'connect'], ['proxy', 51003, 'connect'], ['body', 51003, 'recovery']])
  assert.deepEqual(proxies, Array(2).fill(['127.0.0.1:' + httpPort, { bypassRu: false }]))
})

for (const [name, opts] of [
  ['прокси с обходом РФ', {}],
  ['прокси без обхода', { bypassRu: false, bypassDomains: [] }],
  ['TUN с исключениями в sing-box', { tunMode: true, bypassDomains }],
]) {
  test('Xray: штатный HTTP-вход, ' + name, async t => {
    const { manager, connect, configs, listens, probes, tun } = fixture(t)
    assert.deepEqual(await connect(opts), { success: true })
    assert.deepEqual(listens, [])
    assert.equal(manager.currentProbePort(), httpPort)
    assert.deepEqual(configs[0], generateConfig(server, { ...opts, tunFrontend: opts.tunMode, httpPort, socksPort }))
    assert.deepEqual(await manager.checkTunnel(t.signal), { ok: true })
    assert.ok(probes.every(([, port]) => port === httpPort))
    if (opts.tunMode) {
      assert.deepEqual(tun, [[socksPort, bypassDomains]])
      assert.deepEqual(probes.map(([mode]) => mode), ['proxy', 'tun', 'tun', 'proxy', 'body'])
    }
  })
}

test('Xray: при ошибке выбора порта не проверяет VPN через пользовательский прокси', async t => {
  const { manager, connect, configs, probes, proxies } = fixture(t, [0, socksPort, httpPort])
  const result = await connect({ bypassDomains })
  assert.equal(result.success, false)
  assert.match(result.error, /порт для проверки VPN/)
  assert.equal(manager.currentProbePort(), undefined)
  assert.deepEqual([configs, probes, proxies], [[], [], []])
})

test('Xray: отмена во время выбора порта не запускает ядро', { timeout: 2500 }, async t => {
  const closing = Promise.withResolvers()
  const { manager, connect, configs, probes, proxies, closed } = fixture(t, [51004], closing.resolve)
  const connecting = connect({ bypassDomains })
  const release = await closing.promise
  const stopped = manager.disconnect()
  release()
  assert.equal((await connecting).success, false)
  await stopped
  assert.deepEqual(closed, [51004])
  assert.deepEqual([configs, probes, proxies], [[], [], []])
  assert.equal(manager.currentProbePort(), undefined)
})
