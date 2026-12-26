const https = require('https')
const http = require('http')
const os = require('os')
const { URL } = require('url')
const crypto = require('crypto')
const { endpointKey } = require('./ping-utils')

const SUBSCRIPTION_DOMAIN = 'api.onlinemeetgb.online'
const LEGACY_DOMAINS = ['api.videoload.tech', 'sub.popokole.online']
const ALLOWED_DOMAINS = [SUBSCRIPTION_DOMAIN, ...LEGACY_DOMAINS]

// ─── Device identity ──────────────────────────────────────────────────────────

function getHwid() {
  const settingsManager = require('./settings-manager')
  let hwid = settingsManager.get('hwid')
  if (!hwid) {
    hwid = crypto.randomUUID()
    settingsManager.set('hwid', hwid)
  }
  return hwid
}

function getWindowsVersion() {
  // os.release() on Windows returns e.g. "10.0.26200"
  const rel = os.release()
  const build = parseInt((rel.split('.')[2] || '0'), 10)
  if (build >= 22000) return '11'
  return '10'
}

function getDeviceHeaders() {
  return {
    'x-hwid':         getHwid(),
    'x-device-os':    'Windows',
    'x-ver-os':       getWindowsVersion(),
    'x-device-model': os.hostname(),
  }
}

// ─── URL validation ───────────────────────────────────────────────────────────

function normalizeUrl(url) {
  let parsed
  try { parsed = new URL(url) } catch { return url }
  if (!LEGACY_DOMAINS.includes(parsed.hostname) ||
      !['https:', 'http:'].includes(parsed.protocol) || parsed.port || parsed.username || parsed.password) {
    return url
  }
  parsed.protocol = 'https:'
  parsed.hostname = SUBSCRIPTION_DOMAIN
  return parsed.href
}

