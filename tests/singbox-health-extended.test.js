const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { createHealthMonitor } = require('../electron/tunnel-health')

const primary = { id: 'one', address: '192.0.2.1', protocol: 'vless', port: 443, uuid: 'test' }
const backup = { ...primary, id: 'two', address: '192.0.2.2' }

// Настоящие генератор конфига и монитор. Процессы, файлы, сеть и Windows подменены.
function fixture(t) {
  const filename = require.resolve('../electron/singbox-manager')
  const files = new Map()
  const calls = [], requests = [], starts = []
  let proc, proxy = '', locked = false, port = 22000
  const api = { delay: 200, switch: 204 }
  const system = {
    setProxy(host, port) { proxy = host + ':' + port; calls.push('proxy ' + port); return true },
    getProxyServer: () => proxy,
    clearProxy() { proxy = ''; calls.push('clear') },
  }
  const firewall = {
    isActive: () => locked,
    prepare: async () => { calls.push('prepare'); return true },
    enableSync: () => { calls.push('sync'); locked = true; return true },
    enable: async () => { calls.push('lock'); locked = true; return true },
    disable: async () => { calls.push('unlock'); locked = false; return true },
    remove: async () => { calls.push('remove'); locked = false; return true },
  }
  function spawn(exe, args) {
    assert.equal(args[0], 'run')
    const config = JSON.parse(files.get(args[2]))
    starts.push(config)
    calls.push('start ' + config.outbounds[0].default)
    const child = Object.assign(new EventEmitter(), {
      pid: 100 + starts.length, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
      kill() {
        child.exitCode = 1
        calls.push('exit')
        queueMicrotask(() => child.emit('exit', 1))
        return true
      },
    })
    return proc = child
  }
  function request(options, cb) {
    assert.equal(options.host, '127.0.0.1')
    const { path } = options
    requests.push(path)
    const req = new EventEmitter()
    req.write = data => calls.push('switch ' + JSON.parse(data).name)
    req.end = () => {
      const res = new EventEmitter()
      if (path === '/version') res.statusCode = 200
      else if (path === '/proxies/proxy') res.statusCode = api.switch
      else {
        assert.match(path, /^\/proxies\/(?:proxy|srv-\d+)\/delay\?/)
        res.statusCode = api.delay
      }
      cb(res)
      res.emit('data', '{"delay":17}')
      res.emit('end')
    }
    return req
  }
  const mocks = {
    fs: {
      existsSync: () => true, mkdirSync() {},
      writeFileSync: (file, value) => files.set(file, value), unlinkSync: file => files.delete(file),
    },
    child_process: {
      spawn,
      execFile(exe, args, opts, cb) { assert.equal(args[0], 'check'); cb(null) },
    },
    dns: { promises: { Resolver: class { setServers() {} } } },
    net: {
      isIP: () => 4,
      createServer: () => Object.assign(new EventEmitter(), {
        unref() {}, listen(p, host, cb) { cb() }, address: () => ({ port: ++port }), close: cb => cb(),
      }),
    },
    http: { request },
    './logger': { verbose() {} },
    './firewall-guard': firewall,
    './system-proxy': system,
  }
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  let manager
  try { manager = require(filename) } finally { Module._load = load }
  const timer = global.setTimeout
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 300 ? 0 : ms, ...args))
  t.after(async () => {
    await manager.disconnect()
    delete require.cache[filename]
  })
  const opts = {
    dataDir: process.env.LIPTON_DATA_DIR, httpPort: 18181, servers: [primary, backup], retryDelays: [0, 0, 0],
    onReconnecting: () => calls.push('reconnecting'),
    onReconnected: id => calls.push('connected ' + id),
    onUnexpectedDisconnect: () => calls.push('disconnected'),
    onKillSwitch: () => calls.push('protected'),
  }
  async function connect(extra) {
    assert.deepEqual(await manager.connect(primary, { ...opts, ...extra }), { success: true })
  }
  return { manager, opts, connect, api, requests, calls, starts, system, firewall, child: () => proc }
}

