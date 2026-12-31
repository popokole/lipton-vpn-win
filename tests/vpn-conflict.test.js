const test = require('node:test')
const assert = require('node:assert/strict')
const { detectVpnConflict, vpnConflictMessage } = require('../electron/vpn-conflict')

const active = [{ address: '10.100.0.2', internal: false }]
const detect = interfaces => detectVpnConflict({ platform: 'win32', networkInterfaces: () => interfaces })

test('Windows VPN evidence requires a recognizable adapter with a usable address', () => {
  for (const alias of ['CloudflareWARP', 'Cloudflare WARP', 'WARP', 'cloudflare warp #2']) {
    assert.equal(detect({ OpenVPN: active, [alias]: active }), 'warp')
  }
  for (const alias of ['WireGuard Tunnel', 'OpenVPN Data Channel Offload', 'NordLynx', 'ProtonVPN']) {
    assert.equal(detect({ [alias]: active }), 'vpn')
  }
  for (const alias of ['LiptonTUN', 'Lipton VPN', 'VPN', 'Wi-Fi', 'Ethernet', 'tun0', 'vEthernet (WSL)',
    'VirtualBox Host-Only Network', 'Tailscale', 'WarpDrive', 'Cloudflare DNS', 'My VPN Adapter']) {
    assert.equal(detect({ [alias]: active }), null, alias)
  }
  for (const entries of [[], null, [{ address: '10.0.0.1', internal: true }],
    ...['127.0.0.1', '0.0.0.0', '169.254.1.1', 'fe80::a', 'invalid'].map(address => [{ address }])]) {
    assert.equal(detect({ CloudflareWARP: entries }), null)
  }
})

test('unavailable or non-Windows adapter data does not affect connection', () => {
  let reads = 0
  const networkInterfaces = () => { reads++; throw Error('private data') }
  assert.equal(detectVpnConflict({ platform: 'linux', networkInterfaces }), null)
  assert.equal(reads, 0)
  assert.equal(detectVpnConflict({ platform: 'win32', networkInterfaces }), null)
  assert.equal(reads, 1)
})

test('only known network failures with evidence get actionable conflict advice', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  assert.equal(vpnConflictMessage('EPERM', 'warp', 'vpn'), null)
  assert.equal(vpnConflictMessage('TUN_ROUTE', null, null), null)
  assert.equal(warn.mock.callCount(), 0)
  for (const code of ['TUN_DNS', 'TUN_ROUTE', 'TUN_HTTPS', 'TUN_TRANSFER', 'TUN_CORE']) {
    assert.match(vpnConflictMessage(code, null, 'vpn'), /Возможен конфликт.*Отключите другой VPN.*повторите/)
    assert.match(vpnConflictMessage(code, 'vpn', 'warp'), /Cloudflare WARP/)
    assert.match(vpnConflictMessage(code, 'warp', null), /Cloudflare WARP/)
  }
})
