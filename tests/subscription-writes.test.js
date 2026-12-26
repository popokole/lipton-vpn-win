const assert = require('node:assert/strict')
const test = require('node:test')
const { createSubscriptionWrites } = require('../electron/subscription-writes')

function subscription(id) {
  return {
    id, isTrial: id === 'trial', url: 'https://feed.invalid/' + id,
    addedAt: 1, lastUpdated: 10, userInfo: { download: 1 },
    servers: [{ id: id + '-1', address: id + '.invalid', port: 443, uuid: 'first', ping: null }],
  }
}

const paid = subscription('paid')
const trial = subscription('trial')
const fresh = {
  ...paid, lastUpdated: 20, userInfo: { download: 90 },
  servers: [{ ...paid.servers[0], uuid: 'second' }],
}

function setup(...initial) {
  const state = { subscriptions: structuredClone(initial), newsReadIds: [] }
  const replies = [], saved = [], notified = []
  function waitForReply() {
    const { promise, resolve } = Promise.withResolvers()
    replies.push(resolve)
    return promise
  }

  // Как в менеджере, ответ содержит весь список на момент начала запроса.
  const manager = {
    normalizeUrl: url => url.replace('old.invalid', 'feed.invalid'),
    async add(url) {
      const list = structuredClone(state.subscriptions)
      const id = await waitForReply()
      const entry = { ...subscription(id), url: this.normalizeUrl(url) }
      return { success: true, subscription: entry, subscriptions: [...list, entry] }
    },
    async refresh(sub, list) {
      const before = structuredClone(list)
      const update = structuredClone(await waitForReply())
      const subscriptions = before.map(s => s.id === sub.id ? { ...s, ...update } : s)
      return { success: true, subscriptions }
    },
  }
  const settings = {
    get: key => state[key],
    set(key, value) {
      assert.equal(key, 'subscriptions')
      saved.push(structuredClone(value))
      state[key] = value
    },
  }
  const writes = createSubscriptionWrites(manager, settings, list => notified.push(structuredClone(list)))
  function checkCommits(...lists) {
    assert.deepEqual(saved, lists)
    assert.deepEqual(notified, lists)
    if (lists.length) assert.deepEqual(state.subscriptions, lists.at(-1))
  }
  return { writes, state, replies, checkCommits }
}

for (const first of [0, 1]) {
  test(`из двух обновлений сохраняется только последнее (первым пришёл ответ №${first + 1})`, async () => {
    const { writes, replies, checkCommits } = setup(paid)
    const requests = [writes.refresh(paid.id), writes.refresh(paid.id)]
    for (const i of [first, 1 - first]) {
      replies[i](i === 0 ? { lastUpdated: 30 } : fresh)
      const result = await requests[i]
      assert.equal(result.success, i === 1)
      if (i === 1) assert.deepEqual(result.subscriptions, [fresh])
    }
    checkCommits([fresh])
  })
}

test('запоздалое обновление не возвращает удалённую подписку', async () => {
  const { writes, state, replies, checkCommits } = setup(paid, trial)
  const pending = writes.refresh(paid.id)
  state.subscriptions = [structuredClone(trial)]
  replies[0](fresh)
  assert.equal((await pending).success, false)
  assert.deepEqual(state.subscriptions, [trial])
  checkCommits()
})

for (const change of [{ url: 'https://feed.invalid/new' }, { addedAt: 2 }, { lastUpdated: 11 }]) {
  test(`обновление отклоняется при изменении ${Object.keys(change)[0]} у того же ID`, async () => {
    const { writes, state, replies, checkCommits } = setup(paid)
    const pending = writes.refresh(paid.id)
    state.subscriptions = [{ ...structuredClone(paid), ...change }]
    replies[0](fresh)
    assert.equal((await pending).success, false)
    assert.deepEqual(state.subscriptions, [{ ...paid, ...change }])
    checkCommits()
  })
}

test('выход отменяет добавление и обновление даже при тех же данных в новой сессии', async () => {
  const { writes, state, replies, checkCommits } = setup(trial)
  const add = writes.add(paid.url)
  const refresh = writes.refresh(trial.id)
  writes.invalidate()
  state.subscriptions = [structuredClone(trial)]
  replies[0]('old')
  replies[1]({ lastUpdated: 40 })
  assert.equal((await add).success, false)
  assert.equal((await refresh).success, false)
  checkCommits()
  const next = writes.add(paid.url)
  replies[2](paid.id)
  assert.equal((await next).success, true)
  checkCommits([trial, paid])
})