function validateUrl(url) {
  let parsed
  try { parsed = new URL(url) } catch {
    throw new Error('Неверный формат ссылки')
  }
  if (!ALLOWED_DOMAINS.includes(parsed.hostname)) {
    throw new Error(`Разрешены только ссылки с доменов ${ALLOWED_DOMAINS.join(', ')}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Ссылка должна начинаться с https://')
  }
}

// ─── HTTP fetch ───────────────────────────────────────────────────────────────

function getAppVersion() {
  try { return require('../package.json').version } catch { return '1.0.0' }
}

function fetchRaw(url) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const lib = parsed.protocol === 'https:' ? https : http
    const ver = getAppVersion()

    const req = lib.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'User-Agent':    `LiptonVPN/${ver} (Windows; x64)`,
        'X-App-Name':    'LiptonVPN',
        'X-App-Version': ver,
        'Accept':        'text/plain, application/json, */*',
        ...getDeviceHeaders(),
      },
      timeout: 15000,
    }, (res) => {
      let body = ''
      res.on('data', c => body += c)
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })

    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error('Таймаут запроса')) })
    req.end()
  })
}

// ─── Parse subscription-userinfo header ──────────────────────────────────────

function parseUserInfo(headers) {
  const raw = headers['subscription-userinfo'] || ''
  const map = {}
  raw.split(';').forEach(p => {
    const [k, v] = p.trim().split('=')
    if (k && v !== undefined) map[k.trim()] = Number(v.trim()) || 0
  })
  return {
    upload: map.upload || 0,
    download: map.download || 0,
    total: map.total || 0,
    expire: map.expire || 0,
  }
}

// ─── URI parsers ──────────────────────────────────────────────────────────────

function parseXhttpExtra(raw) {
  if (!raw) return undefined
  try {
    const extra = JSON.parse(raw)
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) return extra
  } catch {}
  return undefined
}

function parseVless(uri) {
  try {
    const u = new URL(uri)
    const p = Object.fromEntries(u.searchParams)
    const network = p.type || 'tcp'
    const xhttpExtra = network === 'xhttp' || network === 'splithttp' ? parseXhttpExtra(p.extra) : undefined
    const mode = p.mode || xhttpExtra?.mode
    return {
      id: crypto.randomUUID(),
      protocol: 'vless',
      address: u.hostname,
      port: parseInt(u.port) || 443,
      uuid: u.username,
      remark: decodeURIComponent(u.hash.slice(1)) || u.hostname,
      network,
      security: p.security || 'none',
      flow: p.flow || '',
      sni: p.sni || u.hostname,
      pbk: p.pbk || '',
      sid: p.sid || '',
      fp: p.fp || 'chrome',
      path: p.path || '/',
      host: p.host || '',
      headerType: p.headerType || '',
      alpn: p.alpn || '',
      serviceName: p.serviceName || '',
      mode: ['auto', 'packet-up', 'stream-up', 'stream-one'].includes(mode) ? mode : 'auto',
      ...(xhttpExtra ? { xhttpExtra } : {}),
      ping: null,
    }
  } catch { return null }
}

function parseVmess(uri) {
  try {
    const json = JSON.parse(Buffer.from(uri.slice(8), 'base64').toString('utf-8'))
    return {
      id: crypto.randomUUID(),
      protocol: 'vmess',
      address: json.add,
      port: parseInt(json.port) || 443,
      uuid: json.id,
      remark: json.ps || json.add,
      network: json.net || 'tcp',
      security: json.tls || 'none',
      sni: json.sni || json.add,
      path: json.path || '/',
      host: json.host || '',
      headerType: json.type || '',
      alterId: parseInt(json.aid) || 0,
      cipher: json.scy || 'auto',
      flow: '',
      ping: null,
    }
  } catch { return null }
}

function parseTrojan(uri) {
  try {
    const u = new URL(uri)
    const p = Object.fromEntries(u.searchParams)
    return {
      id: crypto.randomUUID(),
      protocol: 'trojan',
      address: u.hostname,
      port: parseInt(u.port) || 443,
      password: u.username,
      remark: decodeURIComponent(u.hash.slice(1)) || u.hostname,
      network: p.type || 'tcp',
      security: p.security || 'tls',
      sni: p.sni || u.hostname,
      path: p.path || '/',
      host: p.host || '',
      headerType: p.headerType || '',
      flow: '',
      ping: null,
    }
  } catch { return null }
}

function parseUri(line) {
  const s = line.trim()
  if (s.startsWith('vless://')) return parseVless(s)
  if (s.startsWith('vmess://')) return parseVmess(s)
  if (s.startsWith('trojan://')) return parseTrojan(s)
  return null
}

function decodeContent(raw) {
  const t = raw.trim()
  try {
    const decoded = Buffer.from(t, 'base64').toString('utf-8')
    if (decoded.includes('://')) return decoded
  } catch {}
  return t
}

function parseSubscriptionServers(raw, previousServers) {
  const previousIds = new Map()
  const identity = server => JSON.stringify([
    server.protocol, server.remark, server.address, server.port, server.network, server.security,
    server.sni, server.host, server.path, server.serviceName,
  ])
  for (const server of previousServers || []) {
    if (!server?.id) continue
    const key = identity(server)
    const ids = previousIds.get(key) || []
    ids.push(server.id)
    previousIds.set(key, ids)
  }
  return decodeContent(raw).split('\n').map(parseUri).filter(Boolean).map(server => {
    const id = previousIds.get(identity(server))?.shift()
    return id ? { ...server, id } : server
  })
}

// ─── Public API ───────────────────────────────────────────────────────────────

async function fetchAndParse(url, previousServers) {
  const resp = await fetchRaw(normalizeUrl(url))
  if (resp.status !== 200) throw new Error(`Ошибка сервера (${resp.status})`)

  const servers = parseSubscriptionServers(resp.body, previousServers)

  if (servers.length === 0) throw new Error('В подписке не найдено серверов')

  return { servers, userInfo: parseUserInfo(resp.headers) }
}

async function add(inputUrl) {
  const url = normalizeUrl(inputUrl)
  validateUrl(url)

  const settingsManager = require('./settings-manager')
  const subscriptions = settingsManager.get('subscriptions') || []

  if (subscriptions.some(s => normalizeUrl(s.url) === url)) {
    return { success: false, error: 'Такая подписка уже добавлена' }
  }

  const paidCount = subscriptions.filter(s => !s.isTrial).length
  if (paidCount >= 1) {
    return { success: false, error: 'Можно добавить только 1 платную подписку. Удалите текущую, чтобы добавить новую.' }
  }

  const { servers, userInfo } = await fetchAndParse(url)

  const newSub = {
    id: crypto.randomUUID(),
    name: userInfo.name || 'Подписка',
    url,
    isTrial: false,
    addedAt: Date.now(),
    expiresAt: null,
    lastUpdated: Date.now(),
    servers,
    userInfo,
  }

  return { success: true, subscriptions: [...subscriptions, newSub], subscription: newSub }
}

async function refresh(sub, subscriptions) {
  const url = normalizeUrl(sub.url)
  const { servers, userInfo } = await fetchAndParse(url, sub.servers)
  const updated = subscriptions.map(s =>
    s.id === sub.id ? { ...s, url, servers, userInfo, lastUpdated: Date.now() } : s
  )
  return { success: true, subscriptions: updated }
}

// A long test can overlap a subscription refresh or removal. Merge only the
// measured values of profiles still present and unchanged at completion.
async function pingAll(sub, subscriptions, measure) {
  const pings = await measure(sub.servers)
  if (!pings) return { success: false }
  const latest = typeof subscriptions === 'function' ? subscriptions() : subscriptions
  return { success: true, subscriptions: applyPings(latest, sub, pings) }
}

function applyPings(subscriptions, snapshot, pings) {
  const keys = new Map(snapshot.servers.map(server => [server.id, endpointKey(server)]))
  return subscriptions.map(sub => sub.id !== snapshot.id ? sub : {
    ...sub,
    servers: sub.servers.map(server => {
      if (keys.get(server.id) !== endpointKey(server)) return server
      const value = pings[server.id]
      if (value == null) return { ...server, ping: null, vpnTest: 'unavailable' }
      if (typeof value === 'object') return { ...server, ...value }
      return { ...server, ping: value, vpnTest: 'ok' }
    }),
  })
}

module.exports = { SUBSCRIPTION_DOMAIN, normalizeUrl, validateUrl, fetchAndParse, add, refresh, pingAll, parseUri, parseSubscriptionServers, getHwid }
