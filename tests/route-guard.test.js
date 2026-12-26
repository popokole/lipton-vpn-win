// Kill Switch без Брандмауэра Windows. Все команды netsh подменены.

const test = require('node:test')
const assert = require('node:assert/strict')

const Module = require('node:module')

// Вывод с реального ПК: включён чужой VPN (happ-tun) и наш LiptonTUN.
const IFACES = `
Инд     Мет         MTU          Состояние               Имя
---  ----------  ----------  ------------  ---------------------------
  1          75  4294967295  connected     Loopback Pseudo-Interface 1
 16          65        1500  disconnected  Сетевое подключение Bluetooth
 33           0        1500  connected     happ-tun
 40           0        9000  connected     LiptonTUN
 11          25        1500  connected     Ethernet
 10          25        1500  connected     Ethernet 3
`
const ROUTES = `
Публикация  Тип      Мет  Префикс                    Инд  Имя шлюза/интерфейса
-------  --------  ---  ------------------------  ---  ------------------------
Нет      Вручную   0    0.0.0.0/0                  11  192.168.88.1
Нет      Вручную   0    0.0.0.0/0                  33  172.18.0.2
Нет      Вручную   0    0.0.0.0/0                  40  172.19.0.2
Нет      Система   256  127.0.0.0/8                 1  Loopback Pseudo-Interface 1
Нет      Система   256  192.168.56.0/24            10  Ethernet 3
`

const V4 = ['0.0.0.0/1', '128.0.0.0/1']
const V6 = ['::/1', '8000::/1']

function fixture() {
  const rows = new Map()
  const calls = []
  const fail = new Set()
  const ignored = new Set()
  const timeout = new Set()
  const extra = { interfaces: IFACES, ipv4: ROUTES, ipv6: '' }
  let hold = null
  function apply(args) {
    const [, family, op, what, prefix, iface, hop] = args
    const key = op + ' ' + (what === 'interfaces' ? what : prefix || family)
    calls.push(key)
    if (fail.has(key)) throw new Error('netsh failed')
    if (what === 'interfaces') return extra.interfaces
    if (op === 'show') {
      return extra[family] + '\n' + [...rows.values()].filter(r => r.family === family).map(r => r.line).join('\r\n')
    }
    if (ignored.has(key)) return 'Ok.'
    const id = [family, prefix, iface, hop].join(' ')
    if (op === 'delete') {
      if (!rows.delete(id)) throw new Error('not found')
    } else {
      if (rows.has(id)) throw new Error('already exists')
      const via = hop.startsWith('nexthop=') ? hop.slice(8) : 'Loopback Pseudo-Interface 1'
      rows.set(id, { family, prefix, line: 'Нет  Вручную  256  ' + prefix + '  ' + iface.slice(10) + '  ' + via })
    }
    if (timeout.has(key)) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true })
    return 'Ok.'
  }
  const commands = {
    execFileSync(cmd, args) {
      assert.equal(cmd, 'netsh')
      return apply(args)
    },
    execFile(cmd, args, opts, cb) {
      assert.equal(cmd, 'netsh')
      const finish = () => {
        let out
        try { out = apply(args) } catch (err) { cb(err); return }
        cb(null, out)
      }
      if (hold && hold.key === args[2] + ' ' + args[4]) {
        hold.resolve(finish)
        hold = null
      } else queueMicrotask(finish)
    },
  }
  const filename = require.resolve('../electron/route-guard')
  const load = Module._load
  const cached = require.cache[filename]
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename && (id === 'child_process' || id === 'node:child_process')) return commands
    return load.call(this, id, parent, ...args)
  }
  let guard
  try { guard = require(filename) } finally {
    Module._load = load
    if (cached) require.cache[filename] = cached
    else delete require.cache[filename]
  }
  return {
    guard, calls, fail, ignored, timeout, extra,
    prefixes: () => [...rows.values()].map(r => r.prefix).sort(),
    pause(key) { hold = { key, ...Promise.withResolvers() }; return hold.promise },
  }
}

const { parseInterfaces, parseDefaultRoutes, pickNet, buildPlan, blockDeleteArgs } = fixture().guard._internal

