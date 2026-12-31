const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { createHealthMonitor } = require('../electron/tunnel-health')

const [a, b, c] = ['a', 'b', 'c'].map((id, i) => ({
  id, protocol: 'vless', address: '192.0.2.' + (i + 1), port: 443, uuid: 'test',
}))
const skipped = { ok: true, skipped: true }
const tunError = code => Object.assign(new Error('VPN-адаптер не прошёл проверку.'), { code })

// Настоящие менеджер и генератор конфига. Все процессы, правила, файлы,
// сокеты, запросы к Clash и проверки трафика существуют только в памяти.
function fixture(t) {
  const events = [], samples = [], bodies = [], files = new Map()
  const state = { locked: false, delay: 200, proxy: '', starts: 0, selected: null }
  let port = 23000
  const guard = {
    isActive: () => state.locked,
    async prepare() { events.push('prepare'); return true },
    async enable() { events.push('lock'); state.locked = true; return true },
    enableSync() { events.push('sync'); state.locked = true; return true },
    async disable() { events.push('unlock'); state.locked = false; return true },
    async remove() { events.push('remove'); state.locked = false; return true },
  }
  function spawn(exe, args) {
    assert.equal(args[0], 'run')
    state.config = args[2]
    state.selected = configured()
    events.push('start ' + state.selected)
    const child = Object.assign(new EventEmitter(), {
      pid: 100 + ++state.starts, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
      kill() {
        events.push(state.locked ? 'stop locked' : 'stop open')
        child.exitCode = 1
        child.emit('exit', 1)
        return true
      },
    })
    state.child = child
    return child
  }
  function configured() {
    return JSON.parse(files.get(state.config)).outbounds[0].default
  }
  function request({ host, path, method }, cb) {
    assert.equal(host, '127.0.0.1')
    let tag
    return Object.assign(new EventEmitter(), {
      write(body) { tag = JSON.parse(body).name },
      end() {
        const res = Object.assign(new EventEmitter(), { statusCode: 200 })
        if (method === 'PUT') {
          assert.equal(path, '/proxies/proxy')
          events.push('select ' + tag)
          res.statusCode = tag === state.refuseTag ? 500 : 204
          if (res.statusCode === 204) state.selected = tag
        } else if (path !== '/version') {
          assert.match(decodeURIComponent(path), /^\/proxies\/proxy\/delay\?.*\/generate_204$/)
          events.push('delay')
          res.statusCode = state.delay
        }
        cb(res)
        res.emit('data', '{"delay":17}')
        res.emit('end')
      },
    })
  }
  const mocks = {
    './vpn-conflict': {
      detectVpnConflict: () => state.conflict || null,
      vpnConflictMessage: (code, before, _, reason) =>
        require('../electron/vpn-conflict').vpnConflictMessage(code, before, state.conflict || null, reason),
    },
    fs: {
      existsSync: () => true, mkdirSync() {},
      writeFileSync: (file, data) => files.set(file, data), unlinkSync: file => files.delete(file),
    },
    child_process: {
      spawn,
      execFile(exe, args, opts, cb) { assert.equal(args[0], 'check'); cb(state.configError) },
    },
    dns: { promises: { Resolver: class { setServers() {} } } },
    net: {
      isIP: () => 4,
      createServer: () => Object.assign(new EventEmitter(), {
        unref() {}, listen(p, host, cb) { cb() }, address: () => ({ port: ++port }), close: cb => cb(),
      }),
    },
    http: { request },
    './logger': { verbose() {} },
    './system-proxy': {
      setProxy(host, port) { state.proxy = host + ':' + port; return true },
      getProxyServer: () => state.proxy, clearProxy() { state.proxy = '' },
    },
    './firewall-guard': guard,
    'timers/promises': { setTimeout: async (_, value, { signal }) => signal.throwIfAborted() },
  }
  const filename = require.resolve('../electron/singbox-manager')
  const saved = require.cache[filename]
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  let manager
  try { manager = require(filename) } finally {
    Module._load = load
    if (saved) require.cache[filename] = saved
    else delete require.cache[filename]
  }
  const timer = global.setTimeout
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => ms === 300 ? queueMicrotask(fn) : timer(fn, ms, ...args))
  t.after(() => manager.disconnect())

  const opts = {
    dataDir: 'mock', servers: [a, b, c], tunMode: true, verifyTransferOnConnect: true, retryDelays: [0, 0],
    async probeBody(port, signal, slot) {
      events.push('body ' + slot)
      bodies.push({ port, signal, slot, locked: state.locked, selected: state.selected })
      if (state.bodyError) throw state.bodyError
    },
    async probeTun(args) {
      events.push('tun ' + args.slot)
      samples.push({
        ...args, locked: state.locked, live: state.child.exitCode === null,
        selected: state.selected, status: manager.getStatus(),
      })
      return state.probe?.(args)
    },
    onGuardFailure: () => events.push('guard failed'),
    onReconnecting: () => events.push('reconnecting'),
    onReconnected: id => events.push('restored ' + id),
    onKillSwitch: () => events.push('blocked'),
    onUnexpectedDisconnect: () => events.push('lost'),
    onRecoveryFailed: () => events.push('failed'),
  }
  const connect = (server = a, extra) => manager.connect(server, { ...opts, ...extra })
  async function start(extra) { assert.deepEqual(await connect(a, extra), { success: true }) }
  // Намеренно игнорируем отмену, чтобы проверить поведение менеджера при позднем ответе.
  function hold(slot) {
    const entered = Promise.withResolvers(), late = Promise.withResolvers()
    state.probe = args => {
      if (args.slot !== slot) return
      state.probe = null
      entered.resolve(args.signal)
      return late.promise
    }
    return { entered: entered.promise, ...late }
  }
  return { manager, state, events, samples, bodies, guard, connect, start, configured, hold }
}

