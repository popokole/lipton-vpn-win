const assert = require('node:assert/strict')
const test = require('node:test')
const { createServer, get } = require('node:http')
const { randomUUID, randomBytes } = require('node:crypto')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { probeConfig, probeProfile, measureProfiles } = require('../electron/profile-probes')
const core = require('../electron/vpn-manager')

const host = '127.0.0.1'

test('a successful 204 with a truncated file is not a successful VPN test', async () => {
  const a = { id: 'one', address: host }
  const results = await measureProfiles([a, { ...a, id: 'two' }], async () => 23,
    new AbortController().signal, a, 10809, async () => { throw Error('short') })
  assert.deepEqual(results.one, { ping: 23, vpnTest: 'incomplete' })
  assert.deepEqual(results.one, results.two)
})

test('test profile has one local listener, one outbound, no bypass', () => {
  const cfg = probeConfig({ protocol: 'vless', uuid: randomUUID(), address: host, port: 443 }, 18181)
  assert.deepEqual(cfg.inbounds.map(x => [x.protocol, x.listen, x.port]), [['http', host, 18181]])
  assert.deepEqual(cfg.outbounds.map(x => x.protocol), ['vless'])
  assert.equal(cfg.routing, undefined)
})

for (const network of ['tcp', 'grpc']) {
  test('local Xray ' + network + ' delivers a complete file', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
    const data = randomBytes(1024 * 1024)
    const web = createServer((req, res) => res.end(data))
    web.listen(0, host)
    await once(web, 'listening')
    t.after(() => web.close())
    const reserve = createServer()
    reserve.listen(0, host)
    await once(reserve, 'listening')
    const port = reserve.address().port
    const uuid = randomUUID()
    const streamSettings = { network, ...(network === 'grpc' ? { grpcSettings: { serviceName: 'test' } } : {}) }
    const server = {
      inbounds: [{ listen: host, port, protocol: 'vless', settings: { clients: [{ id: uuid }], decryption: 'none' }, streamSettings }],
      outbounds: [{ protocol: 'freedom', settings: { redirect: host + ':' + web.address().port } }],
    }
    await new Promise(resolve => reserve.close(resolve))
    const child = spawn(core.findXray(), ['run', '-config', 'stdin:'], { windowsHide: true })
    t.after(() => core.stopChild(child))
    const signal = AbortSignal.timeout(14000)
    const ready = core.waitForXray(child, signal)
    child.stdin.end(JSON.stringify(server))
    await ready
    const profile = { address: host, port, uuid, network, protocol: 'vless', serviceName: 'test' }
    await probeProfile(profile, async (mode, clientPort) => {
      assert.equal(mode, 'proxy')
      const response = await new Promise((resolve, reject) => {
        get({ host, port: clientPort, path: 'http://127.0.0.1:' + web.address().port + '/file',
          signal, agent: false }, resolve).on('error', reject)
      })
      assert.equal(response.statusCode, 200)
      const chunks = []
      for await (const chunk of response) chunks.push(chunk)
      assert.ok(Buffer.concat(chunks).equals(data))
    }, 0, signal)
  })
}
