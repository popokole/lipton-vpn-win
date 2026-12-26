const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')

const server = { id: 'one', address: '192.0.2.1', protocol: 'vless' }
const refused = () => { throw Error('Windows отказала') }

// Состояние Windows, файлы, сокеты, DNS и процессы существуют только в памяти.
function fixture(t) {
  const events = [], children = [], files = new Map()
  const state = { proxy: '', locked: false, delay: 200, removals: 0 }
  const system = {
    setProxy(host, port, opts) {
      state.proxy = host + ':' + port
      state.bypassRu = opts.bypassRu
      return true
    },
    getProxyServer: () => state.proxy,
    clearProxy() { state.proxy = '' },
  }
  const firewall = {
    isActive: () => state.locked,
    prepare: async () => true,
    enableSync() { state.locked = true; return true },
    enable: async () => { state.locked = true; return true },
    disable: async () => { state.locked = false; return true },
    remove: async () => { state.removals++; state.locked = false; return true },
  }
  function spawn() {
    const child = Object.assign(new EventEmitter(), {
      pid: 100 + children.length, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
      kill() { child.exitCode = 1; child.emit('exit', 1); return true },
    })
    children.push(child)
    return child
  }
  function request({ path }, cb) {
    return Object.assign(new EventEmitter(), {
      end() {
        const res = new EventEmitter()
        res.statusCode = path === '/version' ? 200 : state.delay
        cb(res)
        res.emit('data', '{"delay":10}')
        res.emit('end')
      },
    })
  }
  const mocks = {
    fs: {
      existsSync: () => true, mkdirSync() {}, readFileSync: () => '',
      writeFileSync: (path, data) => files.set(path, data), unlinkSync: path => files.delete(path),
    },
    child_process: { spawn, execFileSync() {}, execFile(exe, args, opts, cb) { cb(null) } },
    dns: { promises: { Resolver: class { setServers() {} } } },
    http: { request },
    net: {
      isIP: () => 4,
      createServer: () => ({
        unref() {}, on() {}, listen(port, host, cb) { cb() },
        address: () => ({ port: 19000 }), close: cb => cb(),
      }),
    },
    'timers/promises': { setTimeout: async () => {} },
    './tunnel-health': { waitOnline: async () => {} },
    './logger': {}, './ping-utils': {}, './system-proxy': system, './firewall-guard': firewall,
    './singbox-config': {
      DNS_DIRECT_IP: '192.0.2.2',
      generateSingboxConfig: (servers, { mode }) => ({
        config: { mode, outbounds: [{ type: 'selector', tag: 'proxy', default: 'srv' }] },
        selectedTag: 'srv', tags: { one: 'srv' }, skipped: [],
      }),
      configKey: config => config.mode,
    },
  }
  const filename = require.resolve('../electron/singbox-manager')
  const cached = require.cache[filename]
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  let manager
  try { manager = require(filename) } finally {
    Module._load = load
    if (cached) require.cache[filename] = cached
    else delete require.cache[filename]
  }
  const timer = global.setTimeout
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => ms === 300 ? queueMicrotask(fn) : timer(fn, ms, ...args))
  t.after(() => manager.disconnect())
  const opts = {
    dataDir: process.env.LIPTON_DATA_DIR, httpPort: 18181, retryDelays: [],
    onGuardFailure: () => events.push('guard'),
    onRecoveryFailed: () => events.push('failed'),
    onKillSwitch: () => events.push('blocked'),
    onUnexpectedDisconnect: () => events.push('disconnected'),
    onReconnected: () => events.push('reconnected'),
  }
  async function connect(extra) {
    assert.deepEqual(await manager.connect(server, { ...opts, ...extra }), { success: true })
  }
  return { manager, opts, connect, children, files, state, events, firewall, system }
}

test('отказ подготовки правила прерывает запуск и очищает частичные изменения', async t => {
  const { manager, opts, children, events, firewall, state } = fixture(t)
  firewall.prepare = async () => refused()
  const result = await manager.connect(server, { ...opts, tunMode: true })
  assert.equal(result.success, false)
  assert.equal(children.length, 0)
  assert.equal(state.removals, 1)
  assert.equal(manager.getStatus(), 'disconnected')
  assert.deepEqual(events, ['guard'])
})

