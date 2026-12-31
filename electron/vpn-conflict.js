const os = require('node:os')
const { isIPv4 } = require('node:net')
const { tunError, messages } = require('./tun-transfer')

// Only known tunnel aliases with a usable address count. A running service,
// a generic virtual NIC or a private IP alone says nothing about another VPN.
const warp = /^(?:cloudflare[ _-]*)?warp(?:[ _-]+(?:tunnel|adapter))?(?:[ #_-]*\d+)?$/i
const otherVpn = /^(?:wireguard|wintun|openvpn|tap-windows adapter v9|nordlynx|nordvpn|proton[ _-]?vpn|mullvad|surfshark|expressvpn|amnezia(?:wg|vpn)|outline|adguard vpn|windscribe|fortinet ssl vpn|cisco anyconnect)(?:$|[ #_.-])/i

function usable(entry) {
  const ip = entry?.address
  return !entry?.internal && isIPv4(ip) && !/^(?:0\.|127\.|169\.254\.|255\.)/.test(ip)
}

function detectVpnConflict({ platform = process.platform, networkInterfaces = os.networkInterfaces } = {}) {
  if (platform !== 'win32') return null
  let evidence = null
  try {
    for (const [alias, addresses] of Object.entries(networkInterfaces())) {
      if (!Array.isArray(addresses) || !addresses.some(usable)) continue
      if (warp.test(alias.trim())) return 'warp'
      if (otherVpn.test(alias.trim())) evidence = 'vpn'
    }
  } catch {
    // Diagnostics must never prevent connection or expose OS error details.
  }
  return evidence
}

// Keep only the category for this attempt. Bringing up LiptonTUN can change
// the list of visible interfaces before the failing check returns.
function vpnConflictMessage(code, before, current, reason) {
  if (typeof code !== 'string' || (code !== 'TUN_CORE' && !Object.hasOwn(messages, code))) return null
  if (current === undefined) current = detectVpnConflict()
  const evidence = [before, current]
  const kind = evidence.includes('warp') ? 'warp' : evidence.includes('vpn') ? 'vpn' : null
  if (!kind) return null
  console.warn('[VPN] Возможный конфликт TUN', code, kind, before === kind ? 'pre-connect' : 'on-failure')
  const action = kind === 'warp'
    ? 'Возможен конфликт с Cloudflare WARP. Отключите WARP и повторите подключение.'
    : 'Возможен конфликт с другим VPN. Отключите другой VPN и повторите подключение.'
  // Rebuild the explanation from trusted text, never from a raw probe error.
  const detail = code === 'TUN_CORE' ? 'Сервер не отвечает при загрузке данных.'
    : tunError(code, typeof reason === 'string' ? reason : undefined).message
  return detail.replace(/ (?:Попробуйте другой сервер|Повторите подключение)\.$/, '') + ' ' + action
}

module.exports = { detectVpnConflict, vpnConflictMessage }
