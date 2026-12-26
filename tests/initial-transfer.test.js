const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')

const primary = { id: 'one', address: '192.0.2.1', port: 443, protocol: 'vless', uuid: 'test' }
const backup = { ...primary, id: 'two', address: '192.0.2.2' }
const httpPort = 18181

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

// Оба менеджера используют настоящие проверки из traffic-probe. Все внешние вызовы подменены.
function fixture(t, singbox) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const checks = [], downloads = [], starts = [], proxies = []
  let config, selected, held, proxy = '', port = 22000
  const byTag = tag => config.outbounds.find(o => o.tag === tag).server
  const configured = () => singbox ? byTag(config.outbounds[0].default) : config.outbounds[0].settings.vnext[0].address
  function spawn() {
    selected = configured()
    starts.push(selected)
    const child = Object.assign(new EventEmitter(), {
      pid: 100 + starts.length, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
      kill() {
        child.exitCode = 0
        selected = null
        queueMicrotask(() => child.emit('exit', 0))
        return true
      },
    })
    if (!singbox) queueMicrotask(() => child.stdout.write('Xray 26.3.27 started\n'))
    return child
  }
  function request({ method, path }, callback) {
    const req = new EventEmitter()
    req.write = data => {
      assert.equal(method, 'PUT')
      assert.equal(path, '/proxies/proxy')
      selected = byTag(JSON.parse(data).name)
    }
    req.end = () => {
      const res = new EventEmitter()
      res.statusCode = method === 'PUT' ? 204 : 200
      if (path !== '/version' && method === 'GET') {
        assert.match(decodeURIComponent(path), /^\/proxies\/proxy\/delay\?.*\/generate_204$/)
        checks.push(selected)
      }
      callback(res)
      if (method === 'GET') res.emit('data', '{"delay":17}')
      res.emit('end')
    }
    return req
  }
  const configName = singbox ? 'singbox-config' : 'xray-config'
  const manager = mocked(singbox ? 'singbox-manager' : 'vpn-manager', {
    ['./' + configName]: mocked(configName, { './subscription-manager': { SUBSCRIPTION_DOMAIN: 'sub.invalid' } }),
    './logger': { verbose() {} }, './tun-manager': {},
    './firewall-guard': { isActive: () => false, remove: async () => true },
    './system-proxy': {
      setProxy(host, port) { proxy = host + ':' + port; proxies.push(proxy); return true },
      getProxyServer: () => proxy, clearProxy() { proxy = '' },
    },
    fs: {
      existsSync: () => true, mkdirSync() {}, unlinkSync() {},
      writeFileSync(file, data) { if (file.endsWith('config.json')) config = JSON.parse(data) },
    },
    child_process: { spawn, execFile(exe, args, opts, done) { done(null) } },
    dns: { promises: { Resolver: class { setServers() {} } } },
    net: {
      isIP: () => 4,
      createServer: () => Object.assign(new EventEmitter(), {
        unref() {}, listen(p, host, ready) { ready() }, address: () => ({ port: ++port }), close: done => done(),
      }),
    },
    http: { request },
  })
  t.after(() => manager.disconnect())

  const session = {
    fromPartition: name => ({
      async setProxy({ proxyRules }) { this.proxy = proxyRules },
      async closeAllConnections() {}, async clearHostResolverCache() {}, async clearCache() {},
      async fetch(url, { signal }) {
        if (url.endsWith('/generate_204')) {
          checks.push(selected)
          return new Response(null, { status: 204 })
        }
        const download = { selected, name, url, signal, proxy: this.proxy, checked: checks.at(-1) }
        downloads.push(download)
        if (held !== selected) return new Response(new Uint8Array(16384))
        // HTTP 200 и первый байт приходят сразу. Остальное тело ждёт завершения или таймаута.
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1))
            download.finish = () => {
              held = null
              controller.enqueue(new Uint8Array(16383))
              controller.close()
            }
          },
        }))
      },
    }),
  }
  const { probeLegacy, probeBody } = mocked('traffic-probe', { electron: { session } })
  async function advance(ms) {
    t.mock.timers.tick(ms)
    await tick()
  }
  async function begin(server) {
    held = server.address
    let settled = false
    const result = manager.connect(server, {
      dataDir: process.env.LIPTON_DATA_DIR, httpPort, servers: [primary, backup],
      bypassDomains: ['cloudflare.com'], probeLegacy, probeBody, verifyTransferOnConnect: true,
    }).finally(() => { settled = true })
    await tick()
    if (singbox && server === primary) await advance(300) // Ожидание готовности ядра.
    assert.equal(settled, false)
    const slot = singbox && server === backup ? 'switch' : 'connect'
    const body = downloads.at(-1)
    assert.equal(body.checked, server.address)
    assert.equal(body.selected, server.address)
    assert.equal(body.name, 'lipton-body-' + slot)
    assert.equal(body.signal.aborted, false)
    const inbound = config.inbounds.find(i => i.tag === 'health-in')
    assert.equal(body.proxy, '127.0.0.1:' + (inbound.listen_port || inbound.port))
    return { result, finish: body.finish }
  }
  async function start() {
    const { result, finish } = await begin(primary)
    finish()
    assert.deepEqual(await result, { success: true })
    assertConnected(primary)
  }
  async function expire() {
    const first = downloads.at(-1)
    await advance(7000)
    const second = downloads.at(-1)
    assert.notEqual(new URL(second.url).hostname, new URL(first.url).hostname)
    assert.equal(second.selected, first.selected)
    assert.ok(first.signal.aborted && !second.signal.aborted)
    await advance(5000)
    assert.ok(second.signal.aborted)
  }
  function assertConnected(server) {
    assert.equal(manager.getStatus(), 'connected')
    assert.equal(manager.currentHttpPort(), httpPort)
    assert.equal(proxy, '127.0.0.1:' + httpPort)
    assert.equal(selected, server.address)
    assert.equal(configured(), server.address)
    if (singbox) assert.deepEqual(starts, [primary.address])
    else assert.equal(manager.currentServer().id, server.id)
  }
  return { manager, start, begin, expire, assertConnected, downloads, proxies, selected: () => selected }
}