test('proxy: a successful delay cannot hide a failed body or postpone its next check', async t => {
  const { manager, connect } = fixture(t)
  const samples = []
  let stalled = true
  await connect({
    bypassRu: false,
    probeBody: async (port, signal, slot) => {
      samples.push([port, signal.aborted, slot])
      if (stalled) throw Error('both downloads failed')
    },
  })
  assert.deepEqual(samples, [])
  assert.deepEqual(await manager.checkTunnel(), { ok: false, reason: 'body' })
  stalled = false
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.equal(samples.length, 2)
  assert.deepEqual(await manager.checkTunnel(undefined, true), { ok: true })
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 300001)
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.deepEqual(samples, Array(4).fill([18181, false, 'watch']))
})

test('proxy: split routing stays intact and a partial file marks only the selected profile', async t => {
  const { manager, connect, starts, calls, system } = fixture(t)
  const checks = []
  await connect({
    bypassDomains: ['cloudflare.com', 'googleapis.com'],
    probeBody: async (port, signal, slot) => {
      checks.push([port, slot])
      if (slot === 'ping-singbox') throw Error('short body')
    },
  })
  const [mixed, health] = starts[0].inbounds
  assert.equal(mixed.listen_port, 18181)
  assert.equal(system.getProxyServer(), '127.0.0.1:18181')
  assert.notEqual(health.listen_port, 18181)
  assert.equal(health.listen, '127.0.0.1')
  assert.deepEqual(starts[0].route.rules[0], { inbound: [health.tag], outbound: 'proxy' })
  assert.ok(starts[0].route.rules.some(r => r.outbound === 'direct' && r.domain_suffix?.includes('cloudflare.com')))
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  checks.length = 0
  const results = await manager.serverDelays([primary, { ...primary, id: 'alias' }, backup])
  assert.deepEqual(results.one, { ping: 17, vpnTest: 'incomplete' })
  assert.deepEqual(results.alias, results.one)
  assert.equal(results.two, 17)
  assert.deepEqual(checks, [[health.listen_port, 'ping-singbox']])
  assert.equal(calls.some(c => c.startsWith('switch ')), false)
  assert.deepEqual(await manager.serverDelays([backup]), { two: 17 })
  assert.deepEqual(await manager.serverDelays([{ ...backup, vpnTest: 'incomplete' }]), {
    two: { ping: 17, vpnTest: 'incomplete' },
  })
  assert.deepEqual(await manager.serverDelays([{ ...primary, uuid: 'changed' }]), { one: null })
  assert.equal(checks.length, 1)
  assert.equal(await manager.serverDelays([primary], AbortSignal.abort()), null)
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.deepEqual(checks.at(-1), [health.listen_port, 'watch'])
})

test('TUN: three failed samples, two retries, then only a verified backup restores traffic', { timeout: 2500 }, async t => {
  const { manager, connect, calls, starts, firewall, child } = fixture(t)
  const done = Promise.withResolvers(), restarted = Promise.withResolvers()
  const samples = []
  let current
  await connect({
    tunMode: true, strictRoute: false, bypassDomains: ['corp.example'],
    backup: server => { current = server; return backup },
    probeBody: async (port, signal, slot) => {
      samples.push([slot, port, firewall.isActive()])
      if (samples.length < 6) throw Error('stalled')
    },
    onReconnected: id => (starts.length === 4 ? done : restarted).resolve(id),
    onUnexpectedDisconnect: () => done.reject(Error('recovery failed')),
  })
  const health = createHealthMonitor({ getCore: () => manager, online: () => true })
  t.after(health.stop)
  const [tun, probe] = starts[0].inbounds
  assert.equal(tun.type, 'tun')
  assert.equal(tun.strict_route, false)
  assert.equal(probe.listen, '127.0.0.1')
  assert.notEqual(probe.listen_port, 18181)
  assert.deepEqual(starts[0].route.rules[0], { inbound: [probe.tag], outbound: 'proxy' })
  calls.length = 0
  await health.sample()
  await health.sample()
  assert.equal(manager.getStatus(), 'connected')
  await health.sample()
  assert.equal(manager.getStatus(), 'reconnecting')
  manager.recover('traffic')
  assert.equal(await done.promise, backup.id)
  assert.equal(current, primary)
  assert.equal(manager.getMode(), 'tun')
  assert.equal(manager.getStatus(), 'connected')
  assert.deepEqual(samples, [
    ...Array(3).fill(['watch', probe.listen_port, false]),
    ...Array(3).fill(['recovery', probe.listen_port, true]),
  ])
  assert.deepEqual(starts.map(c => c.outbounds[0].default), ['srv-0', 'srv-0', 'srv-0', 'srv-1'])
  assert.deepEqual(starts[3].route, starts[0].route)
  assert.deepEqual(starts[3].inbounds, starts[0].inbounds)
  assert.equal(calls.filter(c => c === 'reconnecting').length, 1)
  assert.equal(calls.filter(c => c === 'unlock').length, 1)
  assert.equal(calls.some(c => c.startsWith('proxy ')), false)
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  child().kill()
  assert.equal(await restarted.promise, backup.id)
  assert.equal(starts.at(-1).outbounds[0].default, 'srv-1')
  assert.equal(samples.length, 6)
})

