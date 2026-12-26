const test = require('node:test')
const assert = require('node:assert/strict')
const { createShutdown } = require('../electron/shutdown')

test('a concurrent tray exit waits for installer cleanup exactly once', async () => {
  const calls = []
  const clean = Promise.withResolvers()
  const stopper = createShutdown({
    clean: () => { calls.push('clean'); return clean.promise },
    emergency: () => calls.push('fallback'),
    finish: install => calls.push(['finish', install, stopper.released]),
  })
  const request = stopper.request(true)
  assert.equal(stopper.request(false), request)
  await Promise.resolve()
  assert.equal(stopper.started, true)
  assert.equal(stopper.released, false)
  assert.deepEqual(calls, ['clean'])
  clean.resolve()
  await request
  assert.deepEqual(calls, ['clean', ['finish', true, true]])
  assert.equal(stopper.request(), request)
})

test('normal exit invokes emergency cleanup after a failed async cleanup', async () => {
  const calls = []
  const stopper = createShutdown({
    clean: async () => { throw Error('failed') },
    emergency: () => { calls.push('emergency'); throw Error('also failed') },
    finish: install => calls.push(install),
  })
  await stopper.request()
  assert.equal(stopper.released, true)
  assert.deepEqual(calls, ['emergency', false])
})

test('shutdown deadline cannot finish twice when the old service finally responds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const clean = Promise.withResolvers()
  const calls = []
  const stopper = createShutdown({
    clean: () => clean.promise,
    emergency: () => calls.push('emergency'),
    finish: () => calls.push('quit'),
    timeout: 500,
  })
  const task = stopper.request()
  await Promise.resolve()
  t.mock.timers.tick(499)
  assert.equal(stopper.released, false)
  t.mock.timers.tick(1)
  await task
  clean.resolve()
  await Promise.resolve()
  assert.deepEqual(calls, ['emergency', 'quit'])
})
