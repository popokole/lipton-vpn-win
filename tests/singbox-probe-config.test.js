const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { generateSingboxConfig } = require('../electron/singbox-config')

const SB_EXE = path.join(__dirname, '..', 'resources', 'sing-box', 'sing-box.exe')
const HTTP_PORT = 18181
const API_PORT = 19191
const HEALTH_PORT = 19192
const server = {
  id: 'test', protocol: 'vless', address: '192.0.2.1', port: 443,
  uuid: '11111111-2222-4333-8444-555555555555',
}
const probeBody = () => assert.fail('Неожиданная загрузка')

// Сокеты не открываем. Первые два кандидата для health-in заняты прокси и API.
function mockManager(execFile) {
  const ports = [API_PORT, HTTP_PORT, API_PORT, HEALTH_PORT]
  const mocks = {
    net: {
      createServer: () => ({
        unref() {}, on() {}, listen(port, host, cb) { cb() },
        address: () => ({ port: ports.shift() }), close: cb => cb(),
      }),
    },
    child_process: { execFile },
    dns: {}, http: {}, './logger': {}, './system-proxy': {}, './firewall-guard': {},
  }
  const filename = require.resolve('../electron/singbox-manager')
  const cached = require.cache[filename]
  const load = Module._load
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && Object.hasOwn(mocks, id)) return mocks[id]
    return load.call(this, id, parent, ...args)
  }
  try {
    return require(filename)
  } finally {
    Module._load = load
    if (cached) require.cache[filename] = cached
    else delete require.cache[filename]
  }
}

async function checkConfig(t, opts) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lipton-sb-probe-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const workDir = path.join(dataDir, 'sing-box')
  const file = path.join(workDir, 'config.json')
  const check = ['check', '-c', file, '-D', workDir]
  // Останавливаем connect на этапе проверки, до DNS, брандмауэра и запуска ядра.
  const stop = new Error('Конфиг получен')
  const manager = mockManager((exe, args) => {
    assert.equal(exe, SB_EXE)
    assert.deepEqual(args, check)
    throw stop
  })
  await assert.rejects(manager.connect(server, { ...opts, dataDir, httpPort: HTTP_PORT }), err => err === stop)
  execFileSync(SB_EXE, check, { windowsHide: true, timeout: 20000, stdio: 'pipe' })
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

const cases = [
  ['TUN с обходом РФ', { tunMode: true, probeBody }, true],
  ['TUN без обхода и строгой маршрутизации', { tunMode: true, bypassRu: false, strictRoute: false, probeBody }, true],
  ['прокси с обходом РФ по умолчанию', { probeBody }, true],
  ['прокси с обходом РФ и своих доменов', { bypassRu: true, bypassDomains: ['cdn.example'], probeBody }, true],
  ['прокси с обходом своих доменов', { bypassRu: false, bypassDomains: ['cdn.example'], probeBody }, true],
  ['прокси без обхода', { bypassRu: false, probeBody }, false],
  ['TUN без контрольной загрузки', { tunMode: true }, false],
  ['прокси с обходом без контрольной загрузки', { bypassRu: true, bypassDomains: ['cdn.example'] }, false],
]

for (const [name, opts, dedicated] of cases) {
  test(`sing-box check: health-in, ${name}`, { skip: process.platform !== 'win32' }, async t => {
    const config = await checkConfig(t, opts)
    const { config: base } = generateSingboxConfig([server], {
      mode: opts.tunMode ? 'tun' : 'proxy', httpPort: HTTP_PORT, strictRoute: opts.strictRoute,
      bypassRu: opts.bypassRu, bypassDomains: opts.bypassDomains,
    })
    assert.equal(config.experimental.clash_api.external_controller, `127.0.0.1:${API_PORT}`)
    if (dedicated) {
      assert.deepEqual(config.inbounds.pop(), {
        type: 'http', tag: 'health-in', listen: '127.0.0.1', listen_port: HEALTH_PORT,
      })
      assert.deepEqual(config.route.rules.shift(), { inbound: ['health-in'], outbound: 'proxy' })
    }
    assert.deepEqual(config.inbounds, base.inbounds)
    assert.deepEqual(config.route, base.route)
    assert.deepEqual(config.dns, base.dns)
    assert.deepEqual(config.outbounds, base.outbounds)
  })
}
