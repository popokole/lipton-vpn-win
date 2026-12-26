// Kill Switch: адреса, переходы между режимами и очистка. Все команды подменены.

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')

const server = ['203.0.113.17']
const backup = ['198.51.100.11']

function fixture() {
  const filename = require.resolve('../electron/firewall-guard')
  const calls = []
  const failures = new Set()
  let rule = null
  let blocked = false
  let hold = null
  function apply(args) {
    assert.deepEqual(args.slice(0, 2), ['advfirewall', 'firewall'])
    assert.equal(args[4], 'name=LiptonVPN Kill Switch')
    const op = args[2]
    if (op === 'add') assert.deepEqual(args.slice(5, 7), ['dir=out', 'action=block'])
    if (failures.has(op) || (op !== 'add' && !rule)) throw new Error('netsh failed')
    if (op === 'delete') { rule = null; return }
    rule = {
      enabled: args.includes('enable=yes'),
      remote: args.find(a => a.startsWith('remoteip=')) || rule?.remote,
    }
    if (op === 'add' && failures.has('timeout')) {
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true })
    }
  }
  const commands = {
    execFile(cmd, args, opts, cb) {
      assert.equal(cmd, 'netsh')
      calls.push(args[2])
      const finish = () => {
        try { apply(args) } catch (error) { cb(error); return }
        cb(null, 'Ok.')
      }
      if (hold) { hold.resolve(finish); hold = null }
      else queueMicrotask(finish)
    },
    execFileSync(cmd, args) {
      assert.equal(cmd, 'netsh')
      calls.push('sync ' + args[2])
      apply(args)
    },
  }
  const routes = {
    prepare: async () => { calls.push('prepare routes'); return true },
    enableSync() {
      calls.push('enable routes')
      if (failures.has('enable routes')) return false
      blocked = true
      return true
    },
    enable: async () => routes.enableSync(),
    disableSync() {
      calls.push('disable routes')
      // Как в route-guard: после удаления даже одной половины защиты уже нет.
      blocked = false
      return !failures.has('disable routes')
    },
    disable: async () => routes.disableSync(),
    isActive: () => blocked,
  }
  const load = Module._load
  const cached = require.cache[filename]
  delete require.cache[filename]
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === filename) {
      if (id === 'child_process' || id === 'node:child_process') return commands
      if (id === './route-guard') return routes
    }
    return load.call(this, id, parent, ...args)
  }
  let guard
  try { guard = require(filename) } finally {
    Module._load = load
    if (cached) require.cache[filename] = cached
    else delete require.cache[filename]
  }
  return {
    guard, calls, failures, routes, rule: () => rule,
    // Уже запущенная команда может завершиться даже после запроса отмены.
    pauseNext() { hold = Promise.withResolvers(); return hold.promise },
  }
}

const { guard: fg } = fixture()

test('в правило не попадают служебные адреса, которые netsh не принимает', () => {
  const list = fg.buildBlockList(['89.39.121.17', '77.88.8.8'])
  const all = list.join(',')
  assert.ok(!all.includes('0.0.0.0'), 'нет 0.0.0.0/8')
  assert.ok(!list.includes('0:0:0:0:0:0:0:0'), 'нет «::» одиночным адресом')
  assert.ok(!/(^|,)2(4|5)\d\./.test(all), 'нет 240.0.0.0/4')
  assert.equal(list[0], '1.0.0.0-9.255.255.255')
})

test('серверы VPN и DNS остаются разрешёнными', () => {
  const list = fg.buildBlockList(['89.39.121.17', '77.88.8.8'])
  assert.ok(list.includes('77.88.8.9-89.39.121.16'))
  assert.ok(list.includes('89.39.121.18-126.255.255.255'))
  assert.ok(list.every(r => !r.startsWith('127.')), 'петля не блокируется')
})

test('при падении ядра одна команда включает правило уже для нового сервера', async () => {
  const { guard, calls, rule } = fixture()
  assert.equal(await guard.prepare(server), true)
  assert.equal(rule().enabled, false)
  assert.equal(guard.enableSync(backup), true)
  assert.deepEqual(calls, ['delete', 'add', 'sync set'])
  assert.deepEqual(rule(), { enabled: true, remote: 'remoteip=' + guard.buildBlockList(backup).join(',') })
})

test('обычная очередь сохраняет порядок, повторное выключение не трогает правило', async () => {
  const { guard, calls } = fixture()
  await guard.prepare(server)
  guard.enableSync(server)
  calls.length = 0
  assert.deepEqual(await Promise.all([guard.disable(), guard.enable(server)]), [true, true])
  assert.equal(guard.isActive(), true)
  assert.equal(await guard.disable(), true)
  assert.equal(await guard.disable(), true)
  assert.equal(await guard.remove(), true)
  assert.deepEqual(calls, ['set', 'set', 'set', 'delete'])
})

