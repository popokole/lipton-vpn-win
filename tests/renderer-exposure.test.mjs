import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Один хук без окна и Electron. Эффект выполняется после получения значения для кадра.
const source = readFileSync(new URL('../src/lib/vpnData.js', import.meta.url), 'utf8')
  .replace(/^import .* from 'react'$/m, '')
  .replace(/^export /gm, '')

function renderer() {
  let state = null, deps, effect, cleanup
  const listeners = new Set()
  const cache = []
  const api = {
    onCheckResult(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    vpnLastCheck() { return new Promise(resolve => cache.push(resolve)) },
  }
  const useExposure = runInNewContext(source + '\nuseExposure', {
    window: { api },
    useState: () => [state, next => { state = typeof next === 'function' ? next(state) : next }],
    useEffect(fn, next) {
      if (!deps || next.some((v, i) => v !== deps[i])) effect = fn
      deps = next
    },
  })
  return {
    cache,
    emit: result => listeners.forEach(fn => fn(result)),
    render(...args) {
      const value = useExposure(...args)
      if (effect) {
        cleanup?.()
        cleanup = effect()
        effect = null
      }
      return value
    },
  }
}

const a = { status: 'connected', serverId: 'A', connectedAt: 100, at: 110 }
const b = { ...a, serverId: 'B', at: 120 }

test('A → B без смены статуса и таймера сразу скрывает IP A и отбрасывает запоздалые ответы', async () => {
  const { render, emit, cache } = renderer()
  render('connected', 'A', 100)
  emit(a)
  assert.equal(render('connected', 'A', 100), a)
  assert.equal(render('connected', 'B', 100), null)
  await cache[1](a)
  emit({ ...a, at: 130 })
  assert.equal(render('connected', 'B', 100), null)
  emit(b)
  await cache[0]({ ...a, at: 140 })
  assert.equal(render('connected', 'B', 100), b)
})

test('новая сессия того же сервера не принимает старую проверку, кэш не затирает событие', async () => {
  const { render, emit, cache } = renderer()
  render('connected', 'A', 100)
  await cache[0](a)
  assert.equal(render('connected', 'A', 100), a)
  assert.equal(render('connected', 'A', 200), null)
  emit({ ...a, at: 230 })
  emit({ ...a, connectedAt: undefined, at: 230 })
  emit({ ...a, connectedAt: 200 })
  emit({ ...a, connectedAt: 200, serverId: undefined, at: 230 })
  emit({ ...a, connectedAt: 200, at: undefined })
  assert.equal(render('connected', 'A', 200), null)
  const fresh = { ...a, connectedAt: 200, at: 220 }
  emit(fresh)
  await cache[1]({ ...fresh, at: 210 })
  assert.equal(render('connected', 'A', 200), fresh)
})

test('во время переподключения и блокировки IP скрыт, прямой IP виден только без VPN', () => {
  const { render, emit } = renderer()
  const direct = { status: 'disconnected', kind: 'direct', at: 150 }
  render('connected', 'A', 100)
  emit(a)
  assert.equal(render('reconnecting', 'A', 100), null)
  emit(direct)
  assert.equal(render('kill-switch'), null)
  assert.equal(render('disconnected'), null)
  emit(direct)
  assert.equal(render('disconnected', 'B'), direct)
  assert.equal(render('connecting', 'B'), null)
  assert.equal(render('connected', 'B', 200), null)
})
