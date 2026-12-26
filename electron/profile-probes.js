const net = require('net')
const { spawn } = require('child_process')
const { generateConfig } = require('./xray-config')
const { measureServers, endpointKey } = require('./ping-utils')
const xray = require('./vpn-manager')

function localPort(signal) {
  signal.throwIfAborted()
  let timer, onAbort
  return new Promise((resolve, reject) => {
    const socket = net.createServer(client => client.destroy())
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => reject(new Error('Не удалось выбрать локальный порт для проверки VPN')), 2000)
    socket.once('error', reject)
    socket.listen(0, '127.0.0.1', () => {
      const port = socket.address().port
      socket.close(error => error ? reject(error) : resolve(port))
    })
  }).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  })
}

// No registry changes, no TUN and no profile files. Only loopback HTTP -> selected outbound.
function probeConfig(server, port) {
  const config = generateConfig(server, { tunFrontend: true, httpPort: port })
  config.inbounds = config.inbounds.filter(i => i.tag === 'http')
  config.outbounds = [config.outbounds[0]]
  delete config.routing
  return config
}

async function probeProfile(server, probe, slot, signal) {
  const port = await localPort(signal)
  signal.throwIfAborted()
  const input = JSON.stringify(probeConfig(server, port))
  const child = spawn(xray.findXray(), ['run', '-config', 'stdin:'], {
    env: { ...process.env, XRAY_LOCATION_ASSET: xray.findGeoDir() },
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {}) // early configuration rejection closes stdin
  try {
    const ready = xray.waitForXray(child, signal)
    child.stdin.end(input)
    await ready
    signal.throwIfAborted()
    return await probe('proxy', port, signal, 'ping-' + slot)
  } finally {
    await xray.stopChild(child)
  }
}

async function measureProfiles(list, probe, signal, current, currentPort, download) {
  const slots = [0, 1]
  const incomplete = new Set()
  const results = await measureServers(list, async (server, signal) => {
    const slot = slots.pop()
    const check = async (mode, port, signal, name) => {
      const ms = await probe(mode, port, signal, name)
      if (download) {
        signal.throwIfAborted()
        try { await download(port, signal, name) }
        catch { incomplete.add(endpointKey(server)) }
      }
      return ms
    }
    try {
      if (current && endpointKey(server) === endpointKey(current)) {
        return await check('proxy', currentPort, signal, 'ping-' + slot)
      }
      return await probeProfile(server, check, slot, signal)
    } finally { slots.push(slot) }
  }, { samples: 1, concurrency: slots.length, signal })
  signal.throwIfAborted()
  for (const server of list) {
    if (incomplete.has(endpointKey(server))) {
      results[server.id] = { ping: results[server.id], vpnTest: 'incomplete' }
    }
  }
  return results
}

module.exports = { probeConfig, probeProfile, measureProfiles }