test('route-guard: разбор интерфейсов и маршрутов по умолчанию', () => {
  const ifaces = parseInterfaces(IFACES)
  assert.deepEqual(ifaces.find(i => i.idx === 1), { idx: 1, metric: 75, name: 'Loopback Pseudo-Interface 1' })
  assert.equal(ifaces.length, 6)
  assert.deepEqual(parseDefaultRoutes(ROUTES).map(r => r.idx), [11, 33, 40])
})

test('route-guard: шлюз — физический адаптер, не VPN-туннели', () => {
  assert.deepEqual(pickNet(IFACES, ROUTES), { loopback: 1, gateway: { idx: 11, gw: '192.168.88.1' } })
  assert.deepEqual(pickNet(IFACES, ''), { loopback: 1, gateway: null })
})

test('route-guard: сначала исключения для серверов, потом маршруты «в никуда»', () => {
  const plan = buildPlan(['89.39.121.17', '77.88.8.8', '89.39.121.17', 'host.example', '2a00::1'], pickNet(IFACES, ROUTES))
  const add = plan.add.map(a => a.join(' '))
  assert.deepEqual(add, [
    'interface ipv4 add route 89.39.121.17/32 interface=11 nexthop=192.168.88.1 store=active',
    'interface ipv4 add route 77.88.8.8/32 interface=11 nexthop=192.168.88.1 store=active',
    'interface ipv4 add route 0.0.0.0/1 interface=1 store=active',
    'interface ipv4 add route 128.0.0.0/1 interface=1 store=active',
    'interface ipv6 add route ::/1 interface=1 store=active',
    'interface ipv6 add route 8000::/1 interface=1 store=active',
  ])
  // Снятие — в обратном порядке и теми же параметрами.
  assert.equal(plan.del[0].join(' '), 'interface ipv6 delete route 8000::/1 interface=1 store=active')
  assert.equal(plan.del.at(-1).join(' '), 'interface ipv4 delete route 89.39.121.17/32 interface=11 nexthop=192.168.88.1 store=active')
})

test('route-guard: без сети блокируем всё равно, без исключений', () => {
  const plan = buildPlan(['89.39.121.17'], { loopback: 1, gateway: null })
  assert.equal(plan.add.length, 4)
  assert.ok(plan.add.every(a => a.includes('interface=1')))
  assert.equal(blockDeleteArgs().length, 4)
})

for (const [enable, disable] of [['enable', 'disable'], ['enableSync', 'disableSync']]) {
  test(enable + ': успешная команда без второй половины IPv4 не подтверждает блокировку', async () => {
    const { guard, ignored, prefixes } = fixture()
    ignored.add('add ' + V4[1])
    assert.equal(await guard[enable](['203.0.113.17']), false)
    assert.equal(guard.isActive(), false)
    assert.equal(await guard[disable](), true)
    assert.deepEqual(prefixes(), [])
  })

  test(enable + ': чужой интерфейс, шлюз и похожие префиксы не заменяют петлю', async () => {
    const { guard, fail, extra } = fixture()
    fail.add('add ' + V4[0])
    extra.ipv4 += `
No Manual 1 0.0.0.0/1 40 LiptonTUN
No Manual 1 0.0.0.0/1 1 Ethernet
No Manual 1 0.0.0.0/1 1 192.168.88.1
No Manual 1 0.0.0.0/16 1 Loopback Pseudo-Interface 1
No Manual 1 10.0.0.0/1 1 Loopback Pseudo-Interface 1`
    assert.equal(await guard[enable](), false)
    extra.ipv4 += '\nNo Manual 1 0.0.0.0/1 1 Loopback Pseudo-Interface 1'
    assert.equal(await guard[enable](), true)
    assert.equal(guard.isActive(), true)
    fail.add('show ipv4')
    assert.equal(await guard[enable](), false)
    assert.equal(guard.isActive(), false)
  })

  test(enable + ': без IPv6 достаточно IPv4, при наличии IPv6 нужны обе половины', async () => {
    const { guard, fail, extra } = fixture()
    for (const p of V6) fail.add('add ' + p)
    fail.add('show ipv6')
    assert.equal(await guard[enable](), true)
    fail.delete('show ipv6')
    extra.ipv6 = 'No Manual 10 ::/0 11 fe80::1'
    assert.equal(await guard[enable](), false)
    fail.delete('add ' + V6[0])
    extra.ipv6 = 'No Manual 10 8000::/1 40 LiptonTUN\nNo Manual 10 8000::/16 1 Loopback'
    assert.equal(await guard[enable](), false)
    fail.clear()
    assert.equal(await guard[enable](), true)
    assert.equal(await guard[enable](), true)
    assert.equal(await guard[disable](), true)
  })

  test(disable + ': не забываем маршрут при ошибке удаления', async () => {
    const { guard, fail, prefixes } = fixture()
    assert.equal(await guard[enable](), true)
    fail.add('delete ' + V4[1])
    assert.equal(await guard[disable](), false)
    assert.deepEqual(prefixes(), [V4[1]])
    assert.equal(guard.isActive(), false)
    fail.clear()
    assert.equal(await guard[disable](), true)
    assert.deepEqual(prefixes(), [])
  })

  test(enable + ': тайм-аут после изменения таблицы не оставляет лишних маршрутов', async () => {
    const { guard, timeout, prefixes } = fixture()
    timeout.add('add 203.0.113.8/32')
    timeout.add('add ' + V4[0])
    timeout.add('delete ' + V6[1])
    assert.equal(await guard[enable](['203.0.113.8']), true)
    assert.equal(await guard[disable](), true)
    assert.deepEqual(prefixes(), [])
  })
}

