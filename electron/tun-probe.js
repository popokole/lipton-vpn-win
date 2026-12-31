const { lookup } = require('node:dns').promises
const { isIPv4 } = require('node:net')
const { setTimeout: delay } = require('node:timers/promises')
const { assertTunRoute, hasTunAddress } = require('./tun-route')
const { download, tunError, messages } = require('./tun-transfer')
const { files, quick, BUDGET_MS, STAGGER } = require('./tun-targets')
const RETRY_AFTER_MS = 5500

// Не обращаемся к локальным адресам, даже если сеть вернула их на публичное имя.
// Иначе ответ от DNS-заглушки мог бы уйти через правило для локальной сети.
function isPublic(address) {
  if (!isIPv4(address)) return false
  const [a, b, c] = address.split('.').map(Number)
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113))
}

async function resolveTarget(url, round, signal) {
  // Используем системный резолвер, как обычное приложение Windows.
  let list
  try {
    list = await lookup(new URL(url).hostname, { family: 4, all: true })
  } catch (error) {
    signal.throwIfAborted()
    throw tunError('TUN_DNS', error?.code === 'ENOTFOUND' ? 'not-found' : 'lookup')
  }
  signal.throwIfAborted()
  const addresses = [...new Set(list.map(record => record.address).filter(isPublic))]
  if (!addresses.length) throw tunError('TUN_DNS', 'no-public-ip')
  return addresses[round % addresses.length]
}

// До первого DNS-запроса ждём интерфейс и маршрут наружу. Эти проверки только
// запрашивают выбор локального адреса у ОС, пакеты по этим IP не отправляются.
async function waitForTun(signal) {
  while (true) {
    signal.throwIfAborted()
    try {
      await Promise.any([
        assertTunRoute('1.1.1.1', signal),
        assertTunRoute('208.67.222.222', signal),
      ])
      return
    } catch {
      signal.throwIfAborted()
      await delay(200, undefined, { signal })
    }
  }
}

async function checkPath(target, round, index, state, signal) {
  if (index) {
    await delay(STAGGER[index], undefined, { signal })
    // Пока резерв ждал своей очереди, адаптер мог исчезнуть.
    state.code = 'TUN_ROUTE'
    await waitForTun(signal)
  }
  signal.throwIfAborted()
  try {
    state.code = 'TUN_DNS'
    const address = await resolveTarget(target.url, round, signal)
    signal.throwIfAborted()
    state.code = 'TUN_ROUTE'
    await assertTunRoute(address, signal)
    signal.throwIfAborted()
    state.code = 'TUN_HTTPS'
    await download(target, address, signal, () => { state.code = 'TUN_TRANSFER' })
    signal.throwIfAborted()
    // Сеть могла смениться за время загрузки. Устаревший ответ не даёт «Подключено».
    state.code = 'TUN_ROUTE'
    await assertTunRoute(address, signal)
    signal.throwIfAborted()
  } catch (error) {
    signal.throwIfAborted()
    if (Object.hasOwn(messages, error?.code)) state.code = error.code
    state.reason = error?.reason || error?.stage || 'failed'
    throw error
  }
}

const reasons = new Set([
  'adapter', 'route', 'socket', 'unreachable', 'not-found', 'lookup', 'no-public-ip',
  'reset', 'refused', 'certificate', 'network', 'timeout', 'response', 'content', 'length', 'truncated',
])

function diagnosis(states, timeout = false) {
  // Учитываем самый дальний достигнутый этап текущей серии. Не пишем в лог
  // адреса, исходные ошибки, URL и имена из пользовательской подписки.
  for (const code of ['TUN_TRANSFER', 'TUN_HTTPS', 'TUN_DNS', 'TUN_ROUTE']) {
    const state = states.find(s => s.code === code && !s.reason) || states.find(s => s.code === code)
    if (state) return tunError(code, reasons.has(state.reason) ? state.reason : timeout ? 'timeout' : 'failed')
  }
  return tunError('TUN_ROUTE', timeout ? 'timeout' : 'failed')
}

// При защищённом переподключении запасные маршруты Kill Switch ещё ведут
// на loopback. Ждём назначения адреса до снятия защиты, выбор маршрута и
// саму загрузку проверяем после. Обе стадии делят одни и те же 12 секунд.
async function waitForTunAdapter(signal) {
  const deadline = performance.now() + BUDGET_MS
  for (;;) {
    signal.throwIfAborted()
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw tunError('TUN_ROUTE', 'adapter')
    try { if (hasTunAddress()) return deadline } catch { /* список интерфейсов меняется */ }
    await delay(Math.min(200, remaining), undefined, { signal })
  }
}

async function probeTun({ signal: parent, slot = 'connect', transfer = true, deadline } = {}) {
  parent?.throwIfAborted()
  const budget = Number.isFinite(deadline) ? Math.min(BUDGET_MS, deadline - performance.now()) : BUDGET_MS
  if (budget <= 0) throw tunError('TUN_ROUTE', 'timeout')
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  const label = ['connect', 'recovery', 'switch', 'watch'].includes(slot) ? slot : 'connect'
  let states = [], rounds = 0
  const timer = setTimeout(() => controller.abort(diagnosis(states, true)), budget)
  const stopped = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  function startRound() {
    const round = rounds++
    const targets = transfer || round > 0 ? files : quick
    const batch = targets.map(() => ({}))
    states.push(...batch)
    return Promise.any(targets.map((target, i) => checkPath(target, round, i, batch[i], signal)))
  }
  async function check() {
    // Общий предел охватывает появление маршрута, DNS, HTTPS и чтение до EOF.
    // Первый источник может отвечать все 12 секунд, резерв не ждёт его таймаута.
    while (true) {
      states = []
      await waitForTun(signal)
      signal.throwIfAborted()
      let retryTimer
      try {
        const active = startRound()
        if (rounds < 3) {
          // Один зависший ответ не должен удерживать всю серию до конца бюджета.
          // Медленный оригинал всё ещё может выиграть. Повтор заново проверяет
          // маршрут и DNS, по возможности с другим IP, и всегда требует файл.
          const stalled = new Promise(resolve => {
            retryTimer = setTimeout(() => resolve(true), RETRY_AFTER_MS)
          })
          if (await Promise.race([active.then(() => false), stalled, stopped])) {
            const retry = waitForTun(signal).then(() => {
              signal.throwIfAborted()
              return startRound()
            })
            await Promise.any([active, retry])
          }
        } else {
          await active
        }
        return
      } catch {
        signal.throwIfAborted()
        if (rounds >= 3) throw diagnosis(states)
        await delay(450, undefined, { signal })
      } finally {
        clearTimeout(retryTimer)
      }
    }
  }
  try {
    // Системный lookup может опоздать и не поддерживает AbortSignal. После
    // отмены его результат не сможет запустить HTTPS или подтвердить соединение.
    await Promise.race([check(), stopped])
    signal.throwIfAborted()
  } catch (error) {
    parent?.throwIfAborted()
    const failure = diagnosis(states, error?.reason === 'timeout')
    console.warn('[TUN]', label, failure.code, failure.reason, 'серий:', rounds)
    throw failure
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

module.exports = { probeTun, waitForTunAdapter }
