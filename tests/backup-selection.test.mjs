import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultServer, canBackUp } from '../src/lib/servers.mjs'
import { backupFor } from '../electron/tunnel-health.js'

test('the backup selector and both cores use the same eligibility checks', () => {
  const active = { id: 'a', subId: 1, address: 'a.example' }
  const offered = { id: 'b', subId: 1, address: 'b.example' }
  for (const extra of [{}, { address: 'A.EXAMPLE.' }, { vpnTest: 'incomplete' }, { vpnTest: 'unavailable' }, { vpnTest: 'ok' }]) {
    const b = { ...offered, ...extra }
    assert.equal(canBackUp(b, active), !!backupFor([{ servers: [active, b] }], active, b.id))
  }
  assert.equal(canBackUp({ ...offered, subId: 2 }, active), false)
})

test('an explicit choice is preserved, a failed auto candidate is not the default', () => {
  const failed = { id: 'a', remark: 'Авто', ping: 8, vpnTest: 'incomplete' }
  const spare = { id: 'b', remark: 'Запасной' }
  assert.equal(defaultServer([failed, spare]), spare)
  assert.equal(defaultServer([failed, spare], 'a'), failed)
})