test('заблокированное восстановление ждёт адрес TUN до снятия защиты и передаёт исходный срок', { timeout: 2500 }, async t => {
  const { start, manager, events, samples, state } = fixture(t)
  const ready = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const recovered = Promise.withResolvers()
  manager.setKillSwitch(true)
  await start({
    waitForTunAdapter: signal => { entered.resolve(signal); return ready.promise },
    onReconnected: recovered.resolve, onKillSwitch: () => recovered.reject(Error('unexpected disconnect')),
  })
  events.length = 0
  manager.recover('traffic')
  const signal = await entered.promise
  assert.equal(signal.aborted, false)
  assert.equal(state.locked, true)
  assert.ok(!events.includes('unlock'))
  ready.resolve(12345)
  await recovered.promise
  assert.deepEqual(events.slice(-2), ['unlock', 'tun recovery'])
  assert.equal(samples.at(-1).deadline, 12345)
})

test('при отказе адаптера защита не снимается даже на время одной попытки', { timeout: 2500 }, async t => {
  const { start, manager, events, state } = fixture(t)
  const blocked = Promise.withResolvers()
  manager.setKillSwitch(true)
  await start({
    retryDelays: [0], onKillSwitch: blocked.resolve,
    waitForTunAdapter: async () => { throw tunError('TUN_ROUTE') },
  })
  events.length = 0
  manager.recover('traffic')
  await blocked.promise
  assert.equal(state.locked, true)
  assert.equal(manager.isKillSwitchEngaged(), true)
  assert.ok(!events.includes('unlock'))
  assert.ok(!events.includes('tun recovery'))
})

