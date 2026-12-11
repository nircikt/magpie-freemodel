import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createRelay } from '../src/relay.mjs'

const request = { method: 'POST', body: JSON.stringify({ model: 'claude-haiku-5.5', stream: false, messages: [{ role: 'user', content: 'hi' }] }) }
const url = 'https://freemodel.in/v1/chat/completions'

async function withFastTtfb(run) {
  const native = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => native(fn, ms === 25_000 ? 5 : ms, ...args)
  try { await run() } finally { globalThis.setTimeout = native }
}

function options(extra = {}) {
  return { getAuth: async () => ({ key: 'fm_' + 'QueueRegression'.repeat(3) }), cooldownStore: new Map(), sleepImpl: async () => {}, ...extra }
}

test('queue wait does not consume upstream TTFB budget', async () => {
  await withFastTtfb(async () => {
    const cooldown = new Map()
    let calls = 0, releases = 0
    const relay = createRelay(options({ cooldownStore: cooldown,
      gateStore: () => async () => { await delay(20); return () => { releases++ } },
      fetchImpl: async (_url, init) => {
        calls++
        init.signal.throwIfAborted()
        return new Response(JSON.stringify({ choices: [{ message: { content: 'healthy' } }] }), { headers: { 'content-type': 'application/json' } })
      },
    }))
    const res = await relay(url, request)
    assert.equal(res.status, 200)
    assert.equal(calls, 1)
    assert.equal(releases, 1)
    assert.equal(cooldown.size, 0)
  })
})

test('genuine upstream TTFB timeout still aborts and releases every slot', async () => {
  await withFastTtfb(async () => {
    let calls = 0, releases = 0
    const relay = createRelay(options({
      gateStore: () => async () => () => { releases++ },
      fetchImpl: async (_url, init) => {
        calls++
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      },
    }))
    // Keep the process alive while the production timeout is unref'ed.
    const keepAlive = setInterval(() => {}, 1000)
    try {
      const res = await relay(url, request)
      assert.equal(res.status, 504)
      assert.ok(calls >= 1)
      assert.equal(releases, calls)
    } finally { clearInterval(keepAlive) }
  })
})

test('queue failure never arms an upstream TTFB timer', async () => {
  const native = globalThis.setTimeout
  let timers = 0, calls = 0
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 25_000) timers++; return native(fn, ms, ...args) }
  try {
    const relay = createRelay(options({
      gateStore: () => async () => { throw Object.assign(new Error('full'), { name: 'QueueTimeoutError' }) },
      fetchImpl: async () => { calls++; throw new Error('unexpected dispatch') },
    }))
    const res = await relay(url, request)
    assert.equal(res.status, 503)
    assert.equal(calls, 0)
    assert.equal(timers, 0)
  } finally { globalThis.setTimeout = native }
})
