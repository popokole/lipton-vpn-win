const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { createHealthMonitor } = require('../electron/tunnel-health')

const server = { id: 'one', protocol: 'vless', uuid: 'test', address: 'one.invalid', port: 443 }

function fixture(t) {
  const filename = require.resolve('../electron/vpn-manager')
  const calls = []
  let proxy = ''
  const firewall = {
    prepare: async () => { calls.push('prepare'); return true },
    enableSync: () => { calls.push('lock'); return true },
    enable: async () => { calls.push('update'); return true },
    disable: async () => { calls.push('unlock'); return true },
    remove: async () => { calls.push('remove'); return true },
  }
  const system = {
    setProxy(host, port) {
      calls.push('proxy ' + port)
      proxy = host + ':' + port
      return true
    },
    getProxyServer: () => proxy,
    clearProxy: () => { calls.push('clear'); proxy = '' },
  }
  const tun = {
    resolveEndpoint: async () => '192.0.2.1',
    start: async () => calls.push('tun start'),
    stop: async () => calls.push('tun stop'),
  }
  function spawn() {
    calls.push('start')
    const child = Object.assign(new EventEmitter(), {
      pid: 123, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
      kill() {
        calls.push('stop')
        child.signalCode = 'SIGTERM'
        queueMicrotask(() => child.emit('exit', null, child.signalCode))
        return true
      },
    })
    queueMicrotask(() => child.stdout.write('Xray 26.3.27 started\n'))
    return child
  }
  const mocks = {
    fs: { existsSync: () => true, mkdirSync() {}, writeFileSync() {} },
    child_process: { spawn },
    './tun-manager': tun,
    './firewall-guard': firewall,
    './system-proxy': {
      setProxy: (...args) => system.setProxy(...args),
      getProxyServer: () => system.getProxyServer(),
      clearProxy: () => system.clearProxy(),
    },
  }
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  let manager
  try { manager = require(filename) } finally { Module._load = load }
  t.after(async () => {
    await manager.disconnect()
    delete require.cache[filename]
  })
  const opts = {
    dataDir: process.env.LIPTON_DATA_DIR, retryDelays: [],
    probeLegacy: async (mode, port, signal, slot = 'connect') => calls.push(slot + ' ' + mode),
    onReconnecting: () => calls.push('reconnecting'),
    onReconnected: () => calls.push('reconnected'),
    onKillSwitch: () => calls.push('protected'),
    onGuardFailure: () => calls.push('guard failed'),
    onUnexpectedDisconnect: () => calls.push('disconnected'),
  }
  async function connect(extra) {
    assert.deepEqual(await manager.connect(server, { ...opts, ...extra }), { success: true })
  }
  const notifications = () => calls.filter(c => ['guard failed', 'protected', 'disconnected', 'reconnected'].includes(c))
  return { manager, calls, firewall, system, connect, notifications }
}

test('a stalled transfer fails immediately despite 204s, success restores the normal interval', async t => {
  const { manager, calls, connect } = fixture(t)
  let stalled = true, downloads = 0
  await connect({
    tunMode: true,
    probeBody: async () => { downloads++; if (stalled) throw Error('both transfers stalled') },
  })
  assert.equal(downloads, 0)
  calls.length = 0
  const signal = new AbortController().signal
  assert.deepEqual(await manager.checkTunnel(signal, false), { ok: false, reason: 'body' })
  assert.deepEqual(calls, ['watch tun', 'watch-core proxy'])
  assert.deepEqual(await manager.checkTunnel(signal, true), { ok: false, reason: 'body' })
  stalled = false
  assert.deepEqual(await manager.checkTunnel(signal, true), { ok: true })
  assert.deepEqual(await manager.checkTunnel(signal, false), { ok: true })
  assert.equal(downloads, 3)
})

test('three stalled samples trigger recovery and only a working transfer can restore the VPN', { timeout: 2500 }, async t => {
  const { manager, connect, calls, notifications } = fixture(t)
  const done = Promise.withResolvers()
  await manager.setKillSwitch(true)
  let downloads = 0
  await connect({
    tunMode: true, retryDelays: [0, 0, 0],
    backup: () => ({ ...server, id: 'backup', address: 'backup.invalid' }),
    probeBody: async () => {
      calls.push('body')
      if (++downloads < 6) throw Error('stalled')
    },
    onReconnected: done.resolve, onKillSwitch: () => done.reject(Error('recovery failed')),
  })
  const health = createHealthMonitor({ getCore: () => manager, online: () => true })
  t.after(health.stop)
  await health.sample()
  await health.sample()
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(downloads, 2)
  await health.sample()
  assert.equal(manager.getStatus(), 'reconnecting')
  assert.equal(await done.promise, 'backup')
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(downloads, 6)
  assert.equal(calls.filter(c => c === 'unlock').length, 1)
  assert.deepEqual(calls.slice(-4), ['body', 'tun start', 'unlock', 'connect tun'])
  assert.deepEqual(notifications(), [])
})

