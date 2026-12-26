const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { setImmediate: tick } = require('node:timers/promises')
const { runInNewContext } = require('node:vm')
const { applyPings, normalizeUrl, pingAll } = require('../electron/subscription-manager')
const writes = require('../electron/subscription-writes')
const guestTrial = require('../electron/guest-trial')

// Берём обработчики и их общее состояние без запуска Electron и чтения настроек.
const source = readFileSync(require.resolve('../main.js'), 'utf8')
function section(start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `Не найден блок main.js от ${start} до ${end}`)
  return source.slice(from, to)
}

const code = [
  section('let pingQueue =', 'const health ='),
  section('const subscriptionWrites =', 'async function handleDeepLink('),
  section('let subscriptionRetry', 'function setupIPC('),
  section("ipcMain.handle('auth:logout'", "ipcMain.handle('account:profile'"),
  section("ipcMain.handle('sub:list'", "ipcMain.handle('updater:install'"),
].join('\n')

const a = { id: 'a', address: 'a.invalid', port: 443, ping: null }
const b = { ...a, id: 'b', address: 'b.invalid' }
const paid = {
  id: 'paid', url: 'https://feed.invalid/paid', addedAt: 1, lastUpdated: 10,
  servers: [a, b], userInfo: { download: 1 },
}
const guest = guestTrial.buildTrialSub({ url: 'https://feed.invalid/guest', servers: [a], now: 2 })
const fresh = { ...paid, lastUpdated: 20, userInfo: { download: 90 } }

