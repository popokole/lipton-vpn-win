const assert = require('node:assert/strict')
const test = require('node:test')
const { parseSubscriptionServers, parseUri } = require('../electron/subscription-manager')

function profile(options, key = 'key') {
  return `vless://${key}@edge.invalid:443?security=reality&pbk=public&${options}#Node`
}

function parse(links, previous) {
  return parseSubscriptionServers(links.join('\n'), previous)
}

test('при смене ключей и перестановке профилей выбор сохраняется по flow и sid', async () => {
  const { defaultServer } = await import('../src/lib/servers.mjs')
  const variants = ['sid=aa', 'sid=aa&flow=xtls-rprx-vision', 'sid=bb']
  const previous = parse(variants.map(options => profile(options)))
  const order = [2, 0, 1]
  const updated = parse(order.map(i => profile(variants[i], 'new').replace('pbk=public', 'pbk=next')), previous)
  assert.deepEqual(updated.map(s => s.id), order.map(i => previous[i].id))
  const chosen = defaultServer(updated, previous[1].id)
  assert.equal(chosen.flow, 'xtls-rprx-vision')
  assert.equal(chosen.sid, 'aa')
  assert.equal(chosen.uuid, 'new')
  assert.equal(chosen.pbk, 'next')
})

test('новая строка в начале не забирает ID точных совпадений в конце списка', () => {
  const first = profile('sid=aa')
  const second = profile('sid=bb')
  const previous = parse([first, second])
  const [added, kept, rotated] = parse([profile('sid=cc'), first, profile('sid=bb', 'new')], previous)
  assert.equal(kept.id, previous[0].id)
  assert.equal(rotated.id, previous[1].id)
  assert.ok(added.id && !previous.some(s => s.id === added.id))
})

test('смена учётных данных не забирает ID неизменённого профиля с тем же названием', () => {
  for (const protocol of ['vless', 'trojan']) {
    const link = key => `${protocol}://${key}@edge.invalid:443#Node`
    const previous = parse([link('keep'), link('old')])
    const updated = parse([link('new'), link('keep')], previous)
    assert.deepEqual(updated.map(s => s.id), [previous[1].id, previous[0].id])
    assert.equal(updated[0][protocol === 'trojan' ? 'password' : 'uuid'], 'new')
  }
})

test('при смене ключа, sid и отпечатка единственный прежний профиль сохраняет ID', () => {
  const previous = parse([profile('sid=aa&fp=firefox')])
  previous[0].ping = 17
  const [updated] = parse([profile('sid=bb', 'new')], previous)
  assert.equal(updated.id, previous[0].id)
  assert.equal(updated.sid, 'bb')
  assert.equal(updated.fp, 'chrome')
  assert.equal(updated.ping, null)
})

test('при одновременной смене всех sid и ключей профили остаются привязаны к flow', () => {
  const links = (sid, key) => [profile(`sid=${sid}`, key), profile(`sid=${sid}&flow=xtls-rprx-vision`, key)]
  const previous = parse(links('aa', 'old'))
  const updated = parse(links('bb', 'new').reverse(), previous)
  assert.deepEqual(updated.map(s => s.id), [previous[1].id, previous[0].id])
})

test('повторный ID из кэша используется один раз, с приоритетом точного совпадения', () => {
  const first = profile('sid=aa')
  const other = profile('sid=bb').replace('#Node', '#Other')
  const previous = parse([first, other, first, first])
  previous[1].id = previous[0].id
  previous[3].id = previous[2].id
  const snapshot = structuredClone(previous)
  const links = [other.replace('key', 'new'), first, first, first]
  const updated = parse(links, previous)
  assert.deepEqual(previous, snapshot)
  assert.deepEqual(updated.slice(1, 3).map(s => s.id), [previous[0].id, previous[2].id])
  assert.equal(new Set(updated.map(s => s.id)).size, 4)
  assert.deepEqual(parse(links, updated), updated)
})

test('параметры gRPC и Reality сохраняются отдельно от имени службы, пути и режима XHTTP', () => {
  const options = 'type=grpc&serviceName=svc&authority=edge.invalid%3A8443&mode=multi&path=%2Frpc&spx=%2Fcover%3Fa%3D1%26b%3D2'
  for (const protocol of ['vless', 'trojan']) {
    const server = parseUri(profile(options).replace('vless:', protocol + ':'))
    assert.equal(server.grpcAuthority, 'edge.invalid:8443')
    assert.equal(server.grpcMultiMode, true)
    assert.equal(server.spx, '/cover?a=1&b=2')
    assert.equal(server.path, '/rpc')
  }
  const grpc = parseUri(profile(options))
  assert.equal(grpc.serviceName, 'svc')
  assert.equal(grpc.mode, 'auto')
  assert.equal(parseUri(profile('type=grpc&mode=gun')).grpcMultiMode, false)
  const xhttp = parseUri(profile('type=xhttp&mode=packet-up&path=%2Fupload&spx=%2Fcover'))
  assert.equal(xhttp.mode, 'packet-up')
  assert.equal(xhttp.path, '/upload')
  assert.equal(xhttp.spx, '/cover')
})

test('параметры gRPC в VMess не меняют путь, посторонние параметры в TLS и XHTTP игнорируются', () => {
  const vmess = {
    add: 'edge.invalid', id: 'key', net: 'grpc', tls: 'tls', path: '/rpc',
    authority: 'host.invalid', mode: 'multi', spx: '/ignored',
  }
  const grpc = parseUri('vmess://' + Buffer.from(JSON.stringify(vmess)).toString('base64'))
  assert.equal(grpc.grpcAuthority, 'host.invalid')
  assert.equal(grpc.grpcMultiMode, true)
  assert.equal(grpc.path, '/rpc')
  assert.equal(grpc.spx, undefined)
  const xhttp = parseUri(profile('type=xhttp&authority=ignored&mode=multi'))
  assert.equal(xhttp.grpcAuthority, undefined)
  assert.equal(xhttp.grpcMultiMode, undefined)
  assert.equal(xhttp.mode, 'auto')
})

test('разные authority, mode и spx различают профили gRPC при ротации ключа', () => {
  const variants = ['', '&authority=edge.invalid', '&mode=multi', '&spx=%2Fother']
  const links = key => variants.map(extra => profile('type=grpc&serviceName=svc' + extra, key))
  const previous = parse(links('old'))
  const updated = parse(links('new').reverse(), previous)
  assert.deepEqual(updated.map(s => s.id), previous.map(s => s.id).reverse())
})
