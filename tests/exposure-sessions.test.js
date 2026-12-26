const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { setImmediate: tick } = require('node:timers/promises')
const { runInNewContext } = require('node:vm')

// Берём только логику сессии и обработчики IPC, не загружая Electron и настройки.
const source = readFileSync(require.resolve('../main.js'), 'utf8')
function section(start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `Не найден блок main.js от ${start} до ${end}`)
  return source.slice(from, to)
}

const code = [
  section('let pingAbort =', 'const health ='),
  section('function resetProbes(', 'function pickCore('),
  section('let vpnConnectedAt =', 'let statsStopStream ='),
  section('function sendVpnStatus(', 'if (isDev)'),
  section("ipcMain.handle('vpn:status'", "ipcMain.handle('vpn:stats'"),
  section("ipcMain.handle('vpn:last-check'", "ipcMain.handle('vpn:connect'"),
  section('let checkRunning =', "ipcMain.handle('vpn:disconnect'"),
  ';({ sendVpnStatus, directCheck })',
].join('\n')

const result = { items: [{ id: 'ip', status: 'ok' }], verdict: { level: 'ok' } }
function fixture() {
  const state = { status: 'disconnected', serverId: null, blocked: false, now: 100, directStarts: 0 }
  const ipc = {}, timers = new Set()
  const results = [], checks = [], requests = []
  const ses = {
    setProxy() {}, closeAllConnections() {},
    async fetch(url, { signal }) {
      requests.push(signal)
      return { ok: true, text: async () => state.response || '192.0.2.1' }
    },
  }
  const { sendVpnStatus, directCheck } = runInNewContext(code, {
    AbortController, AbortSignal, Date: { now: () => state.now },
    setTimeout(fn) { timers.add(fn); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    ipcMain: { handle(name, fn) { ipc[name] = fn } },
    settingsManager: { get: key => key === 'activeServerId' ? state.serverId : undefined },
    vpnManager: { getStatus: () => state.status, isKillSwitchEngaged: () => state.blocked },
    health: { stop() {}, schedule() {}, issue: () => null },
    startSessionStats() {}, stopSessionStats() {}, refreshTray() {},
    sendToWindow(name, data) {
      if (name === 'vpn:check-result') results.push(data)
    },
    async runConnectionCheck() {
      checks.push(state.serverId)
      return state.reply || result
    },
    session: { fromPartition() { state.directStarts++; return ses } },
    connectionCheck: {
      async runDirectCheck({ fetchText }) {
        await state.beforeFetch
        const ip = await fetchText('https://ip.invalid/', 5000)
        return { kind: 'direct', ip }
      },
    },
  })
  return {
    state, timers, results, checks, requests, directCheck,
    last: ipc['vpn:last-check'], manual: ipc['vpn:check-connection'], status: ipc['vpn:status'],
    change(status, serverId = null, guardFailed = false) {
      Object.assign(state, { status, serverId })
      sendVpnStatus({ status, serverId, guardFailed })
    },
    async fire() {
      assert.equal(timers.size, 1)
      const [fn] = timers
      timers.delete(fn)
      fn()
      await tick()
    },
  }
}

test('last-check обновляет устаревший прямой IP один раз и сбрасывает его после смены статуса', async () => {
  const f = fixture()
  assert.equal(f.last(), null)
  assert.equal(f.last(), null)
  await f.fire()
  assert.equal(f.last().ip, '192.0.2.1')
  assert.equal(f.last(), f.results[0])
  assert.equal(f.timers.size, 0)
  f.state.now += 10 * 60_000 + 1
  assert.equal(f.last(), null)
  await f.fire()
  assert.equal(f.requests.length, 2)
  assert.equal(f.last().at, f.state.now)
  f.change('connecting', 'A')
  f.change('disconnected')
  assert.equal(f.last(), null)
  await f.fire()
  assert.equal(f.requests.length, 3)
})

test('смена профиля без смены таймера скрывает кэш и отменяет запоздалый ручной ответ', async () => {
  const f = fixture()
  f.change('connected', 'A')
  assert.equal((await f.manual()).verdict.level, 'ok')
  const first = f.last()
  assert.equal(first.serverId, 'A')
  const slow = Promise.withResolvers()
  f.state.reply = slow.promise
  const pending = f.manual()
  await tick()
  assert.deepEqual(f.checks, ['A', 'A'])
  f.change('connected', 'B')
  assert.equal(f.status().connectedAt, first.connectedAt)
  assert.equal(f.last(), null)
  slow.resolve(result)
  assert.equal((await pending).items.length, 0)
  assert.deepEqual(f.results, [first])
  await f.fire()
  assert.equal(f.last().serverId, 'B')
  assert.equal(f.last(), f.results[1])
})

test('ручная проверка в очереди не стартует после смены профиля, фоновый ответ отброшен', async () => {
  const f = fixture()
  const slow = Promise.withResolvers()
  f.state.reply = slow.promise
  f.change('connected', 'A')
  await f.fire()
  const pending = f.manual()
  await tick()
  f.change('connected', 'B')
  assert.equal(f.last(), null)
  slow.resolve(result)
  assert.equal((await pending).verdict.level, 'fail')
  assert.deepEqual(f.checks, ['A'])
  assert.equal(f.results.length, 0)
  assert.equal(f.last(), null)
  await f.fire()
  assert.equal(f.last().serverId, 'B')
  assert.deepEqual(f.checks, ['A', 'B'])
})

test('переподключение к тому же профилю отменяет проверку даже при прежнем connectedAt', async () => {
  const f = fixture()
  f.change('connected', 'A')
  const pending = f.manual()
  f.change('reconnecting', 'A')
  f.change('connected', 'A')
  assert.equal((await pending).items.length, 0)
  assert.equal(f.checks.length, 0)
  assert.equal(f.last(), null)
  await f.fire()
  assert.equal(f.last().serverId, 'A')
})

test('предупреждение отменяет ожидающий запрос IP и блокирует повторные проверки без VPN', async () => {
  const f = fixture()
  const slow = Promise.withResolvers()
  f.state.response = slow.promise
  f.change('disconnected')
  await f.fire()
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].aborted, false)
  assert.equal(f.last(), null)
  assert.equal(f.timers.size, 0)
  const pending = f.manual()
  f.change('disconnected', null, true)
  assert.equal(f.requests[0].aborted, true)
  slow.resolve('192.0.2.2')
  assert.equal((await pending).items.length, 0)
  f.change('disconnected')
  assert.equal(f.status().guardWarning, true)
  assert.equal(f.last(), null)
  assert.equal(f.timers.size, 0)
  assert.equal(f.results.length, 0)
  assert.equal(f.requests.length, 1)
  assert.equal(f.checks.length, 0)
  f.change('connected', 'A')
  assert.equal(f.status().guardWarning, false)
  await f.fire()
  assert.equal(f.last().serverId, 'A')
  assert.equal(f.requests.length, 1)
})

test('отложенный fetchText проверяет предупреждение даже с действующим сигналом', async () => {
  const f = fixture()
  const gate = Promise.withResolvers()
  f.state.beforeFetch = gate.promise
  const pending = f.directCheck(new AbortController().signal)
  await tick()
  f.change('disconnected', null, true)
  gate.resolve()
  await assert.rejects(pending, /отменена/i)
  assert.equal(f.requests.length, 0)
})

for (const reason of ['guardWarning', 'kill-switch']) {
  test(`${reason} блокирует запоздалый таймер, last-check и ручную проверку`, async () => {
    const f = fixture()
    assert.equal(f.last(), null)
    if (reason === 'guardWarning') {
      const [late] = f.timers
      f.change('disconnected', null, true)
      assert.equal(f.timers.size, 0)
      late() // колбэк уже попал в очередь до отмены таймера
      await tick()
    } else {
      f.state.blocked = true
      await f.fire()
    }
    assert.equal(f.last(), null)
    assert.equal((await f.manual()).items.length, 0)
    assert.equal(f.timers.size, 0)
    assert.equal(f.state.directStarts, 0)
    assert.equal(f.requests.length, 0)
    assert.equal(f.checks.length, 0)
    assert.equal(f.results.length, 0)
  })
}