function fixture(...subscriptions) {
  const state = { subscriptions }
  const ipc = {}, saved = [], sent = [], measured = [], timers = new Set()
  const ping = Promise.withResolvers(), refresh = Promise.withResolvers()
  const settings = {
    getAll: () => structuredClone(state),
    get(key) { return this.getAll()[key] },
    set(key, value) {
      state[key] = structuredClone(value)
      if (key === 'subscriptions') saved.push(state[key])
    },
  }
  const apiClient = { isAuthed: () => true }
  const subscriptionManager = { normalizeUrl, applyPings, pingAll, refresh: () => refresh.promise }
  const singboxCore = {
    getStatus: () => 'connected',
    serverDelays(servers) { measured.push(servers); return ping.promise },
  }
  runInNewContext(code, {
    AbortController, guardWarning: false, guestTrial, apiClient, subscriptionManager,
    settingsManager: settings, singboxCore, activeCore: singboxCore,
    vpnManager: { disconnect() {}, isKillSwitchEngaged: () => false, getStatus: singboxCore.getStatus },
    endGuestSession() {}, refreshTray() {}, sendVpnStatus() {},
    setTimeout(fn) { timers.add(fn); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    require(name) {
      assert.equal(name, './electron/subscription-writes')
      return writes
    },
    ipcMain: { handle(name, fn) { ipc[name] = fn } },
    mainWindow: { webContents: { send(...args) { sent.push(structuredClone(args)) } } },
  })
  function checkCommits(...lists) {
    assert.deepEqual(saved, lists)
    assert.deepEqual(sent, lists.map(list => ['sub:updated', list]))
    assert.deepEqual(ipc['sub:list'](), lists.at(-1))
  }
  return { ipc, settings, apiClient, subscriptionManager, saved, sent, timers, measured, ping, refresh, checkCommits }
}

for (const downloading of [false, true]) {
  const stage = downloading ? 'загрузка серверов' : 'запрос подписки'
  test(`выход отменяет синхронизацию (${stage}) и блокирует повторную до конца выхода`, async () => {
    const f = fixture(paid)
    const reply = Promise.withResolvers(), logout = Promise.withResolvers()
    const response = { subscription_url: paid.url }
    const calls = []
    f.apiClient.getSubscription = () => { calls.push('view'); return downloading ? response : reply.promise }
    f.subscriptionManager.fetchAndParse = () => { calls.push('feed'); return downloading ? reply.promise : fresh }
    f.apiClient.logout = () => { calls.push('logout'); return logout.promise }

    const pending = f.ipc['account:sync']()
    await tick()
    const expected = downloading ? ['view', 'feed'] : ['view']
    assert.deepEqual(calls, expected)

    const leaving = f.ipc['auth:logout']()
    await tick()
    assert.deepEqual(calls, [...expected, 'logout'])
    // Пока logout ждёт ответа, клиент ещё считает сеанс действующим.
    const overlapping = f.ipc['account:sync']()
    reply.resolve(downloading ? fresh : response)
    for (const result of await Promise.all([pending, overlapping])) {
      assert.equal(result.success, false)
      assert.equal(result.error, 'superseded')
    }
    assert.deepEqual(calls, [...expected, 'logout'])
    assert.equal(f.timers.size, 0)
    assert.deepEqual(f.sent, [])
    logout.resolve()
    assert.equal((await leaving).success, true)
    assert.deepEqual(f.ipc['sub:list'](), [])
    assert.ok(f.saved.every(list => list.length === 0))
    assert.deepEqual(f.sent, [['sub:updated', []]])
  })
}

async function startPing(sub, ...others) {
  const f = fixture(sub, ...others)
  const pending = f.ipc['sub:ping'](null, sub.id)
  await tick()
  assert.deepEqual(f.measured, [sub.servers])
  return { ...f, pending }
}

for (const url of [paid.url, 'https://feed.invalid/new']) {
  const link = url === paid.url ? 'прежняя' : 'новая'
  test(`при одновременной записи пинга и обновления сохраняется новый список серверов (${link} ссылка)`, async () => {
    const f = await startPing(paid)
    const updating = f.ipc['sub:refresh'](null, paid.id)
    const next = { ...fresh, url, servers: [{ ...a, address: 'new.invalid' }] }
    // Ответ готов сразу после чтения. Любой await до записи даст обновлению
    // сохраниться первым, а запоздалый пинг сможет затереть его старым снимком.
    const read = f.settings.getAll
    f.settings.getAll = () => {
      const snapshot = read()
      f.settings.getAll = read
      f.refresh.resolve({ success: true, subscriptions: [next] })
      return snapshot
    }
    f.ping.resolve({ a: 17, b: 42 })
    assert.equal((await f.pending).success, true)
    assert.equal((await updating).success, true)
    const measured = { ...paid, servers: [{ ...a, ping: 17, vpnTest: 'ok' }, { ...b, ping: 42, vpnTest: 'ok' }] }
    f.checkCommits([measured], [next])
  })
}

test('после смены ссылки пинг не публикуется даже при тех же серверах', async () => {
  const f = await startPing(paid)
  const next = { ...fresh, url: 'https://feed.invalid/new' }
  const updating = f.ipc['sub:refresh'](null, paid.id)
  f.refresh.resolve({ success: true, subscriptions: [next] })
  assert.equal((await updating).success, true)
  f.ping.resolve({ a: 17, b: 42 })
  assert.equal((await f.pending).success, false)
  f.checkCommits([next])
})

test('пинг сохраняет новый список и меняет только прежний профиль', async () => {
  const f = await startPing(paid, guest)
  const changed = { ...b, address: 'new.invalid' }
  const next = { ...fresh, servers: [changed, a] }
  const updating = f.ipc['sub:refresh'](null, paid.id)
  f.refresh.resolve({ success: true, subscriptions: [next, guest] })
  assert.equal((await updating).success, true)
  assert.equal((await f.ipc['sub:remove'](null, guest.id)).success, true)
  f.ping.resolve({ a: 17, b: 42 })
  assert.equal((await f.pending).success, true)
  const measured = { ...next, servers: [changed, { ...a, ping: 17, vpnTest: 'ok' }] }
  f.checkCommits([next, guest], [next], [measured])
})

test('пинг удалённой гостевой подписки ничего не записывает и не публикует', async () => {
  const f = await startPing(guest, paid)
  assert.equal((await f.ipc['sub:remove'](null, guest.id)).success, true)
  f.ping.resolve({ a: 17 })
  assert.equal((await f.pending).success, false)
  f.checkCommits([paid])
})
