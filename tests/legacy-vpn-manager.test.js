const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { parseUri, parseSubscriptionServers } = require('../electron/subscription-manager')
const { generateConfig } = require('../electron/xray-config')
const { generateSingboxConfig } = require('../electron/singbox-config')
const { detectVpnConflict, vpnConflictMessage } = require('../electron/vpn-conflict')

const server = { protocol: 'vless', uuid: 'test', address: 'example.com', port: 443 }

async function withManager(run) {
  const filename = require.resolve('../electron/vpn-manager')
  const originalLoad = Module._load
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lipton-legacy-test-'))
  const calls = []
  const mock = {
    interfaces: () => ({}),
    children: [],
    firewall: {
      prepare: async () => { calls.push('prepare'); return true },
      enableSync: () => { calls.push('lock'); return true },
      enable: async () => { calls.push('update'); return true },
      disable: async () => { calls.push('unlock'); return true },
      remove: async () => { calls.push('remove'); return true },
    },
    tun: {
      resolveEndpoint: async () => '192.0.2.10',
      start: async (_, __, opts) => { mock.exitTun = opts.onExit; calls.push('tun start') },
      stop: async () => { calls.push('tun stop') },
    },
    spawn: () => {
      const child = new EventEmitter()
      mock.children.push(child)
      child.pid = 100
      child.exitCode = null
      child.signalCode = null
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = () => {
        calls.push('xray stop')
        child.signalCode = 'SIGTERM'
        queueMicrotask(() => child.emit('exit', null, child.signalCode))
        return true
      }
      queueMicrotask(() => child.stdout.write('[Warning] Xray 26.3.27 started\n'))
      return child
    },
  }
  const detect = () => detectVpnConflict({ platform: 'win32', networkInterfaces: mock.interfaces })
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename) {
      if (id === './vpn-conflict') return {
        detectVpnConflict: detect,
        vpnConflictMessage: (code, before, _, reason) => vpnConflictMessage(code, before, detect(), reason),
      }
      if (id === 'child_process') return { spawn: (...params) => mock.spawn(...params) }
      if (id === './tun-manager') return mock.tun
      if (id === './firewall-guard') return mock.firewall
      if (id === './system-proxy') {
        return {
          setProxy: () => { calls.push('proxy set'); return true },
          clearProxy: () => calls.push('proxy clear'),
          getProxyServer: () => '127.0.0.1:10809',
        }
      }
    }
    return originalLoad.call(this, id, parent, ...args)
  }
  let manager
  try {
    manager = require(filename)
  } finally {
    Module._load = originalLoad
  }
  try {
    await run(manager, { calls, dataDir, mock })
  } finally {
    await manager.disconnect()
    delete require.cache[filename]
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

test('Xray startup does not count as a working VPN', () => withManager(async (manager, { calls, dataDir }) => {
  const result = await manager.connect(server, {
    dataDir,
    probeLegacy: async () => { throw new Error('no tunnel traffic') },
  })
  assert.deepEqual(result, { success: false, error: 'no tunnel traffic' })
  assert.equal(manager.getStatus(), 'disconnected')
  assert.deepEqual(calls, ['xray stop'])
}))

test('failed TUN is rolled back without falling back to system proxy', () => withManager(async (manager, { calls, dataDir, mock }) => {
  mock.tun.start = async () => { throw new Error('route failed') }
  const result = await manager.connect(server, { dataDir, tunMode: true, probeLegacy: async () => {} })
  assert.deepEqual(result, { success: false, error: 'route failed' })
  assert.equal(manager.getStatus(), 'disconnected')
  assert.deepEqual(calls, ['tun stop', 'xray stop'])
}))

test('TUN reports connected only after both traffic probes', () => withManager(async (manager, { calls, dataDir }) => {
  const result = await manager.connect(server, {
    dataDir,
    tunMode: true,
    probeLegacy: async mode => {
      assert.equal(manager.getStatus(), 'connecting')
      calls.push('probe ' + mode)
    },
  })
  assert.deepEqual(result, { success: true })
  assert.equal(manager.getStatus(), 'connected')
  assert.deepEqual(calls, ['probe proxy', 'tun start', 'probe tun'])
}))

function verifiedTun(dataDir, calls, overrides = {}) {
  return {
    dataDir, tunMode: true, verifyTransferOnConnect: true,
    probeLegacy: async mode => { calls.push('old-' + mode); throw Error('204 failed') },
    probeBody: async (_port, _signal, slot) => calls.push('body-' + slot),
    probeTun: async ({ slot, transfer }) => calls.push(slot + '-' + transfer),
    ...overrides,
  }
}

test('Xray TUN: wait for a file on the adapter, without requiring the two 204 services', () =>
  withManager(async (manager, { dataDir, calls }) => {
    const ready = Promise.withResolvers()
    const download = Promise.withResolvers()
    const connecting = manager.connect(server, verifiedTun(dataDir, calls, {
      probeTun: async ({ slot, transfer, signal }) => {
        ready.resolve({ slot, transfer, signal })
        await download.promise
      },
    }))
    const check = await ready.promise
    assert.deepEqual(calls, ['body-connect', 'tun start'])
    assert.equal(check.slot, 'connect')
    assert.equal(check.transfer, true)
    assert.equal(check.signal.aborted, false)
    assert.equal(manager.getStatus(), 'connecting')
    download.resolve()
    assert.deepEqual(await connecting, { success: true })
    assert.equal(manager.getStatus(), 'connected')
  }))

test('Xray TUN: watch recovers from blocked 204 sites, a truncated transfer forces another complete test', () =>
  withManager(async (manager, { dataDir, calls }) => {
    let badFile = false
    const opts = verifiedTun(dataDir, calls, {
      probeTun: async ({ slot, transfer }) => {
        calls.push(slot + '-' + transfer)
        if (badFile) throw Object.assign(Error('truncated'), { code: 'TUN_TRANSFER' })
      },
    })
    await manager.connect(server, opts)
    calls.length = 0
    assert.deepEqual(await manager.checkTunnel(), { ok: true })
    assert.deepEqual(calls, ['watch-false', 'old-proxy', 'body-watch-core'])
    badFile = true
    assert.deepEqual(await manager.checkTunnel(undefined, true), { ok: false, reason: 'body' })
    badFile = false
    calls.length = 0
    assert.deepEqual(await manager.checkTunnel(), { ok: true })
    assert.deepEqual(calls, ['watch-true', 'old-proxy', 'body-watch-core'])
    assert.equal(manager.getStatus(), 'connected')
  }))

test('Xray TUN: WARP present before startup only, no leakage to logs or the next attempt', t =>
  withManager(async (manager, { mock, dataDir, calls }) => {
    const logs = []
    for (const method of ['log', 'warn']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')))
    let up = true
    mock.interfaces = () => up ? { 'Cloudflare WARP #42': [{ address: '192.0.2.111' }] } : {}
    mock.tun.start = async () => { up = false }
    const opts = verifiedTun(dataDir, calls, {
      probeTun: async () => { throw Object.assign(Error('probe details'), { code: 'TUN_DNS', reason: 'timeout' }) },
    })
    const failed = await manager.connect(server, opts)
    assert.equal(failed.errorCode, 'TUN_DNS')
    assert.match(failed.error, /DNS истекло.*Возможен конфликт с Cloudflare WARP.*Отключите WARP.*повторите/)
    assert.match(logs.join(' '), /TUN_DNS warp pre-connect/)
    assert.doesNotMatch(logs.join(' ') + failed.error, /#42|192\.0\.2|example\.com|probe details/)
    assert.deepEqual(await manager.connect(server, opts), { success: false, errorCode: 'TUN_DNS', error: 'probe details' })
  }))

test('Xray TUN: another VPN never blocks startup, and a failed switch keeps the previous server', () =>
  withManager(async (manager, { mock, dataDir, calls }) => {
    mock.interfaces = () => ({ WireGuard: [{ address: '10.5.0.2' }] })
    assert.deepEqual(await manager.connect({ ...server, id: 'A' }, verifiedTun(dataDir, calls)), { success: true })
    assert.deepEqual(calls, ['body-connect', 'tun start', 'connect-true'])
    const result = await manager.connect({ ...server, id: 'B' }, verifiedTun(dataDir, calls, {
      probeBody: async () => { throw Error('timeout') },
    }))
    assert.equal(result.errorCode, 'TUN_CONFLICT')
    assert.match(result.error, /Отключите другой VPN/)
    assert.equal(result.keptPrevious, true)
    assert.equal(manager.currentServer().id, 'A')
    assert.equal(manager.getStatus(), 'connected')
  }))

test('Xray: proxy, unrelated TUN startup errors and cancellation do not blame WARP', () =>
  withManager(async (manager, { mock, dataDir, calls }) => {
    let reads = 0
    mock.interfaces = () => { reads++; return { CloudflareWARP: [{ address: '10.0.0.3' }] } }
    const failed = await manager.connect(server, { dataDir, probeLegacy: async () => { throw Error('proxy') } })
    assert.deepEqual(failed, { success: false, error: 'proxy' })
    assert.equal(reads, 0)
    mock.tun.start = async () => { throw Error('access denied') }
    const denied = await manager.connect(server, verifiedTun(dataDir, calls))
    assert.deepEqual(denied, { success: false, error: 'access denied' })
    mock.tun.start = async () => {}
    const cancelled = await manager.connect(server, verifiedTun(dataDir, calls, {
      probeTun: async () => {
        manager.disconnect()
        throw Object.assign(Error('late'), { code: 'TUN_ROUTE' })
      },
    }))
    assert.deepEqual(cancelled, { success: false, error: 'Подключение отменено' })
  }))

test('Xray TUN: route error is preserved without switching to proxy', () =>
  withManager(async (manager, { dataDir, calls }) => {
    const result = await manager.connect(server, verifiedTun(dataDir, calls, {
      probeTun: async () => { throw Object.assign(Error('no TUN'), { code: 'TUN_ROUTE' }) },
    }))
    assert.deepEqual(result, { success: false, errorCode: 'TUN_ROUTE', error: 'no TUN' })
    assert.equal(manager.getStatus(), 'disconnected')
    assert.deepEqual(calls, ['body-connect', 'tun start', 'tun stop', 'xray stop'])
  }))

test('Xray TUN: cancelling a file in progress tears down both processes', { timeout: 2500 }, () =>
  withManager(async (manager, { dataDir, calls }) => {
    const entered = Promise.withResolvers()
    const connecting = manager.connect(server, verifiedTun(dataDir, calls, {
      probeTun: async ({ signal }) => {
        entered.resolve(signal)
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
    }))
    const signal = await entered.promise
    await manager.disconnect()
    assert.equal((await connecting).success, false)
    assert.equal(signal.aborted, true)
    assert.equal(manager.getStatus(), 'disconnected')
    assert.deepEqual(calls, ['body-connect', 'tun start', 'tun stop', 'xray stop'])
  }))

test('Xray TUN: failed profile is locked before teardown and previous profile is revalidated', () =>
  withManager(async (manager, { dataDir, calls }) => {
    manager.setKillSwitch(true)
    const previous = verifiedTun(dataDir, calls)
    assert.equal((await manager.connect({ ...server, id: 'A' }, previous)).success, true)
    calls.length = 0
    const result = await manager.connect({ ...server, id: 'B' }, verifiedTun(dataDir, calls, {
      probeTun: async () => {
        calls.push('B failed')
        throw Object.assign(Error('dns'), { code: 'TUN_DNS' })
      },
    }))
    assert.deepEqual(result, { success: false, keptPrevious: true, error: 'dns', errorCode: 'TUN_DNS' })
    const failure = calls.indexOf('B failed')
    assert.ok(failure > 0)
    assert.deepEqual(calls.slice(failure + 1, failure + 3), ['lock', 'tun stop'])
    assert.deepEqual(calls.slice(-3), ['tun start', 'unlock', 'connect-true'])
    assert.ok(!calls.includes('proxy set'))
    assert.equal(manager.getStatus(), 'connected')
    assert.equal(manager.currentServer().id, 'A')
  }))

test('Xray TUN: wait for the interface under guard and pass the remaining budget to the transfer', { timeout: 2500 }, () =>
  withManager(async (manager, { dataDir, calls, mock }) => {
    manager.setKillSwitch(true)
    const done = Promise.withResolvers()
    const ready = Promise.withResolvers()
    const entered = Promise.withResolvers()
    await manager.connect(server, verifiedTun(dataDir, calls, {
      retryDelays: [0], onReconnected: done.resolve, onKillSwitch: () => done.reject(Error('recovery failed')),
      waitForTunAdapter: async signal => { entered.resolve(signal); return ready.promise },
      probeTun: async ({ deadline }) => calls.push('file-' + deadline),
    }))
    mock.exitTun()
    const signal = await entered.promise
    assert.equal(signal.aborted, false)
    assert.equal(manager.getStatus(), 'reconnecting')
    assert.ok(calls.includes('lock'))
    assert.ok(!calls.includes('unlock'))
    ready.resolve(12345)
    await done.promise
    assert.deepEqual(calls.slice(-2), ['unlock', 'file-12345'])
  }))

test('Xray TUN: no temporary unlock if the adapter did not receive an address', { timeout: 2500 }, () =>
  withManager(async (manager, { dataDir, calls, mock }) => {
    manager.setKillSwitch(true)
    const done = Promise.withResolvers()
    await manager.connect(server, verifiedTun(dataDir, calls, {
      retryDelays: [0], onKillSwitch: done.resolve,
      waitForTunAdapter: async () => { throw Object.assign(Error('no address'), { code: 'TUN_ROUTE' }) },
    }))
    mock.exitTun()
    await done.promise
    assert.ok(!calls.includes('unlock'))
    assert.ok(!calls.includes('recovery-true'))
    assert.equal(manager.isKillSwitchEngaged(), true)
  }))

test('Xray TUN: failed revalidation during recovery keeps Kill Switch engaged', { timeout: 2500 }, () =>
  withManager(async (manager, { dataDir, calls, mock }) => {
    manager.setKillSwitch(true)
    const done = Promise.withResolvers()
    await manager.connect(server, verifiedTun(dataDir, calls, {
      retryDelays: [0], onKillSwitch: done.resolve,
      probeTun: async ({ slot, transfer }) => {
        if (slot === 'recovery') {
          calls.push('file-' + transfer)
          throw Object.assign(Error('https'), { code: 'TUN_HTTPS' })
        }
      },
    }))
    mock.exitTun()
    await done.promise
    assert.equal(manager.isKillSwitchEngaged(), true)
    const i = calls.indexOf('file-true')
    assert.ok(i > 1)
    assert.deepEqual(calls.slice(i - 1, i + 3), ['unlock', 'file-true', 'lock', 'tun stop'])
    assert.ok(!calls.includes('proxy set'))
    await manager.disconnect()
    assert.equal(calls.at(-1), 'remove')
  }))

test('disconnect cancels an in-flight probe and cleans up Xray', () => withManager(async (manager, { calls, dataDir }) => {
  let probing
  const enteredProbe = new Promise(resolve => { probing = resolve })
  const connecting = manager.connect(server, {
    dataDir,
    probeLegacy: async (_mode, _port, signal) => {
      probing()
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  await enteredProbe
  await manager.disconnect()
  assert.equal((await connecting).success, false)
  assert.equal(manager.getStatus(), 'disconnected')
  assert.deepEqual(calls, ['xray stop'])
}))

test('Xray keeps the XHTTP packet-up mode from the subscription', () => {
  const parsed = parseUri('vless://test@example.com:2053?type=xhttp&security=reality&mode=packet-up&path=%2Fstream')
  const transport = generateConfig(parsed).outbounds[0].streamSettings.xhttpSettings
  assert.equal(transport.mode, 'packet-up')
  assert.equal(transport.path, '/stream')
})

test('XHTTP links preserve extra settings through subscription storage and Xray config generation', () => {
  const extra = {
    uplinkHTTPMethod: 'GET',
    uplinkDataPlacement: 'header',
    uplinkDataKey: 'X-Test-Data',
    scMaxEachPostBytes: '8192',
    xmux: { maxConcurrency: '4-8' },
  }
  for (const network of ['xhttp', 'splithttp']) {
    const url = `vless://test@example.invalid?type=${network}&mode=packet-up&path=%2Fstream&extra=${encodeURIComponent(JSON.stringify(extra))}`
    const server = JSON.parse(JSON.stringify(parseUri(url)))
    const settings = generateConfig(server).outbounds[0].streamSettings[`${network}Settings`]
    assert.equal(settings.mode, 'packet-up')
    assert.deepEqual(settings.extra, extra)
  }
})

test('an invalid XHTTP extra leaves the base link usable', () => {
  const parsed = parseUri('vless://test@example.invalid?type=xhttp&mode=packet-up&extra=%7B')
  const settings = generateConfig(parsed).outbounds[0].streamSettings.xhttpSettings
  assert.equal(settings.mode, 'packet-up')
  assert.equal(settings.extra, undefined)
})

test('subscription refresh keeps the IDs of existing servers while applying new connection options', () => {
  const first = 'vless://test@example.invalid?type=tcp&fp=firefox#First'
  const second = 'vless://test@example.invalid?type=tcp#Second'
  const added = 'vless://test@example.invalid?type=tcp#New'
  const initial = parseSubscriptionServers([first, second, second].join('\n'))
  const updated = parseSubscriptionServers([second, first.replace('firefox', 'chrome'), second, added].join('\n'), initial)
  assert.deepEqual(updated.slice(0, 3).map(s => s.id), [initial[1].id, initial[0].id, initial[2].id])
  assert.equal(updated[1].fp, 'chrome')
  assert.ok(updated[3].id)
  assert.equal(new Set(updated.map(s => s.id)).size, updated.length)
})

test('Xray TUN has one DNS path and routes bypass traffic before it reaches Xray', () => {
  const xray = generateConfig(server, { tunFrontend: true, bypassDomains: ['example.ru'] })
  assert.equal(xray.dns, undefined)
  assert.equal(xray.routing.domainStrategy, 'AsIs')
  assert.deepEqual(xray.routing.rules.map(rule => rule.outboundTag), ['proxy'])

  const { config } = generateSingboxConfig([], {
    endpoint: '192.0.2.10', localSocksPort: 10808, bypassDomains: ['example.ru'],
  })
  const [tun] = config.inbounds
  assert.equal(tun.strict_route, true)
  assert.equal(tun.dns_mode, 'hijack')
  assert.deepEqual(tun.route_exclude_address, ['192.0.2.10/32'])
  assert.deepEqual(config.dns.servers.map(({ type, detour }) => ({ type, detour })), [
    { type: 'https', detour: 'proxy' },
  ])
  assert.equal(config.dns.rules.length, 0)
  assert.equal(config.outbounds[0].type, 'socks')
  const rules = config.route.rules
  const rejectBroadcast = rules.findIndex(rule => rule.ip_cidr?.includes('255.255.255.255/32'))
  assert.ok(rules.findIndex(rule => rule.action === 'hijack-dns') < rejectBroadcast)
  assert.ok(rejectBroadcast < rules.findIndex(rule => rule.ip_is_private))
  assert.ok(rules.some(rule => rule.outbound === 'direct' && rule.domain_suffix?.includes('example.ru')))
})

test('subscription URL migration preserves the token and only rewrites known legacy hosts', () => {
  const { SUBSCRIPTION_DOMAIN, normalizeUrl, validateUrl } = require('../electron/subscription-manager')
  assert.equal(SUBSCRIPTION_DOMAIN, 'api.diskparington.online')
  const suffix = '/ABC%2F123?format=raw%2Bjson#profile'
  const moved = 'https://api.diskparington.online' + suffix
  for (const host of ['api.onlinemeetgb.online', 'api.videoload.tech', 'sub.popokole.online']) {
    for (const origin of [`https://${host}`, `https://${host}:443`, `http://${host}`, `http://${host}:80`]) {
      assert.equal(normalizeUrl(origin + suffix), moved)
    }
    assert.doesNotThrow(() => validateUrl(`https://${host}${suffix}`))
  }
  assert.equal(normalizeUrl('https://API.DISKPARINGTON.ONLINE:443' + suffix), moved)
  assert.equal(normalizeUrl(moved), moved)
  assert.doesNotThrow(() => validateUrl(moved))
  for (const other of ['https://api.videoload.tech.evil.invalid/ABC', 'https://api.diskparington.online.evil.invalid/ABC']) {
    assert.equal(normalizeUrl(other), other)
    assert.throws(() => validateUrl(other))
  }
})

function mockSubscriptionSettings(t, subscriptions = []) {
  const load = Module._load
  const get = t.mock.fn(key => key === 'subscriptions' ? subscriptions : 'mock-hwid')
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === './settings-manager') return { get }
    return load.call(this, id, ...args)
  })
  t.mock.method(os, 'hostname', () => 'mock-device')
  return get
}

test('subscription URL validation rejects unsafe links before sending device headers', async t => {
  const { normalizeUrl, validateUrl, fetchAndParse, add } = require('../electron/subscription-manager')
  const http = t.mock.method(require('node:http'), 'request', () => assert.fail('Unexpected HTTP request'))
  const https = t.mock.method(require('node:https'), 'request', () => assert.fail('Unexpected HTTPS request'))
  const get = mockSubscriptionSettings(t)
  for (const url of [
    'http://api.diskparington.online/ABC', 'ftp://api.onlinemeetgb.online/ABC',
    'https://user@api.diskparington.online/ABC', 'https://:pass@api.onlinemeetgb.online/ABC',
    'https://@api.videoload.tech/ABC', 'http://user:pass@sub.popokole.online/ABC',
    'https://api.diskparington.online:80/ABC', 'http://api.onlinemeetgb.online:443/ABC',
    'https://api.videoload.tech:9443/ABC', 'https://custom.invalid:8443/ABC',
    'http://custom.invalid/ABC', 'https://user@custom.invalid/ABC', 'invalid',
  ]) {
    assert.equal(normalizeUrl(url), url)
    assert.throws(() => validateUrl(url), url)
    await assert.rejects(add(url), url)
    await assert.rejects(fetchAndParse(url), url)
  }
  assert.equal(get.mock.callCount(), 0)
  assert.equal(http.mock.callCount() + https.mock.callCount(), 0)
})

test('subscription URL refresh migrates old links and keeps custom HTTPS subscriptions usable', async t => {
  const { add, refresh, fetchAndParse, normalizeUrl, validateUrl } = require('../electron/subscription-manager')
  const body = 'vless://test@example.invalid#First'
  const servers = parseSubscriptionServers(body)
  const sub = { id: 'existing', url: 'http://api.onlinemeetgb.online/sub/ABC%2F123?x=1&x=2#profile', servers }
  mockSubscriptionSettings(t, [sub])
  t.mock.method(require('node:http'), 'request', () => assert.fail('Unexpected HTTP request'))
  const requests = []
  t.mock.method(require('node:https'), 'request', ({ hostname, port, path }, callback) => {
    requests.push({ hostname, port, path })
    const req = new EventEmitter()
    req.end = () => {
      const res = Object.assign(new PassThrough(), { statusCode: 200, headers: {} })
      callback(res)
      res.end(body)
    }
    return req
  })
  const moved = 'https://api.diskparington.online/sub/ABC%2F123?x=1&x=2#profile'
  assert.deepEqual(await add(moved), { success: false, error: 'Такая подписка уже добавлена' })
  await fetchAndParse('http://sub.popokole.online:80/legacy')
  const updated = (await refresh(sub, [sub])).subscriptions[0]
  assert.equal(updated.url, moved)
  assert.equal(updated.servers[0].id, servers[0].id)
  const custom = { ...sub, url: 'https://custom.invalid/old/@token?format=raw%2Bjson#profile' }
  assert.equal(normalizeUrl(custom.url), custom.url)
  assert.throws(() => validateUrl(custom.url))
  await assert.rejects(add(custom.url))
  assert.equal((await refresh(custom, [custom])).subscriptions[0].url, custom.url)
  assert.deepEqual(requests, [
    { hostname: 'api.diskparington.online', port: 443, path: '/legacy' },
    { hostname: 'api.diskparington.online', port: 443, path: '/sub/ABC%2F123?x=1&x=2' },
    { hostname: 'custom.invalid', port: 443, path: '/old/@token?format=raw%2Bjson' },
  ])
})
for (const cause of ['xray', 'tun']) {
  test(cause + ' exit protects before teardown, retests both paths and ignores stale exits', { timeout: 2500 },
    () => withManager(async (manager, { mock, dataDir, calls }) => {
      manager.setKillSwitch(true)
      const done = Promise.withResolvers()
      const opts = {
        tunMode: true, dataDir, retryDelays: [1], probeLegacy: async mode => calls.push(mode),
        onReconnecting: () => calls.push('reconnecting'), onReconnected: done.resolve,
      }
      await manager.connect({ ...server, id: 'one' }, opts)
      const oldExit = mock.exitTun
      calls.length = 0
      if (cause === 'xray') mock.children[0].emit('exit', 1)
      else oldExit()
      assert.equal(calls[0], 'lock')
      assert.equal(manager.getStatus(), 'reconnecting')
      assert.equal(await done.promise, 'one')
      assert.equal(manager.getStatus(), 'connected')
      assert.deepEqual(calls.slice(-4), ['proxy', 'tun start', 'unlock', 'tun'])
      oldExit()
      assert.equal(manager.getStatus(), 'connected')
      assert.equal(mock.children.length, 2)
    }))
}

test('manual stop interrupts an offline recovery and clears the guard', { timeout: 1500 }, () =>
  withManager(async (manager, { mock, dataDir, calls }) => {
    manager.setKillSwitch(true)
    await manager.connect(server, { dataDir, tunMode: true, retryDelays: [0], online: () => false, probeLegacy: async () => {} })
    mock.exitTun()
    await new Promise(resolve => setTimeout(resolve, 10))
    await manager.disconnect()
    assert.equal(manager.getStatus(), 'disconnected')
    assert.equal(mock.children.length, 1)
    assert.equal(calls.at(-1), 'remove')
  }))

test('failed recovery retains TUN guard until explicit disconnect', { timeout: 2500 }, () =>
  withManager(async (manager, { mock, dataDir, calls }) => {
    manager.setKillSwitch(true)
    const done = Promise.withResolvers()
    await manager.connect(server, {
      dataDir, tunMode: true, retryDelays: [0, 0], onKillSwitch: done.resolve,
      probeLegacy: async mode => { if (mode === 'tun' && mock.children.length > 1) throw Error('timeout') },
    })
    mock.exitTun()
    await done.promise
    assert.equal(manager.isKillSwitchEngaged(), true)
    assert.equal(manager.getStatus(), 'disconnected')
    assert.ok(calls.lastIndexOf('lock') > calls.lastIndexOf('unlock'))
    await manager.disconnect()
    assert.equal(manager.isKillSwitchEngaged(), false)
    assert.equal(calls.at(-1), 'remove')
  }))

test('only use chosen backup after two failed retries', { timeout: 2500 }, () =>
  withManager(async (manager, { mock, dataDir }) => {
    const done = Promise.withResolvers()
    await manager.connect(server, {
      dataDir, retryDelays: [0, 0, 0], onReconnected: done.resolve,
      backup: () => ({ ...server, address: 'backup.invalid', id: 'backup' }),
      probeLegacy: async () => { if ([2, 3].includes(mock.children.length)) throw Error('timeout') },
    })
    manager.recover('traffic')
    assert.equal(await done.promise, 'backup')
    assert.equal(manager.currentServer().address, 'backup.invalid')
  }))

test('manual profile switch rolls back when the next profile fails', () =>
  withManager(async (manager, { dataDir }) => {
    await manager.connect({ ...server, id: 'A' }, { dataDir, probeLegacy: async () => {} })
    const result = await manager.connect({ ...server, id: 'B' }, { dataDir, probeLegacy: async () => { throw Error('timeout') } })
    assert.equal(result.keptPrevious, true)
    assert.equal(manager.getStatus(), 'connected')
    assert.equal(manager.currentServer().id, 'A')
  }))
test('isolated Windows Xray restart preserves the profile and restores HTTP proxy service', {
  timeout: 18000, skip: process.platform !== 'win32',
}, () => withManager(async (manager, { mock, dataDir }) => {
  const http = require('node:http')
  const { once } = require('node:events')
  const { spawn } = require('node:child_process')
  const { randomUUID } = require('node:crypto')
  const local = '127.0.0.1'
  const service = http.createServer((req, res) => res.end('local-only'))
  const ports = [service, http.createServer(), http.createServer()]
  const children = []
  mock.spawn = (...args) => {
    const child = spawn(...args)
    children.push(child)
    return child
  }
  try {
    for (const listener of ports) {
      listener.listen(0, local)
      await once(listener, 'listening')
    }
    const [, httpPort, socksPort] = ports.map(s => s.address().port)
    await Promise.all(ports.slice(1).map(s => new Promise(resolve => s.close(resolve))))
    const ready = Promise.withResolvers()
    let passed = 0
    const result = await manager.connect({ ...server, id: 'local', uuid: randomUUID(), address: local, port: 1 }, {
      dataDir, httpPort, socksPort, retryDelays: [50, 100], bypassRu: false,
      onReconnected: ready.resolve, onUnexpectedDisconnect: () => ready.reject(Error('restart failed')),
      // The private address rule is direct. This isolates process lifecycle from external networks.
      probeLegacy: async () => {
        const res = await new Promise((resolve, reject) => {
          http.get({ host: local, port: httpPort, path: 'http://127.0.0.1:' + service.address().port + '/probe',
            agent: false, signal: AbortSignal.timeout(2000) }, resolve).on('error', reject)
        })
        let body = ''
        for await (const chunk of res) body += chunk
        assert.equal(body, 'local-only')
        passed++
      },
    })
    assert.deepEqual(result, { success: true })
    assert.equal(children.length, 1)
    children[0].kill()
    assert.equal(await ready.promise, 'local')
    assert.equal(passed, 2)
    assert.equal(manager.getStatus(), 'connected')
  } finally {
    await manager.disconnect()
    for (const listener of ports) if (listener.listening) listener.close()
  }
}))
