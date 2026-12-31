const assert = require('node:assert/strict')
const test = require('node:test')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { setImmediate: tick } = require('node:timers/promises')
const { createHealthMonitor } = require('../electron/tunnel-health')
const { watchWindowsRoutes, _internal } = require('../electron/windows-route-watcher')

test('Windows chooses the preferred gateway and split routes from synthetic rows only', {
  skip: process.platform !== 'win32',
}, () => {
  const { spawnSync } = require('node:child_process')
  const script = `
    $ErrorActionPreference = 'Stop'
    ${_internal.routeKey}
    $a = [pscustomobject]@{DestinationPrefix='0.0.0.0/0'; InterfaceIndex=7; NextHop='a'; RouteMetric=5; InterfaceMetric=5}
    $b = [pscustomobject]@{DestinationPrefix='0.0.0.0/0'; InterfaceIndex=8; NextHop='b'; RouteMetric=1; InterfaceMetric=15}
    $tun = [pscustomobject]@{DestinationPrefix='128.0.0.0/1'; InterfaceIndex=2; NextHop='tun'}
    $other = [pscustomobject]@{DestinationPrefix='192.0.2.0/24'; InterfaceIndex=9; NextHop='ignore'}
    Get-RouteKey @($a,$b,$tun)
    $b.InterfaceMetric = 14
    Get-RouteKey @($tun,$b,$a,$other)
    $b.InterfaceMetric = 2
    Get-RouteKey @($a,$b,$tun)
    $b.NextHop = 'c'
    Get-RouteKey @($a,$b,$tun)
    Get-RouteKey @($a,$b)
  `
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 8000, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const split = ';128.0.0.0/1/2/tun'
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '0.0.0.0/0/7/a' + split, '0.0.0.0/0/7/a' + split, '0.0.0.0/0/8/b' + split,
    '0.0.0.0/0/8/c' + split, '0.0.0.0/0/8/c',
  ])
})

function fixture(t, ...results) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const watchers = [], checks = [], recoveries = []
  const core = {
    mode: 'tun', status: 'connected', online: true,
    getMode: () => core.mode,
    getStatus: () => core.status,
    checkTunnel(signal, transfer) {
      checks.push({ signal, transfer })
      return results.shift() || { ok: true }
    },
    recover(reason) {
      recoveries.push(reason)
      core.status = 'reconnecting'
      health.stop()
    },
  }
  const health = createHealthMonitor({
    getCore: () => core, online: () => core.online,
    watchRoutes(change) {
      const watcher = { change, stops: 0 }
      watchers.push(watcher)
      return () => watcher.stops++
    },
  })
  t.after(health.stop)
  async function advance(ms) {
    t.mock.timers.tick(ms)
    await tick()
  }
  return { core, health, watchers, checks, recoveries, advance }
}

test('route-only change coalesces with adapter events and verifies the path without restarting', async t => {
  const { health, watchers, checks, recoveries, advance } = fixture(t)
  health.schedule()
  health.schedule()
  assert.equal(watchers.length, 1)
  watchers[0].change()
  await advance(2999)
  health.routeChanged()
  health.hint()
  health.schedule()
  await advance(0)
  assert.equal(checks.length, 0)
  await advance(1)
  for (let i = 0; i < 10; i++) watchers[0].change()
  await advance(14999)
  assert.equal(checks.length, 1)
  await advance(1)
  await advance(45000)
  assert.deepEqual(checks.map(c => c.transfer), [true, true, false])
  assert.deepEqual(recoveries, [])
})

test('route switch cancels stale samples, skipped checks cannot clear verification, three failures recover once', async t => {
  const late = Promise.withResolvers()
  const fail = { ok: false, reason: 'body' }
  const { health, watchers, checks, recoveries, advance } =
    fixture(t, fail, late.promise, { ok: true, skipped: true }, fail, fail, fail)
  health.schedule()
  await health.sample()
  const stale = health.sample()
  watchers[0].change()
  assert.ok(checks[1].signal.aborted)
  await advance(3000)
  late.resolve({ ok: true })
  await stale
  await advance(3000)
  await advance(3000)
  assert.deepEqual(recoveries, [])
  await advance(3000)
  assert.deepEqual(checks.map(c => c.transfer), [false, true, true, true, true, true])
  assert.deepEqual(recoveries, ['traffic'])
  assert.equal(watchers[0].stops, 1)
  watchers[0].change()
  await advance(45000)
  assert.equal(checks.length, 6)
})

test('offline handoff does not consume retries, resume and reconnect reject old notifications', async t => {
  const { core, health, watchers, checks, recoveries, advance } = fixture(t)
  core.mode = 'proxy'
  health.schedule()
  assert.equal(watchers.length, 0)
  health.stop()
  core.mode = 'tun'
  health.schedule()
  core.online = false
  watchers[0].change()
  for (let i = 0; i < 4; i++) await advance(3000)
  assert.equal(health.issue(), 'offline')
  health.pause()
  watchers[0].change()
  health.routeChanged()
  health.hint()
  core.online = true
  await advance(45000)
  assert.equal(checks.length, 0)
  health.changed()
  await advance(3000)
  assert.equal(checks[0].transfer, true)
  assert.equal(health.issue(), null)
  watchers[1].change()
  health.stop()
  health.schedule()
  watchers[1].change()
  await advance(15000)
  assert.equal(checks.length, 1)
  assert.deepEqual(watchers.map(w => w.stops), [1, 1, 0])
  assert.deepEqual(recoveries, [])
})

test('unavailable watcher leaves periodic checks running without retrying spawn', async t => {
  let starts = 0, checks = 0
  const core = { getMode: () => 'tun', getStatus: () => 'connected', checkTunnel() { checks++; return { ok: true } } }
  const health = createHealthMonitor({
    getCore: () => core, online: () => true,
    watchRoutes() { starts++; throw Error('unavailable') },
  })
  t.after(health.stop)
  health.schedule()
  health.schedule()
  await health.sample()
  assert.deepEqual([starts, checks], [1, 1])
})

test('helper accepts only notifications and closes both pipes on stop or spawn failure', () => {
  for (const failed of [false, true]) {
    let changes = 0, kills = 0
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), pid: failed ? undefined : 5,
      exitCode: null, kill() { kills++; throw Error('already exiting') },
    })
    const stop = watchWindowsRoutes(() => changes++, (_exe, args, opts) => {
      assert.equal(opts.windowsHide, true)
      assert.ok(args.includes('-NoProfile'))
      return child
    })
    if (failed) child.emit('error', Error('blocked'))
    child.stdout.emit('data', Buffer.from('!\r\n!'))
    child.stdout.emit('data', Buffer.from('\r\n'))
    stop()
    stop()
    child.stdout.emit('data', Buffer.from('!'))
    assert.ok(child.stdin.destroyed && child.stdout.destroyed)
    assert.equal(changes, failed ? 0 : 1)
    assert.equal(kills, failed ? 0 : 1)
  }
})