for (const core of ['Xray', 'sing-box']) {
  const singbox = core === 'sing-box'

  test(core + ' отклоняет подключение после 204 и зависания обеих загрузок', async t => {
    const f = fixture(t, singbox)
    const { result } = await f.begin(primary)
    assert.equal(f.manager.getStatus(), 'connecting')
    await f.expire()
    const response = await result
    assert.equal(response.success, false)
    assert.match(response.error, /загрузке данных/)
    assert.equal(f.manager.getStatus(), 'disconnected')
    assert.equal(f.manager.currentHttpPort(), undefined)
    assert.equal(f.selected(), null)
    assert.deepEqual(f.proxies, [])
  })

  test(core + ' возвращается к прежнему серверу, если после 204 загрузка зависла', async t => {
    const f = fixture(t, singbox)
    await f.start()
    const { result } = await f.begin(backup)
    await f.expire()
    const response = await result
    assert.equal(response.success, false)
    assert.equal(response.keptPrevious, true)
    f.assertConnected(primary)
    assert.deepEqual(await f.manager.checkTunnel(t.signal, true), { ok: true })
    assert.equal(f.downloads.at(-1).selected, primary.address)
  })

  test(core + ' подтверждает смену сервера только после получения 16 КиБ', async t => {
    const f = fixture(t, singbox)
    await f.start()
    const { result, finish } = await f.begin(backup)
    finish()
    assert.deepEqual(await result, { success: true })
    f.assertConnected(backup)
    assert.deepEqual(await f.manager.checkTunnel(t.signal), { ok: true })
    assert.deepEqual(f.downloads.map(d => d.selected), [primary.address, backup.address])
  })
}
