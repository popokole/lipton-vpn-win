const assert = require('node:assert/strict')
const test = require('node:test')
const { createHealthMonitor, retryable, backupFor } = require('../electron/tunnel-health')
const { pingAll } = require('../electron/subscription-manager')
const { measureServers } = require('../electron/ping-utils')

test('skip offline checks and require three consecutive failures, reset on success', async () => {
  let recoveries = 0, online = false
  const samples = [false, true, false, false, false]
  const core = { getStatus: () => 'connected', checkTunnel: async () => ({ ok: samples.shift() }), recover: () => recoveries++ }
  const health = createHealthMonitor({ getCore: () => core, online: () => online })
  await health.sample()
  assert.equal(samples.length, 5)
  online = true
  for (let i = 0; i < 4; i++) await health.sample()
  assert.equal(recoveries, 0)
  await health.sample()
  health.stop()
  assert.equal(recoveries, 1)
})

test('wake cancels stale samples, no parallel probes', async () => {
  const pending = Promise.withResolvers()
  let calls = 0, probe
  const core = {
    getStatus: () => 'connected',
    checkTunnel: signal => { calls++; probe = signal; return pending.promise },
  }
  const health = createHealthMonitor({ getCore: () => core, online: () => true })
  const task = health.sample()
  await health.sample()
  assert.equal(calls, 1)
  health.changed()
  assert.ok(probe.aborted)
  pending.resolve({ ok: false })
  await task
  health.stop()
})

test('retry actual DNS/TUN/Xray startup failures, never manual cancellation', () => {
  for (const msg of ['Не удалось определить IPv4-адрес сервера VPN', 'Через VPN-адаптер не проходит трафик', 'Xray завершился до подключения']) {
    assert.equal(retryable(msg), true)
  }
  assert.equal(retryable('Подключение отменено'), false)
})

test('backup uses an independent host and the same subscription only', () => {
  const [a, b, c, d] = ['a', 'A', 'c', 'd'].map((address, id) => ({ address, id }))
  const subs = [{ servers: [a, b, c] }, { servers: [d] }]
  for (const id of [undefined, 0, 1, 3]) assert.equal(backupFor(subs, a, id), null)
  assert.equal(backupFor(subs, a, 2), c)
})

test('measure different keys/transports independently and do not resurrect stale profiles', async () => {
  const a = { id: 'a', network: 'tcp', address: 'x', uuid: 'first' }
  const b = { ...a, id: 'b', network: 'grpc' }
  const c = { ...a, id: 'c', uuid: 'second' }
  let n = 0
  const values = await measureServers([a, b, c], async () => ++n, { samples: 1 })
  assert.equal(n, 3)
  const snapshot = { id: 's', servers: [a, b, c] }
  const fresh = { id: 's', servers: [a, { ...b, port: 444 }] }
  const result = await pingAll(snapshot, () => [fresh], async () => values)
  assert.deepEqual(result.subscriptions[0].servers, [{ ...a, ping: 1, vpnTest: 'ok' }, fresh.servers[1]])
})
