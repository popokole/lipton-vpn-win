const assert = require('node:assert/strict')
const https = require('node:https')
const test = require('node:test')
const { parseUri } = require('../electron/subscription-manager')
const { generateConfig } = require('../electron/xray-config')
const { generateSingboxConfig, UnsupportedServerError } = require('../electron/singbox-config')

test.beforeEach(t => {
  t.mock.method(https, 'request', () => assert.fail('Неожиданный сетевой запрос'))
})

function profile(options) {
  return parseUri('vless://key@edge.invalid:443?security=reality&pbk=public&sni=front.invalid&flow=xtls-rprx-vision&' + options)
}

test('Xray: gRPC передаёт authority и multi отдельно от SNI и исключает flow', () => {
  const server = Object.freeze(profile('type=grpc&serviceName=svc&authority=rpc.invalid%3A8443&mode=multi&path=%2Frpc&spx=%2Fcover%3Fa%3D1%26b%3D2'))
  const [outbound] = generateConfig(server).outbounds
  const { grpcSettings, realitySettings } = outbound.streamSettings
  assert.deepEqual(grpcSettings, { serviceName: 'svc', authority: 'rpc.invalid:8443', multiMode: true })
  assert.equal(realitySettings.serverName, 'front.invalid')
  assert.equal(realitySettings.spiderX, '/cover?a=1&b=2')
  assert.equal(Object.hasOwn(outbound.settings.vnext[0].users[0], 'flow'), false)
})

test('Xray: режим gun выключает multi, путь транспорта не заменяет spx', () => {
  const [grpc] = generateConfig(profile('type=grpc&mode=gun&path=%2Frpc')).outbounds
  assert.deepEqual(grpc.streamSettings.grpcSettings, { serviceName: '', multiMode: false })
  assert.equal(grpc.streamSettings.realitySettings.spiderX, '/')
  const [tcp] = generateConfig(profile('type=tcp&path=%2Fother')).outbounds
  assert.equal(tcp.streamSettings.realitySettings.spiderX, '/')
  assert.equal(tcp.settings.vnext[0].users[0].flow, 'xtls-rprx-vision')
})

test('Xray: XHTTP и REALITY используют разные пути', () => {
  const [outbound] = generateConfig(profile('type=xhttp&path=%2Fupload&mode=packet-up&spx=%2Fcover')).outbounds
  const stream = outbound.streamSettings
  assert.deepEqual(stream.xhttpSettings, { path: '/upload', host: '', mode: 'packet-up' })
  assert.equal(stream.realitySettings.spiderX, '/cover')
  assert.equal(stream.grpcSettings, undefined)
})

test('Xray: gRPC с TLS сохраняет параметры VMess и Trojan без REALITY', () => {
  const vmess = { add: 'edge.invalid', id: 'key', net: 'grpc', tls: 'tls', authority: 'rpc.invalid', mode: 'multi' }
  for (const uri of [
    'vmess://' + Buffer.from(JSON.stringify(vmess)).toString('base64'),
    'trojan://key@edge.invalid:443?type=grpc&security=tls&authority=rpc.invalid&mode=multi',
  ]) {
    const [outbound] = generateConfig(parseUri(uri)).outbounds
    const { grpcSettings, realitySettings, tlsSettings } = outbound.streamSettings
    assert.equal(grpcSettings.authority, 'rpc.invalid')
    assert.equal(grpcSettings.multiMode, true)
    assert.equal(tlsSettings.serverName, 'edge.invalid')
    assert.equal(realitySettings, undefined)
  }
})

test('sing-box: обычный gRPC и стандартный spx не добавляют лишних полей', () => {
  const server = profile('type=grpc&serviceName=svc&mode=gun&authority=&spx=%2F')
  const { config, selectedTag, skipped } = generateSingboxConfig([server], { mode: 'proxy' })
  const outbound = config.outbounds.find(o => o.tag === selectedTag)
  assert.deepEqual(skipped, [])
  assert.deepEqual(outbound.transport, { type: 'grpc', service_name: 'svc' })
  assert.deepEqual(outbound.tls.reality, { enabled: true, public_key: 'public' })
  assert.equal(Object.hasOwn(outbound, 'flow'), false)
})

test('sing-box: в режиме TUN через Xray параметры профиля обрабатывает Xray', () => {
  const server = profile('type=grpc&mode=multi&spx=%2Fcover')
  const { config, skipped } = generateSingboxConfig([server], {
    mode: 'tun', selectedId: server.id, localSocksPort: 10808, endpoint: '192.0.2.1',
  })
  assert.deepEqual(skipped, [])
  assert.deepEqual(config.outbounds.find(o => o.tag === 'proxy'), {
    type: 'socks', tag: 'proxy', server: '127.0.0.1', server_port: 10808, version: '5',
  })
})

for (const [options, reason] of [
  ['type=grpc&authority=rpc.invalid', /authority/],
  ['type=grpc&mode=multi', /multi/],
  ['type=tcp&spx=%2Fcover', /spx/],
]) {
  test('sing-box: пропускает только несовместимый профиль ' + options, () => {
    const unsupported = profile(options)
    const supported = profile('type=tcp')
    const servers = [unsupported, supported]
    const { config, tags, selectedTag, skipped } = generateSingboxConfig(servers)
    assert.deepEqual(tags, { [supported.id]: 'srv-1' })
    assert.equal(selectedTag, tags[supported.id])
    assert.deepEqual(config.outbounds.find(o => o.type === 'selector').outbounds, [selectedTag])
    assert.deepEqual(skipped.map(s => s.id), [unsupported.id])
    assert.match(skipped[0].reason, reason)
    assert.throws(() => generateSingboxConfig(servers, { selectedId: unsupported.id }),
      err => err instanceof UnsupportedServerError && reason.test(err.message))
  })
}