test('запуск ждёт ядро, загрузку через health-in, снятие блокировки и передачу через живой TUN', async t => {
  const { manager, events, samples, bodies, connect, hold } = fixture(t)
  const pending = hold('connect')
  const task = connect()
  const signal = await pending.entered
  assert.deepEqual(events, ['prepare', 'start srv-0', 'body connect', 'unlock', 'tun connect'])
  assert.deepEqual(samples, [{
    slot: 'connect', signal, transfer: true, live: true, locked: false, selected: 'srv-0', status: 'connecting',
  }])
  assert.equal(signal.aborted, false)
  assert.equal(bodies[0].port, 23002)
  assert.equal(manager.getStatus(), 'connecting')
  pending.resolve()
  assert.deepEqual(await task, { success: true })
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(manager.currentHttpPort(), undefined)
})

for (const stage of ['delay', 'body', 'guard']) {
  test('отказ до проверки адаптера исключает системный запрос — ' + stage, async t => {
    const { state, guard, samples, bodies, connect, manager } = fixture(t)
    if (stage === 'delay') state.delay = 503
    if (stage === 'body') state.bodyError = Error('short')
    if (stage === 'guard') guard.disable = async () => { state.locked = true; return true }
    const result = await connect(a, { verifyTransferOnConnect: stage !== 'delay' })
    assert.equal(result.success, false)
    assert.equal(result.errorCode, undefined)
    assert.deepEqual(samples, [])
    assert.equal(bodies.length, stage === 'delay' ? 0 : 1)
    assert.equal(manager.getStatus(), 'disconnected')
  })
}

for (const code of ['TUN_DNS', 'TUN_ROUTE', 'TUN_HTTPS', 'TUN_TRANSFER']) {
  test('успех ядра не скрывает ошибку адаптера ' + code, async t => {
    const { manager, state, connect, bodies } = fixture(t)
    const error = tunError(code)
    state.probe = () => { throw error }
    assert.deepEqual(await connect(), { success: false, errorCode: code, error: error.message })
    assert.equal(bodies.length, 1)
    assert.equal(manager.getStatus(), 'disconnected')
    assert.notEqual(state.child.exitCode, null)
  })
}

test('sing-box remembers WARP even if it disappears during TUN setup', async t => {
  const { state, connect } = fixture(t)
  state.conflict = 'warp'
  state.probe = () => {
    state.conflict = null
    throw Object.assign(tunError('TUN_TRANSFER'), { reason: 'timeout' })
  }
  const result = await connect()
  assert.equal(result.errorCode, 'TUN_TRANSFER')
  assert.match(result.error, /время загрузки.*Cloudflare WARP/)
})

test('неизвестная ошибка проверки не отдаёт технические данные', async t => {
  const { state, connect } = fixture(t)
  state.probe = () => { throw Object.assign(Error('example.invalid:443 secret'), { code: 'ECONNRESET' }) }
  const result = await connect()
  assert.equal(result.success, false)
  assert.equal(result.errorCode, 'TUN_HTTPS')
  assert.match(result.error, /VPN-адаптер/)
  assert.doesNotMatch(result.error, /example|443|secret/)
})

test('монитор проверяет адаптер каждый раз, при подозрении и через пять минут загружает файл один раз', async t => {
  const { start, manager, samples, bodies, events } = fixture(t)
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  await start()
  for (const suspect of [false, false, true, false]) {
    assert.deepEqual(await manager.checkTunnel(t.signal, suspect), { ok: true })
  }
  now += 299999
  await manager.checkTunnel()
  now++
  await manager.checkTunnel()
  await manager.checkTunnel()
  assert.deepEqual(samples.slice(1).map(s => [s.slot, s.transfer]),
    [false, false, true, false, false, true, false].map(v => ['watch', v]))
  assert.ok(!events.includes('delay'))
  assert.deepEqual(bodies.map(b => b.slot), ['connect'])
})

