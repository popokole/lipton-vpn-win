const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const Module = require('node:module')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { measureServers, endpointKey } = require('../electron/ping-utils')

const servers = Array.from({ length: 2000 }, (_, id) => ({ id, address: 'test-' + id }))

function fixture({ close = done => done(), stop } = {}) {
  const started = [], stopped = [], scheduled = []
  let port = 18080
  const mocks = {
    net: {
      createServer: () => Object.assign(new EventEmitter(), {
        listen: (_, host, ready) => ready(),
        address: () => ({ port: ++port }),
        close,
      }),
    },
    child_process: {
      spawn() {
        const child = { stdin: { on() {}, end() {} } }
        started.push(child)
        return child
      },
    },
    './xray-config': { generateConfig: () => ({ inbounds: [], outbounds: [{}] }) },
    './vpn-manager': {
      findXray: () => 'mock', findGeoDir: () => 'mock', waitForXray: async () => {},
      stopChild: async child => { stopped.push(child); await stop?.(child) },
    },
    './ping-utils': {
      endpointKey,
      measureServers: (list, measure, options) => measureServers(list, (server, signal) => {
        scheduled.push(server.id)
        return measure(server, signal)
      }, options),
    },
  }
  const filename = require.resolve('../electron/profile-probes')
  const saved = require.cache[filename]
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  try {
    return { ...require(filename), started, stopped, scheduled }
  } finally {
    Module._load = load
    if (saved) require.cache[filename] = saved
    else delete require.cache[filename]
  }
}

test('заранее отменённая проверка не запускает очередь', async () => {
  const { measureProfiles, scheduled } = fixture()
  await assert.rejects(measureProfiles(servers, assert.fail, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(scheduled.length, 0)
})

test('отмена двух активных проверок останавливает длинную очередь профилей', { timeout: 2000 }, async () => {
  const cleanup = Promise.withResolvers()
  const { measureProfiles, started, stopped, scheduled } = fixture({
    stop: child => child === started[1] ? cleanup.promise : undefined,
  })
  const controller = new AbortController()
  const active = []
  const pending = measureProfiles(servers, (_, port, signal, slot) => {
    active.push(slot)
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }, controller.signal)
  await tick()
  assert.deepEqual(active.sort(), ['ping-0', 'ping-1'])
  let reason
  const finished = pending.catch(error => { reason = error })
  controller.abort(new Error('Проверка отменена'))
  await tick()
  assert.equal(reason, undefined)
  assert.equal(scheduled.length, 2)
  assert.equal(started.length, 2)
  assert.deepEqual(stopped, started)
  cleanup.resolve()
  await finished
  assert.equal(reason, controller.signal.reason)
  assert.equal(scheduled.length, 2)
})

test('после отмены нет повторных замеров, даже если первый вернул результат', async () => {
  const controller = new AbortController()
  const calls = []
  const pending = measureServers(servers, async (server, signal) => {
    calls.push(signal)
    controller.abort()
    return 17
  }, { signal: controller.signal, concurrency: 2 })
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(calls, [controller.signal])
})

test('отмена после ответа 204 не запускает контрольную загрузку', async () => {
  const { measureProfiles } = fixture()
  const controller = new AbortController()
  let downloads = 0
  const pending = measureProfiles([servers[0]], async () => {
    controller.abort()
    return 17
  }, controller.signal, servers[0], 10809, async () => { downloads++ })
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(downloads, 0)
})

test('зависшее закрытие порта ограничено по времени и прерывается по сигналу', { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const cancel of [true, false]) {
    let finish
    const { probeProfile, started } = fixture({ close: done => { finish = done } })
    const controller = new AbortController()
    const pending = probeProfile(servers[0], assert.fail, 0, controller.signal)
    if (cancel) controller.abort()
    else t.mock.timers.tick(2000)
    await assert.rejects(pending, cancel ? { name: 'AbortError' } : /порт/)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    finish()
    await tick()
    assert.equal(started.length, 0)
  }
})
