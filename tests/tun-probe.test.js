const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const { setImmediate: tick } = require('node:timers/promises')
const { files, quick } = require('../electron/tun-targets')
const { messages, tunError } = require('../electron/tun-transfer')
const { retryable } = require('../electron/tunnel-health')

const ok = async () => {}
const pending = () => new Promise(() => {})
const address = '104.16.132.229'

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const log = t.mock.method(console, 'warn', () => {})
  const state = {
    route: ok, resolve: async () => [{ address }], receive: ok,
    log, calls: [], lookups: [], routes: [],
  }
  const mocks = {
    './tun-route': {
      hasTunAddress() { return state.adapter?.() ?? true },
      async assertTunRoute(ip, signal) {
        signal.throwIfAborted()
        state.routes.push(ip)
        await state.route(ip, signal)
        return '172.19.0.1'
      },
    },
    'node:dns': { promises: {
      lookup(name, options) {
        state.lookups.push(name)
        assert.deepEqual(options, { family: 4, all: true })
        return state.resolve(name)
      },
    } },
    './tun-transfer': {
      messages, tunError,
      download(target, ip, signal, onBody) {
        state.calls.push({ target, ip, signal })
        return state.receive(target, ip, signal, onBody)
      },
    },
  }
  const id = require.resolve('../electron/tun-probe')
  const original = Module._load
  delete require.cache[id]
  Module._load = function (name, parent, ...args) {
    if (parent?.filename === id && Object.hasOwn(mocks, name)) return mocks[name]
    return original.call(this, name, parent, ...args)
  }
  try {
    state.run = require(id).probeTun
    state.prepare = require(id).waitForTunAdapter
  } finally {
    Module._load = original
    delete require.cache[id]
  }
  state.advance = async ms => { t.mock.timers.tick(ms); await tick() }
  return state
}

test('TUN: protected address wait and transfer share a single 12 second deadline', async t => {
  const f = fixture(t)
  let now = 100
  t.mock.method(performance, 'now', () => now)
  f.adapter = () => now >= 11100
  const signal = new AbortController().signal
  const waiting = f.prepare(signal)
  await tick()
  now += 11000
  await f.advance(11000)
  const deadline = await waiting
  assert.equal(deadline, 12100)
  assert.equal(f.lookups.length, 0)
  assert.equal(f.routes.length, 0)
  f.receive = pending
  const failed = assert.rejects(f.run({ deadline, signal }), { code: 'TUN_HTTPS', reason: 'timeout' })
  await tick()
  await f.advance(1000)
  await failed
  assert.equal(f.calls.length, 1)
  assert.ok(f.calls[0].signal.aborted)
})

test('TUN: if adapter never appears or guard release runs late, do not send traffic', async t => {
  const f = fixture(t)
  let now = 100
  t.mock.method(performance, 'now', () => now)
  f.adapter = () => { throw Error('OS interface list transiently unavailable') }
  const waiting = assert.rejects(f.prepare(new AbortController().signal), { code: 'TUN_ROUTE', reason: 'adapter' })
  now += 12000
  await f.advance(12000)
  await waiting
  await assert.rejects(f.run({ deadline: now - 1 }), { code: 'TUN_ROUTE' })
  assert.equal(f.lookups.length, 0)
  assert.equal(f.routes.length, 0)
})

test('TUN: protected wait is interrupted by explicit cancellation', async t => {
  const f = fixture(t)
  f.adapter = () => false
  const ctrl = new AbortController()
  const waiting = assert.rejects(f.prepare(ctrl.signal), { name: 'AbortError' })
  await tick()
  ctrl.abort()
  await waiting
  assert.equal(f.lookups.length, 0)
})

test('TUN: waits for real route before DNS and checks destination before and after transfer', async t => {
  const f = fixture(t)
  let ready = false
  f.route = async () => { if (!ready) throw tunError('TUN_ROUTE', 'adapter') }
  const result = f.run()
  await tick()
  await f.advance(5400)
  assert.equal(f.lookups.length, 0)
  assert.equal(f.calls.length, 0)
  ready = true
  await f.advance(200)
  await result
  assert.deepEqual(f.routes.slice(-2), [address, address])
  assert.deepEqual(f.calls.map(c => c.target), [files[0]])
  await f.advance(20000)
  assert.equal(f.lookups.length, 1)
  assert.equal(f.log.mock.callCount(), 0)
})

