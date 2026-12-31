import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { defaultServer, flattenServers, hideOffline } from '../src/lib/servers.mjs'

// Как в renderer-connect-actions, запускаем обработчики без окна и эффектов.
// Дополнительно берём список, который App передаёт в Notices на любой странице.
const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
function block(from, to) {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start)
  assert.ok(start >= 0 && end > start, from)
  return source.slice(start, end)
}
const component = `(${block('function App() {', '  const go = useCallback')}
  ${block('  const notices = []', '  const heroServer =')}
  return { notices, activeServerId, vpnStatus, connectError, setSubscriptions,
    handleConnect, handleSelectServer, applyVpnStatus }
})`

const off = { status: 'disconnected', serverId: null }
const locked = { status: 'kill-switch', serverId: null }
const message = 'Проверка соединения не прошла. Проверьте настройки сети и попробуйте подключиться ещё раз.'

function renderer() {
  const connects = [], timers = new Set(), slots = []
  let index
  const useRef = initial => slots[index++] ??= { current: initial }
  const api = {
    vpnConnect(id) {
      const request = { id, ...Promise.withResolvers() }
      connects.push(request)
      return request.promise
    },
    vpnDisconnect: async () => ({ success: true }),
    vpnStatus: async () => off,
  }
  const App = runInNewContext(component, {
    window: { api }, defaultServer, flattenServers, hideOffline,
    useRef, useCallback: fn => fn, useMemo: fn => fn(),
    useState(initial) {
      const slot = useRef(initial)
      return [slot.current, value => { slot.current = typeof value === 'function' ? value(slot.current) : value }]
    },
    useEffect() {}, usePauseWhenHidden() {}, useTheme: () => ({}), useWindowMaximized: () => [],
    useGuestState: () => ({}), navReducer: null, initialNav: { page: 'servers', stack: [] },
    useReducer: (_, nav) => [nav],
    setTimeout(fn) { timers.add(fn); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  })
  const render = () => { index = 0; return App() }
  render().setSubscriptions([{ id: 'sub', servers: [{ id: 'A' }, { id: 'B' }] }])
  const errors = () => render().notices.filter(n => n.tone === 'error')
  return { api, render, errors, timers, connects }
}

for (const errorCode of ['TUN_ROUTE', 'TUN_DNS', 'TUN_HTTPS', 'TUN_TRANSFER', 'TUN_CONFLICT', undefined]) {
  test(`Полный текст на странице серверов и повтор с выбранным сервером — ${errorCode || 'по тексту'}`, async () => {
    const { api, render, errors, timers, connects } = renderer()
    const error = errorCode ? message : 'Через VPN-адаптер не проходит трафик. ' + message
    await render().handleSelectServer('B')
    const pending = render().handleConnect()
    connects[0].resolve({ success: false, errorCode, error })
    await pending
    assert.equal(errors().length, 1)
    assert.equal(errors()[0].sub, error)
    api.vpnStatus = async () => ({ ...off, serverId: 'A' })
    for (const timer of [...timers]) await timer()
    assert.equal(render().vpnStatus, 'disconnected')
    assert.equal(render().activeServerId, 'B')
    assert.equal(errors()[0].sub, error)
    errors()[0].onClose()
    assert.equal(errors().length, 0)
    const retry = render().handleConnect()
    assert.deepEqual(connects.map(r => r.id), ['B', 'B'])
    connects[1].resolve({ success: true })
    await retry
  })
}

test('Kill Switch до и после ответа сохраняет причину и выбор, повтор убирает уведомление', async () => {
  for (const before of [true, false]) {
    const { render, errors, connects } = renderer()
    await render().handleSelectServer('B')
    const pending = render().handleConnect()
    if (before) render().applyVpnStatus(locked)
    connects[0].resolve({ success: false, errorCode: 'TUN_ROUTE', error: message })
    await pending
    if (!before) render().applyVpnStatus(locked)
    assert.equal(render().vpnStatus, 'kill-switch')
    assert.equal(errors()[0].sub, message)
    const retry = render().handleConnect()
    assert.equal(connects[1].id, 'B')
    assert.equal(errors().length, 0)
    connects[1].resolve({ success: true })
    await retry
  }
})

test('После отмены и при смене сервера запоздалая ошибка не появляется', async () => {
  const { render, connects, errors } = renderer()
  const first = render().handleConnect()
  const second = render().handleSelectServer('B')
  connects[0].resolve({ success: false, errorCode: 'TUN_DNS', error: message })
  await first
  assert.equal(render().activeServerId, 'B')
  assert.equal(errors().length, 0)
  await render().handleConnect()
  render().applyVpnStatus(off)
  connects[1].resolve({ success: false, errorCode: 'TUN_HTTPS', error: message })
  await second
  assert.equal(errors().length, 0)
  assert.equal(render().connectError, null)
  assert.equal(render().activeServerId, null)
})

test('Отменённая ядром попытка не показывает ошибку TUN', async () => {
  for (const available of [true, false]) {
    const { api, render, connects, errors } = renderer()
    if (!available) api.vpnStatus = async () => { throw Error('Нет ответа') }
    const pending = render().handleConnect()
    connects[0].resolve({ success: false, cancelled: true, errorCode: 'TUN_ROUTE', error: message })
    await pending
    assert.equal(errors().length, 0)
    assert.equal(render().connectError, null)
    assert.equal(render().vpnStatus, 'disconnected')
  }
})

test('Смена сервера убирает уведомление, поздняя сверка статуса не сбрасывает выбор', async () => {
  const { api, render, connects, errors, timers } = renderer()
  const status = Promise.withResolvers()
  api.vpnStatus = () => status.promise
  const pending = render().handleConnect()
  connects[0].resolve({ success: false, errorCode: 'TUN_TRANSFER', error: message })
  await pending
  assert.equal(errors().length, 1)
  const sync = [...timers][0]()
  await render().handleSelectServer('B')
  status.resolve(locked)
  await sync
  assert.equal(errors().length, 0)
  assert.equal(render().activeServerId, 'B')
  assert.equal(render().vpnStatus, 'disconnected')
})

test('Откат сохраняет подключённый сервер и показывает одну причину отказа', async () => {
  const { api, render, connects, errors } = renderer()
  const previous = { status: 'connected', serverId: 'A', connectedAt: 123 }
  api.vpnStatus = async () => previous
  render().applyVpnStatus(previous)
  const pending = render().handleSelectServer('B')
  connects[0].resolve({ success: false, keptPrevious: true, errorCode: 'TUN_TRANSFER', error: message })
  await pending
  assert.equal(render().vpnStatus, 'connected')
  assert.equal(render().activeServerId, 'A')
  assert.equal(errors().length, 1)
  assert.match(errors()[0].title, /предыдущее подключение/i)
  assert.equal(errors()[0].sub, message)
})

test('Обычная ошибка подключения не получает уведомление TUN', async () => {
  const { render, connects, errors } = renderer()
  const pending = render().handleConnect()
  connects[0].resolve({ success: false, errorCode: 'TUN_OTHER', error: 'Сервер не отвечает' })
  await pending
  assert.equal(errors().length, 0)
  assert.equal(render().connectError, 'Сервер не отвечает')
})
