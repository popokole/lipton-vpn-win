const dgram = require('node:dgram')
const { isIPv4 } = require('node:net')
const os = require('node:os')
const { TUN_INTERFACE, TUN_IPV4 } = require('./singbox-config')

function hasTunAddress() {
  // При совпадении адресов двух адаптеров по исходному IP нельзя определить маршрут.
  const owners = Object.entries(os.networkInterfaces()).filter(([, addresses]) =>
    addresses?.some(a => (a.family === 'IPv4' || a.family === 4) && a.address === TUN_IPV4))
  return owners.length === 1 && owners[0][0] === TUN_INTERFACE
}

function usesTunSource(destination, signal) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4')
    let done = false
    const fail = () => finish(false)

    function onClose() {
      socket.off('error', fail)
      finish(false, true)
    }

    function finish(ok, closed = false) {
      if (done) return
      done = true
      signal?.removeEventListener('abort', fail)
      socket.off('listening', connect)
      socket.off('connect', check)
      // До события close ещё возможна отложенная ошибка сокета.
      if (!closed) {
        try { socket.close() } catch {
          socket.off('close', onClose)
          socket.off('error', fail)
          ok = false
        }
      }
      resolve(ok)
    }

    function check(error) {
      if (done) return
      try { finish(!error && socket.address().address === TUN_IPV4) } catch { fail() }
    }

    function connect() {
      // UDP connect выбирает локальный адрес без отправки дейтаграммы.
      try { socket.connect(443, destination, check) } catch { fail() }
    }

    socket.on('error', fail)
    socket.once('close', onClose)
    socket.once('listening', connect)
    signal?.addEventListener('abort', fail, { once: true })
    if (signal?.aborted) return fail()
    // Как при неявном bind, оставляем выбор интерфейса Windows. Отдельный
    // bind не даёт dgram поставить close в очередь за ещё не готовым connect.
    try { socket.bind({ port: 0, exclusive: true }) } catch { fail() }
  })
}

async function assertTunRoute(destination, signal) {
  signal?.throwIfAborted()
  let stage = 'adapter'
  let ready = false
  try {
    if (hasTunAddress()) {
      stage = 'route'
      ready = typeof destination === 'string' && isIPv4(destination) &&
        await usesTunSource(destination, signal)
    }
  } catch {
    // Системные ошибки могут содержать адрес назначения и данные адаптера.
  }
  signal?.throwIfAborted()
  if (!ready) {
    throw Object.assign(new Error('Маршрут через VPN-адаптер не готов.'), { code: 'TUN_ROUTE', stage })
  }
  return TUN_IPV4
}

module.exports = { assertTunRoute, hasTunAddress }