test('a failed delay never probes direct or kills the process on its own', async t => {
  const { manager, api, requests, connect, calls, starts } = fixture(t)
  await connect({ tunMode: true })
  assert.equal(starts[0].inbounds.length, 1)
  api.delay = 503
  requests.length = 0
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await manager.checkTunnel(undefined, true), { ok: false, reason: 'tunnel' })
  }
  assert.equal(requests.length, 4)
  assert.equal(calls.includes('exit'), false)
  assert.equal(manager.getStatus(), 'connected')
})

test('a failed switch rolls back to the original selector and its health checks', async t => {
  const { manager, opts, api, calls, starts, connect } = fixture(t)
  let samples = 0
  await connect({ probeBody: async () => { samples++ } })
  api.delay = 500
  const result = await manager.connect(backup, { ...opts, probeBody: async () => { throw Error('wrong server') } })
  assert.equal(result.keptPrevious, true)
  assert.deepEqual(calls.slice(-2), ['switch srv-1', 'switch srv-0'])
  api.delay = 200
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.equal(samples, 1)
  assert.equal(starts.length, 1)
})

test('a refused temporary guard leaves the running TUN in place', { timeout: 2500 }, async t => {
  const { manager, connect, calls, firewall } = fixture(t)
  const refused = Promise.withResolvers()
  await connect({ tunMode: true, onGuardFailure: refused.resolve })
  firewall.enable = async () => false
  manager.recover('traffic')
  await refused.promise
  assert.ok(!calls.includes('exit'))
  assert.ok(!calls.includes('connected one'))
  assert.equal(manager.isKillSwitchEngaged(), false)
})

test('a changed backup profile is not selected by a stale tag, 204 alone cannot clear the guard', { timeout: 2500 }, async t => {
  const { manager, connect, starts, system } = fixture(t)
  const done = Promise.withResolvers()
  let attempts = 0
  manager.setKillSwitch(true)
  await connect({
    backup: () => ({ ...backup, uuid: 'replaced' }),
    probeBody: async () => { attempts++; throw Error('short body') },
    onKillSwitch: done.resolve, onReconnected: () => done.reject(Error('204 only')),
  })
  manager.recover('body')
  await done.promise
  assert.equal(attempts, 3)
  assert.ok(starts.every(c => c.outbounds[0].default === 'srv-0'))
  assert.equal(system.getProxyServer(), '127.0.0.1:1')
  assert.equal(manager.isKillSwitchEngaged(), true)
  assert.equal(manager.getStatus(), 'disconnected')
})

test('a failed proxy guard is reported as an error after retries are exhausted', { timeout: 2500 }, async t => {
  const { manager, connect, system, calls } = fixture(t)
  const refused = Promise.withResolvers()
  manager.setKillSwitch(true)
  await connect({ retryDelays: [], onGuardFailure: refused.resolve })
  system.setProxy = () => false
  manager.recover('traffic')
  await refused.promise
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.ok(!calls.includes('protected'))
})

