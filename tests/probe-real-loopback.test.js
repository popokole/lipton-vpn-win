const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer, get } = require('node:http')
const Module = require('node:module')
const { Readable } = require('node:stream')

const host = '127.0.0.1'
const size = 16384
const routes = new Map([
  ['speed.cloudflare.com', '/primary'],
  ['ajax.googleapis.com', '/backup'],
])

function loadProbe(fetch) {
  const ses = {
    async setProxy() {},
    async closeAllConnections() {},
    async clearHostResolverCache() {},
    async clearCache() {},
    fetch,
  }
  const session = { fromPartition: () => ses }
  const filename = require.resolve('../electron/traffic-probe')
  const original = Module._load
  const cached = require.cache[filename]
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (id === 'electron' && parent?.filename === filename) return { session }
    return original.call(this, id, parent, ...args)
  }
  try {
    return require(filename).probeBody
  } finally {
    Module._load = original
    if (cached) require.cache[filename] = cached
    else delete require.cache[filename]
  }
}

async function loopback(t, respond) {
  const paths = []
  const server = createServer((req, res) => {
    paths.push(req.url)
    respond(req.url, res)
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))

  const port = server.address().port
  const bytes = {}
  const firstChunk = Promise.withResolvers()
  const probeBody = loadProbe(async (url, { signal }) => {
    // Внешний адрес выбирает только путь. Соединение всегда идёт на наш порт без прокси.
    const path = routes.get(new URL(url).hostname)
    if (!path) throw new Error('Неизвестный источник проверки')
    const incoming = await new Promise((resolve, reject) => {
      get({ host, port, path, agent: false, signal }, resolve).on('error', reject)
    })
    const body = Readable.toWeb(incoming)
    incoming.on('data', chunk => {
      bytes[path] = (bytes[path] || 0) + chunk.length
      firstChunk.resolve()
    })
    const status = incoming.statusCode
    return { url, status, ok: status >= 200 && status < 300, headers: new Headers(incoming.headers), body }
  })
  return { paths, bytes, firstChunk: firstChunk.promise, run: (signal = t.signal) => probeBody(port, signal) }
}

test('загрузка 16 КиБ в два этапа завершается без резерва', { timeout: 5000 }, async t => {
  let response
  const { run, paths, bytes, firstChunk } = await loopback(t, (_, res) => {
    response = res
    res.write(Buffer.alloc(1))
  })
  const pending = run()
  await Promise.race([firstChunk, pending])
  assert.equal(bytes['/primary'], 1)
  response.end(Buffer.alloc(size - 1))
  await pending
  assert.deepEqual(paths, ['/primary'])
  assert.equal(bytes['/primary'], size)
})

test('при обрыве после 16 КиБ клиент читает и закрывает резервный поток', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers()
  const { run, paths, bytes } = await loopback(t, (path, res) => {
    res.writeHead(200, { 'Content-Length': size + 1, Connection: 'close' })
    if (path === '/primary') return res.end(Buffer.alloc(size))
    res.once('close', () => closed.resolve(res.writableFinished))
    res.write(Buffer.alloc(size))
  })
  await run()
  assert.deepEqual(paths, ['/primary', '/backup'])
  assert.deepEqual(bytes, { '/primary': size, '/backup': size })
  assert.equal(await closed.promise, false)
})

test('отмена клиентом после первого байта закрывает соединение без резерва', { timeout: 5000 }, async t => {
  const controller = new AbortController()
  const closed = Promise.withResolvers()
  const { run, paths, bytes, firstChunk } = await loopback(t, (_, res) => {
    res.once('close', () => closed.resolve(res.writableFinished))
    res.write(Buffer.alloc(1))
  })
  const pending = run(controller.signal)
  await Promise.race([firstChunk, pending])
  assert.equal(bytes['/primary'], 1)
  const reason = new Error('Проверка отменена')
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  assert.equal(await closed.promise, false)
  assert.deepEqual(paths, ['/primary'])
})

test('после обрыва основного ответа короткий резерв не подтверждает загрузку', async t => {
  const { run, paths, bytes } = await loopback(t, (path, res) => {
    if (path === '/primary') res.writeHead(200, { 'Content-Length': size, Connection: 'close' })
    res.end(Buffer.alloc(size - 1))
  })
  await assert.rejects(run(), /Неверный размер/)
  assert.deepEqual(paths, ['/primary', '/backup'])
  assert.deepEqual(bytes, { '/primary': size - 1, '/backup': size - 1 })
})

test('редирект и HTTP 206 не подтверждают загрузку даже при полных 16 КиБ', async t => {
  const { run, paths } = await loopback(t, (path, res) => {
    if (path === '/primary') res.writeHead(302, { Location: '/login' })
    else res.writeHead(206)
    res.end(Buffer.alloc(size))
  })
  await assert.rejects(run(), /HTTP 206/)
  assert.deepEqual(paths, ['/primary', '/backup'])
})