test('ошибка обновления не снимает старое правило и не подтверждает новую защиту', async () => {
  const { guard, calls, failures, rule } = fixture()
  await guard.enable(server)
  calls.length = 0
  for (const op of ['set', 'add', 'enable routes']) failures.add(op)
  assert.equal(await guard.enable(backup), false)
  assert.equal(guard.isActive(), false)
  assert.ok(!calls.includes('delete'))
  assert.equal(rule().enabled, true)
  assert.equal(await guard.remove(), true)
  assert.equal(rule(), null)
  assert.ok(calls.includes('disable routes'))
})

test('подготовка при активной защите включает резерв и снимает оба вида блокировки', async () => {
  const { guard, failures, rule, routes } = fixture()
  await guard.enable(server)
  failures.add('set')
  failures.add('add')
  assert.equal(await guard.prepare(backup), true)
  assert.equal(routes.isActive(), true)
  assert.equal(guard.isActive(), true)
  assert.equal(await guard.disable(), true)
  assert.equal(routes.isActive(), false)
  assert.ok(!rule()?.enabled)
  assert.equal(guard.isActive(), false)
})

for (const op of ['enable', 'enableSync']) {
  test(op + ' не подтверждает блокировку без активных маршрутов и сохраняет очистку', async () => {
    const { guard, failures, routes, calls } = fixture()
    failures.add('add')
    routes.isActive = () => false
    assert.equal(await guard[op](server), false)
    assert.equal(guard.isActive(), false)
    assert.equal(await guard.disable(), true)
    assert.equal(calls.at(-1), 'disable routes')
  })

  test('тайм-аут после добавления при ' + op + ' не оставляет скрытое правило', async () => {
    const { guard, failures, rule, routes } = fixture()
    failures.add('timeout')
    assert.equal(await guard[op](server), true)
    assert.equal(rule().enabled, true)
    assert.equal(routes.isActive(), true)
    assert.equal(await guard.disable(), true)
    assert.ok(!rule()?.enabled)
    assert.equal(routes.isActive(), false)
  })
}

test('сбой выключения и удаления возвращает отказ и допускает повторную очистку', async () => {
  const { guard, failures, rule } = fixture()
  await guard.enable(server)
  failures.add('set')
  failures.add('delete')
  assert.equal(await guard.disable(), false)
  assert.equal(guard.isActive(), true)
  assert.equal(await guard.remove(), false)
  assert.equal(guard.isActive(), true)
  failures.clear()
  assert.equal(await guard.remove(), true)
  assert.equal(guard.isActive(), false)
  assert.equal(rule(), null)
})

test('ошибка удаления выключенного правила не теряется', async () => {
  const { guard, failures, rule } = fixture()
  await guard.prepare(server)
  failures.add('delete')
  assert.equal(await guard.remove(), false)
  assert.equal(guard.isActive(), false)
  failures.clear()
  assert.equal(await guard.remove(), true)
  assert.equal(rule(), null)
})

test('при отказе маршрутов очистка повторяется, следующий сеанс снова пробует брандмауэр', async () => {
  const { guard, failures, rule, routes, calls } = fixture()
  failures.add('add')
  assert.equal(guard.enableSync(server), true)
  failures.add('disable routes')
  assert.equal(await guard.disable(), false)
  assert.equal(guard.isActive(), false)
  assert.equal(await guard.remove(), false)
  assert.equal(guard.isActive(), false)
  failures.clear()
  assert.equal(await guard.remove(), true)
  assert.equal(calls.filter(op => op === 'disable routes').length, 3)
  assert.equal(routes.isActive(), false)
  assert.equal(await guard.prepare(server), true)
  assert.equal(rule().enabled, false)
})

test('без брандмауэра подготовка не блокирует трафик, аварийная очистка допускает повтор', async () => {
  const { guard, failures, routes, calls, rule } = fixture()
  failures.add('add')
  assert.equal(await guard.prepare(server), true)
  assert.equal(guard.isActive(), false)
  assert.deepEqual(calls, ['delete', 'add', 'prepare routes'])
  assert.equal(guard.enableSync(server), true)
  failures.add('disable routes')
  guard.disableSync()
  assert.equal(guard.isActive(), false)
  assert.equal(await guard.prepare(backup), true)
  assert.equal(calls.at(-1), 'prepare routes')
  assert.equal(guard.isActive(), false)
  failures.clear()
  calls.length = 0
  assert.equal(await guard.disable(), true)
  assert.equal(await guard.disable(), true)
  assert.deepEqual(calls, ['disable routes'])
  assert.equal(guard.enableSync(backup), true)
  const clear = routes.disableSync
  routes.disableSync = () => { clear() } // совместимость с очисткой без возвращаемого значения
  guard.disableSync()
  assert.equal(routes.isActive(), false)
  assert.equal(guard.isActive(), false)
  assert.equal(await guard.prepare(server), true)
  assert.equal(rule().enabled, false)
})

test('после потери подтверждения маршрутов повторяем очистку без ложной блокировки', async () => {
  const { guard, failures, routes, calls } = fixture()
  failures.add('add')
  assert.equal(await guard.enable(server), true)
  assert.equal(guard.isActive(), true)
  routes.isActive = () => false
  assert.equal(guard.isActive(), false)
  assert.equal(await guard.remove(), true)
  assert.equal(calls.at(-1), 'disable routes')
})

