const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { runInNewContext } = require('node:vm')
const subscriptionManager = require('../electron/subscription-manager')
const { createSubscriptionWrites } = require('../electron/subscription-writes')

const previous = 'vless://00000000-0000-4000-8000-000000000001@old.invalid:443#Old'
const fresh = 'vless://00000000-0000-4000-8000-000000000002@new.invalid:443#New'

function vmess(fields) {
  return 'vmess://' + Buffer.from(JSON.stringify(fields)).toString('base64')
}

function mockFeed(t) {
  const cache = {
    hwid: 'mock-hwid',
    subscriptions: [{
      id: 'paid', url: 'https://feed.invalid/sub', lastUpdated: 123,
      servers: [{ ...subscriptionManager.parseUri(previous), ping: 47, vpnTest: 'ok' }],
      userInfo: { upload: 1, download: 2, total: 100, expire: 999 },
    }, { id: 'trial', isTrial: true, servers: [] }],
  }
  const settingsManager = {
    get: key => cache[key],
    set: t.mock.fn((key, value) => { cache[key] = value }),
  }
  const load = Module._load
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === './settings-manager') return settingsManager
    return load.call(this, id, ...args)
  })
  t.mock.method(os, 'hostname', () => 'mock-device')
  t.mock.method(os, 'release', () => '10.0.22631')
  t.mock.method(require('node:http'), 'request', () => assert.fail('Неожиданный HTTP-запрос'))

  const req = new EventEmitter()
  req.destroy = t.mock.fn()
  let respond
  t.mock.method(require('node:https'), 'request', ({ timeout }, callback) => {
    req.timeout = timeout
    req.end = () => { respond = callback }
    return req
  })
  function reply(body, statusCode = 200, type = 'text/plain') {
    const headers = { 'content-type': type, 'subscription-userinfo': 'download=90; total=200' }
    const res = Object.assign(new PassThrough(), { statusCode, headers })
    respond(res)
    res.end(body)
  }
  const notify = t.mock.fn()
  const writes = createSubscriptionWrites(subscriptionManager, settingsManager, notify)
  return { cache, writes, notify, set: settingsManager.set, req, reply }
}

for (const [name, body, status, type] of [
  ['пустой ответ', ''],
  ['только пробелы', ' \r\n\t'],
  ['повреждённые ссылки', 'vmess://%%%\nvless://[broken'],
  ['профили без адреса и ключа', 'vless://\nvmess://e30=\ntrojan://'],
  ['пустые ключи', 'vless://@new.invalid\ntrojan://%20@new.invalid\n' + vmess({ add: 'new.invalid', id: ' ' })],
  ['пустые адреса', 'vless://key@%20\ntrojan://key@\n' + vmess({ add: ' ', id: 'key' })],
  ['страница ошибки', '<html><body>Bad Gateway</body></html>', 200, 'text/html'],
  ['HTML с примером ссылки', `<!doctype html><pre>\n${fresh}\n</pre>`, 200, 'text/html; charset=utf-8'],
  ['тип HTML без разметки', fresh, 200, 'Text/HTML; charset=UTF-8'],
  ['тип XHTML', fresh, 200, 'application/xhtml+xml'],
  ['HTML под видом текста', `\uFEFF <html>\n${fresh}\n</html>`],
  ['HTML в Base64', Buffer.from(`<pre>\n${fresh}\n</pre>`).toString('base64')],
  ['HTTP 503 с корректной ссылкой', fresh, 503],
]) {
  test(`кэш подписки сохраняется (${name})`, async t => {
    const { cache, writes, notify, set, reply } = mockFeed(t)
    const before = structuredClone(cache)
    const pending = writes.refresh('paid')
    reply(body, status, type)
    await assert.rejects(pending, status === 503 ? /503/ : { name: 'Error', message: /[а-я]/i })
    assert.deepEqual(cache, before)
    assert.equal(set.mock.callCount(), 0)
    assert.equal(notify.mock.callCount(), 0)
  })
}

