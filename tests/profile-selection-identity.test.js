const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const os = require('node:os')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { SUBSCRIPTION_DOMAIN, add, parseSubscriptionServers, pingAll, refresh } = require('../electron/subscription-manager')

function mockFeed(t, reply, subscriptions = []) {
  const load = Module._load
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === './settings-manager') return { get: key => key === 'subscriptions' ? subscriptions : 'mock-hwid' }
    return load.call(this, id, ...args)
  })
  t.mock.method(os, 'hostname', () => 'mock-device')
  t.mock.method(os, 'release', () => '10.0.22631')
  t.mock.method(require('node:http'), 'request', () => assert.fail('Неожиданный HTTP-запрос'))
  return t.mock.method(require('node:https'), 'request', (_, callback) => {
    const req = new EventEmitter()
    req.end = () => {
      const res = Object.assign(new PassThrough(), { statusCode: 200, headers: {} })
      callback(res)
      reply(res)
    }
    return req
  })
}

// У каждой пары одно название и адрес, но разные службы gRPC.
function profile(index, revision = 0) {
  const name = index === 0 ? 'Auto' : 'Node-' + Math.ceil(index / 2)
  return `vless://key-${revision}@edge.invalid:443?type=grpc&serviceName=route-${index % 2}#${name}`
}

function subscription(body) {
  return { id: 'paid', url: 'https://feed.invalid/sub', servers: parseSubscriptionServers(body) }
}

test('после переноса подписки все старые адреса распознаются как дубликаты без загрузки', async t => {
  const path = '/sub/test%2Falias?format=raw'
  const legacy = { ...subscription(profile(0)), url: 'http://api.videoload.tech' + path }
  const saved = [legacy]
  const requests = mockFeed(t, res => res.end(profile(0)), saved)
  const result = await refresh(legacy, saved)
  saved[0] = result.subscriptions[0]
  assert.equal(saved[0].url, 'https://' + SUBSCRIPTION_DOMAIN + path)
  for (const origin of ['http://api.videoload.tech', 'https://sub.popokole.online:443', 'http://api.onlinemeetgb.online:80']) {
    assert.deepEqual(await add(origin + path), { success: false, error: 'Такая подписка уже добавлена' })
  }
  assert.equal(requests.mock.callCount(), 1)
})

test('25 перестановок 13 профилей со сменой ключа сохраняют все ID и ручной выбор', async t => {
  const { defaultServer, flattenServers } = await import('../src/lib/servers.mjs')
  const order = Array.from({ length: 13 }, (_, i) => i)
  const body = revision => order.map(i => profile(i, revision)).join('\n')
  let sub = subscription(body(0))
  const ids = sub.servers.map(s => s.id)
  assert.ok(ids.every(Boolean))
  assert.equal(new Set(ids).size, 13)
  const selected = sub.servers[8]
  let revision = 0
  mockFeed(t, res => res.end(Buffer.from(body(revision)).toString('base64')))
  for (revision = 1; revision <= 25; revision++) {
    order.push(order.shift())
    const { subscriptions } = await refresh(sub, [sub])
    sub = subscriptions[0]
    assert.deepEqual(sub.servers.map(s => s.id), order.map(i => ids[i]), 'Обновление ' + revision)
    assert.ok(sub.servers.every(s => s.uuid === 'key-' + revision))
    const chosen = defaultServer(flattenServers(subscriptions), selected.id)
    assert.equal(chosen.id, selected.id)
    assert.equal(chosen.remark, selected.remark)
    assert.equal(chosen.serviceName, selected.serviceName)
  }
})

test('параллельные обновления в обратном порядке сохраняют ID и не смешивают ответы', async t => {
  const pending = []
  mockFeed(t, res => pending.push(res))
  const sub = subscription([profile(1), profile(2)].join('\n'))
  const snapshot = structuredClone(sub)
  const [a, b] = snapshot.servers
  const first = refresh(sub, [sub])
  const second = refresh(sub, [sub])
  assert.equal(pending.length, 2)
  pending[1].end([profile(2, 2), profile(1, 2)].join('\n'))
  const newer = await second
  pending[0].end(profile(1, 1))
  const older = await first
  assert.deepEqual(sub, snapshot)
  assert.deepEqual(older.subscriptions[0].servers, [{ ...a, uuid: 'key-1' }])
  assert.deepEqual(newer.subscriptions[0].servers, [{ ...b, uuid: 'key-2' }, { ...a, uuid: 'key-2' }])
})

test('запоздалый замер после смены ключа не затирает новый пинг того же ID', async t => {
  const sub = subscription([profile(1), profile(2)].join('\n'))
  const [a, b] = sub.servers
  let live = [sub]
  const slow = Promise.withResolvers()
  const oldPing = pingAll(sub, () => live, () => slow.promise)
  mockFeed(t, res => res.end([profile(2, 1), profile(1, 1)].join('\n')))
  live = (await refresh(sub, live)).subscriptions
  live = (await pingAll(live[0], () => live, async () => ({ [a.id]: 18, [b.id]: 42 }))).subscriptions
  slow.resolve({ [a.id]: null, [b.id]: { ping: 500, vpnTest: 'incomplete' } })
  const result = await oldPing
  assert.deepEqual(result.subscriptions[0].servers, [
    { ...b, uuid: 'key-1', ping: 42, vpnTest: 'ok' },
    { ...a, uuid: 'key-1', ping: 18, vpnTest: 'ok' },
  ])
})

test('после двух обновлений пинг получает только сохранившийся профиль', async t => {
  const sub = subscription([profile(1), profile(2)].join('\n'))
  const [removed, kept] = sub.servers
  const replies = [profile(2), [profile(3), profile(2)].join('\n')]
  mockFeed(t, res => res.end(replies.shift()))
  let live = [sub]
  const slow = Promise.withResolvers()
  const pending = pingAll(sub, () => live, () => slow.promise)
  live = (await refresh(live[0], live)).subscriptions
  live = (await refresh(live[0], live)).subscriptions
  const added = structuredClone(live[0].servers[0])
  assert.notEqual(added.id, removed.id)
  assert.equal(added.remark, 'Node-2')
  slow.resolve({ [removed.id]: 75, [kept.id]: 24 })
  const result = await pending
  assert.deepEqual(result.subscriptions[0].servers, [added, { ...kept, ping: 24, vpnTest: 'ok' }])
})

test('пинг удалённой подписки не попадает в новую даже при совпадении ID профиля', async () => {
  const sub = subscription(profile(1))
  let live = [sub]
  const slow = Promise.withResolvers()
  const pending = pingAll(sub, () => live, () => slow.promise)
  live = [{ ...structuredClone(sub), id: 'replacement' }]
  slow.resolve({ [sub.servers[0].id]: 90 })
  assert.deepEqual((await pending).subscriptions, [{ ...sub, id: 'replacement' }])
})
