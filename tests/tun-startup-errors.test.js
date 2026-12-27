const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const { retryable } = require('../electron/tunnel-health')

function adapter(chunks) {
  const events = []
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1234,
    exitCode: null, signalCode: null,
    kill() { this.signalCode = 'SIGTERM'; this.emit('exit', null) },
  })
  const mocks = {
    fs: { promises: { writeFile: async () => {} } },
    './logger': { verbose: (...args) => events.push(args) },
    './singbox-manager': { findSingbox: () => 'sing-box.exe' },
    './singbox-config': { generateSingboxConfig: () => ({ config: {} }) },
    child_process: {
      execFile: (_bin, _args, _options, cb) => cb(null, { stdout: '', stderr: '' }),
      spawn() {
        queueMicrotask(() => {
          for (const part of chunks) child.stderr.emit('data', Buffer.from(part))
          child.exitCode = 1
          child.emit('exit', 1)
        })
        return child
      },
    },
  }
  const id = require.resolve('../electron/tun-manager')
  const load = Module._load
  const saved = require.cache[id]
  delete require.cache[id]
  Module._load = function (name, parent, ...args) {
    if (parent?.filename === id && Object.hasOwn(mocks, name)) return mocks[name]
    return load.call(this, name, parent, ...args)
  }
  try {
    const manager = require(id)
    return { events, start: () => manager.start('192.0.2.1', 12345, { dataDir: 'mock', signal: new AbortController().signal }) }
  } finally {
    Module._load = load
    if (saved) require.cache[id] = saved
    else delete require.cache[id]
  }
}

for (const reason of ['Access is denied.', 'Отказано в доступе.', 'Доступ запрещён.']) {
  test('TUN: Windows reported ' + reason + ' on the adapter before exit 1', async () => {
    const { start, events } = adapter(['FATAL start inbound/tun[private-name]: configure tun inter', 'face: ' + reason])
    await assert.rejects(start(), error => {
      assert.match(error.message, /VPN-адаптер.*администратора/)
      assert.doesNotMatch(error.message, /private-name|код: 1/)
      assert.equal(retryable(error.message), false)
      return true
    })
    assert.doesNotMatch(JSON.stringify(events), /private-name/)
  })
}

test('TUN: unrelated access errors do not become an adapter permission warning', async () => {
  const { start } = adapter(['INFO inbound/tun[probe] starting\nERROR unrelated file: Access is denied.'])
  await assert.rejects(start(), /VPN-адаптер остановился, код: 1/)
})