test('ошибка передачи требует повторной загрузки, DNS, маршрут и HTTPS считаются сбоем туннеля', async t => {
  const { start, manager, state, samples, bodies } = fixture(t)
  await start()
  for (const code of ['TUN_DNS', 'TUN_ROUTE', 'TUN_HTTPS', 'TUN_TRANSFER']) {
    state.probe = () => { throw tunError(code) }
    assert.deepEqual(await manager.checkTunnel(t.signal, code === 'TUN_TRANSFER'),
      { ok: false, reason: code === 'TUN_TRANSFER' ? 'body' : 'tunnel' })
  }
  state.probe = null
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.deepEqual(samples.slice(-2).map(s => s.transfer), [true, false])
  assert.equal(bodies.length, 1)
  assert.equal(samples.length, 7)
})

test('смена сервера сохраняет прежний конфиг до успешной проверки нового пути', async t => {
  const { start, connect, manager, configured, hold, events, samples, state } = fixture(t)
  await start()
  events.length = 0
  const pending = hold('switch')
  const task = connect(b)
  await pending.entered
  assert.deepEqual(events, ['select srv-1', 'body switch', 'tun switch'])
  assert.equal(configured(), 'srv-0')
  assert.equal(state.selected, 'srv-1')
  assert.equal(samples.at(-1).transfer, true)
  assert.deepEqual(await manager.checkTunnel(), skipped)
  pending.resolve()
  assert.deepEqual(await task, { success: true })
  assert.equal(configured(), 'srv-1')
  assert.equal(state.starts, 1)
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.equal(samples.at(-1).transfer, false)
})

for (const outcome of ['успех', 'отказ']) {
  test('A → B → C, зависший B не становится предыдущим сервером, C — ' + outcome, async t => {
    const { start, connect, manager, configured, hold, events, state, samples } = fixture(t)
    await start()
    const old = hold('switch')
    const second = connect(b)
    const signal = await old.entered
    const latest = hold('switch')
    const third = connect(c)
    assert.equal(signal.aborted, true)
    assert.equal((await second).success, false)
    await latest.entered
    assert.equal(configured(), 'srv-0')
    assert.equal(state.selected, 'srv-2')
    const failure = tunError('TUN_DNS')
    if (outcome === 'успех') latest.resolve()
    else latest.reject(failure)
    assert.deepEqual(await third, outcome === 'успех' ? { success: true } :
      { success: false, errorCode: failure.code, error: failure.message, keptPrevious: true })
    const expected = outcome === 'успех' ? 'srv-2' : 'srv-0'
    const completed = [...events]
    if (outcome === 'успех') old.reject(tunError('TUN_TRANSFER'))
    else old.resolve()
    await tick()
    assert.deepEqual(events, completed)
    assert.equal(state.selected, expected)
    assert.equal(configured(), expected)
    assert.equal(state.starts, 1)
    assert.equal(manager.getStatus(), 'connected')
    assert.deepEqual(await manager.checkTunnel(), { ok: true })
    assert.equal(samples.at(-1).selected, expected)
    assert.equal(samples.at(-1).transfer, false)
  })
}

test('неудачный откат selector запускает восстановление проверенного сервера', async t => {
  const { start, connect, manager, state, events, configured } = fixture(t)
  await start()
  state.refuseTag = 'srv-0'
  state.probe = ({ slot }) => { if (slot === 'switch') throw tunError('TUN_ROUTE') }
  const result = await connect(b)
  assert.equal(result.success, false)
  assert.equal(result.errorCode, 'TUN_ROUTE')
  assert.match(result.error, /VPN-адаптер/)
  assert.ok(!result.keptPrevious)
  await tick()
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(state.selected, 'srv-0')
  assert.equal(configured(), 'srv-0')
  assert.equal(events.at(-1), 'restored a')
  assert.ok(events.includes('stop locked'))
})

test('отменённая проверка не влияет на состояние следующей и не ждёт ответа', async t => {
  const { start, manager, hold, samples } = fixture(t)
  await start()
  const controller = new AbortController()
  const pending = hold('watch')
  const task = manager.checkTunnel(controller.signal, true)
  const signal = await pending.entered
  controller.abort()
  assert.equal(signal.aborted, true)
  assert.deepEqual(await task, skipped)
  pending.reject(tunError('TUN_TRANSFER'))
  await tick()
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.equal(samples.at(-1).transfer, false)
})