test('TUN: no traffic is sent when Windows would use Ethernet', async t => {
  const f = fixture(t)
  f.route = async () => { throw Error('Ethernet') }
  const failed = assert.rejects(f.run(), { code: 'TUN_ROUTE', reason: 'timeout' })
  await tick()
  await f.advance(11999)
  assert.equal(f.log.mock.callCount(), 0)
  await f.advance(1)
  await failed
  assert.deepEqual([f.lookups.length, f.calls.length], [0, 0])
})

test('TUN: a real file is mandatory at startup even if a 204 site is up', async t => {
  const f = fixture(t)
  f.receive = async (target, ip, signal, onBody) => {
    onBody()
    throw tunError('TUN_TRANSFER', 'truncated')
  }
  const failed = assert.rejects(f.run(), { code: 'TUN_TRANSFER', reason: 'truncated' })
  for (let round = 0; round < 3; round++) {
    await tick()
    await f.advance(3200)
    if (round < 2) await f.advance(450)
  }
  await failed
  assert.equal(f.calls.length, 9)
  assert.ok(f.calls.every(c => files.includes(c.target)))
  assert.equal(f.log.mock.callCount(), 1)
})

test('TUN: stalled first source does not prevent success of an independent file', async t => {
  const f = fixture(t)
  f.receive = target => target === files[0] ? pending() : ok()
  const result = f.run({ slot: 'recovery' })
  await tick()
  await f.advance(1299)
  assert.equal(f.calls.length, 1)
  await f.advance(1)
  await result
  assert.deepEqual(f.calls.map(c => c.target), files.slice(0, 2))
  assert.ok(f.calls.every(c => c.signal.aborted))
  await f.advance(12000)
  assert.equal(f.calls.length, 2)
})

test('TUN: a stalled body plus two DNS failures triggers a verified retry on a new address', async t => {
  const f = fixture(t)
  const second = '104.16.132.230'
  f.resolve = async name => {
    if (name !== new URL(files[0].url).hostname) throw Error('DNS')
    return [{ address }, { address }, { address: second }]
  }
  f.receive = (target, ip, signal, onBody) => {
    onBody()
    return ip === second ? ok() : pending()
  }
  const result = f.run()
  await tick()
  await f.advance(5499)
  assert.equal(f.lookups.length, 3)
  assert.equal(f.calls.length, 1)
  await f.advance(1)
  await result
  assert.deepEqual(f.calls.map(c => c.ip), [address, second])
  assert.deepEqual(f.routes.slice(-2), [second, second])
  assert.ok(f.calls.every(c => c.signal.aborted))
  await f.advance(12000)
  assert.equal(f.lookups.length, 4)
})

test('TUN: repeated stalls stay within one deadline and report transfer timeout', async t => {
  const f = fixture(t)
  f.receive = (target, ip, signal, onBody) => { onBody(); return pending() }
  const result = assert.rejects(f.run(), { code: 'TUN_TRANSFER', reason: 'timeout', message: /время загрузки/ })
  await tick()
  await f.advance(5500)
  await f.advance(3200)
  assert.equal(f.calls.length, 6)
  await f.advance(3300)
  await result
  assert.ok(f.calls.every(c => c.signal.aborted))
  assert.equal(f.log.mock.calls[0].arguments.at(-1), 2)
})

test('TUN: cancellation stops the retry and original requests together', async t => {
  const f = fixture(t)
  const controller = new AbortController()
  f.receive = pending
  const p = assert.rejects(f.run({ signal: controller.signal, transfer: false }), { name: 'AbortError' })
  await tick()
  await f.advance(5500)
  assert.deepEqual(f.calls.map(c => c.target), [...quick, files[0]])
  controller.abort()
  await p
  await f.advance(12000)
  assert.equal(f.calls.length, 4)
  assert.ok(f.calls.every(c => c.signal.aborted))
  assert.equal(f.log.mock.callCount(), 0)
})

test('TUN: late success is allowed past five seconds, up to the shared budget', async t => {
  const f = fixture(t)
  const slow = Promise.withResolvers()
  f.receive = () => f.calls.length === 1 ? slow.promise : pending()
  const p = f.run({ slot: 'connect' })
  await tick()
  await f.advance(11500)
  assert.equal(f.calls.length, 4)
  slow.resolve()
  await p
  assert.equal(f.log.mock.callCount(), 0)
})

test('TUN: quick checks use full transfer on retry when both 204 sites and text endpoint fail', async t => {
  const f = fixture(t)
  f.receive = async target => { if (quick.includes(target)) throw tunError('TUN_HTTPS', 'response') }
  const p = f.run({ slot: 'watch', transfer: false })
  await tick()
  await f.advance(3200)
  assert.deepEqual(f.calls.map(c => c.target), quick)
  await f.advance(450)
  await p
  assert.equal(f.calls.at(-1).target, files[0])
})