test('prepare запоминает индекс петли без изменений маршрутов, чужие IPv6 на индексе 1 не подходят', async () => {
  const { guard, extra, calls, ignored } = fixture()
  extra.interfaces = IFACES.replace('  1          75', '  7          75')
  assert.equal(await guard.prepare(), true)
  assert.deepEqual(calls, ['show interfaces', 'show ipv4'])
  ignored.add('add ' + V6[0])
  extra.ipv6 = 'No Manual 1 ::/1 1 Loopback Pseudo-Interface 1'
  assert.equal(guard.enableSync(), false)
  extra.ipv6 += '\nNo Manual 1 ::/1 7 Loopback Pseudo-Interface 1'
  assert.equal(guard.enableSync(), true)
})

test('смена сервера сохраняет DNS и не удаляет чужие /32', async () => {
  const { guard, fail, calls, prefixes, extra } = fixture()
  extra.ipv4 += 'No Manual 1 203.0.113.7/32 11 192.168.88.1'
  fail.add('add 203.0.113.7/32')
  assert.equal(await guard.enable(['203.0.113.7', '203.0.113.8', '77.88.8.8']), true)
  assert.equal(guard.enableSync(['203.0.113.9', '77.88.8.8']), true)
  assert.deepEqual(prefixes(), [...V4, ...V6, '203.0.113.9/32', '77.88.8.8/32'].sort())
  assert.ok(calls.indexOf('add 203.0.113.9/32') < calls.indexOf('delete 203.0.113.8/32'))
  assert.ok(!calls.includes('delete 203.0.113.7/32'))
  calls.length = 0
  assert.equal(await guard.disable(), true)
  assert.deepEqual(calls.slice(0, 4), [...V4, ...V6].reverse().map(p => 'delete ' + p))
  assert.deepEqual(prefixes(), [])
})

test('позднее удаление не снимает аварийную блокировку', async () => {
  const { guard, pause, prefixes } = fixture()
  assert.equal(await guard.enable(['203.0.113.8']), true)
  const waiting = pause('delete ' + V4[0])
  const pending = guard.disable()
  const finish = await waiting
  assert.equal(guard.enableSync(['203.0.113.9']), true)
  finish()
  assert.equal(await pending, false)
  assert.equal(guard.isActive(), true)
  assert.deepEqual(prefixes(), [...V4, ...V6, '203.0.113.9/32'].sort())
})

test('после аварийной очистки позднее добавление не оставляет исключение', async () => {
  const { guard, pause, prefixes } = fixture()
  const waiting = pause('add 203.0.113.8/32')
  const pending = guard.enable(['203.0.113.8'])
  const finish = await waiting
  const stale = guard.enable(['203.0.113.10'])
  guard.disableSync()
  const next = guard.enable(['203.0.113.9'])
  finish()
  assert.equal(await pending, false)
  assert.equal(await stale, false)
  assert.equal(await next, true)
  assert.deepEqual(prefixes(), [...V4, ...V6, '203.0.113.9/32'].sort())
})