test('смена сервера отменяет старую проверку даже при возврате на исходный сервер', async t => {
  const { start, manager, connect, hold, samples, state } = fixture(t)
  await start()
  const old = hold('watch')
  const sample = manager.checkTunnel(t.signal, true)
  const signal = await old.entered
  state.probe = () => { throw tunError('TUN_HTTPS') }
  assert.equal((await connect(b)).keptPrevious, true)
  assert.equal(signal.aborted, true)
  assert.deepEqual(await sample, skipped)
  old.reject(tunError('TUN_TRANSFER'))
  state.probe = null
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.equal(samples.at(-1).transfer, false)
})

for (const slot of ['connect', 'switch', 'watch', 'recovery']) {
  test('disconnect прерывает ' + slot + ' без ожидания, запоздалый отказ не меняет новую сессию', async t => {
    const { start, connect, manager, hold, events, configured } = fixture(t)
    if (slot !== 'connect') await start()
    const old = hold(slot)
    const task = slot === 'watch' ? manager.checkTunnel() : slot === 'recovery' ? manager.recover('traffic') : connect(b)
    const signal = await old.entered
    const stopping = manager.disconnect()
    const latest = connect(c)
    assert.equal(signal.aborted, true)
    await stopping
    if (slot === 'watch') assert.deepEqual(await task, skipped)
    else if (task) assert.equal((await task).success, false)
    assert.deepEqual(await latest, { success: true })
    assert.equal(events.filter(x => x === 'remove').length, 1)
    assert.ok(!events.some(x => /^(restored|blocked|lost|failed|guard failed)/.test(x)))
    assert.ok(!events.includes('select srv-0'))
    const done = [...events]
    old.reject(tunError('TUN_DNS'))
    await tick()
    assert.deepEqual(events, done)
    assert.equal(manager.getStatus(), 'connected')
    assert.equal(configured(), 'srv-2')
  })
}

test('новый выбор отменяет незавершённый запуск, сохраняя блокировку до проверки замены', async t => {
  const { start, connect, manager, events, hold, state, configured } = fixture(t)
  manager.setKillSwitch(true)
  await start()
  const old = hold('connect')
  const second = connect(b, { strictRoute: false })
  const signal = await old.entered
  events.length = 0
  const latest = hold('connect')
  const third = connect(c)
  assert.equal(signal.aborted, true)
  assert.equal((await second).success, false)
  await latest.entered
  assert.deepEqual(events, ['lock', 'stop locked', 'lock', 'start srv-2', 'body connect', 'unlock', 'tun connect'])
  old.reject(tunError('TUN_TRANSFER'))
  await tick()
  assert.equal(manager.getStatus(), 'connecting')
  assert.equal(state.locked, false)
  assert.equal(events.at(-1), 'tun connect')
  latest.resolve()
  assert.deepEqual(await third, { success: true })
  assert.equal(configured(), 'srv-2')
  assert.equal(manager.isKillSwitchEngaged(), false)
})

test('потеря процесса прерывает проверку замены и немедленно возвращает защиту', async t => {
  const { start, connect, manager, events, hold, state } = fixture(t)
  manager.setKillSwitch(true)
  await start()
  const pending = hold('connect')
  const task = connect(b, { strictRoute: false })
  const signal = await pending.entered
  state.child.kill()
  assert.equal(signal.aborted, true)
  assert.equal(state.locked, true)
  assert.equal(events.at(-1), 'sync')
  assert.equal((await task).success, false)
  pending.resolve()
  await tick()
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.isKillSwitchEngaged(), true)
})

