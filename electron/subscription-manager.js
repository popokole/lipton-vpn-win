const https = require('https')
const os = require('os')
const { URL } = require('url')
const crypto = require('crypto')
const { endpointKey } = require('./ping-utils')

const SUBSCRIPTION_DOMAIN = 'api.diskparington.online'
const LEGACY_DOMAINS = ['api.onlinemeetgb.online', 'api.videoload.tech', 'sub.popokole.online']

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

function parseSubscriptionUrl(url) {
  // URL сам убирает пустой логин (https://@host). Проверяем адрес до разбора.
  if (typeof url !== 'string' || !/^https?:\/\/[^@/\\?#\s]+(?:[/?#]|$)/i.test(url.trim())) {
    throw new Error('Неверный формат ссылки')
  }
  let parsed
  try { parsed = new URL(url) } catch {
    throw new Error('Неверный формат ссылки')
  }
  // Проверяем порт до смены протокола. URL уже убрал стандартные 80 и 443.
  if (parsed.port) throw new Error('Нестандартный порт подписки не поддерживается')
  if (LEGACY_DOMAINS.includes(parsed.hostname)) {
    parsed.protocol = 'https:'
    parsed.hostname = SUBSCRIPTION_DOMAIN
  }
  if (parsed.protocol !== 'https:') throw new Error('Ссылка должна начинаться с https://')
  return parsed
}

function normalizeUrl(url) {
  let parsed
  try { parsed = parseSubscriptionUrl(url) } catch { return url }
  return parsed.hostname === SUBSCRIPTION_DOMAIN ? parsed.href : url
}

// Ограничение по домену только для добавления вручную. Сохранённые подписки
// и free_sub_url из конфигурации могут использовать свой HTTPS-домен.
function validateUrl(url) {
  if (parseSubscriptionUrl(url).hostname !== SUBSCRIPTION_DOMAIN) {
    throw new Error('Укажите ссылку подписки Lipton VPN')
  }
}

// ─── HTTP fetch ───────────────────────────────────────────────────────────────

function getAppVersion() {
  try { return require('../package.json').version } catch { return '1.0.0' }
}

function fetchRaw(parsed) {
  return new Promise((resolve, reject) => {
    const ver = getAppVersion()

    const req = https.request({
      hostname: parsed.hostname,
      port: 443,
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

function validEndpoint(address, key, port) {
  if (typeof address !== 'string' || !address.trim() || typeof key !== 'string' || !key.trim()) return false
  if (port == null || port === '') return true
  return ['string', 'number'].includes(typeof port) && /^\d+$/.test(port) && port > 0 && port <= 65535
}

function parseServerUrl(uri) {
  const u = new URL(uri)
  if (!validEndpoint(decodeURIComponent(u.hostname), decodeURIComponent(u.username), u.port)) return null
  return u
}

function parseXhttpExtra(raw) {
  if (!raw) return undefined
  try {
    const extra = JSON.parse(raw)
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) return extra
  } catch {}
  return undefined
}

function transportFields(network, security, params) {
  const fields = {}
  if (network === 'grpc') {
    if (typeof params.authority === 'string') fields.grpcAuthority = params.authority
    if (typeof params.mode === 'string') fields.grpcMultiMode = params.mode === 'multi'
  }
  if (security === 'reality' && typeof params.spx === 'string') fields.spx = params.spx
  return fields
}

function parseVless(uri) {
  try {
    const u = parseServerUrl(uri)
    if (!u) return null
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
      ...transportFields(network, p.security, p),
      ...(xhttpExtra ? { xhttpExtra } : {}),
      ping: null,
    }
  } catch { return null }
}

function parseVmess(uri) {
  try {
    const json = JSON.parse(Buffer.from(uri.slice(8), 'base64').toString('utf-8'))
    if (!validEndpoint(json.add, json.id, json.port)) return null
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
      ...transportFields(json.net, json.tls, json),
      ping: null,
    }
  } catch { return null }
}

function parseTrojan(uri) {
  try {
    const u = parseServerUrl(uri)
    if (!u) return null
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
      ...transportFields(p.type, p.security, p),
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
  if (t.includes('://') || t.includes('<')) return t
  try {
    const decoded = Buffer.from(t, 'base64').toString('utf-8')
    if (decoded.includes('://')) return decoded
  } catch {}
  return t
}

function restoreProfileIds(servers, previousServers) {
  const pending = new Set(servers)
  const used = new Set()
  function matchBy(identity) {
    if (!pending.size) return
    const groups = new Map()
    // Забираем одинаковые строки через pop() в порядке подписки.
    for (const server of [...pending].reverse()) {
      const key = JSON.stringify(identity(server))
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(server)
    }
    for (const old of previousServers) {
      if (typeof old?.id !== 'string' || !old.id.trim() || used.has(old.id)) continue
      const server = groups.get(JSON.stringify(identity(old)))?.pop()
      if (!server) continue
      server.id = old.id
      used.add(old.id)
      pending.delete(server)
    }
  }

  const visible = server => [
    server.protocol, server.remark, server.address, server.port, server.network, server.security,
    server.sni, server.host, server.path, server.serviceName,
  ]
  const byFlow = s => [...visible(s), s.flow || '']
  const variant = s => [...byFlow(s), s.sid || '']
  const transport = s => [...variant(s), s.grpcAuthority || '', !!s.grpcMultiMode, s.spx || '']

  // Сначала резервируем все точные совпадения. При смене ключей и параметров
  // возвращаем оставшиеся ID только профилям с тем же названием и адресом.
  matchBy(s => [
    ...transport(s), s.uuid, s.password, s.pbk, s.fp, s.alpn, s.headerType,
    s.mode, s.xhttpExtra, s.alterId, s.cipher,
  ])
  matchBy(transport)
  matchBy(variant)
  matchBy(byFlow)
  matchBy(visible)
}

function parseSubscriptionServers(raw, previousServers) {
  const content = decodeContent(raw)
  // Страницы ошибок иногда приходят как text/plain и содержат примеры ссылок.
  if (/^[ \t]*<|<!doctype\s+html\b|<\/?(?:html|head|body|pre)\b/im.test(content)) return []

  const servers = content.split('\n').map(parseUri).filter(Boolean)
  if (Array.isArray(previousServers) && previousServers.length) restoreProfileIds(servers, previousServers)
  return servers
}

// ─── Public API ───────────────────────────────────────────────────────────────

async function fetchAndParse(url, previousServers) {
  const resp = await fetchRaw(parseSubscriptionUrl(url))
  if (resp.status !== 200) throw new Error(`Ошибка сервера (${resp.status})`)

  const type = (resp.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    throw new Error('Вместо подписки получена HTML-страница')
  }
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
  let changed = false
  const result = subscriptions.map(sub => {
    if (sub.id !== snapshot.id || sub.url !== snapshot.url || sub.addedAt !== snapshot.addedAt) return sub
    const servers = sub.servers.map(server => {
      if (keys.get(server.id) !== endpointKey(server)) return server
      const value = pings[server.id]
      const patch = value == null
        ? { ping: null, vpnTest: 'unavailable' }
        : typeof value === 'object' ? value : { ping: value, vpnTest: 'ok' }
      if (Object.keys(patch).every(k => server[k] === patch[k])) return server
      changed = true
      return { ...server, ...patch }
    })
    return { ...sub, servers }
  })
  return changed ? result : subscriptions
}

module.exports = { SUBSCRIPTION_DOMAIN, normalizeUrl, validateUrl, fetchAndParse, add, refresh, pingAll, applyPings, parseUri, parseSubscriptionServers, getHwid }