for (const [name, url] of [['повторная ссылка', paid.url], ['другая ссылка', 'https://feed.invalid/other']]) {
  test(`два запроса добавляют одну платную подписку (${name})`, async () => {
    const { writes, replies, checkCommits } = setup(trial)
    const slow = writes.add(url)
    const fast = writes.add(paid.url)
    replies[1](paid.id)
    assert.equal((await fast).success, true)
    replies[0]('duplicate')
    assert.equal((await slow).success, false)
    checkCommits([trial, paid])
  })
}

test('пробная подписка со старым адресом исключает дубликат после нормализации', async () => {
  const { writes, state, replies, checkCommits } = setup()
  const pending = writes.add(trial.url)
  state.subscriptions = [{ ...structuredClone(trial), url: 'https://old.invalid/trial' }]
  replies[0](paid.id)
  assert.equal((await pending).success, false)
  checkCommits()
})

test('добавление платной подписки сохраняет обновление пробной', async () => {
  const { writes, replies, checkCommits } = setup(trial)
  const add = writes.add(paid.url)
  const refresh = writes.refresh(trial.id)
  const updated = { ...trial, lastUpdated: 15, userInfo: { download: 3 } }
  replies[1](updated)
  assert.equal((await refresh).success, true)
  replies[0](paid.id)
  assert.deepEqual((await add).subscriptions, [updated, paid])
  checkCommits([updated], [updated, paid])
})

test('запоздалое обновление пробной подписки сохраняет добавленную платную', async () => {
  const { writes, replies, checkCommits } = setup(trial)
  const refresh = writes.refresh(trial.id)
  const add = writes.add(paid.url)
  replies[1](paid.id)
  assert.deepEqual((await add).subscriptions, [trial, paid])
  const updated = { ...trial, lastUpdated: 15, userInfo: { download: 3 } }
  replies[0](updated)
  assert.deepEqual((await refresh).subscriptions, [updated, paid])
  checkCommits([trial, paid], [updated, paid])
})

test('обновление платной подписки не возвращает удалённую пробную', async () => {
  const { writes, state, replies, checkCommits } = setup(paid, trial)
  const pending = writes.refresh(paid.id)
  state.subscriptions = state.subscriptions.filter(s => !s.isTrial)
  replies[0](fresh)
  assert.deepEqual((await pending).subscriptions, [fresh])
  checkCommits([fresh])
})

test('параллельное обновление платной и пробной подписок сохраняет оба ответа', async () => {
  const { writes, replies, checkCommits } = setup(paid, trial)
  const a = writes.refresh(paid.id)
  const b = writes.refresh(trial.id)
  const updated = { ...trial, lastUpdated: 15, servers: [{ ...trial.servers[0], uuid: 'new' }] }
  replies[1](updated)
  assert.deepEqual((await b).subscriptions, [paid, updated])
  replies[0](fresh)
  assert.deepEqual((await a).subscriptions, [fresh, updated])
  checkCommits([paid, updated], [fresh, updated])
})

test('обновление сохраняет прочитанные новости, новое имя и пинг другой подписки', async () => {
  const { writes, state, replies, checkCommits } = setup(paid, trial)
  const pending = writes.refresh(paid.id)
  state.newsReadIds = ['12', '13']
  const measured = { ...trial, servers: [{ ...trial.servers[0], ping: 47, vpnTest: 'ok' }] }
  state.subscriptions = structuredClone([measured, { ...paid, name: 'Дом' }])
  replies[0](fresh)
  const expected = [measured, { ...fresh, name: 'Дом' }]
  assert.deepEqual((await pending).subscriptions, expected)
  assert.deepEqual(state.newsReadIds, ['12', '13'])
  checkCommits(expected)
})

test('после смены ключа пинг не переносится на новый профиль с тем же ID', async () => {
  const { writes, state, replies, checkCommits } = setup(paid)
  const pending = writes.refresh(paid.id)
  state.subscriptions = [{ ...paid, servers: [{ ...paid.servers[0], ping: 37, vpnTest: 'ok' }] }]
  replies[0](fresh)
  assert.equal((await pending).success, true)
  checkCommits([fresh])
})

test('обновление сохраняет пинг неизменившегося профиля, измеренный во время запроса', async () => {
  const { writes, state, replies, checkCommits } = setup(paid)
  const pending = writes.refresh(paid.id)
  const measured = { ...paid.servers[0], ping: 37, vpnTest: 'ok' }
  state.subscriptions = structuredClone([{ ...paid, servers: [measured] }])
  replies[0]({ ...fresh, servers: paid.servers })
  assert.equal((await pending).success, true)
  checkCommits([{ ...fresh, servers: [measured] }])
})