test('заблокированные generate_204 не мешают запуску, смене, мониторингу и восстановлению TUN', async t => {
  const { manager, start, connect, bodies, events, samples, state } = fixture(t)
  state.delay = 503
  await start()
  assert.deepEqual(await connect(b), { success: true })
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.deepEqual(await manager.checkTunnel(t.signal, true), { ok: true })
  manager.recover('traffic')
  await tick()
  assert.equal(events.at(-1), 'restored b')
  assert.ok(!events.includes('delay'))
  assert.deepEqual(bodies.map(b => [b.selected, b.locked]), [['srv-0', false], ['srv-1', false], ['srv-1', true]])
  assert.deepEqual(samples.map(s => [s.slot, s.transfer]), [
    ['connect', true], ['switch', true], ['watch', false], ['watch', true], ['recovery', true],
  ])
  assert.ok(samples.every(s => s.live && !s.locked))
})

test('без подтверждения передачи ядром смена откатывается ещё до проверки адаптера', async t => {
  const { start, connect, samples, state, configured } = fixture(t)
  await start()
  state.bodyError = Error('short')
  const result = await connect(b)
  assert.equal(result.keptPrevious, true)
  assert.equal(result.errorCode, undefined)
  assert.equal(samples.length, 1)
  assert.equal(state.selected, 'srv-0')
  assert.equal(configured(), 'srv-0')
})

for (const mode of ['прокси', 'TUN без probeTun']) {
  test(mode + ' сохраняет проверку задержки и загрузки через локальный вход', async t => {
    const { start, manager, events, samples, bodies, state } = fixture(t)
    await start(mode === 'прокси' ? { tunMode: false } : { probeTun: undefined })
    assert.deepEqual(await manager.checkTunnel(t.signal, true), { ok: true })
    state.delay = 503
    assert.deepEqual(await manager.checkTunnel(t.signal, true), { ok: false, reason: 'tunnel' })
    assert.deepEqual(samples, [])
    assert.deepEqual(bodies.map(b => b.slot), ['connect', 'watch'])
    assert.equal(events.filter(x => x === 'delay').length, 4)
    if (mode === 'прокси') assert.equal(state.proxy, '127.0.0.1:10809')
  })
}

test('адаптер подтверждает передачу и без необязательного probeBody', async t => {
  const { start, manager, samples, bodies, events, state } = fixture(t)
  await start({ verifyTransferOnConnect: false, probeBody: undefined })
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  state.probe = () => { throw tunError('TUN_TRANSFER') }
  assert.deepEqual(await manager.checkTunnel(t.signal, true), { ok: false, reason: 'body' })
  state.probe = null
  manager.recover('traffic')
  await tick()
  assert.equal(events.at(-1), 'restored a')
  assert.deepEqual(bodies, [])
  assert.deepEqual(samples.map(s => s.transfer), [true, false, true, true])
})

test('монитор восстанавливает TUN только после полной проверки резервного сервера', async t => {
  const { start, manager, events, samples, bodies, state, configured } = fixture(t)
  await start({ retryDelays: [0, 0, 0], backup: () => b })
  const monitor = createHealthMonitor({ getCore: () => manager, online: () => true })
  t.after(monitor.stop)
  const backup = Promise.withResolvers()
  state.probe = ({ transfer }) => {
    if (state.selected === 'srv-1') return backup.promise
    throw tunError(transfer ? 'TUN_TRANSFER' : 'TUN_DNS')
  }
  events.length = 0
  for (let i = 0; i < 3; i++) await monitor.sample()
  await tick()
  assert.equal(manager.getStatus(), 'reconnecting')
  assert.equal(events.at(-1), 'tun recovery')
  assert.ok(!events.some(x => x.startsWith('restored')))
  assert.ok(!events.includes('stop open'))
  assert.equal(events.filter(x => x === 'stop locked').length, 3)
  assert.deepEqual(bodies.slice(1).map(b => [b.slot, b.locked]), Array(3).fill(['recovery', true]))
  const attempts = samples.filter(s => s.slot === 'recovery')
  assert.deepEqual(attempts.map(s => s.selected), ['srv-0', 'srv-0', 'srv-1'])
  assert.ok(attempts.every(s => s.live && !s.locked && s.transfer && s.status === 'reconnecting'))
  backup.resolve()
  await tick()
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(configured(), 'srv-1')
  assert.equal(events.at(-1), 'restored b')
  assert.deepEqual(await manager.checkTunnel(), { ok: true })
  assert.equal(samples.at(-1).transfer, false)
})