test('при одновременной подготовке готовность подтверждает только последний вызов', async () => {
  const { guard, pauseNext, rule } = fixture()
  const waiting = pauseNext()
  const first = guard.prepare(server)
  const finish = await waiting
  const second = guard.prepare(backup)
  finish()
  assert.deepEqual(await Promise.all([first, second]), [false, true])
  assert.deepEqual(rule(), { enabled: false, remote: 'remoteip=' + guard.buildBlockList(backup).join(',') })
})

test('запрос удаления отменяет подтверждение ещё не завершённой подготовки маршрутов', async () => {
  const { guard, failures, routes } = fixture()
  failures.add('add')
  const waiting = Promise.withResolvers()
  const finish = Promise.withResolvers()
  routes.prepare = () => {
    waiting.resolve()
    return finish.promise
  }
  const preparing = guard.prepare(server)
  await waiting.promise
  const removing = guard.remove()
  finish.resolve(true)
  assert.deepEqual(await Promise.all([preparing, removing]), [false, true])
  assert.equal(guard.isActive(), false)
})

test('аварийная очистка не забывает правило при отказе удаления', async () => {
  const { guard, failures, rule } = fixture()
  guard.enableSync(server)
  failures.add('delete')
  guard.disableSync()
  assert.equal(guard.isActive(), true)
  failures.clear()
  assert.equal(await guard.disable(), true)
  assert.equal(rule().enabled, false)
})

test('частичная очистка не забывает правило и не удаляет маршруты повторно', async () => {
  const { guard, failures, calls, rule, routes } = fixture()
  await guard.enable(server)
  for (const op of ['set', 'add', 'delete']) failures.add(op)
  assert.equal(guard.enableSync(backup), true)
  assert.equal(await guard.remove(), false)
  assert.equal(routes.isActive(), false)
  assert.equal(guard.isActive(), false)
  failures.clear()
  assert.equal(await guard.remove(), true)
  assert.equal(rule(), null)
  assert.equal(calls.filter(op => op === 'disable routes').length, 1)
})

test('незавершённое снятие защиты не мешает обработчику падения включить её снова', async () => {
  const { guard, pauseNext, rule } = fixture()
  await guard.enable(server)
  const waiting = pauseNext()
  const removing = guard.disable()
  const finish = await waiting
  if (!guard.isActive()) guard.enableSync(server)
  finish()
  await removing
  assert.equal(rule().enabled, true)
  assert.equal(guard.isActive(), true)
})

test('поздняя очистка маршрутов не отменяет новую блокировку', async () => {
  const { guard, failures, routes } = fixture()
  failures.add('add')
  assert.equal(guard.enableSync(server), true)
  const waiting = Promise.withResolvers()
  const finish = Promise.withResolvers()
  routes.disable = async () => {
    waiting.resolve()
    await finish.promise
    return routes.disableSync()
  }
  const pending = guard.disable()
  await waiting.promise
  assert.equal(guard.enableSync(backup), true)
  finish.resolve()
  assert.equal(await pending, false)
  assert.equal(routes.isActive(), true)
  assert.equal(guard.isActive(), true)
})

for (const op of ['disable', 'remove', 'prepare']) {
  test('позднее завершение ' + op + ' не отменяет аварийную блокировку', async () => {
    const { guard, pauseNext, rule } = fixture()
    await guard.enable(server)
    const waiting = pauseNext()
    const pending = guard[op](server)
    const finish = await waiting
    const queued = guard.remove()
    assert.equal(guard.enableSync(backup), true)
    finish()
    assert.equal(await pending, false)
    assert.equal(await queued, false)
    assert.equal(guard.isActive(), true)
    assert.deepEqual(rule(), { enabled: true, remote: 'remoteip=' + guard.buildBlockList(backup).join(',') })
  })
}

test('после аварийной очистки позднее добавление и очередь не возвращают правило', async () => {
  const { guard, pauseNext, rule, calls } = fixture()
  const waiting = pauseNext()
  const pending = guard.enable(server)
  const finish = await waiting
  const queued = guard.enable(backup)
  guard.disableSync()
  finish()
  assert.equal(await pending, false)
  assert.equal(await queued, false)
  assert.equal(guard.isActive(), false)
  assert.equal(rule(), null)
  assert.equal(calls.filter(op => op === 'disable routes').length, 1)
})

test('при двух аварийных командах восстанавливается только последняя, новая очередь работает', async () => {
  const { guard, pauseNext, rule } = fixture()
  await guard.enable(server)
  const waiting = pauseNext()
  const pending = guard.remove()
  const finish = await waiting
  guard.disableSync()
  assert.equal(guard.enableSync(backup), true)
  const next = guard.disable()
  finish()
  assert.equal(await pending, false)
  assert.equal(await next, true)
  assert.deepEqual(rule(), { enabled: false, remote: 'remoteip=' + guard.buildBlockList(backup).join(',') })
  assert.equal(guard.isActive(), false)
})