for (const stage of ['TUN_DNS', 'TUN_ROUTE', 'TUN_HTTPS', 'TUN_TRANSFER']) {
  test('TUN: single deadline and sanitized error for ' + stage, async t => {
    const f = fixture(t)
    if (stage === 'TUN_DNS') f.resolve = pending
    if (stage === 'TUN_ROUTE') f.route = ip => ip === address ? pending() : ok()
    if (stage === 'TUN_HTTPS') f.receive = pending
    if (stage === 'TUN_TRANSFER') f.receive = (target, ip, signal, onBody) => { onBody(); return pending() }
    const p = assert.rejects(f.run({ slot: 'invalid-private-url' }), { code: stage, reason: 'timeout' })
    await tick()
    await f.advance(3300)
    await f.advance(8700)
    await p
    if (stage === 'TUN_DNS' || stage === 'TUN_ROUTE') assert.equal(f.calls.length, 0)
    assert.equal(f.log.mock.callCount(), 1)
    assert.doesNotMatch(JSON.stringify(f.log.mock.calls[0].arguments), /private|104\.16|http:|https:|jquery|cloudflare/i)
    assert.equal(retryable('translated', stage), true)
    assert.equal(retryable('translated', 'TUN_UNEXPECTED'), false)
  })
}

test('TUN: late DNS cannot open a socket after user cancellation', async t => {
  const f = fixture(t)
  const lookup = Promise.withResolvers(), ctrl = new AbortController()
  f.resolve = () => lookup.promise
  const reason = new Error('смена сервера')
  const result = assert.rejects(f.run({ signal: ctrl.signal }), error => error === reason)
  await tick()
  ctrl.abort(reason)
  await result
  lookup.resolve([{ address }])
  await f.advance(24000)
  assert.equal(f.lookups.length, 1)
  assert.equal(f.calls.length, 0)
  assert.equal(f.log.mock.callCount(), 0)
})

test('TUN: abort interrupts an unfinished download and cancels all delayed requests', async t => {
  const f = fixture(t)
  f.receive = pending
  const ctrl = new AbortController()
  const result = assert.rejects(f.run({ signal: ctrl.signal }), { name: 'AbortError' })
  await tick()
  ctrl.abort()
  await result
  await f.advance(20000)
  assert.equal(f.calls.length, 1)
  assert.ok(f.calls[0].signal.aborted)
  assert.equal(f.log.mock.callCount(), 0)
})

test('TUN: private answers and local blocks cannot generate successful requests', async t => {
  const f = fixture(t)
  f.resolve = async () => ['0.0.0.0', '127.0.0.1', '10.10.0.1', '100.64.0.3', '172.19.0.2',
    '169.254.1.1', '192.168.10.1', '192.0.2.34', '198.19.1.1', '224.0.0.1', '::1'].map(address => ({ address }))
  const p = assert.rejects(f.run(), { code: 'TUN_DNS', reason: 'no-public-ip' })
  await tick()
  for (let i = 0; i < 3; i++) {
    await f.advance(3200)
    if (i < 2) await f.advance(450)
  }
  await p
  assert.equal(f.calls.length, 0)
})

test('TUN: no success when the path moves off LiptonTUN during a download', async t => {
  const f = fixture(t)
  let authorized = true
  f.receive = async () => { authorized = false }
  f.route = async () => { if (!authorized) throw tunError('TUN_ROUTE', 'route') }
  const p = assert.rejects(f.run(), { code: 'TUN_ROUTE' })
  await tick()
  await f.advance(3200)
  await f.advance(450)
  await f.advance(8350)
  await p
  assert.equal(f.calls.length, 1)
  assert.equal(f.lookups.length, 1)
})

test('TUN: a backup cannot start DNS after the adapter disappears during stagger', async t => {
  const f = fixture(t)
  let up = true
  f.route = async () => { if (!up) throw tunError('TUN_ROUTE', 'adapter') }
  f.receive = target => target === files[0] ? pending() : ok()
  const check = f.run()
  await tick()
  up = false
  await f.advance(3350)
  assert.equal(f.lookups.length, 1)
  assert.equal(f.calls.length, 1)
  up = true
  await f.advance(200)
  await check
  assert.ok(f.calls.length > 1)
  assert.ok(f.calls.every(c => c.signal.aborted))
})
