import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { defaultServer, flattenServers, hideOffline } from '../src/lib/servers.mjs'

// Берём обработчики из App до навигации и JSX. Эффекты окна не запускаем,
// события VPN передаём прямо в тот же applyVpnStatus, что и onVpnStatus.
const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const start = source.indexOf('function App() {')
const end = source.indexOf('  const go = useCallback', start)
assert.ok(start >= 0 && end > start, 'Не найден блок обработчиков App')
const component = `(${source.slice(start, end)}
  return {
    vpnStatus, activeServerId, connectError, connectedAt, guardWarning, tunnelIssue, toasts, pinging, refreshing,
    setSubscriptions, applyVpnStatus, handleConnect, handleSelectServer, handlePingAll, handleRefreshServers,
  }
})`

function renderer() {
  const connects = [], disconnects = [], statuses = [], pings = []
  const request = queue => id => {
    const call = { id, ...Promise.withResolvers() }
    queue.push(call)
    return call.promise
  }
  const api = {
    vpnConnect: request(connects),
    vpnDisconnect: request(disconnects),
    vpnStatus: request(statuses),
    subPing: request(pings),
    subRefresh: async () => ({ success: true }),
    subList: async () => [{ id: 'fresh' }],
  }

  // Между кадрами сохраняем состояние, ссылки и замыкания с теми же зависимостями.
  const slots = []
  let index
  const useRef = initial => slots[index++] ??= { current: initial }
  function useMemo(create, deps) {
    const slot = useRef()
    if (!slot.current || deps.some((v, i) => !Object.is(v, slot.current.deps[i]))) {
      slot.current = { deps, value: create() }
    }
    return slot.current.value
  }
  const timers = new Set()
  const App = runInNewContext(component, {
    window: { api }, defaultServer, flattenServers, hideOffline,
    useRef, useMemo, useCallback: (fn, deps) => useMemo(() => fn, deps),
    useState(initial) {
      const state = useRef(initial)
      return [state.current, next => { state.current = typeof next === 'function' ? next(state.current) : next }]
    },
    useEffect() {}, usePauseWhenHidden() {},
    navReducer: null, initialNav: { stack: [] }, useReducer: (_, nav) => [nav],
    useTheme: () => ({}), useWindowMaximized: () => [], useGuestState: () => ({}),
    setTimeout(fn) { timers.add(fn); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  })
  function render() {
    index = 0
    return App()
  }
  render().setSubscriptions([{ id: 'old', url: 'mock', servers: ['A', 'B', 'C'].map(id => ({ id })) }])
  return { render, connects, disconnects, statuses, pings, timers }
}

const a = { status: 'connected', serverId: 'A', connectedAt: 100 }
const c = { status: 'connected', serverId: 'C', connectedAt: 300 }
const off = { status: 'disconnected', serverId: null, connectedAt: null }

function assertVpn(frame, status, id) {
  assert.equal(frame.vpnStatus, status)
  assert.equal(frame.activeServerId, id)
  assert.equal(frame.connectError, null)
}

test('A → B → C: запоздалые ошибка A и отмена B не меняют выбор C', async () => {
  const { render, connects, statuses, timers } = renderer()
  const first = render().handleConnect()
  const second = render().handleSelectServer('B')
  const last = render().handleSelectServer('C')
  await render().handleSelectServer('C')
  assert.deepEqual(connects.map(r => r.id), ['A', 'B', 'C'])
  connects[0].resolve({ success: false, error: 'Ошибка A' })
  await first
  assertVpn(render(), 'connecting', 'C')
  render().applyVpnStatus(c)
  connects[2].resolve({ success: true })
  await last
  connects[1].resolve({ success: false, cancelled: true })
  await second
  assertVpn(render(), 'connected', 'C')
  assert.equal(statuses.length, 0)
  assert.equal(render().toasts.length, 0)
  assert.equal(timers.size, 0)
})

test('отмена подключения отправляет одно отключение и блокирует выбор до ответа', async () => {
  const { render, connects, disconnects, statuses } = renderer()
  const pending = render().handleConnect()
  const stop = render().handleConnect()
  assert.equal(render().vpnStatus, 'disconnecting')
  await render().handleConnect()
  await render().handleSelectServer('B')
  assert.equal(disconnects.length, 1)
  assert.equal(connects.length, 1)
  connects[0].resolve({ success: false, cancelled: true })
  await pending
  assert.equal(statuses.length, 0)
  assert.equal(render().vpnStatus, 'disconnecting')
  render().applyVpnStatus(off)
  disconnects[0].resolve({ success: true })
  await stop
  assertVpn(render(), 'disconnected', null)
  assert.equal(render().toasts.length, 0)
})

test('отмена со стороны основного процесса восстанавливает статус без ошибки', async () => {
  const { render, connects, statuses } = renderer()
  const pending = render().handleConnect()
  connects[0].resolve({ success: false, cancelled: true })
  await tick()
  assert.equal(statuses.length, 1)
  statuses[0].resolve(off)
  await pending
  assertVpn(render(), 'disconnected', null)
  assert.equal(render().toasts.length, 0)
})

test('keptPrevious возвращает сервер A, время сессии и предупреждение защиты', async () => {
  const { render, connects, statuses } = renderer()
  render().applyVpnStatus({ status: 'connected', serverId: 'A' })
  const pending = render().handleSelectServer('B')
  assertVpn(render(), 'connecting', 'B')
  connects[0].resolve({ success: false, keptPrevious: true })
  await tick()
  assert.equal(statuses.length, 1)
  statuses[0].resolve({ ...a, guardWarning: true })
  await pending
  const frame = render()
  assertVpn(frame, 'connected', 'A')
  assert.equal(frame.connectedAt, a.connectedAt)
  assert.equal(frame.guardWarning, true)
  assert.equal(frame.toasts.length, 1)
  assert.equal(frame.toasts[0].type, 'error')
  assert.match(frame.toasts[0].message, /предыдущее подключение/)
})

test('A → B → C: поздний ответ vpnStatus для keptPrevious не возвращает A', async () => {
  const { render, connects, statuses } = renderer()
  render().applyVpnStatus(a)
  const second = render().handleSelectServer('B')
  connects[0].resolve({ success: false, keptPrevious: true })
  await tick()
  assert.equal(statuses.length, 1)
  const last = render().handleSelectServer('C')
  statuses[0].resolve(a)
  await second
  assertVpn(render(), 'connecting', 'C')
  assert.equal(render().toasts.length, 0)
  render().applyVpnStatus(c)
  connects[1].resolve({ success: true })
  await last
  assertVpn(render(), 'connected', 'C')
})

test('ответ таймера после ошибки не сбрасывает новую попытку', async () => {
  const { render, connects, statuses, timers } = renderer()
  const first = render().handleConnect()
  connects[0].resolve({ success: false, error: 'Ошибка A' })
  await first
  assert.equal(render().vpnStatus, 'error')
  assert.equal(render().connectError, 'Ошибка A')
  assert.equal(timers.size, 1)
  const recovery = [...timers][0]()
  await render().handleSelectServer('B')
  assertVpn(render(), 'disconnected', 'B')
  const retry = render().handleConnect()
  statuses[0].resolve(off)
  await recovery
  assertVpn(render(), 'connecting', 'B')
  render().applyVpnStatus({ ...a, serverId: 'B' })
  connects[1].resolve({ success: true })
  await retry
  assertVpn(render(), 'connected', 'B')
})

test('проверка передачи данных не сбрасывает сервер, время и предупреждение защиты', () => {
  const { render } = renderer()
  render().applyVpnStatus({ ...a, connectedAt: 123, guardWarning: true })
  render().applyVpnStatus({ qualityOnly: true, tunnelIssue: 'transfer' })
  assertVpn(render(), 'connected', 'A')
  assert.equal(render().connectedAt, 123)
  assert.equal(render().tunnelIssue, 'transfer')
  assert.equal(render().guardWarning, true)
  render().applyVpnStatus(off)
  assert.equal(render().tunnelIssue, null)
})

test('ошибка из IPC видна, отмена не вызывает ложного предупреждения', async () => {
  const { render, pings } = renderer()
  const first = render().handlePingAll()
  pings[0].resolve({ success: false, cancelled: true })
  await first
  assert.equal(render().toasts.length, 0)
  const second = render().handlePingAll()
  pings[1].resolve({ success: false })
  await second
  assert.equal(render().pinging, false)
  assert.equal(render().toasts.filter(t => t.type === 'error').length, 1)
})

test('старый пинг не снимает индикатор новой проверки и не показывает ошибку', async () => {
  const { render, pings } = renderer()
  const old = render().handlePingAll()
  await render().handlePingAll()
  const refresh = render().handleRefreshServers()
  await tick()
  assert.deepEqual(pings.map(r => r.id), ['old', 'fresh'])
  pings[0].reject(new Error('Отменено'))
  await old
  assert.equal(render().pinging, true)
  assert.equal(render().refreshing, true)
  assert.equal(render().toasts.some(t => t.type === 'error'), false)
  pings[1].resolve({ success: true })
  await refresh
  assert.equal(render().pinging, false)
  assert.equal(render().refreshing, false)
})

test('новая проверка освобождает кнопку, даже если предыдущая ещё не завершилась', async () => {
  const { render, pings } = renderer()
  const old = render().handlePingAll()
  const refresh = render().handleRefreshServers()
  await tick()
  assert.equal(pings.length, 2)
  pings[1].resolve({ success: true })
  await refresh
  assert.equal(render().pinging, false)
  assert.equal(render().refreshing, false)
  const next = render().handlePingAll()
  assert.equal(pings.length, 3)
  pings[0].resolve({ success: false })
  await old
  assert.equal(render().pinging, true)
  pings[2].reject(new Error('Ошибка проверки'))
  await next
  assert.equal(render().pinging, false)
  assert.equal(render().toasts.filter(t => t.type === 'error').length, 1)
})

test('после подключения ответ отменённого пинга освобождает кнопку без ошибки', async () => {
  const { render, pings, connects } = renderer()
  const old = render().handlePingAll()
  const pending = render().handleConnect()
  render().applyVpnStatus(a)
  connects[0].resolve({ success: true })
  await pending
  assert.equal(render().pinging, false)
  // Запоздалый результат не должен менять статус нового соединения.
  pings[0].resolve({ success: false })
  await old
  assertVpn(render(), 'connected', 'A')
  assert.equal(render().pinging, false)
  assert.equal(render().toasts.length, 0)
  const next = render().handlePingAll()
  assert.equal(pings.length, 2)
  pings[1].resolve({ success: true })
  await next
  assert.equal(render().pinging, false)
})