test('обычная и Base64-подписка сохраняют все поддерживаемые протоколы и пропускают неполные профили', () => {
  const body = [
    fresh, 'vless://new.invalid:443', 'vless://key@new.invalid:0',
    vmess({ add: 'vm.invalid', id: 'key', port: '8443' }),
    vmess({ add: 'vm.invalid' }), vmess({ id: 'key' }), vmess({ add: {}, id: 'key' }),
    vmess({ add: 'vm.invalid', id: [], port: 443 }), vmess({ add: 'vm.invalid', id: 'key', port: 65536 }),
    'trojan://pass@[2001:db8::1]#IPv6', 'trojan://new.invalid:443',
  ].join('\r\n')
  for (const raw of [body, Buffer.from(body).toString('base64')]) {
    const servers = subscriptionManager.parseSubscriptionServers(raw)
    assert.deepEqual(servers.map(s => [s.protocol, s.address, s.port]), [
      ['vless', 'new.invalid', 443], ['vmess', 'vm.invalid', 8443], ['trojan', '[2001:db8::1]', 443],
    ])
    assert.equal(servers[1].uuid, 'key')
    assert.equal(servers[2].password, 'pass')
  }
})

test('таймаут обновления закрывает запрос и сохраняет кэш подписки', async t => {
  const { cache, writes, req } = mockFeed(t)
  const before = structuredClone(cache)
  const pending = writes.refresh('paid')
  assert.ok(req.timeout > 0)
  req.emit('timeout')
  await assert.rejects(pending, /таймаут/i)
  assert.equal(req.destroy.mock.callCount(), 1)
  assert.deepEqual(cache, before)
})

// Проверяем обработчик IPC с настоящим модулем записи, не запуская Electron.
function refreshHandler(subscriptionWrites) {
  const source = readFileSync(require.resolve('../main.js'), 'utf8')
  const handler = source.match(/^([ \t]*)ipcMain\.handle\(['"]sub:refresh['"],[\s\S]*?^\1\}\)/m)
  assert.ok(handler, 'Не найден обработчик sub:refresh')
  return runInNewContext(handler[0], {
    ipcMain: { handle: (_, fn) => fn }, subscriptionWrites,
  })
}

test('обработчик обновления сохраняет новые серверы и счётчики только для выбранной подписки', async t => {
  const { cache, writes, notify, set, reply } = mockFeed(t)
  const trial = structuredClone(cache.subscriptions[1])
  const pending = refreshHandler(writes)(null, 'paid')
  reply(fresh)
  assert.equal((await pending).success, true)
  assert.equal(set.mock.callCount(), 1)
  assert.equal(notify.mock.callCount(), 1)
  assert.deepEqual(notify.mock.calls[0].arguments, [cache.subscriptions])
  const [paid, kept] = cache.subscriptions
  assert.deepEqual(paid.servers.map(s => s.address), ['new.invalid'])
  assert.equal(paid.userInfo.download, 90)
  assert.ok(paid.lastUpdated > 123)
  assert.deepEqual(kept, trial)
})

for (const [name, body] of [['пустой', ''], ['успешный', fresh]]) {
  test(`запоздалый ${name} ответ не восстанавливает удалённую подписку`, async t => {
    const { cache, writes, notify, set, reply } = mockFeed(t)
    const pending = refreshHandler(writes)(null, 'paid')
    cache.subscriptions = cache.subscriptions.filter(s => s.id !== 'paid')
    const before = structuredClone(cache)
    reply(body)
    const result = await pending
    assert.deepEqual(cache, before)
    assert.equal(set.mock.callCount(), 0)
    assert.equal(notify.mock.callCount(), 0)
    if (result.success) assert.deepEqual(result.subscriptions, before.subscriptions)
    else assert.match(result.error, body ? /список подписок изменился/i : /не найдено серверов/i)
  })
}
