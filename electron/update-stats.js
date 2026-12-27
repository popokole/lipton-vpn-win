// Only send version transitions and fixed outcome codes. Update checks must
// never refresh a session, touch the tunnel, or block an installer/quit.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const VERSION = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/
const MAX_QUEUE = 16
const HOUR = 3600000
const codes = new Set(['network', 'check', 'verification', 'download', 'disk', 'installer', 'not_applied'])

function newer(from, to) {
  if (typeof from !== 'string' || typeof to !== 'string' || !VERSION.test(from) || !VERSION.test(to)) return false
  const a = from.split('.').map(Number), b = to.split('.').map(Number)
  return (b[0] - a[0] || b[1] - a[1] || b[2] - a[2]) > 0
}

function reasonFor(err, target, installing) {
  const text = String(err?.code || '') + ' ' + String(err?.message || '')
  if (installing) return 'installer'
  if (/\b(ENOTFOUND|EAI_AGAIN|ECONN\w+|ETIMEDOUT|ENETUNREACH|ERR_(?:NAME|NETWORK|CONNECTION|INTERNET|TIMED)_\w+)\b|timeout/i.test(text)) return 'network'
  if (!target) return 'check'
  if (/sha(?:2|512)|checksum|signature|hash mismatch/i.test(text)) return 'verification'
  if (/ENOSPC|EACCES|EPERM|disk full/i.test(text)) return 'disk'
  return 'download'
}

// JWT claims only partition the local retry queue. Identity is verified
// independently by the API from the access token and a live Windows session.
function ownerOf(access) {
  try {
    const { acc } = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'))
    return acc && typeof acc === 'string' ? createHash('sha256').update(acc).digest('hex') : ''
  } catch { return '' }
}

function cleanEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const { from, to, event, reason } = raw
  if (typeof from !== 'string' || !VERSION.test(from)) return null
  if (event === 'error' && codes.has(reason)) {
    if (newer(from, to) || (to === '' && ['check', 'network'].includes(reason))) return { from, to, event, reason }
  } else if (['downloaded', 'installed', 'manual_installed'].includes(event) && newer(from, to)) {
    return { from, to, event }
  }
  return null
}

async function postEvent(base, token, body) {
  const url = new URL('/me/windows-update', base)
  if (url.protocol !== 'https:') return false
  const res = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      'User-Agent': 'LiptonVPN-Updater/' + require('../package.json').version },
    body: JSON.stringify(body),
  })
  // No response body or redirect URL belongs in app logs.
  await res.body?.cancel()
  return res.status === 204 || res.status === 400
}

function createReporter({ dir, version, now = Date.now, access, send }) {
  const file = path.join(dir, 'update-events.json')
  const receipt = path.join(dir, 'upgrade-' + version + '.txt')
  let queue = [], pending = null, flushing = null
  const getAccess = () => { try { return access() || '' } catch { return '' } }
  function save() {
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file + '.tmp', JSON.stringify({ queue, pending }), { mode: 0o600 })
      fs.renameSync(file + '.tmp', file)
      return true
    } catch { return false }
  }
  function enqueue(raw, owner = ownerOf(getAccess())) {
    const data = cleanEvent(raw)
    if (!data || !owner) return false
    if (!queue.some(e => e.owner === owner && JSON.stringify(e.data) === JSON.stringify(data))) {
      queue.push({ data, owner, at: now() })
      queue = queue.slice(-MAX_QUEUE)
    }
    return save()
  }
  function startup() {
    const owner = ownerOf(getAccess())
    try {
      if (fs.statSync(file).size <= 16384) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
        queue = (Array.isArray(saved.queue) ? saved.queue : []).slice(-MAX_QUEUE)
          .filter(e => e && owner && e.owner === owner && e.at <= now() && e.at >= now() - 7 * 24 * HOUR)
          .map(e => ({ owner, at: e.at, data: cleanEvent(e.data) })).filter(e => e.data)
        if (saved.pending?.owner === owner && owner) pending = saved.pending
      }
    } catch {}
    let consumed = false
    try {
      if (fs.statSync(receipt).size <= 96) {
        const [from, to, event] = fs.readFileSync(receipt, 'utf8').trim().split('|')
        if (to === version && newer(from, to) && ['installed', 'manual_installed'].includes(event)) {
          consumed = enqueue({ from, to, event }, owner)
          if (owner && !consumed) return
        }
      }
      fs.unlinkSync(receipt)
    } catch {}
    const previous = pending
    pending = null
    const age = previous && now() - previous.at
    if (!consumed && previous && Number.isFinite(age) && age >= 0 && age < 7 * 24 * HOUR && newer(previous.from, previous.to)) {
      if (previous.to === version) {
        enqueue({ from: previous.from, to: version, event: 'installed' }, owner)
      } else if (previous.from === version) {
        // A second launch can race the installer. Preserve the handoff so
        // the next launch can settle it after the grace period.
        if (age < 120000) pending = previous
        else enqueue({ from: version, to: previous.to, event: 'error', reason: 'not_applied' }, owner)
      }
    }
    if (previous || queue.length || fs.existsSync(file)) save()
  }
  function flush() {
    if (flushing) return flushing
    flushing = Promise.resolve().then(async () => {
      while (queue.length) {
        const item = queue[0], token = getAccess()
        if (!token || ownerOf(token) !== item.owner || now() - item.at > 7 * 24 * HOUR) {
          queue.shift()
          save()
          continue
        }
        if (!await send(token, item.data)) break
        if (queue[0] === item) queue.shift()
        save()
      }
    }).catch(() => {}).finally(() => { flushing = null })
    return flushing
  }
  function record(event, to, reason) {
    enqueue({ from: version, to, event, reason })
    return flush()
  }
  function handoff(to) {
    const owner = ownerOf(getAccess())
    if (owner && newer(version, to)) {
      pending = { owner, from: version, to, at: now() }
      save()
    }
  }
  return { startup, flush, record, handoff }
}

function trackUpdates({ updater, app, reporter }) {
  let target = '', ready = '', installing = false
  reporter.startup()
  void reporter.flush()
  const retry = setInterval(() => { void reporter.flush() }, 90_000)
  retry.unref()
  updater.on('checking-for-update', () => { target = '' })
  updater.on('update-available', info => { target = info.version })
  updater.on('update-downloaded', info => {
    ready = target = info.version
    void reporter.record('downloaded', target)
  })
  updater.on('error', err => {
    const apply = installing || Boolean(ready && target === ready && /install|spawn/i.test(String(err?.message)))
    const to = apply ? ready : target
    void reporter.record('error', to, reasonFor(err, to, apply))
  })
  app.once('quit', (_, code) => {
    clearInterval(retry)
    if (code === 0 && ready && (updater.autoInstallOnAppQuit || installing)) reporter.handoff(ready)
  })
  return () => { installing = true }
}

module.exports = { createReporter, trackUpdates, postEvent, newer, reasonFor }
