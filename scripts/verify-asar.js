// node scripts/verify-asar.js release/qa-win/win-unpacked/resources/app.asar
const fs = require('node:fs')
const path = require('node:path')
const asar = require('@electron/asar')
const project = require('../package.json')
const root = path.resolve(__dirname, '..')

const forbidden = [
  /(^|\.)(env|envrc|npmrc|netrc)([.-]|$)/i,
  /\.(log|map|key|pem|pfx|p12|p8|ppk|jks|keystore|pkcs8|pkcs12|pid|db|sqlite3?|ldb)([.-]|$)/i,
  /^(id_(rsa|dsa|ecdsa|ed25519)|private[-_ ]?key|secrets?|credentials?|tokens?|settings|subscriptions?|profiles?)(\.|$)/i,
  /^(config|tun|check-\d+|users?|user[-_ ]?settings|sessions?|servers?)\.json(\.|$)/i,
  /^(user[-_ ]?data|appdata|liptonvpn|logs?|cookies|local state|login data|preferences)(\.|$)/i,
  /^(local storage|session storage|indexeddb|cache|code cache|gpucache|crashpad|\.ssh)$/i,
]

// Сверяем граф локальных require с рабочей копией, даже если в архиве старый main.js.
// require.resolve ищет файл, но не запускает код приложения.
function checkModules(readPacked, errors) {
  const modules = new Set([project.main, 'preload.js'])
  for (const name of modules) {
    const packed = readPacked(name)
    if (!name.endsWith('.js')) continue
    const file = path.join(root, name)
    const source = fs.readFileSync(file)
    if (packed && !packed.equals(source)) errors.push('Отличается от исходника — ' + name)

    for (const [, request] of source.toString().matchAll(/\brequire\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const target = require.resolve(path.resolve(path.dirname(file), request))
      const relative = path.relative(root, target).replaceAll('\\', '/')
      if (relative.startsWith('../') || path.isAbsolute(relative)) throw new Error('Вне проекта — ' + request)
      if (relative !== 'package.json') modules.add(relative)
    }
  }
}

function checkDist(entries, readPacked, errors) {
  // Только корневой dist приложения. У зависимостей есть собственные dist.
  const extra = new Set([...entries].filter(name => /^dist\//i.test(name)))
  const inlineSourceMap = /(?:\/\/|\/\*)\s*[#@]\s*sourceMappingURL\s*=\s*data:/i
  let hasIndex = false

  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const name = path.posix.join(dir, entry.name)
      extra.delete(name)
      if (entry.isDirectory()) {
        visit(name)
        continue
      }
      if (!entry.isFile()) {
        errors.push('Недопустимый путь в dist — ' + name)
        continue
      }
      if (name === 'dist/index.html') hasIndex = true
      const packed = readPacked(name)
      if (!packed) continue
      if (!packed.equals(fs.readFileSync(path.join(root, name)))) errors.push('Отличается от исходника — ' + name)
      if (/\.(?:[cm]?js|css)$/i.test(name) && inlineSourceMap.test(packed.toString())) {
        errors.push('Встроенная карта исходников — ' + name)
      }
    }
  }

  visit('dist')
  if (!hasIndex) errors.push('Нет локального файла dist/index.html')
  for (const name of extra) errors.push('Лишний путь в app.asar — ' + name)
}

function verify(archive) {
  const errors = []
  const entries = new Set(asar.listPackage(archive).map(name => name.replaceAll('\\', '/').replace(/^\/+/, '')))
  const resources = path.dirname(archive)
  const extras = new Set()
  let maps = 0

  function checkName(name) {
    if (/\.map$/i.test(name)) maps++
    else if (forbidden.some(pattern => pattern.test(path.posix.basename(name)))) {
      errors.push('Запрещено в сборке — ' + name)
      return false
    }
    return true
  }

  // Включая app.asar.unpacked и extraResources. Не переходим по ссылкам.
  function checkResources(dir = '') {
    for (const entry of fs.readdirSync(path.join(resources, dir), { withFileTypes: true })) {
      const name = path.posix.join(dir, entry.name)
      if (!checkName(name)) continue
      if (entry.isSymbolicLink()) errors.push('Ссылка в ресурсах — ' + name)
      else if (entry.isDirectory()) checkResources(name)
      else if (/^(?:app\.asar\.unpacked\/)?dist\//i.test(name)) errors.push('Интерфейс вне app.asar — ' + name)
      else if (entry.isFile() && fs.statSync(path.join(resources, name)).size > 0) extras.add(name)
    }
  }

  function readPacked(name) {
    // @electron/asar разбирает компоненты пути по системному разделителю.
    const nativeName = path.normalize(name)
    const info = entries.has(name) && asar.statFile(archive, nativeName, false)
    if (!info || !info.size || info.unpacked) {
      errors.push('Нет файла в app.asar или он пуст — ' + name)
      return
    }
    return asar.extractFile(archive, nativeName, false)
  }

  for (const name of entries) checkName(name)
  checkResources()
  if (maps) errors.push('Файлов .map в сборке — ' + maps)
  for (const name of [
    'resources/xray/xray.exe',
    'resources/xray/geoip.dat',
    'resources/xray/geosite.dat',
    'resources/sing-box/sing-box.exe',
    'resources/sing-box/rules/geoip-ru.srs',
    'resources/sing-box/rules/geosite-category-ru.srs',
  ]) {
    if (!extras.has(name)) errors.push('Нет ресурса или файл пуст — ' + name)
  }

  const manifest = readPacked('package.json')
  if (manifest) {
    const built = JSON.parse(manifest)
    for (const key of ['name', 'version', 'main']) {
      if (built[key] !== project[key]) errors.push('Не совпадает поле package.json — ' + key)
    }
  }
  checkDist(entries, readPacked, errors)
  checkModules(readPacked, errors)
  if (errors.length) throw new Error(errors.sort().join('\n'))
}

try {
  if (process.argv.length !== 3) throw new Error('Укажите путь к app.asar')
  verify(path.resolve(process.argv[2]))
  console.log('Состав сборки Lipton VPN ' + project.version + ' проверен.')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
