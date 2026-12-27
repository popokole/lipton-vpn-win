const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const https = require('node:https')
const { createHash } = require('node:crypto')
const { download } = require('../electron/tun-transfer')
const { generateSingboxConfig, TUN_IPV4 } = require('../electron/singbox-config')
const { files, quick, hosts } = require('../electron/tun-targets')

const address = '104.16.132.229'
const data = Buffer.alloc(16384, '0')
const url = new URL(files[0].url)

function request(t, target = files[0]) {
  const request = new EventEmitter()
  request.destroy = t.mock.fn()
  request.end = t.mock.fn()
  const res = Object.assign(new EventEmitter(), {
    statusCode: target.status || 200,
    complete: true, headers: {},
    socket: { authorized: true, localAddress: TUN_IPV4, remoteAddress: address },
    destroy: t.mock.fn(),
  })
  let respond, options
  const onBody = t.mock.fn()
  const controller = new AbortController()
  t.mock.method(https, 'request', (opts, callback) => {
    options = opts
    respond = () => callback(res)
    return request
  })
  const result = download(target, address, controller.signal, onBody)
  return { request, options, res, respond, result, controller, onBody }
}

test('TUN: TLS is bound to the expected source and the already checked numeric destination', async t => {
  const { options, res, respond, result, controller, onBody } = request(t)
  assert.equal(options.hostname, url.hostname)
  assert.equal(options.localAddress, '172.19.0.1')
  assert.equal(options.path, url.pathname + url.search)
  assert.equal(options.family, 4)
  assert.equal(options.port, 443)
  assert.equal(options.agent, false)
  assert.equal(options.servername, url.hostname)
  assert.equal(options.rejectUnauthorized, true)
  assert.equal(options.headers['Accept-Encoding'], 'identity')
  options.lookup(url.hostname, {}, (err, ip, family) => {
    assert.equal(err, null)
    assert.equal(ip, address)
    assert.equal(family, 4)
  })
  res.headers['content-length'] = String(data.length)
  respond()
  res.emit('data', data.subarray(0, 3))
  res.emit('data', data.subarray(3))
  res.emit('end')
  await result
  assert.equal(onBody.mock.callCount(), 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

for (const [label, modify, code, reason] of [
  ['different adapter', r => { r.socket.localAddress = '192.168.1.3' }, 'TUN_ROUTE', 'socket'],
  ['wrong remote', r => { r.socket.remoteAddress = '127.0.0.1' }, 'TUN_ROUTE', 'socket'],
  ['untrusted TLS', r => { r.socket.authorized = false }, 'TUN_HTTPS', 'certificate'],
  ['portal', r => { r.headers['content-type'] = 'text/html; charset=UTF-8' }, 'TUN_HTTPS', 'response'],
  ['redirect', r => { r.statusCode = 302 }, 'TUN_HTTPS', 'response'],
  ['location header', r => { r.headers.location = 'https://other.invalid' }, 'TUN_HTTPS', 'response'],
  ['204 for file', r => { r.statusCode = 204 }, 'TUN_HTTPS', 'response'],
  ['partial content', r => { r.statusCode = 206 }, 'TUN_HTTPS', 'response'],
  ['bad declared length', r => { r.headers['content-length'] = '1' }, 'TUN_TRANSFER', 'length'],
  ['unrequested encoding', r => { r.headers['content-encoding'] = 'gzip' }, 'TUN_TRANSFER', 'length'],
]) {
  test('TUN rejects ' + label + ' before reading any body', async t => {
    const f = request(t)
    modify(f.res)
    f.respond()
    await assert.rejects(f.result, { code, reason })
    assert.equal(f.request.destroy.mock.callCount(), 1)
    assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0)
  })
}

for (const [label, action, reason] of [
  ['truncated stream', r => r.emit('data', data.subarray(1)), 'truncated'],
  ['short transfer with a valid header', r => { r.emit('data', data); r.complete = false }, 'truncated'],
  ['correct length but wrong bytes', r => r.emit('data', Buffer.alloc(16384)), 'content'],
  ['extra data', r => { r.emit('data', data); r.emit('data', Buffer.from('0')) }, 'length'],
  ['abort on last byte', r => { r.emit('data', data); r.emit('aborted') }, 'truncated'],
  ['late read error', r => r.emit('error', Object.assign(new Error('private-domain'), { code: 'ECONNRESET' })), 'reset'],
]) {
  test('TUN: ' + label + ' cannot count as success', async t => {
    const f = request(t)
    f.res.headers['content-length'] = String(data.length)
    f.respond()
    action(f.res)
    f.res.emit('end')
    await assert.rejects(f.result, e => e.code === 'TUN_TRANSFER' && e.reason === reason && !e.message.includes('private-domain'))
    assert.equal(f.request.destroy.mock.callCount(), 1)
  })
}

test('TUN: cancellation closes the socket and rejects even after receiving all bytes before EOF', async t => {
  const f = request(t)
  f.respond()
  f.res.emit('data', data)
  const reason = new Error('смена')
  f.controller.abort(reason)
  f.res.emit('end')
  f.request.emit('error', new Error('late error'))
  await assert.rejects(f.result, e => e === reason)
  assert.equal(f.request.destroy.mock.callCount(), 1)
  assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0)
})

test('TUN: quick checks accept only an empty 204 or a validated small text response', async t => {
  for (const q of quick) {
    const f = request(t, q)
    if (q.size) assert.equal(createHash('sha256').update('success\n').digest('base64'), q.digest)
    f.respond()
    if (q.size) f.res.emit('data', Buffer.from('success\n'))
    f.res.emit('end')
    await f.result
    t.mock.restoreAll()
  }
})

test('TUN: HTTPS errors do not include raw addresses, tokens or certificate subjects', async t => {
  const f = request(t)
  f.request.emit('error', Object.assign(new Error('token-private'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))
  await assert.rejects(f.result, e => e.code === 'TUN_HTTPS' && e.reason === 'certificate' && !e.message.includes('token-private'))
})

test('TUN: both cores route exact probe names ahead of user and region exclusions', () => {
  const server = { type: 'vless', protocol: 'vless', address: '192.0.2.1', port: 443, uuid: 'test' }
  for (const extra of [{}, { localSocksPort: 10808, endpoint: server.address }]) {
    const { config } = generateSingboxConfig([server], {
      mode: 'tun', bypassDomains: ['cloudflare.com', 'googleapis.com', 'jquery.com', 'gstatic.com'], ...extra,
    })
    const rules = config.route.rules
    const index = rules.findIndex(r => r.domain?.includes('speed.cloudflare.com'))
    assert.ok(index > 0 && index < rules.findIndex(r => r.domain_suffix?.includes('cloudflare.com')))
    assert.deepEqual(rules[index].domain, hosts)
    assert.deepEqual(rules[index].inbound, ['tun-in'])
    assert.equal(rules[index].port, 443)
    assert.equal(rules[index].outbound, 'proxy')
    assert.equal(config.inbounds[0].strict_route, true)
    assert.equal(config.dns.final, 'dns-remote')
    if (!extra.localSocksPort) {
      const probe = config.dns.rules.findIndex(r => r.domain?.includes('speed.cloudflare.com'))
      assert.ok(probe >= 0 && probe < config.dns.rules.findIndex(r => r.domain_suffix?.includes('cloudflare.com')))
      assert.equal(config.dns.rules[probe].server, 'dns-remote')
    }
  }
  const proxy = generateSingboxConfig([server], { mode: 'proxy' }).config
  assert.equal(proxy.route.rules.some(r => r.domain?.includes('speed.cloudflare.com')), false)
})