test('отказ обновления даже при старом isActive сохраняет работающий TUN и его конфиг', async t => {
  const { manager, connect, opts, children, files, state, events, firewall } = fixture(t)
  await connect({ tunMode: true })
  const original = new Map(files)
  state.locked = true
  firewall.enable = async () => false
  const result = await manager.connect(server, opts)
  assert.equal(result.keptPrevious, true)
  assert.deepEqual(files, original)
  manager.recover('traffic')
  await tick()
  assert.equal(children.length, 1)
  assert.equal(children[0].exitCode, null)
  assert.equal(manager.getStatus(), 'connected')
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(events, ['guard', 'guard'])
})

test('аварийный отказ и повторные ошибки блокировки дают одно предупреждение и итоговый отказ', async t => {
  const { manager, connect, children, events, firewall } = fixture(t)
  manager.setKillSwitch(true)
  await connect({ tunMode: true })
  firewall.enableSync = refused
  firewall.enable = async () => refused()
  children[0].kill()
  assert.deepEqual(events, ['guard'])
  await tick()
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(events, ['guard', 'failed'])
})

test('ошибка снятия и повторного включения правила не подтверждает восстановление или блокировку', async t => {
  const { manager, connect, events, firewall, children } = fixture(t)
  manager.setKillSwitch(true)
  await connect({ tunMode: true, retryDelays: [0] })
  firewall.disable = async () => {
    firewall.enable = async () => false
    return false
  }
  manager.recover('traffic')
  await tick()
  assert.equal(children.length, 2)
  assert.ok(children.every(child => child.exitCode !== null))
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(events, ['guard', 'failed'])
})

test('успешная команда без действующего правила не подтверждает Kill Switch', async t => {
  const { manager, connect, events, firewall, state } = fixture(t)
  manager.setKillSwitch(true)
  await connect({ tunMode: true })
  let attempts = 0
  firewall.enable = async () => { state.locked = ++attempts === 1; return true }
  manager.recover('traffic')
  await tick()
  assert.equal(attempts, 2)
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(events, ['guard', 'failed'])
})

test('после перезапуска подменённый прокси не считается восстановленным и не удаляется', async t => {
  const { manager, connect, events, state } = fixture(t)
  await connect({ retryDelays: [0] })
  manager.recover('traffic')
  state.proxy = 'other.example:9000'
  await tick()
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(state.proxy, 'other.example:9000')
  assert.deepEqual(events, ['guard', 'failed'])
})

for (const [reason, setProxy] of [['отказ', () => false], ['исключение', refused], ['адрес не изменился', () => true]]) {
  test('прокси Kill Switch не подтверждён: ' + reason, async t => {
    const { manager, connect, events, system } = fixture(t)
    manager.setKillSwitch(true)
    await connect()
    system.setProxy = setProxy
    manager.recover('traffic')
    await tick()
    assert.equal(manager.isKillSwitchEngaged(), false)
    assert.equal(manager.getStatus(), 'disconnected')
    assert.deepEqual(events, ['guard', 'failed'])
  })
}

for (const op of ['disable', 'remove']) {
  test('ошибка ' + op + ' при подключении не оставляет ядро и прокси', async t => {
    const { manager, opts, events, children, firewall, state } = fixture(t)
    firewall[op] = async () => refused()
    const result = await manager.connect(server, { ...opts, tunMode: op === 'disable' })
    assert.equal(result.success, false)
    assert.equal(manager.getStatus(), 'disconnected')
    assert.equal(state.proxy, '')
    assert.equal(children[0].exitCode, 1)
    assert.deepEqual(events, ['guard'])
  })
}

test('отключение Kill Switch во время включения правила отменяет позднее подтверждение', async t => {
  const { manager, connect, events, state, firewall } = fixture(t)
  manager.setKillSwitch(true)
  await connect({ tunMode: true })
  const pending = Promise.withResolvers()
  const enable = firewall.enable
  firewall.enable = () => { firewall.enable = () => pending.promise; return enable() }
  manager.recover('traffic')
  await tick()
  assert.equal(manager.getStatus(), 'disconnected')
  manager.setKillSwitch(false)
  pending.resolve(true)
  await tick()
  assert.equal(state.locked, false)
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(events, [])
})

