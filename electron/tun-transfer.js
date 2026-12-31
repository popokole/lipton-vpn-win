const https = require('node:https')
const { createHash } = require('node:crypto')
const { TUN_IPV4 } = require('./singbox-config')

const messages = {
  TUN_ROUTE: 'VPN-адаптер не готов. Windows не выбрала маршрут через LiptonTUN.',
  TUN_DNS: 'VPN-адаптер запущен, но DNS не смог определить адреса для проверки.',
  TUN_HTTPS: 'VPN-адаптер запущен, но проверка HTTPS не прошла. Попробуйте другой сервер.',
  TUN_TRANSFER: 'VPN-адаптер подключён, но контрольный файл не загрузился целиком. Попробуйте другой сервер.',
}

const details = {
  TUN_ROUTE: {
    adapter: 'VPN-адаптер LiptonTUN не получил адрес. Повторите подключение.',
    socket: 'Windows выбрала другой сетевой путь. Проверьте, какой VPN-адаптер активен.',
    unreachable: 'Пропал маршрут через VPN-адаптер. Проверьте подключение к сети.',
  },
  TUN_DNS: {
    'no-public-ip': 'VPN-адаптер запущен, но DNS не вернул публичный адрес для проверки.',
    timeout: 'VPN-адаптер запущен. Время ожидания ответа DNS истекло.',
  },
  TUN_HTTPS: {
    certificate: 'VPN-адаптер запущен, но сертификат проверочного сайта не прошёл проверку.',
    timeout: 'VPN-адаптер запущен. Время ожидания ответа HTTPS истекло.',
    response: 'VPN-адаптер получил неожиданный ответ HTTPS. Проверьте, нужен ли вход в сеть Wi-Fi.',
  },
  TUN_TRANSFER: {
    timeout: 'VPN-адаптер получил начало ответа, но время загрузки контрольного файла истекло. Попробуйте другой сервер.',
    content: 'VPN-адаптер получил файл с неверной контрольной суммой. Подключение отклонено.',
    length: 'VPN-адаптер получил неожиданный размер или формат контрольного файла.',
    truncated: 'VPN-адаптер получил только часть контрольного файла. Попробуйте другой сервер.',
    reset: 'При загрузке контрольного файла через VPN-адаптер соединение было сброшено.',
  },
}

function tunError(code, reason) {
  const specific = details[code]
  const message = specific && Object.hasOwn(specific, reason) ? specific[reason] : messages[code]
  return Object.assign(new Error(message), { code, reason })
}

// Не переносим в журнал URL, адреса, данные сертификата и текст системных ошибок.
function requestFailure(err, stage) {
  switch (err?.code) {
    case 'EADDRNOTAVAIL': case 'ENETUNREACH': case 'EHOSTUNREACH':
      return tunError('TUN_ROUTE', 'unreachable')
    case 'ETIMEDOUT': return tunError(stage, 'timeout')
    case 'ECONNRESET': case 'EPIPE': return tunError(stage, 'reset')
    case 'ECONNREFUSED': return tunError(stage, 'refused')
    case 'ERR_TLS_CERT_ALTNAME_INVALID': case 'CERT_HAS_EXPIRED':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'SELF_SIGNED_CERT_IN_CHAIN': case 'DEPTH_ZERO_SELF_SIGNED_CERT':
      return tunError('TUN_HTTPS', 'certificate')
    default: return tunError(stage, 'network')
  }
}

// Открываем новый сокет на адресе TUN. Единственный допустимый IP уже проверен
// по маршруту. Имя нужно для SNI и проверки сертификата, повторного DNS нет.
function download(target, address, signal, onBody) {
  signal.throwIfAborted()
  const url = new URL(target.url)
  return new Promise((resolve, reject) => {
    let request, settled = false, stage = 'TUN_HTTPS'
    const finish = error => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      if (error) request?.destroy()
      if (error) reject(error)
      else resolve()
    }
    const fail = err => finish(requestFailure(err, stage))
    const abort = () => finish(signal.reason)
    request = https.request({
      hostname: url.hostname, port: 443, path: url.pathname + url.search,
      servername: url.hostname, rejectUnauthorized: true, family: 4,
      localAddress: TUN_IPV4, agent: false,
      lookup: (_host, _opts, done) => done(null, address, 4),
      headers: { 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store', Connection: 'close' },
    }, res => {
      res.once('error', fail)
      if (settled) return res.destroy()
      if (res.socket?.localAddress !== TUN_IPV4 || res.socket.remoteAddress !== address) {
        return finish(tunError('TUN_ROUTE', 'socket'))
      }
      if (!res.socket.authorized) return finish(tunError('TUN_HTTPS', 'certificate'))
      // Редиректы не выполняем. Страница входа в Wi-Fi тоже не считается успехом.
      if (res.statusCode !== (target.status || 200) || res.headers.location ||
          /^(text\/html|application\/xhtml\+xml)\b/i.test(res.headers['content-type'] || '')) {
        return finish(tunError('TUN_HTTPS', 'response'))
      }
      if (target.size) {
        stage = 'TUN_TRANSFER'
        onBody()
      }
      const expected = target.size || 0
      const length = res.headers['content-length']
      if ((length != null && Number(length) !== expected) ||
          (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
        return finish(tunError(stage, 'length'))
      }
      const hash = target.digest && createHash('sha256')
      let bytes = 0
      res.on('data', chunk => {
        if (settled) return
        bytes += chunk.length
        if (bytes > expected) return finish(tunError(stage, 'length'))
        if (hash) hash.update(chunk)
      })
      res.once('aborted', () => finish(tunError(stage, 'truncated')))
      res.once('end', () => {
        if (settled) return
        if (!res.complete || bytes !== expected) return finish(tunError(stage, 'truncated'))
        if (hash && hash.digest('base64') !== target.digest) return finish(tunError(stage, 'content'))
        finish()
      })
    })
    request.once('error', fail)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else request.end()
  })
}

module.exports = { download, tunError, messages }