test('explicit body recovery keeps the proxy guard until transfers work or the user disconnects', { timeout: 2500 }, async t => {
  const { manager, connect, system, calls, notifications } = fixture(t)
  const done = Promise.withResolvers()
  await manager.setKillSwitch(true)
  await connect({
    retryDelays: [0, 0],
    probeBody: async () => { calls.push('body'); throw Error('stalled') },
    onKillSwitch: done.resolve, onReconnected: () => done.reject(Error('204 only')),
  })
  manager.recover('body')
  await done.promise
  assert.equal(manager.isKillSwitchEngaged(), true)
  assert.equal(system.getProxyServer(), '127.0.0.1:1')
  assert.equal(calls.filter(c => c === 'body').length, 2)
  assert.deepEqual(notifications(), [])
  await manager.disconnect()
  assert.equal(system.getProxyServer(), '')
})

test('unrelated restarts still use the ordinary startup probe', { timeout: 2500 }, async t => {
  const { manager, connect } = fixture(t)
  const done = Promise.withResolvers()
  let downloads = 0
  await connect({
    retryDelays: [0], probeBody: async () => { downloads++; throw Error('stalled') },
    onReconnected: done.resolve, onUnexpectedDisconnect: () => done.reject(Error('unexpected transfer')),
  })
  manager.recover('xray-exit')
  assert.equal(await done.promise, server.id)
  assert.equal(downloads, 0)
})

test('a cancelled watch sample cannot force a transfer on an unrelated traffic recovery', { timeout: 2500 }, async t => {
  const { manager, connect } = fixture(t)
  const done = Promise.withResolvers()
  const check = new AbortController()
  let downloads = 0
  await connect({
    retryDelays: [0],
    probeBody: async () => { downloads++; check.abort(); throw Error('cancelled') },
    onReconnected: done.resolve, onUnexpectedDisconnect: () => done.reject(Error('stale failure')),
  })
  assert.deepEqual(await manager.checkTunnel(check.signal), { ok: true, skipped: true })
  manager.recover('traffic')
  assert.equal(await done.promise, server.id)
  assert.equal(downloads, 1)
})

