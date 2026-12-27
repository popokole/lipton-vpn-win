const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { createReporter, trackUpdates, reasonFor, postEvent, newer } = require('../electron/update-stats')

function testToken(acc) {
  return 'test.' + Buffer.from(JSON.stringify({ acc })).toString('base64url') + '.not-a-signature'
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lipton-updates-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const sent = []
  const f = {
    dir, sent, time: 1000000, token: testToken('one'), online: true,
    report(version = '2.3.2') {
      return createReporter({ dir, version, now: () => f.time, access: () => f.token,
        send: async (token, body) => {
          assert.equal(token, f.token)
          if (!f.online) throw new Error('test network is offline')
          sent.push(body)
          return true
        } })
    },
    receipt: path.join(dir, 'upgrade-2.3.2.txt'),
    state: path.join(dir, 'update-events.json'),
  }
  return f
}

test('legacy 2.2.21 receipt is consumed once and only after the new version starts', async t => {
  const f = fixture(t)
  fs.writeFileSync(f.receipt, '2.2.21|2.3.2|installed')
  const old = f.report('2.2.21')
  old.startup()
  await old.flush()
  assert.equal(f.sent.length, 0)
  for (let i = 0; i < 3; i++) {
    const current = f.report()
    current.startup()
    await current.flush()
  }
  assert.deepEqual(f.sent, [{ from: '2.2.21', to: '2.3.2', event: 'installed' }])
  assert.equal(fs.existsSync(f.receipt), false)
})

test('fresh install, same version, downgrade, wrong target and untrusted fields are ignored', async t => {
  const f = fixture(t)
  for (const receipt of ['', '2.3.2|2.3.2|installed', '2.3.3|2.3.2|installed',
    '2.2.21|2.3.4|installed', '2.2.21|2.3.2|downloaded', 'x'.repeat(100)]) {
    if (receipt) fs.writeFileSync(f.receipt, receipt)
    const r = f.report()
    r.startup()
    await r.flush()
  }
  assert.equal(f.sent.length, 0)
  assert.ok(newer('2.2.21', '2.3.2'))
  assert.ok(newer('2.3.9', '2.3.10'))
})

test('manual upgrade is classified separately and survives offline restart', async t => {
  const f = fixture(t)
  fs.writeFileSync(f.receipt, '2.2.21|2.3.2|manual_installed')
  f.online = false
  let r = f.report()
  r.startup()
  await r.flush()
  assert.equal(f.sent.length, 0)
  assert.equal(fs.readFileSync(f.state, 'utf8').includes(f.token), false)
  f.online = true
  r = f.report()
  r.startup()
  await Promise.all([r.flush(), r.flush(), r.flush()])
  assert.deepEqual(f.sent, [{ from: '2.2.21', to: '2.3.2', event: 'manual_installed' }])
})

test('retry queue is bounded and never travels to another account', async t => {
  const f = fixture(t)
  f.online = false
  const r = f.report()
  for (let i = 0; i < 25; ++i) await r.record('downloaded', '2.4.' + i)
  assert.equal(JSON.parse(fs.readFileSync(f.state)).queue.length, 16)
  f.token = testToken('two')
  f.online = true
  const r2 = f.report()
  r2.startup()
  await r2.flush()
  assert.equal(f.sent.length, 0)
})

test('download, exit and verified next launch are separate steps', async t => {
  const f = fixture(t)
  const app = new EventEmitter()
  const updater = Object.assign(new EventEmitter(), { autoInstallOnAppQuit: true })
  const r = f.report()
  const install = trackUpdates({ updater, app, reporter: r })
  t.after(() => app.emit('quit', null, 0))
  updater.emit('checking-for-update')
  updater.emit('update-available', { version: '2.3.3' })
  updater.emit('update-downloaded', { version: '2.3.3' })
  await r.flush()
  assert.deepEqual(f.sent.map(x => x.event), ['downloaded'])
  install()
  app.emit('quit', null, 0)
  assert.equal(f.sent.length, 1)
  const r2 = f.report('2.3.3')
  r2.startup()
  await r2.flush()
  assert.deepEqual(f.sent.map(x => x.event), ['downloaded', 'installed'])
})

test('an immediate reopen does not report failure or success, a later old build does', async t => {
  for (const [seconds, expected] of [[15, 0], [300, 1]]) {
    const f = fixture(t)
    f.report().handoff('2.4.0')
    f.time += seconds * 1000
    const next = f.report()
    next.startup()
    await next.flush()
    assert.equal(f.sent.length, expected)
    if (expected) assert.equal(f.sent[0].reason, 'not_applied')
  }
})

test('a quick reopen keeps the handoff until the version is known, with a seven day limit', async t => {
  for (const [version, days, outcome] of [['2.3.2', 1, 'error'], ['2.4.0', 1, 'installed'], ['2.4.0', 8, null]]) {
    const f = fixture(t)
    f.report().handoff('2.4.0')
    f.time += 15000
    f.report().startup()
    f.time += days * 86400000
    for (let i = 0; i < 2; ++i) {
      const current = f.report(version)
      current.startup()
      await current.flush()
    }
    assert.deepEqual(f.sent.map(e => e.event), outcome ? [outcome] : [])
  }
})

test('error categories never contain URLs, file paths or OS errors', async t => {
  const f = fixture(t)
  const app = new EventEmitter(), updater = new EventEmitter()
  const r = f.report()
  const install = trackUpdates({ updater, app, reporter: r })
  t.after(() => app.emit('quit', null, 1))
  const fail = async msg => { updater.emit('error', new Error(msg)); await r.flush() }
  await fail('net::ERR_NAME_NOT_RESOLVED https://example.invalid/secret')
  await fail('YAML unexpected content')
  updater.emit('update-available', { version: '2.3.4' })
  await fail('SHA512 checksum mismatch')
  await fail('ENOSPC disk full')
  await fail('cannot fetch bytes')
  updater.emit('update-downloaded', { version: '2.3.4' })
  await r.flush()
  install()
  await fail('spawn denied')
  assert.deepEqual(f.sent.filter(e => e.event === 'error').map(e => e.reason),
    ['network', 'check', 'verification', 'disk', 'download', 'installer'])
  assert.ok(!JSON.stringify(f.sent).includes('secret'))
  assert.equal(reasonFor({ code:'ETIMEDOUT' }, ''), 'network')
})

test('delivery uses HTTPS and rejects redirects, transport errors do not alter auth', async t => {
  const original = global.fetch
  t.after(() => { global.fetch = original })
  let calls = 0
  global.fetch = async (url, opts) => {
    calls++
    assert.equal(url.href, 'https://example.test/me/windows-update')
    assert.equal(opts.redirect,'error')
    assert.ok(!('X-Device-Label' in opts.headers))
    return new Response(null, { status: 204 })
  }
  assert.equal(await postEvent('http://example.test', 'fake', {}), false)
  assert.ok(await postEvent('https://example.test', 'fake', {}))
  assert.equal(calls, 1)
})