for (const phase of ['watch', 'recovery']) {
  test('disconnect cancels a pending ' + phase + ' download without a stale status', { timeout: 2500 }, async t => {
    const { manager, connect, calls } = fixture(t)
    const entered = Promise.withResolvers()
    await connect({
      probeBody: async (port, signal, slot) => {
        entered.resolve({ signal, slot })
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
    })
    const task = phase === 'watch' ? manager.checkTunnel() : manager.recover('body')
    const { signal, slot } = await entered.promise
    assert.equal(slot, phase)
    await manager.disconnect()
    if (task) assert.deepEqual(await task, { ok: true, skipped: true })
    await tick()
    assert.ok(signal.aborted)
    assert.equal(manager.getStatus(), 'disconnected')
    assert.equal(calls.filter(c => c.startsWith('start ')).length, calls.filter(c => c === 'exit').length)
    assert.ok(!calls.some(c => /^(connected |disconnected|protected)/.test(c)))
  })
}

test('an offline wait consumes no starts and can be cancelled', { timeout: 2500 }, async t => {
  const { manager, connect, starts } = fixture(t)
  const offline = Promise.withResolvers()
  await connect({ online: () => { offline.resolve(); return false } })
  manager.recover('traffic')
  await offline.promise
  await manager.disconnect()
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(starts.length, 1)
})

test('a process exit cancels only its own recovery download', { timeout: 2500 }, async t => {
  const { manager, connect, child, starts } = fixture(t)
  const done = Promise.withResolvers()
  const signals = []
  await connect({
    retryDelays: [0, 0],
    probeBody: async (port, signal) => {
      signals.push(signal)
      if (signals.length === 1) {
        child().kill()
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
    },
    onReconnected: done.resolve, onUnexpectedDisconnect: () => done.reject(Error('cancelled the supervisor')),
  })
  manager.recover('body')
  assert.equal(await done.promise, primary.id)
  assert.equal(starts.length, 3)
  assert.deepEqual(signals.map(s => s.aborted), [true, false])
})

test('a new connection supersedes a pending backup without late recovery callbacks', { timeout: 2500 }, async t => {
  const { manager, connect, opts, starts, calls } = fixture(t)
  const entered = Promise.withResolvers()
  await connect({
    backup: () => backup,
    probeBody: async (port, signal) => {
      if (starts.length < 4) throw Error('short body')
      entered.resolve(signal)
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  manager.recover('body')
  const signal = await entered.promise
  assert.equal(starts[3].outbounds[0].default, 'srv-1')
  assert.deepEqual(await manager.connect(primary, opts), { success: true })
  await tick()
  assert.ok(signal.aborted)
  assert.equal(starts.length, 5)
  assert.equal(starts[4].outbounds[0].default, 'srv-0')
  assert.equal(manager.getStatus(), 'connected')
  assert.ok(!calls.some(c => /^(connected |disconnected|protected)/.test(c)))
})

test('hot switch keeps the TUN listener and discards results from the previous server', async t => {
  const { manager, connect, opts, starts, calls } = fixture(t)
  const entered = Promise.withResolvers(), late = Promise.withResolvers()
  await connect({ tunMode: true, probeBody: async (port, signal) => { entered.resolve(signal); await late.promise } })
  const sample = manager.checkTunnel()
  const signal = await entered.promise
  const ports = []
  const result = await manager.connect(backup, { ...opts, tunMode: true, probeBody: async port => ports.push(port) })
  assert.deepEqual(result, { success: true })
  assert.ok(signal.aborted)
  late.reject(Error('late failure'))
  assert.deepEqual(await sample, { ok: true, skipped: true })
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.deepEqual(ports, [starts[0].inbounds[1].listen_port])
  assert.equal(starts.length, 1)
  assert.equal(calls.at(-1), 'switch srv-1')
})

test('neither a failed system proxy nor a dead process is reported as connected', async t => {
  const { manager, opts, system, firewall, child } = fixture(t)
  system.setProxy = () => false
  assert.equal((await manager.connect(primary, opts)).success, false)
  assert.equal(manager.getStatus(), 'disconnected')
  firewall.disable = async () => { child().kill(); await tick(); return true }
  assert.equal((await manager.connect(primary, { ...opts, tunMode: true })).success, false)
  assert.equal(manager.getStatus(), 'disconnected')
})
