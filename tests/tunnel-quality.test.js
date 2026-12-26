const assert = require('node:assert/strict')
const test = require('node:test')
const { createHealthMonitor, backupFor } = require('../electron/tunnel-health')

test('interrupted transfers warn once without restarting a healthy connection', async t => {
  const events = []
  const probes = []
  const core = {
    getStatus: () => 'connected',
    checkTunnel: async (_, checkBody) => {
      probes.push(checkBody)
      return probes.length <= 2 ? { ok: false, reason: 'body' } : { ok: true }
    },
    recover: () => events.push('recover'),
  }
  const health = createHealthMonitor({ getCore: () => core, online: () => true, onQuality: x => events.push(x) })
  t.after(health.stop)
  for (let i = 0; i < 3; i++) await health.sample()
  assert.deepEqual(probes, [false, true, true])
  assert.deepEqual(events, ['transfer', null])
})

test('offline time reports network loss and never consumes the recovery budget', async t => {
  const events = []
  let online = false
  const core = {
    getStatus: () => 'connected',
    checkTunnel: async (_, checkBody) => {
      events.push(checkBody ? 'download' : 'short')
      return { ok: true }
    },
    recover: () => events.push('recover'),
  }
  const health = createHealthMonitor({ getCore: () => core, online: () => online, onQuality: x => events.push(x) })
  t.after(health.stop)
  for (let i = 0; i < 5; i++) await health.sample()
  assert.equal(health.issue(), 'offline')
  online = true
  health.changed()
  await health.sample()
  assert.deepEqual(events, ['offline', 'download', null])
})

test('unexpected probe errors count, cancellation does not resurrect warnings', async t => {
  const events = []
  const response = Promise.withResolvers()
  const core = {
    getStatus: () => 'connected',
    checkTunnel: async () => { throw Error('timeout') },
    recover: () => events.push('recover'),
  }
  const health = createHealthMonitor({ getCore: () => core, online: () => true, onQuality: x => events.push(x) })
  t.after(health.stop)
  for (let i = 0; i < 3; i++) await health.sample()
  assert.deepEqual(events, ['checking', 'recover'])
  core.checkTunnel = () => response.promise
  const pending = health.sample()
  health.stop()
  response.reject(Error('cancelled'))
  await pending
  assert.equal(health.issue(), null)
  assert.deepEqual(events, ['checking', 'recover'])
})

test('wake repeats the download and clears the old warning only after a response', async t => {
  const events = []
  const checks = []
  const core = {
    getStatus: () => 'connected',
    checkTunnel: async (_, body) => { checks.push(body); return { ok: checks.length > 1 } },
  }
  const health = createHealthMonitor({ getCore: () => core, online: () => true, onQuality: x => events.push(x) })
  t.after(health.stop)
  await health.sample()
  health.pause()
  assert.equal(health.issue(), 'checking')
  health.changed()
  await health.sample()
  assert.deepEqual(events, ['checking', null])
  health.changed()
  await health.sample()
  await health.sample()
  assert.deepEqual(checks, [false, true, true, false])
})

test('backup excludes known broken transfers and equivalent host names', () => {
  const active = { id: 'a', address: 'primary.example' }
  const spare = { id: 'b', address: 'spare.example' }
  const choose = extra => backupFor([{ servers: [active, { ...spare, ...extra }] }], active, spare.id)
  assert.equal(choose({ address: ' Primary.Example. ' }), null)
  assert.equal(choose({ address: ' ' }), null)
  for (const vpnTest of ['unavailable', 'incomplete']) assert.equal(choose({ vpnTest }), null)
  assert.equal(choose({ vpnTest: 'ok' }).id, 'b')
  assert.equal(choose({}).id, 'b')
})
