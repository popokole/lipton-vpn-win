const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { createHealthMonitor } = require('../electron/tunnel-health')

const body = { ok: false, reason: 'body' }
const ok = { ok: true }
const failure = { ok: false, reason: 'tunnel' }
const retry = 3000, interval = 45000

function fixture(t, ...results) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const probes = [], recoveries = []
  const core = {
    status: 'connected',
    getStatus: () => core.status,
    checkTunnel(signal, suspect) {
      probes.push({ signal, suspect })
      return results.shift()
    },
    recover: reason => recoveries.push(reason),
  }
  const health = createHealthMonitor({ getCore: () => core, online: () => true, retry, interval })
  t.after(health.stop)
  async function advance(ms) {
    t.mock.timers.tick(ms)
    await tick()
  }
  return { core, health, probes, recoveries, advance }
}

for (const late of [body, ok]) {
  test('cancelled probe returning ' + (late.reason || 'ok') + ' cannot alter a newer failure streak', async t => {
    const old = Promise.withResolvers(), current = Promise.withResolvers()
    const { health, probes, recoveries, advance } = fixture(t, old.promise, failure, failure, current.promise)
    const cancelled = health.sample()
    health.changed()
    assert.ok(probes[0].signal.aborted)
    await advance(retry)
    await advance(retry)
    const active = health.sample()
    // Смена сети требует проверки загрузки даже до первой ошибки на новом маршруте.
    assert.deepEqual(probes.map(p => p.suspect), [false, true, true, true])

    old.resolve(late)
    await cancelled
    await health.sample()
    assert.equal(probes.length, 4)
    assert.equal(probes[3].signal.aborted, false)
    assert.deepEqual(recoveries, [])
    current.resolve(failure)
    await active
    assert.deepEqual(recoveries, ['traffic'])
  })
}

test('body failure then success restores the normal interval and resets the recovery threshold', async t => {
  const { health, probes, recoveries, advance } = fixture(t, body, ok, failure, failure, failure)
  await health.sample()
  await advance(retry - 1)
  assert.equal(probes.length, 1)
  await advance(1)
  assert.deepEqual(probes.map(p => p.suspect), [false, true])
  await advance(interval - 1)
  assert.equal(probes.length, 2)
  await advance(1)
  await advance(retry)
  assert.deepEqual(probes.map(p => p.suspect), [false, true, false, true])
  assert.deepEqual(recoveries, [])
  await advance(retry)
  assert.equal(probes.length, 5)
  assert.deepEqual(recoveries, ['traffic'])
})

test('manual disconnect cancels the third probe and ignores its late failure and subsequent hints', async t => {
  const pending = Promise.withResolvers()
  const { core, health, probes, recoveries, advance } = fixture(t, body, body, pending.promise)
  await health.sample()
  await advance(retry)
  const active = health.sample()
  health.stop()
  assert.ok(probes[2].signal.aborted)
  core.status = 'disconnected'
  pending.resolve(body)
  await active
  await advance(interval)
  assert.equal(probes.length, 3)

  health.hint()
  await advance(0)
  health.changed()
  await advance(retry)
  assert.equal(probes.length, 3)
  assert.deepEqual(recoveries, [])
})

test('manual disconnect clears the queued retry and failure count before a quick reconnect', async t => {
  const { core, health, probes, recoveries, advance } = fixture(t, body, body, failure)
  await health.sample()
  await advance(retry)
  health.stop()
  core.status = 'disconnected'
  await advance(retry - 1)
  core.status = 'connected'
  await advance(1)
  assert.equal(probes.length, 2)
  await health.sample()
  assert.deepEqual(probes.map(p => p.suspect), [false, true, false])
  assert.deepEqual(recoveries, [])
})