for (const phase of ['connect', 'recovery']) {
  test('при ошибке ' + phase + ' защита возвращается до остановки TUN и сохраняется при Kill Switch', async t => {
    const { start, manager, events, state, connect } = fixture(t)
    manager.setKillSwitch(true)
    await start({ retryDelays: [0] })
    events.length = 0
    state.probe = () => { throw tunError('TUN_ROUTE') }
    if (phase === 'connect') {
      const result = await connect(b, { strictRoute: false })
      assert.equal(result.errorCode, 'TUN_ROUTE')
    } else {
      manager.recover('traffic')
      await tick()
    }
    const index = events.indexOf('tun ' + phase)
    assert.ok(index > 0)
    assert.deepEqual(events.slice(index + 1, index + 3), ['lock', 'stop locked'])
    assert.ok(!events.includes('remove'))
    assert.ok(!events.includes('stop open'))
    assert.equal(events.at(-1), 'blocked')
    assert.equal(manager.getStatus(), 'disconnected')
    assert.equal(manager.isKillSwitchEngaged(), true)
    assert.equal(state.locked, true)
  })
}

test('отказ обеих команд защиты оставляет TUN до явного отключения без ложного восстановления', async t => {
  const { start, manager, state, guard, events } = fixture(t)
  manager.setKillSwitch(true)
  await start()
  state.probe = () => {
    guard.enable = async () => false
    guard.enableSync = () => false
    throw tunError('TUN_TRANSFER')
  }
  manager.recover('traffic')
  await tick()
  assert.equal(state.child.exitCode, null)
  assert.equal(events.at(-1), 'guard failed')
  assert.ok(!events.includes('stop open'))
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.notEqual(manager.getStatus(), 'connected')
  await manager.disconnect()
  assert.notEqual(state.child.exitCode, null)
})

test('падение ядра во время проверки отменяет только текущую попытку восстановления', async t => {
  const { start, manager, events, hold, state, samples } = fixture(t)
  await start()
  const pending = hold('recovery')
  manager.recover('traffic')
  const signal = await pending.entered
  state.child.kill()
  assert.equal(signal.aborted, true)
  assert.equal(state.locked, true)
  assert.equal(events.at(-1), 'sync')
  await tick()
  assert.equal(events.at(-1), 'restored a')
  assert.equal(samples.at(-1).signal.aborted, false)
  assert.equal(state.starts, 3)
  pending.reject(tunError('TUN_TRANSFER'))
  await tick()
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(state.locked, false)
})

test('ручной выбор отменяет проверку восстановления и принимает поздний результат только новой сессии', async t => {
  const { start, manager, events, hold, connect, configured, state } = fixture(t)
  await start()
  const old = hold('recovery')
  manager.recover('traffic')
  const signal = await old.entered
  const next = connect(b)
  assert.equal(signal.aborted, true)
  old.resolve()
  assert.deepEqual(await next, { success: true })
  await tick()
  assert.ok(!events.some(x => /^(restored|blocked|lost|failed|remove|stop open)/.test(x)))
  assert.equal(configured(), 'srv-1')
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(state.locked, false)
})