for (const phase of ['watch', 'recovery']) {
  test('disconnect cancels a pending ' + phase + ' transfer without a late failure or restart', { timeout: 2500 }, async t => {
    const { manager, connect, calls, notifications } = fixture(t)
    const entered = Promise.withResolvers()
    await manager.setKillSwitch(true)
    await connect({
      retryDelays: [0, 0],
      probeBody: async (port, signal) => {
        entered.resolve(signal)
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
    })
    const task = phase === 'watch' ? manager.checkTunnel(new AbortController().signal) : manager.recover('body')
    const signal = await entered.promise
    await manager.disconnect()
    assert.ok(signal.aborted)
    if (phase === 'watch') assert.deepEqual(await task, { ok: true, skipped: true })
    assert.equal(manager.getStatus(), 'disconnected')
    assert.equal(manager.isKillSwitchEngaged(), false)
    assert.deepEqual(notifications(), [])
    assert.equal(calls.filter(c => c === 'start').length, calls.filter(c => c === 'stop').length)
  })
}

for (const mode of ['tun', 'proxy']) {
  test(mode + ' guard failure is explicit, never a protected or generic disconnect', async t => {
    const { manager, connect, firewall, system, notifications } = fixture(t)
    await manager.setKillSwitch(true)
    await connect({ tunMode: mode === 'tun' })
    firewall.enableSync = () => false
    system.setProxy = () => { throw Error('registry unavailable') }
    manager.recover('traffic')
    assert.deepEqual(notifications(), ['guard failed'])
    await tick()
    assert.equal(manager.getStatus(), 'disconnected')
    assert.equal(manager.isKillSwitchEngaged(), false)
    assert.deepEqual(notifications(), ['guard failed'])
  })
}

test('a failed firewall update invalidates an earlier successful lock', { timeout: 2500 }, async t => {
  const { manager, connect, firewall, notifications } = fixture(t)
  const update = Promise.withResolvers()
  firewall.enable = async () => { update.resolve(); throw Error('update failed') }
  await manager.setKillSwitch(true)
  await connect({ tunMode: true, retryDelays: [0] })
  manager.recover('tun-exit')
  await update.promise
  await tick()
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(notifications(), ['guard failed'])
})

test('failure to unlock and re-arm during TUN handoff cannot report recovery or protection', { timeout: 2500 }, async t => {
  const { manager, connect, firewall, notifications } = fixture(t)
  const attempted = Promise.withResolvers()
  await manager.setKillSwitch(true)
  await connect({ tunMode: true, retryDelays: [0] })
  firewall.disable = async () => {
    firewall.enableSync = () => false
    attempted.resolve()
    return false
  }
  manager.recover('tun-exit')
  await attempted.promise
  await tick()
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(notifications(), ['guard failed'])
})

test('disabling and re-enabling protection while offline does not wait for the recovery queue', { timeout: 2500 }, async t => {
  const { manager, connect, firewall, calls, notifications } = fixture(t)
  const waiting = Promise.withResolvers()
  await manager.setKillSwitch(true)
  await connect({ tunMode: true, retryDelays: [0], online: () => { waiting.resolve(); return false } })
  manager.recover('tun-exit')
  await waiting.promise
  await manager.setKillSwitch(false)
  assert.equal(calls.at(-1), 'remove')
  firewall.enableSync = () => { throw Error('lock failed') }
  await manager.setKillSwitch(true)
  assert.deepEqual(notifications(), ['guard failed'])
  assert.equal(manager.isKillSwitchEngaged(), false)
  await manager.disconnect()
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(calls.filter(c => c === 'start').length, 1)
})

test('Windows guard preparation and removal errors reach the active session', { skip: process.platform !== 'win32' }, async t => {
  const { manager, connect, firewall, calls, notifications } = fixture(t)
  await connect({ tunMode: true })
  firewall.prepare = async () => false
  await manager.setKillSwitch(true)
  assert.deepEqual(notifications(), ['guard failed'])
  await manager.setKillSwitch(false)
  firewall.prepare = async () => true
  await manager.setKillSwitch(true)
  firewall.remove = async () => { throw Error('remove failed') }
  await manager.setKillSwitch(false)
  assert.deepEqual(notifications(), ['guard failed', 'guard failed'])
  assert.equal(manager.isKillSwitchEngaged(), false)
  firewall.prepare = async () => { calls.push('prepared again'); return true }
  await manager.setKillSwitch(true)
  assert.equal(calls.at(-1), 'prepared again')
  firewall.remove = async () => true
})

test('disabling during Windows setup removes the pending rule before continuing', {
  skip: process.platform !== 'win32', timeout: 2500,
}, async t => {
  const { manager, connect, firewall, calls, notifications } = fixture(t)
  const started = Promise.withResolvers()
  const prepared = Promise.withResolvers()
  firewall.prepare = async () => { started.resolve(); return prepared.promise }
  await manager.setKillSwitch(true)
  const connecting = connect({ tunMode: true })
  await started.promise
  const disabling = manager.setKillSwitch(false)
  prepared.resolve(true)
  await Promise.all([connecting, disabling])
  assert.ok(calls.includes('remove'))
  manager.recover('traffic')
  await tick()
  assert.ok(!calls.includes('lock'))
  assert.deepEqual(notifications(), ['disconnected'])
})

test('a crash during live Windows rule preparation requires a confirmed lock', {
  skip: process.platform !== 'win32', timeout: 2500,
}, async t => {
  const { manager, connect, firewall, notifications } = fixture(t)
  const started = Promise.withResolvers()
  const prepared = Promise.withResolvers()
  await connect({ tunMode: true })
  firewall.prepare = async () => { started.resolve(); return prepared.promise }
  firewall.enable = async () => false
  const enabling = manager.setKillSwitch(true)
  await started.promise
  manager.recover('tun-exit')
  prepared.resolve(true)
  await enabling
  await tick()
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(notifications(), ['guard failed'])
})

test('an interrupted firewall prepare is cleaned up even if the emergency lock failed', {
  skip: process.platform !== 'win32', timeout: 2500,
}, async t => {
  const { manager, connect, calls, firewall } = fixture(t)
  await connect({ tunMode: true })
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  firewall.prepare = () => { entered.resolve(); return pending.promise }
  firewall.enableSync = () => false
  firewall.enable = async () => false
  const enable = manager.setKillSwitch(true)
  await entered.promise
  manager.recover('tun-exit')
  pending.resolve(true)
  await enable
  await tick()
  const before = calls.length
  await manager.disconnect()
  assert.ok(calls.slice(before).includes('remove'))
})

test('failed unlock and re-arm require a confirmed lock before the next start', { timeout: 2500 }, async t => {
  const { manager, connect, calls, firewall } = fixture(t)
  await manager.setKillSwitch(true)
  await connect({ tunMode: true, retryDelays: [0] })
  const attempted = Promise.withResolvers()
  firewall.disable = async () => {
    firewall.enableSync = () => false
    firewall.enable = async () => false
    attempted.resolve()
    return false
  }
  manager.recover('tun-exit')
  await attempted.promise
  await tick()
  const before = calls.length
  firewall.enable = async () => { calls.push('re-arm'); return false }
  const result = await manager.connect(server, { tunMode: true, retryDelays: [], probeLegacy: async () => {} })
  assert.equal(result.success, false)
  assert.ok(calls.slice(before).includes('re-arm'))
  assert.ok(!calls.slice(before).includes('start'))
})

test('a proxy guard that cannot be removed reports an error even after giving up', async t => {
  const { manager, connect, system, notifications } = fixture(t)
  await manager.setKillSwitch(true)
  await connect()
  manager.recover('xray-exit')
  await tick()
  assert.equal(manager.isKillSwitchEngaged(), true)
  const clear = system.clearProxy
  system.clearProxy = () => {}
  await manager.setKillSwitch(false)
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(notifications(), ['protected', 'guard failed'])
  system.clearProxy = clear
  await manager.disconnect()
  assert.equal(system.getProxyServer(), '')
})
