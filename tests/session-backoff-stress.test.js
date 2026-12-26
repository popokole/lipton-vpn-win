const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')

const [primary, other, backup, foreign] = ['primary', 'other', 'backup', 'foreign']
  .map(id => ({ id, address: id + '.invalid' }))
const subscriptions = [{ servers: [primary, other, backup] }, { servers: [foreign] }]

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const starts = [], events = []
  let child, target, proxy = ''
  function spawn() {
    starts.push(target)
    const proc = Object.assign(new EventEmitter(), {
      pid: starts.length, exitCode: null, signalCode: null,
      stdout: new PassThrough(), stderr: new PassThrough(),
      kill() {
        proc.signalCode = 'SIGTERM'
        queueMicrotask(() => proc.emit('exit', null, proc.signalCode))
        return true
      },
    })
    queueMicrotask(() => proc.stdout.write('Xray 26.3.27 started\n'))
    child = proc
    return proc
  }
  const mocks = {
    fs: { existsSync: () => true, mkdirSync() {}, writeFileSync() {} },
    child_process: { spawn },
    './xray-config': { generateConfig(server) { target = server.id; return {} } },
    './tun-manager': {},
    './firewall-guard': {},
    './system-proxy': {
      setProxy(host, port) { proxy = host + ':' + port; return true },
      getProxyServer: () => proxy,
      clearProxy() { proxy = '' },
    },
  }
  // Both modules capture timers/promises at load time. Keep their clocks local to this test.
  const filename = require.resolve('../electron/vpn-manager')
  const health = require.resolve('../electron/tunnel-health')
  const saved = new Map([filename, health].map(id => [id, require.cache[id]]))
  const load = Module._load
  let manager, backupFor
  try {
    for (const id of saved.keys()) delete require.cache[id]
    Module._load = function (id, parent, ...args) {
      if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
      return load.call(this, id, parent, ...args)
    }
    manager = require(filename)
    backupFor = require(health).backupFor
  } finally {
    Module._load = load
    for (const [id, cached] of saved) {
      if (cached) require.cache[id] = cached
      else delete require.cache[id]
    }
  }
  t.after(() => manager.disconnect())

  async function connect(server, extra) {
    const result = await manager.connect(server, {
      dataDir: process.env.LIPTON_DATA_DIR,
      probeLegacy: async () => {},
      onReconnecting: () => events.push('reconnecting'),
      onReconnected: id => events.push('connected ' + id),
      onUnexpectedDisconnect: () => events.push('disconnected'),
      ...extra,
    })
    assert.deepEqual(result, { success: true })
  }
  async function crash() {
    assert.equal(manager.getStatus(), 'connected')
    child.exitCode = 1
    child.emit('exit', 1)
    await tick()
    assert.equal(manager.getStatus(), 'reconnecting')
  }
  async function advance(ms) {
    t.mock.timers.tick(ms)
    await tick()
  }
  const selected = (server, id) => backupFor(subscriptions, server, id)
  return { manager, starts, events, connect, crash, advance, selected, proxy: () => proxy }
}

test('network return after a cancelled reconnect cannot revive Xray or reapply the proxy', async t => {
  const { manager, starts, events, connect, crash, advance, proxy } = fixture(t)
  let online = false, polls = 0
  await connect(primary, { online: () => { polls++; return online } })
  await crash()
  await advance(1000)
  await advance(3000)
  assert.equal(polls, 2)
  await manager.disconnect()
  online = true
  await advance(3000)
  await advance(60000)
  assert.equal(polls, 2)
  assert.deepEqual(starts, ['primary'])
  assert.deepEqual(events, ['reconnecting'])
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.currentServer(), undefined)
  assert.equal(proxy(), '')
})

test('short-lived successful restarts share one crash limit despite concurrent recovery hints', async t => {
  const { manager, starts, events, connect, crash, advance, proxy } = fixture(t)
  await connect(primary)
  for (let i = 0; i < 6; i++) {
    await crash()
    for (let n = 0; n < 20; n++) manager.recover('traffic')
    await advance(999)
    assert.equal(starts.length, i + 1)
    await advance(1)
    if (i < 5) assert.equal(manager.getStatus(), 'connected')
  }
  assert.equal(manager.getStatus(), 'disconnected')
  await advance(120000)
  assert.equal(starts.length, 6)
  assert.deepEqual(events, [
    ...Array(5).fill(['reconnecting', 'connected primary']).flat(),
    'reconnecting', 'disconnected',
  ])
  assert.equal(proxy(), '')
})

test('retries ignore a foreign backup, use the new explicit choice and keep it after another crash', async t => {
  const { manager, starts, events, connect, crash, advance, selected } = fixture(t)
  const choices = []
  let backupId = foreign.id
  await connect(primary, {
    backup: current => {
      choices.push([current.id, backupId])
      return selected(current, backupId)
    },
    probeLegacy: async () => {
      if (starts.length > 1 && starts.at(-1) === primary.id) throw Error('timeout')
    },
  })
  await crash()
  for (const ms of [1000, 3000, 5000, 10000]) await advance(ms)
  assert.deepEqual(choices, [['primary', 'foreign']])
  assert.deepEqual(starts, Array(5).fill(primary.id))
  assert.deepEqual(events, ['reconnecting'])
  backupId = backup.id
  await advance(19999)
  assert.equal(starts.length, 5)
  await advance(1)
  assert.deepEqual(choices, [['primary', 'foreign'], ['primary', 'backup']])
  assert.equal(manager.currentServer().id, backup.id)
  assert.deepEqual(events, ['reconnecting', 'connected backup'])
  // The fifth retry was at 39s. At 61s only the first restart leaves the rolling minute.
  await advance(21000)
  await crash()
  await advance(1000)
  assert.deepEqual(starts.slice(5), ['backup', 'backup'])
  assert.equal(events.at(-1), 'connected backup')
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(manager.currentServer().id, backup.id)
})

test('manual switch to the selected subscription backup supersedes a pending primary retry', async t => {
  const { manager, starts, events, connect, crash, advance, selected } = fixture(t)
  await connect(primary, { probeLegacy: async () => { if (starts.length > 1) throw Error('timeout') } })
  await crash()
  await advance(1000)
  await advance(2999)
  assert.equal(manager.getStatus(), 'reconnecting')
  await connect(selected(primary, backup.id))
  await advance(1)
  await advance(60000)
  assert.deepEqual(starts, ['primary', 'primary', 'backup'])
  assert.deepEqual(events, ['reconnecting'])
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(manager.currentServer().id, backup.id)
})