test('после срабатывания TUN повторное снятие защиты сообщает об отказе один раз', async t => {
  const { manager, connect, events, state, firewall } = fixture(t)
  manager.setKillSwitch(true)
  await connect({ tunMode: true })
  manager.recover('traffic')
  await tick()
  assert.equal(manager.isKillSwitchEngaged(), true)
  const remove = firewall.remove
  firewall.remove = async () => { state.removals++; return false }
  await Promise.all([manager.setKillSwitch(false), manager.clearProxy()])
  assert.equal(state.removals, 1)
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(events, ['blocked', 'guard'])
  firewall.remove = remove
  await manager.clearProxy()
  assert.equal(state.locked, false)
})

test('неудачное подключение при активном Kill Switch сохраняет блокировку до явного отключения', async t => {
  const { manager, connect, opts, events, state, system } = fixture(t)
  manager.setKillSwitch(true)
  await connect()
  manager.recover('traffic')
  await tick()
  state.delay = 503
  assert.equal((await manager.connect(server, opts)).success, false)
  assert.equal(state.proxy, '127.0.0.1:1')
  assert.equal(state.bypassRu, false)
  assert.equal(manager.isKillSwitchEngaged(), true)
  system.clearProxy = () => {}
  await manager.setKillSwitch(false)
  assert.equal(manager.isKillSwitchEngaged(), false)
  assert.deepEqual(events, ['blocked', 'blocked', 'guard'])
  state.proxy = 'other.example:9000'
  system.clearProxy = () => { state.proxy = '' }
  await manager.clearProxy()
  assert.equal(state.proxy, 'other.example:9000')
})

test('после отказа обновления блокировка сохраняется при второй ошибке запуска', async t => {
  const { manager, opts, connect, state, firewall } = fixture(t)
  manager.setKillSwitch(true)
  await connect({ tunMode: true })
  manager.recover('traffic')
  await tick()
  assert.equal(manager.isKillSwitchEngaged(), true)
  const enabled = firewall.enable
  const removals = state.removals
  firewall.enable = async () => false
  assert.equal((await manager.connect(server, { ...opts, tunMode: true })).success, false)
  assert.equal(manager.isKillSwitchEngaged(), false)
  firewall.enable = enabled
  state.delay = 503
  assert.equal((await manager.connect(server, { ...opts, tunMode: true })).success, false)
  assert.equal(state.locked, true)
  assert.equal(state.removals, removals)
  assert.equal(manager.isKillSwitchEngaged(), true)
  await manager.disconnect()
  assert.equal(state.locked, false)
})

test('при частичном снятии правил TUN сначала восстанавливает блокировку, потом останавливает ядро', async t => {
  const { manager, connect, state, firewall, children } = fixture(t)
  manager.setKillSwitch(true)
  await connect({ tunMode: true, retryDelays: [0] })
  const order = []
  const enabled = firewall.enable
  firewall.disable = async () => {
    state.locked = false
    const child = children.at(-1)
    const stop = child.kill.bind(child)
    child.kill = () => { order.push(state.locked ? 'protected-stop' : 'unprotected-stop'); return stop() }
    firewall.enable = async (...args) => { order.push('lock'); return enabled(...args) }
    return false
  }
  manager.recover('traffic')
  await tick()
  assert.deepEqual(order.slice(0, 2), ['lock', 'protected-stop'])
  assert.equal(manager.getStatus(), 'disconnected')
  assert.equal(state.locked, true)
})

test('смена режима очищает свой старый порт и проверяет результат', async t => {
  const { manager, connect, opts, events, system, state } = fixture(t)
  await connect()
  const clear = system.clearProxy
  system.clearProxy = () => {}
  const result = await manager.connect(server, { ...opts, tunMode: true, httpPort: 18888 })
  assert.equal(result.success, false)
  assert.equal(state.proxy, '127.0.0.1:18181')
  assert.deepEqual(events, ['guard'])
  system.clearProxy = clear
  await manager.disconnect()
  assert.equal(state.proxy, '')
})

test('сбой аварийной очистки правила не мешает снять оставшийся прокси', async t => {
  const { manager, state, firewall } = fixture(t)
  state.proxy = '127.0.0.1:1'
  firewall.disableSync = refused
  await manager.cleanupStale({ dataDir: process.env.LIPTON_DATA_DIR })
  assert.equal(state.proxy, '')
})