test('новый конфиг отклонён после отмены запуска, ранее защищённое соединение остаётся заблокированным', async t => {
  const { start, manager, state, connect, events, hold } = fixture(t)
  manager.setKillSwitch(true)
  await start()
  const pending = hold('connect')
  const second = connect(b, { strictRoute: false })
  await pending.entered
  state.configError = Error('bad config')
  const third = connect(c)
  assert.equal((await second).success, false)
  const result = await third
  assert.match(result.error, /конфигурации/)
  assert.equal(result.keptPrevious, false)
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.isKillSwitchEngaged(), true)
  assert.equal(state.locked, true)
  assert.ok(!events.includes('stop open'))
  assert.ok(!events.includes('remove'))
  pending.resolve()
  await tick()
  assert.equal(events.at(-1), 'blocked')
})

test('отклонённый конфиг не оставляет прерванное восстановление в ожидании', async t => {
  const { start, manager, hold, state, events, connect } = fixture(t)
  await start()
  const pending = hold('recovery')
  manager.recover('traffic')
  const signal = await pending.entered
  state.configError = Error('bad config')
  const result = await connect(b)
  assert.equal(signal.aborted, true)
  assert.match(result.error, /конфигурации/)
  await tick()
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(events.at(-1), 'restored a')
  assert.equal(events.filter(x => x === 'tun recovery').length, 2)
  assert.ok(!events.includes('stop open'))
  pending.reject(tunError('TUN_DNS'))
  await tick()
  assert.equal(events.filter(x => x === 'restored a').length, 1)
})

test('после отмены восстановления отказ защиты не подтверждает непроверенный процесс', async t => {
  const { start, manager, hold, state, events, connect, guard } = fixture(t)
  await start()
  const pending = hold('recovery')
  manager.recover('traffic')
  await pending.entered
  guard.enable = async () => false
  guard.enableSync = () => false
  state.configError = Error('bad config')
  assert.equal((await connect(c)).success, false)
  pending.resolve()
  await tick()
  assert.equal(state.child.exitCode, null)
  assert.equal(events.at(-1), 'guard failed')
  assert.notEqual(manager.getStatus(), 'connected')
  assert.ok(!events.some(x => x.startsWith('restored')))
})

test('быстрое повторное подключение ждёт завершения снятия старой блокировки', async t => {
  const { manager, start, connect, guard, events, state } = fixture(t)
  await start()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const remove = guard.remove
  guard.remove = async () => {
    entered.resolve()
    await release.promise
    return remove()
  }
  const stopping = manager.disconnect()
  const next = connect(c)
  await entered.promise
  await tick()
  assert.equal(state.starts, 1)
  release.resolve()
  await stopping
  assert.deepEqual(await next, { success: true })
  assert.ok(events.indexOf('remove') < events.indexOf('start srv-2'))
  assert.equal(manager.getStatus(), 'connected')
})

test('три выбора в одном такте запускают только последнюю проверку', async t => {
  const { start, connect, samples, state, events } = fixture(t)
  await start()
  const outcomes = await Promise.all([connect(b), connect(a), connect(c)])
  assert.deepEqual(outcomes.map(r => r.success), [false, false, true])
  assert.deepEqual(events.filter(x => x.startsWith('select')), ['select srv-2'])
  assert.deepEqual(samples.map(s => s.selected), ['srv-0', 'srv-2'])
  assert.equal(state.selected, 'srv-2')
})

test('отказ отката отменённого выбора не запускает параллельное восстановление поверх новой команды', async t => {
  const { start, connect, manager, events, state, configured, hold } = fixture(t)
  await start()
  const pending = hold('switch')
  const second = connect(b)
  await pending.entered
  state.refuseTag = 'srv-0'
  const latest = connect(c)
  assert.equal((await second).success, false)
  assert.deepEqual(await latest, { success: true })
  pending.reject(tunError('TUN_ROUTE'))
  await tick()
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(configured(), 'srv-2')
  assert.ok(!events.some(x => /^(reconnecting|restored|blocked|lost|failed|remove|stop open)/.test(x)))
  assert.equal(state.starts, 2)
})
