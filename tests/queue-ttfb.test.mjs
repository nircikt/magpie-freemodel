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

test('pre-aborted signal exits the queue immediately (R18-1)', async () => {
  await withFastTtfb(async () => {
    const nativeSetTimeout = globalThis.setTimeout
    const longTimers = []
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms === 45_000) { longTimers.push({ fn, ms }); return { unref() {} } }
      return nativeSetTimeout(fn, ms, ...args)
    }
    try {
      const ac = new AbortController()
      ac.abort()
      const relay = createRelay(options({
        gateStore: () => async (signal) => {
          // This mirrors the real internal makeGate: an already-aborted signal must be
          // rejected at the door, not parked behind QUEUE_MAX_WAIT_MS's 45 s timer.
          if (signal?.aborted) throw Object.assign(new Error('aborted before queueing'), { name: 'AbortError' })
          await delay(5)
          return () => {}
        },
      }))
      const t0 = Date.now()
      const res = await relay(url, { ...request, signal: ac.signal })
      assert.equal(res.status, 499, '宿主已取消的请求必须立刻返回 499')
      assert.ok(Date.now() - t0 < 1000, `不得排 45 秒，实测 ${Date.now() - t0}ms`)
      assert.equal(longTimers.length, 0, '不得注册 45 秒排队定时器')
    } finally { globalThis.setTimeout = nativeSetTimeout }
  })
})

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

test('genuine upstream TTFB timeout still aborts a STREAM request and releases every slot', async () => {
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
      // Streaming is where a missing response header really is a hang: SSE must send headers
      // before it can stream. A stream request reports the error as a 200 SSE error frame.
      const res = await relay(url, { ...request, body: JSON.stringify({ model: 'claude-haiku-5.5', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })
      assert.equal(res.status, 200)
      assert.match(await res.text(), /upstreamBusy|没有返回响应头/)
      assert.ok(calls >= 1)
      assert.equal(releases, calls)
    } finally { clearInterval(keepAlive) }
  })
})

// R17-1: a NON-stream call produces the whole answer before sending headers (astra measured 40 s),
// so a 25 s header watchdog there aborted healthy answers, cooled the model down 90 s and re-sent
// the entire prompt to a fallback (double generation). The watchdog is stream-only now.
test('a slow non-stream answer is not mistaken for a TTFB timeout', async () => {
  const cooldown = new Map()
  let calls = 0
  const relay = createRelay(options({
    cooldownStore: cooldown,
    ttfbMs: 30,                                   // 30 ms header budget, stream-only
    gateStore: () => async () => () => {},
    fetchImpl: async () => {
      calls++
      await delay(120)                            // headers arrive AFTER the 30 ms budget
      return new Response(JSON.stringify({ choices: [{ message: { content: 'healthy slow answer' } }] }), { headers: { 'content-type': 'application/json' } })
    },
  }))
  const res = await relay(url, request)
  assert.equal(res.status, 200)
  assert.equal(calls, 1, 'a healthy slow non-stream answer must not trigger a fallback re-send')
  assert.equal(cooldown.size, 0, 'and must not cool the model down')
  assert.match(await res.text(), /healthy slow answer/)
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

// R17-2: a 200 whose body dies mid-transfer used to be swallowed into "" and fall through as a
// successful EMPTY answer (the A1 disaster). It must be reported as a reset, not a 200.
test('a 200 whose body breaks mid-transfer is reported, never returned as an empty answer', async () => {
  const relay = createRelay(options({
    gateStore: () => async () => () => {},
    fetchImpl: async () => new Response(
      new ReadableStream({
        pull(controller) { controller.error(new Error('terminated: socket hang up mid-body')) },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  }))
  const res = await relay(url, request)
  assert.notEqual(res.status, 200, 'a broken body must not surface as a successful 200')
  assert.equal(res.status, 503)
  const text = await res.text()
  assert.match(text, /upstreamReset|中断/)
})