// 纯函数与图像求解的离线单测（不碰网络）
import test from "node:test"
import assert from "node:assert/strict"
import { deflateSync } from "node:zlib"

import { decodePng } from "../src/png.mjs"
import { solvePuzzle, humanTrail } from "../src/captcha.mjs"
import { createHttp, formToken, pickApiKey, pickReferralLink } from "../src/http.mjs"
import { telegramLink, keyOf, parseCookieString, pickEmail } from "../src/auth.mjs"
import { FREE_MODELS, modelEntry, modelEntryFromApi, stripModelPrefix } from "../src/context.mjs"
import { buildUsage } from "../src/usage.mjs"
import { createCheckinHook } from "../src/checkin.mjs"
import { redirectMeansSuccess } from "../src/client.mjs"
import { statusInfo, usageInfo, maskKey } from "../src/tools.mjs"
import { createRelay, createCatalog } from "../src/relay.mjs"
import { createUsageReader } from "../src/usage.mjs"
import { registerMany } from "../src/tools.mjs"

// ---- 造一张带“缺口”的 PNG，验证解码 + 求解 ----
function crc32(buf) {
  let c = ~0
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function makePng(width, height, paint) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const off = y * (width * 3 + 1)
    raw[off] = 0
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y)
      raw[off + 1 + x * 3] = r
      raw[off + 2 + x * 3] = g
      raw[off + 3 + x * 3] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

test("PNG 解码尺寸与像素", () => {
  const png = makePng(4, 3, (x) => [x * 10, 20, 30])
  const out = decodePng(png)
  assert.equal(out.width, 4)
  assert.equal(out.height, 3)
  assert.deepEqual([...out.data.slice(0, 4)], [0, 20, 30, 255])
  assert.deepEqual([...out.data.slice(12, 16)], [30, 20, 30, 255])
})

test("拼图求解：暗缺口左边界 = 真实 x", () => {
  const GAP_X = 128
  const SIZE = 64
  const Y = 50
  const png = makePng(320, 170, (x, y) => {
    const inGap = x >= GAP_X && x < GAP_X + SIZE && y >= Y && y < Y + SIZE
    return inGap ? [30, 30, 35] : [190, 170, 150]
  })
  const b64 = `data:image/png;base64,${png.toString("base64")}`
  const { x } = solvePuzzle({ bgB64: b64, y: Y, size: SIZE })
  assert.ok(Math.abs(x - GAP_X) <= 2, `期望 ≈${GAP_X}，实得 ${x}`)
})

test("拟人轨迹：递增且末点精确", () => {
  const trail = humanTrail(120, 16)
  assert.equal(trail.length, 16)
  assert.equal(trail.at(-1)[1], 120)
  for (let i = 1; i < trail.length; i += 1) assert.ok(trail[i][0] > trail[i - 1][0])
})

test("HTML 抽取：_token / fm_ key / 邀请链接", () => {
  assert.equal(formToken('<input type="hidden" name="_token" value="abc123" autocomplete="off">'), "abc123")
  const keysJson = 'keys: [{"id":380975,"name":"Default API Key","key":"fm_testkey0123456789abcdef"}], planRpm: 30'
  assert.equal(pickApiKey(`<script>${keysJson}</script>`), "fm_testkey0123456789abcdef")
  assert.deepEqual(pickReferralLink('data-copy="https://freemodel.in/register?ref=FM-AC4820"'), {
    code: "FM-AC4820",
    url: "https://freemodel.in/register?ref=FM-AC4820",
  })
})

test("Telegram 深链：认转义斜杠", () => {
  const html = 'x-data="tgVerify({&quot;web&quot;:&quot;https:\\/\\/t.me\\/FreeModels_bbot?start=verify_fm_1090364_e31f520b&quot;})"'
  const link = telegramLink(html)
  assert.equal(link.url, "https://t.me/FreeModels_bbot?start=verify_fm_1090364_e31f520b")
  assert.equal(link.start, "verify_fm_1090364_e31f520b")
})

test("登录态归一：key 优先于 access 邮箱", () => {
  assert.equal(keyOf({ access: "a@b.c", key: "fm_abcdefghijklmnop", metadata: {} }), "fm_abcdefghijklmnop")
  assert.equal(keyOf({ access: "a@b.c", metadata: { apiKey: "fm_zzzzzzzzzzzzzzzz" } }), "fm_zzzzzzzzzzzzzzzz")
  assert.equal(keyOf({ access: "a@b.c", metadata: {} }), "")
})

test("模型条目映射与前缀剥离", () => {
  const entry = modelEntryFromApi({
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    context_window: 1000000,
    capabilities: ["reasoning", "tools", "streaming"],
    input_modalities: ["text", "image"],
  })
  assert.equal(entry.id, "gpt-6-luna")
  assert.equal(entry.tool_call, true)
  assert.equal(entry.attachment, true)
  assert.equal(entry.limit.context, 128000) // 免费档 maxPromptTokens 硬限，见 0.4.2
  assert.equal(stripModelPrefix("freemodel/gpt-6-luna"), "gpt-6-luna")
  assert.equal(stripModelPrefix("gpt-6-luna"), "gpt-6-luna")
})

test("浏览器授权：Cookie 行解析", () => {
  const jar = parseCookieString("PHPSESSID=abc123; fm_remember=def; fm_td=ghi; ")
  assert.deepEqual(jar, { PHPSESSID: "abc123", fm_remember: "def", fm_td: "ghi" })
  assert.deepEqual(parseCookieString(""), {})
  assert.deepEqual(parseCookieString("garbage-no-equals"), {})
})

test("浏览器授权：邮箱从 dashboard 两种渲染里抠", () => {
  const settings = '<input id="s-email" class="input" type="email" name="email" value="user@example.com" required>'
  assert.equal(pickEmail(settings), "user@example.com")
  const header = '<span class="em truncate" style="display:block">who@example.com</span>'
  assert.equal(pickEmail(header), "who@example.com")
  assert.equal(pickEmail("<div>no mail here</div>"), "")
})

// 回归：宿主里没有 window/document，usage 钩子曾在 Node 里抛 "window is not defined"
test("usage 钩子在无浏览器环境下不抛错", () => {
  assert.equal(typeof globalThis.window, "undefined")
  const auth = {
    access: "user@example.com",
    key: "fm_testkey0123456789abcdef",
    metadata: { email: "user@example.com", apiKey: "fm_testkey0123456789abcdef", tgVerified: true, tokensAllowance: 1000000, tokensUsed: 250 },
  }
  const usage = buildUsage({ auth })
  assert.ok(Array.isArray(usage.windows))
  assert.equal(usage.windows[0].limit, 1000000)
  assert.equal(usage.windows[0].amount, 250)
  const unverified = buildUsage({ auth: { ...auth, metadata: { email: "a@b.c" } } })
  assert.equal(unverified.windows[0].name, "免费额度（未解锁）")
})

// 回归：上游 200 + {"error":{code:"empty_answer"}}（推理型模型 max_tokens 太小）→ 抬 max_tokens 重试
test("relay 遇 empty_answer 自动抬高 max_tokens 重试并成功", async () => {
  const empty = JSON.stringify({ error: { message: "The model returned no answer this time. Please retry.", type: "overloaded_error", code: "empty_answer" } })
  const ok = JSON.stringify({ id: "x", choices: [{ message: { content: "汉字" } }], usage: { completion_tokens: 5 } })
  const seen = []
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    fetchImpl: async (_url, init) => {
      const sent = JSON.parse(init.body)
      seen.push(sent.max_tokens)
      return new Response(seen.length === 1 ? empty : ok, { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  // 回归：正常 200 响应原样透传
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 12 }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(seen, [12, 256], "第二次应把 max_tokens 抬到 256")
  assert.equal((await res.json()).choices[0].message.content, "汉字")
})

// 回归：一直 empty_answer → 429 且提示 max_tokens/推理
test("relay 连续 empty_answer 返回 429 与可读原因", async () => {
  const empty = JSON.stringify({ error: { message: "no answer", code: "empty_answer" } })
  let calls = 0
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1
      return new Response(empty, { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  // 回归：正常 200 响应原样透传
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.3-flash", messages: [], max_tokens: 8 }),
  })
  assert.equal(calls, 2)
  assert.equal(res.status, 429)
  const body = await res.json()
  assert.equal(body.error.code, "empty_answer")
  assert.match(body.error.message, /推理型模型把 max_tokens 全用在思考上/)
})

// 回归：POST 遇到上游 5xx / 连接失败绝不重试（双倍计费，dsh-plugin-dev §4）
test("relay 对 5xx 不重试同一模型、对建连 RST 安全重试", async () => {
  let calls = 0
  const tried = []
  const relay500 = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async (url, init) => {
      calls += 1
      tried.push(JSON.parse(init.body).model)
      return new Response("upstream boom", { status: 502, headers: { "content-type": "text/plain" } })
    },
  })
  const res = await relay500("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "grok-4.7", messages: [] }),
  })
  // 5xx 不重试**同一模型**；可以降级到别的健康模型（否则宿主会重试 6 次拖 ~60s）
  assert.equal(new Set(tried).size, tried.length, `同一模型不得重试：${tried.join(",")}`)
  assert.ok(calls <= 3, `最多 1 次原模型 + 2 跳降级，实测 ${calls}`)
  assert.equal(res.status, 503, "全链失败后统一翻成 upstream_unstable")

  let connCalls = 0
  const relayErr = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    fetchImpl: async () => {
      connCalls += 1
      throw new Error("ECONNRESET")
    },
  })
  const res2 = await relayErr("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [] }),
  })
  assert.equal(connCalls, 3, "建连被 RST 时安全重试：共 3 次（零输出、未计费）")
  assert.equal(res2.status, 503)
  const body2 = await res2.json()
  assert.equal(body2.error.code, "upstream_reset")
  assert.equal(body2.error.retry_after, 5)
})

// 回归：上游零输出断流（502 stream interrupted）重试一次即恢复
test("relay 对上游『stream interrupted』零输出 502 重试一次", async () => {
  let calls = 0
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { message: "The model stream was interrupted. Please retry.", type: "api_error" } }),
          { status: 502, headers: { "content-type": "application/json; charset=utf-8" } },
        )
      }
      return new Response('data: {"id":"x","object":"chat.completion.chunk"}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.3-flash", messages: [], stream: true, max_tokens: 64 }),
  })
  assert.equal(calls, 2, "断流后重试一次")
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /event-stream/)
  const text = await res.text()
  assert.match(text, /\[DONE\]/)
})

// 回归：不可重试的 5xx 不重试同一模型（可降级），并翻译成 upstream_unstable
test("relay 对普通 5xx 不重试同一模型并给出可读原因", async () => {
  let calls = 0
  const tried = []
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async (url, init) => {
      calls += 1
      tried.push(JSON.parse(init.body).model)
      return new Response(JSON.stringify({ error: { message: "internal error at edge", type: "api_error" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "claude-haiku-5.5", messages: [] }),
  })
  assert.equal(new Set(tried).size, tried.length, `同一模型不得重试：${tried.join(",")}`)
  assert.ok(calls <= 3, `最多 1 + 2 跳降级，实测 ${calls}`)
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.equal(body.error.code, "upstream_unstable")
  assert.match(body.error.message, /上游 500/)
})
test("catalog 并发只拉一次 /v1/models，失败后 30s 内不重拉", async () => {
  let hits = 0
  let fail = false
  let clock = 1_000_000
  const catalog = createCatalog({
    now: () => clock,
    fetchImpl: async () => {
      hits += 1
      await new Promise((r) => setTimeout(r, 5))
      if (fail) throw new Error("boom")
      return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna", name: "Luna", context_window: 1000 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const [a, b, c] = await Promise.all([catalog.read("k"), catalog.read("k"), catalog.read("k")])
  assert.equal(hits, 1, "并发三次只拉一次")
  assert.deepEqual(a, b)
  assert.equal(Object.keys(c).length, 1)

  // 失败：短 TTL 内不再重拉
  fail = true
  clock += 10 * 60_000 + 1  // 过掉正常 TTL
  await catalog.read("k")
  const afterFail = hits
  clock += 10_000            // 10s 后（< 30s 失败 TTL）
  await catalog.read("k")
  assert.equal(hits, afterFail, "失败后 30s 内不重拉")
  clock += 25_000            // 累计 35s > 30s
  await catalog.read("k")
  assert.equal(hits, afterFail + 1, "失败 TTL 过期后重试")
})

// 回归：usage 失败只缓存 5s
test("usage 读取失败后 5s 就会重试", async () => {
  let hits = 0
  let clock = 1_000_000
  const reader = createUsageReader({
    now: () => clock,
    fetchImpl: async () => {
      hits += 1
      throw new Error("offline")
    },
  })
  const auth = { access: "u@example.com", key: "fm_testkey0123456789abcdef", metadata: { email: "u@example.com" } }
  await reader.read(auth)
  const first = hits
  clock += 3_000
  await reader.read(auth)
  assert.equal(hits, first, "3s 内用缓存")
  clock += 3_000
  await reader.read(auth)
  assert.equal(hits, first + 1, "5s 后重试")
})

// 回归：批量注册单次上限 3 + 续跑偏移
test("registerMany 单次最多 3 个并给 nextOffset", async () => {
  const accounts = [1, 2, 3, 4, 5].map((i) => ({ email: `u${i}@example.com`, password: "x" }))
  const out = await registerMany({
    accounts,
    perCall: 3,
    fetchImpl: async () => {
      throw new Error("no network in test")
    },
  })
  assert.equal(out.processed, 3, "单次只处理 3 个（宿主工具 55s）")
  assert.equal(out.results.length, 3)
  assert.equal(out.remaining, 2)
  assert.equal(out.nextOffset, 3)
  assert.match(out.hint, /还剩 2 个未注册/)
})
test("relay 正常 200 透传内容", async () => {
  const ok = JSON.stringify({ id: "x", choices: [{ message: { content: "HI" } }] })
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    fetchImpl: async () => new Response(ok, { status: 200, headers: { "content-type": "application/json" } }),
  })
  // 回归：正常 200 响应原样透传
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [] }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), JSON.parse(ok))
})
// 回归：建连 ECONNRESET 一次后即可成功（22:15 那轮 6 连挂的真实形态）
test("relay 建连 ECONNRESET 重试后恢复", async () => {
  let calls = 0
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) throw new Error("ECONNRESET: The socket connection was closed unexpectedly")
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.2-astra", messages: [] }),
  })
  assert.equal(calls, 2)
  assert.equal(res.status, 200)
})

// 回归：并发闸门 —— 6 个并发请求，同时在飞的上游请求不超过 3
test("relay 并发闸门限制上游同时在飞 ≤3", async () => {
  let peak = 0
  let live = 0
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    fetchImpl: async () => {
      live += 1
      peak = Math.max(peak, live)
      await new Promise((r) => setTimeout(r, 15))
      live -= 1
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const calls = Array.from({ length: 6 }, () =>
    relay("https://freemodel.in/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6.2-astra", messages: [] }),
    }).then((r) => r.status),
  )
  const statuses = await Promise.all(calls)
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200])
  assert.ok(peak <= 3, `同时在飞 ${peak} 个，应 ≤3`)
})

// 回归：上游容量满载（overloaded）绝不重试，且熔断期内后续请求瞬时失败
test("relay 对 overloaded 自动降级到健康模型（不回错误，避免 host 重试）", async () => {
  const seen = []
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model
      seen.push(m)
      if (m === "grok-4.7") {
        return new Response(
          JSON.stringify({ error: { message: "The model engine is temporarily at peak capacity. Please retry shortly.", type: "overloaded_error", code: "overloaded" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        )
      }
      // 替代模型正常返回
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "grok-4.7", messages: [] }),
  })
  assert.equal(res.status, 200, "降级后必须成功，否则 host 会重试 6 次")
  assert.deepEqual(seen, ["grok-4.7", "claude-haiku-5.5"], "先试原模型，过载后降级到健康模型")
})

// 回归：总时长预算 —— 反复断流但每次都慢，也不能无限重试撞穿宿主硬限
test("relay 重试链受总时长预算约束", async () => {
  let calls = 0
  const realNow = Date.now
  let fake = realNow()
  Date.now = () => fake
  try {
    const relay = createRelay({
      getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
      sleepImpl: async () => { fake += 20_000 }, // 每次重试假装过去 20 秒
      fetchImpl: async () => {
        calls += 1
        return new Response(JSON.stringify({ error: { message: "The model stream was interrupted. Please retry.", type: "api_error" } }), {
          status: 502,
          headers: { "content-type": "application/json" },
        })
      },
    })
    const res = await relay("https://freemodel.in/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
    })
    assert.equal(res.status, 504, "累计超预算应回 504 停止")
    const b = await res.json()
    assert.equal(b.error.code, "upstream_stalled")
    assert.ok(calls <= 3, `重试次数 ${calls} 受预算约束`)
  } finally {
    Date.now = realNow
  }
})

// 回归：上游挂起不回响应头 —— TTFB 超时熔断模型，且只打一次
test("relay 对 TTFB 超时熔断模型并快速失败", async () => {
  let calls = 0
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: (url, init) => {
      calls += 1
      // 遵守传入 signal：被 abort 时拒绝，模拟上游永不回响应头
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener?.("abort", () => {
          const e = new Error("aborted")
          e.name = init.signal.reason?.name ?? "AbortError"
          reject(e)
        })
      })
    },
  })
  // 用极短的信号模拟 TTFB 超时（relay 内部合并了它），25s 定时器不会先触发
  const ac = new AbortController()
  setTimeout(() => ac.abort(Object.assign(new Error("ttfb"), { name: "TTFBTimeout" })), 30)
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "grok-4.7", messages: [] }),
    signal: ac.signal,
  })
  // 客户端 abort 优先判成 499；关键是不重试、只打一次
  assert.ok(calls === 1, `TTFB 场景只打上游 1 次，实际 ${calls}`)
  assert.ok([499, 504].includes(res.status))
})

// 回归：上游回了响应头但错误体卡住 —— 8s 内熔断，不重试
test("relay 错误体读取超时：降级链走完后才回错误", async () => {
  const seen = []
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    gateStore: () => async () => () => {},
    fetchImpl: async (url, init) => {
      seen.push(JSON.parse(init.body).model)
      return new Response(
        new ReadableStream({
          start(c) { /* 永不吐数据、永不关闭：模拟错误体挂起 */ },
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      )
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "grok-4.7", messages: [] }),
  })
  // 0.4.2：超时也走降级（最多 2 跳），全挂才回错误
  assert.deepEqual(seen, ["grok-4.7", "claude-haiku-5.5", "glm-5.3-flash"], "超时沿降级链前进，不在同一模型上重试")
  assert.equal(res.status, 503)
  const b = await res.json()
  assert.equal(b.error.code, "upstream_busy")
  assert.match(b.error.message, /熔断/)
})

// 回归：流式过载自动降级，成功流首帧标注实际使用的模型（透明，不伪造）
test("relay 流式过载自动降级并在首帧标注", async () => {
  const seen = []
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model
      seen.push(m)
      if (m === "grok-4.7") {
        return new Response(
          JSON.stringify({ error: { message: "The model engine is temporarily at peak capacity. Please retry shortly.", type: "overloaded_error", code: "overloaded" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        )
      }
      const sse = "data: " + JSON.stringify({ choices: [{ delta: { content: "TCP 是传输控制协议" }, index: 0 }] }) + "\n\ndata: [DONE]\n\n"
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "grok-4.7", stream: true, messages: [] }),
  })
  assert.equal(res.status, 200, "降级后必须 200，否则 host 重试 6 次")
  const txt = await res.text()
  assert.deepEqual(seen, ["grok-4.7", "claude-haiku-5.5"])
  assert.match(txt, /已自动改用 claude-haiku-5\.5/, "首帧必须标注降级")
  assert.match(txt, /TCP 是传输控制协议/, "真答案必须保留")
  assert.match(txt, /\[DONE\]/)
})

// ===== 2026-12-11 全面自检发现的 bug 回归 =====

// BUG A（高危）：闸门放闭包内时，生产形态（loader 每请求新建 relay）峰值并发 6，突破免费档 3 硬限。
// 这条测试**故意复现生产形态**：每次请求都 createRelay 一个新实例，闸门必须仍跨实例生效。
test("并发闸门跨 relay 实例生效（生产形态：每请求新建）", async () => {
  let live = 0, peak = 0
  const fetchImpl = async () => {
    live += 1; peak = Math.max(peak, live)
    await new Promise((r) => setTimeout(r, 60))
    live -= 1
    return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const getAuth = async () => ({ key: "fm_gate_probe_unique", metadata: {} })
  const one = () => createRelay({ getAuth, fetchImpl, sleepImpl: async () => {} })("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "claude-haiku-5.5", stream: true, messages: [] }),
  }).then((r) => r.text())
  await Promise.all(Array.from({ length: 6 }, one))
  assert.ok(peak <= 3, `上游峰值并发必须 <=3（免费档硬限），实测 ${peak}`)
})

// BUG B：静态兜底给纯文本模型写 image:true，catalog 失败时会往 glm 发图
test("静态兜底模型能力按实测区分：glm 纯文本，其余带视觉", () => {
  const glm = modelEntry({ id: "glm-5.3-flash", name: "GLM", vision: false })
  assert.equal(glm.capabilities.input.image, false, "glm 实测 input_modalities 只有 text")
  assert.equal(glm.attachment, false)
  assert.deepEqual(glm.modalities.input, ["text"])
  const claude = modelEntry({ id: "claude-haiku-5.5", name: "C", vision: true })
  assert.equal(claude.capabilities.input.image, true)
  assert.equal(claude.capabilities.input.audio, false, "五类布尔必须写全")
  assert.equal(claude.capabilities.output.pdf, false)
})

// BUG C：声明 1M context 会让 agent 不压缩到免费档 128K 硬限以内 → 上游拒长输入
test("context 上限受免费档 128K 硬限约束，0/缺失不凭印象填", () => {
  assert.equal(modelEntryFromApi({ id: "x", context_window: 1000000 }).limit.context, 128000)
  assert.equal(modelEntryFromApi({ id: "x", context_window: 0 }).limit.context, 128000, "上游报 0=未知，用硬限兜底")
  assert.equal(modelEntryFromApi({ id: "x" }).limit.context, 128000)
  assert.equal(modelEntryFromApi({ id: "x", context_window: 50000 }).limit.context, 50000, "小于硬限时原样上报")
})

// BUG D：非流式降级也必须告知用户换了模型
test("非流式降级把说明并入正文", async () => {
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    gateStore: () => async () => () => {},
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model
      if (m === "grok-4.7") {
        return new Response(JSON.stringify({ error: { message: "at peak capacity", type: "overloaded_error", code: "overloaded" } }),
          { status: 503, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "真答案" } }] }),
        { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "grok-4.7", messages: [] }),
  })
  assert.equal(res.status, 200)
  const b = await res.json()
  assert.match(b.choices[0].message.content, /已自动改用 claude-haiku-5\.5/)
  assert.match(b.choices[0].message.content, /真答案/, "真答案必须保留")
})

// BUG E：TTFB 超时也要降级，不能回错误让 host 重试 6 次
test("TTFB 超时自动降级而非回错误", async () => {
  const seen = []
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    gateStore: () => async () => () => {},
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model
      seen.push(m)
      if (m === "grok-4.7") {
        const e = new Error("等待上游响应头超过 25s")
        e.name = "TTFBTimeout"
        throw e
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "grok-4.7", messages: [] }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(seen, ["grok-4.7", "claude-haiku-5.5"])
})

// BUG F：降级流中途异常绝不静默 close（A1：错误吞成正常结束）
test("降级流中途异常给出可读错误帧而非静默结束", async () => {
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    gateStore: () => async () => () => {},
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model
      if (m === "grok-4.7") {
        return new Response(JSON.stringify({ error: { message: "at peak capacity", code: "overloaded" } }),
          { status: 503, headers: { "content-type": "application/json" } })
      }
      // 吐一帧后抛错，模拟中途 RST。
      // 必须用 pull：start 里 enqueue 后同步 error() 会按规范丢弃队列，测不到「已收到内容」
      let n = 0
      const stream = new ReadableStream({
        pull(c) {
          n += 1
          if (n === 1) {
            c.enqueue(new TextEncoder().encode("data: {\"choices\":[{\"delta\":{\"content\":\"半句\"}}]}\n\n"))
            return
          }
          c.error(new Error("ECONNRESET mid-stream"))
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "grok-4.7", stream: true, messages: [] }),
  })
  const txt = await res.text()
  assert.match(txt, /已自动改用/, "降级说明在")
  assert.match(txt, /半句/, "已收到内容保留")
  assert.match(txt, /"error"/, "必须有可读错误帧，不能静默结束")
})


// BUG G：瞬时读取登录态失败不得标 expired（会打死有效账号）
test("checkin 读取登录态异常标 kept 而非 expired", async () => {
  const hook = createCheckinHook({ fetchImpl: async () => new Response("{}") })
  const r = await hook(async () => { throw new Error("IPC 抖动") })
  assert.equal(r.signIn, "kept", "瞬时故障必须 kept，只有终局码才 expired")
  assert.equal(r.outcome, "failed")
})

// BUG H：Retry-After 必须是响应头，不能只在 body
test("错误响应带 Retry-After 响应头", async () => {
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_testkey0123456789abcdef", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    gateStore: () => async () => () => {},
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { message: "rate limit exceeded", code: "rate_limit" } }),
      { status: 429, headers: { "content-type": "application/json" } },
    ),
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "claude-haiku-5.5", messages: [] }),
  })
  assert.equal(res.status, 429)
  assert.ok(res.headers.get("retry-after"), "429 必须带 Retry-After 头")
  assert.ok(Number(res.headers.get("retry-after")) > 0)
})


// BUG I（0.4.2 引入的兜底取值错）：不读 body 的响应占住名额 600 秒 → 3 个就卡死 provider。
// 守卫必须按读取活动续期：长流不误收，没人读则按空闲回收。
test("闸门名额收支平衡：混合错误路径后不泄漏也不超发", async () => {
  const KEY = "fm_slot_regression_unique"
  const getAuth = async () => ({ key: KEY, metadata: {} })
  let live = 0, peak = 0
  const sse = () => new Response("data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } })
  const track = async (ms, make) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, ms)); live--; return make() }
  const mk = (f) => createRelay({ getAuth, fetchImpl: f, sleepImpl: async () => {}, cooldownStore: new Map() })
  const call = (r, model) => r("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model, stream: true, messages: [] }) })
  const modes = [
    async () => track(10, () => new Response(JSON.stringify({ error: { message: "at peak capacity", code: "overloaded" } }), { status: 503, headers: { "content-type": "application/json" } })),
    async () => track(10, () => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } })),
    async () => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 10)); live--; throw new Error("ECONNRESET") },
    async () => track(10, sse),
  ]
  for (let round = 0; round < 3; round++) {
    await Promise.all(modes.map(async (m, i) => {
      const res = await call(mk(m), i === 0 ? "grok-4.7" : "claude-haiku-5.5")
      await res.text()
    }))
  }
  assert.ok(peak <= 3, `错误路径期间峰值必须 <=3，实测 ${peak}`)
  // 全健康 6 请求：若名额泄漏，峰值会 <3 且耗时暴涨
  peak = 0; live = 0
  const t0 = Date.now()
  const rs = await Promise.all(Array.from({ length: 6 }, async () => (await call(mk(async () => track(40, sse)), "claude-haiku-5.5")).text()))
  const el = Date.now() - t0
  assert.equal(peak, 3, `健康阶段峰值必须恰好 3（<3 即名额泄漏），实测 ${peak}`)
  assert.ok(el < 400, `6 请求 / 3 槽 / 40ms 应 ≈80ms，实测 ${el}ms`)
  assert.ok(rs.every((t) => t.includes("[DONE]")))
})

// BUG J：会话客户端只保护到响应头，body 挂起会无限期卡住登录/签到
test("会话请求超时覆盖 body 读取，不被挂起的 body 卡死", async () => {
  const http = createHttp({
    timeoutMs: 120,
    // 假 fetch 必须像真实 fetch 那样把 signal 接到 body 上，否则测不出超时
    fetchImpl: async (url, init) => {
      const stream = new ReadableStream({
        start(c) {
          // 头已回，body 永不吐；signal 触发时按真实 fetch 语义 error 掉 body
          init.signal.addEventListener("abort", () => {
            try {
              c.error(new Error("aborted"))
            } catch {
              // 已关闭
            }
          }, { once: true })
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  const t0 = Date.now()
  const r = await http.request("GET", "/dashboard/api-keys")
  const el = Date.now() - t0
  assert.equal(r.status, 200)
  assert.equal(r.text, "", "body 被超时打断，返回空体而不是永久挂起")
  assert.ok(el < 2000, `必须在超时内返回，实测 ${el}ms`)
})


// BUG K：Laravel 校验失败也是 302（跳回表单），「302 即成功」会把失败登录报成 ok
test("302 判定：跳 dashboard 算成功，跳回表单一律失败", () => {
  assert.equal(redirectMeansSuccess(302, "https://freemodel.in/dashboard", "/login"), true)
  assert.equal(redirectMeansSuccess(302, "https://freemodel.in/login", "/login"), false, "失败登录跳回表单，不能算成功")
  assert.equal(redirectMeansSuccess(302, "https://freemodel.in/register", "/register"), false, "失败注册同理")
  assert.equal(redirectMeansSuccess(302, "", "/login"), false, "没有 location 不能瞎猜成功")
  assert.equal(redirectMeansSuccess(200, "", "/login"), false, "200 停在表单页说明没登录成功")
  assert.equal(redirectMeansSuccess(302, "https://freemodel.in/dashboard/api-keys", "/register"), true)
})


// BUG L：IHDR 尺寸是服务端给的，直接分配内存会被一张损坏图打爆宿主
test("PNG 拒绝超大尺寸（防 OOM）与截断像素数据", () => {
  // 造一个 IHDR 声明 65535×65535 的 PNG 头（不需要真实像素）
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(65535, 0); ihdr.writeUInt32BE(65535, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[12] = 0
  const len = Buffer.alloc(4); len.writeUInt32BE(13, 0)
  const chunk = Buffer.concat([len, Buffer.from("IHDR"), ihdr, Buffer.alloc(4)])
  const huge = Buffer.concat([sig, chunk])
  assert.throws(() => decodePng(huge), /超出解码上限/, "必须拒绝，不能尝试分配 17GB")

  // 截断：真实 2×2 RGBA 图，但 IDAT 只放一半像素数据
  const w = 2, h = 2
  const ih2 = Buffer.alloc(13)
  ih2.writeUInt32BE(w, 0); ih2.writeUInt32BE(h, 4); ih2[8] = 8; ih2[9] = 6
  const l2 = Buffer.alloc(4); l2.writeUInt32BE(13, 0)
  const raw = Buffer.alloc(h * (1 + w * 4)) // 完整长度
  const short = deflateSync(raw.subarray(0, raw.length - 5)) // 少 5 字节
  const l3 = Buffer.alloc(4); l3.writeUInt32BE(short.length, 0)
  const trunc = Buffer.concat([sig, Buffer.concat([l2, Buffer.from("IHDR"), ih2, Buffer.alloc(4)]),
    Buffer.concat([l3, Buffer.from("IDAT"), short, Buffer.alloc(4)])])
  assert.throws(() => decodePng(trunc), /像素数据不完整/, "截断必须报错，不能静默产出黑图")
})

// BUG O：size >= 图宽时静默返回 x=0，白白消耗验证码尝试次数
test("拼图参数不合理时明确报错而非静默 x=0", () => {
  // 造一张 8×8 的灰度 PNG，size 给 64（远大于图宽）
  const w = 8, h = 8
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ih = Buffer.alloc(13)
  ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 0
  const l = Buffer.alloc(4); l.writeUInt32BE(13, 0)
  const raw = Buffer.alloc(h * (1 + w))
  const z = deflateSync(raw)
  const l2 = Buffer.alloc(4); l2.writeUInt32BE(z.length, 0)
  const png = Buffer.concat([sig, Buffer.concat([l, Buffer.from("IHDR"), ih, Buffer.alloc(4)]),
    Buffer.concat([l2, Buffer.from("IDAT"), z, Buffer.alloc(4)])])
  assert.throws(() => solvePuzzle({ bgB64: png.toString("base64"), y: 0, size: 64 }), /没有可滑动区间/)
})


// BUG Q：status 在额度读取失败时断言「未验证」，把瞬时故障说成账号没解锁
test("status 读取失败不说「未验证」，如实标读取失败", async () => {
  const store = { freemodel: { key: "fm_live_abcdefghijklmnopqrstuvwxyz0123456789", metadata: { email: "a@b.com", tgVerified: true, savedAt: "2026-12-11" } } }
  const r = await statusInfo({ store, fetchImpl: async () => { throw new Error("网络抖动") } })
  assert.equal(r.signedIn, true)
  assert.match(r.telegram.note, /读取失败/, "不能断言未验证")
  assert.equal(r.telegram.quotaReadFailed, true)
  assert.ok(!/未验证：1M/.test(r.telegram.note), "不得谎报额度锁定")
})

// BUG R：usage 双双失败仍返回 ok:true + 全 0，等于谎报「你这周没用过量」
test("usage 读取失败返回 ok:false，不伪造全 0 统计", async () => {
  const store = { freemodel: { key: "fm_live_abcdefghijklmnopqrstuvwxyz0123456789", metadata: { email: "a@b.com", cookies: { PHPSESSID: "s" }, savedAt: "2026-12-11" } } }
  const r = await usageInfo({ store, fetchImpl: async () => { throw new Error("站点 500") } })
  assert.equal(r.ok, false, "读取失败必须 ok:false")
  assert.match(r.error, /读取用量失败/)
  assert.equal(r.totals, undefined, "不能给出全 0 的假统计")
})

// BUG P：短 key 时 head+tail 重叠会几乎泄露全文
test("打码对短 key 也不泄露全文", () => {
  const short = "fm_live_abcd"        // 12 字符
  const masked = maskKey(short)
  assert.ok(!masked.includes("abcd"), `短 key 尾部不得露面：${masked}`)
  assert.ok(masked.length < short.length + 6)
  const long = "fm_live_" + "a".repeat(32)
  const m2 = maskKey(long)
  assert.ok(m2.includes("…"), "长 key 正常打码")
  assert.ok(!m2.includes("a".repeat(20)), "长 key 中段不得泄露")
})



// BUG S：宿主 abort 被 init.signal ?? signal 挤掉，工具能跑过宿主 55s 硬限
test("宿主 abort 与 createHttp 自身 signal 合并，任一触发都中断", async () => {
  const mod = await import("../index.mjs")
  const host = new AbortController()
  let sawAbort = false
  const baseFetch = async (url, init) => {
    init.signal?.addEventListener?.("abort", () => { sawAbort = true }, { once: true })
    await new Promise((r) => setTimeout(r, 200))
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await mod.default({}, { fetch: baseFetch })
  // 取出工厂内部的 fetchFor：通过 tool.execute 走真实路径
  const p = plugin.tool.status.execute({}, { abort: host.signal })
  setTimeout(() => host.abort(), 30)
  await p.catch(() => {})
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(sawAbort, true, "宿主 abort 必须传到底层 fetch，不能被丢弃")
})

// BUG V'：失败短 TTL 在没有缓存模型时失效，每请求重拉 /v1/models
test("目录拉取失败后短 TTL 内不再重拉（无缓存模型时节流同样生效）", async () => {
  let calls = 0
  const cat = createCatalog({ fetchImpl: async () => { calls++; throw new Error("上游挂了") }, failTtlMs: 30_000 })
  for (let i = 0; i < 5; i++) await cat.read("fm_failttl_regression")
  assert.equal(calls, 1, `短 TTL 内只应拉 1 次，实测 ${calls} 次`)
})

// 加固 T：release 一次性，重复调用不得让闸门超发
test("闸门 release 幂等：重复释放不会让并发超发", async () => {
  const KEY = "fm_gate_idempotent_unique"
  const getAuth = async () => ({ key: KEY, metadata: {} })
  let live = 0, peak = 0
  const sse = () => new Response("data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } })
  const f = async () => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 30)); live--; return sse() }
  const mk = () => createRelay({ getAuth, fetchImpl: f, sleepImpl: async () => {}, cooldownStore: new Map() })
  const rs = await Promise.all(Array.from({ length: 6 }, async () =>
    (await mk()("https://freemodel.in/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "claude-haiku-5.5", stream: true, messages: [] }) })).text()))
  assert.equal(rs.length, 6)
  assert.ok(peak <= 3, `峰值必须 <=3，实测 ${peak}`)
})

// BUG U：upgrade_required 提示硬编码了已下线的 gpt-6-luna，与 AGENTS.md 矛盾
test("不在免费档的提示只列当前真实免费模型（不含已下线的 luna）", async () => {
  const getAuth = async () => ({ key: "fm_upgrade_hint_unique", metadata: {} })
  const relay = createRelay({
    getAuth, cooldownStore: new Map(), sleepImpl: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: "upgrade_required", message: "paid only" } }),
      { status: 403, headers: { "content-type": "application/json" } }),
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-7-ultra", stream: false, messages: [] }) })
  const body = await res.text()
  assert.ok(!/luna/i.test(body), "已下线的 gpt-6-luna 不得出现在建议里")
  for (const m of FREE_MODELS) assert.ok(body.includes(m.id), `应列出真实免费模型 ${m.id}`)
})

// BUG W：200+error / 5xx / 重试耗尽 三条路径原先直接回错误 → 宿主重试 6 次拖 ~60s
test("200 带未知错误体时先自动降级而不是回错误", async () => {
  const seen = []
  const getAuth = async () => ({ key: "fm_200err_fallback_unique", metadata: {} })
  const relay = createRelay({
    getAuth, cooldownStore: new Map(), sleepImpl: async () => {},
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model
      seen.push(m)
      if (m === "grok-4.7") {
        return new Response(JSON.stringify({ error: { code: "weird_business_error", message: "未知业务错误" } }),
          { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "grok-4.7", stream: true, messages: [] }) })
  const txt = await res.text()
  assert.equal(res.status, 200)
  assert.ok(txt.includes("[DONE]"), "降级后必须真成功，否则宿主会重试 6 次")
  assert.ok(txt.includes("已自动改用"), "降级必须首帧告知")
  assert.deepEqual(seen, ["grok-4.7", "claude-haiku-5.5"])
})

test("上游 5xx 重试耗尽后先降级而不是回 503", async () => {
  const seen = []
  const getAuth = async () => ({ key: "fm_5xx_fallback_unique", metadata: {} })
  const relay = createRelay({
    getAuth, cooldownStore: new Map(), sleepImpl: async () => {},
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model
      seen.push(m)
      if (m === "grok-4.7") {
        return new Response(JSON.stringify({ error: { message: "The model stream was interrupted. Please retry." } }),
          { status: 502, headers: { "content-type": "application/json" } })
      }
      return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "grok-4.7", stream: true, messages: [] }) })
  const txt = await res.text()
  assert.ok(txt.includes("[DONE]"), "耗尽重试后应降级成功")
  assert.equal(seen.filter((m) => m === "grok-4.7").length, 3, "先按原策略重试 3 次")
  assert.equal(seen.at(-1), "claude-haiku-5.5", "再降级")
})

// BUG Y/Z：accountId / access 会进 magpie 账号列表与 GUI，绝不能含密钥原文
test("账号标识不含密钥原文：拿不到邮箱时用不可逆指纹", async () => {
  const { keyLabel, loginWithKey } = await import("../src/auth.mjs")
  const KEY = "fm_live_0123456789abcdef0123456789abcdef0123456789ab"
  const label = keyLabel(KEY)
  assert.ok(label.startsWith("fm-key-"), "指纹标识应有 fm-key- 前缀")
  assert.ok(!KEY.includes(label.replace("fm-key-", "")), "指纹不得是 key 的原文子串")
  assert.equal(keyLabel(KEY), label, "同一 key 必须得到同一标识（稳定）")
  assert.notEqual(keyLabel(KEY + "x"), label, "不同 key 必须不同标识")

  // key 登录：accountId 不得含 key 的任何长片段
  const auth = await loginWithKey({
    key: KEY,
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "glm-5.3-flash" }] }),
      { status: 200, headers: { "content-type": "application/json" } }),
  })
  assert.equal(auth.accountId, label)
  assert.ok(!auth.accountId.includes(KEY.slice(0, 12)), "accountId 不得含 key 前 12 字符")
  assert.ok(!auth.accountId.includes(KEY.slice(-8)), "accountId 不得含 key 尾 8 字符")
  // 顶层 key 完整保留；R19-3 起不再把明文密钥复制进 metadata。
  assert.equal(auth.key, KEY)
  assert.equal(auth.metadata.apiKey, undefined)
})

test("浏览器登录取不到邮箱时也不把完整 key 当账号标识", async () => {
  const { loginWithCookies, keyLabel } = await import("../src/auth.mjs")
  const KEY = "fm_live_cookielogin_noemail_0123456789abcdef"
  const auth = await loginWithCookies({
    cookies: { PHPSESSID: "testsessionvalue" },
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.includes("/dashboard/api-keys")) {
        // 页面里没有邮箱，只有 key —— 这正是旧代码泄露完整 key 的情形
        return new Response(`<html><body><script>window.keys={"key":"${KEY}"};</script></body></html>`, { status: 200, headers: { "content-type": "text/html" } })
      }
      if (u.includes("/api/telegram/status")) {
        return new Response(JSON.stringify({ verified: true, tokens_allowance: 1000000 }),
          { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })
    },
  })
  assert.equal(auth.accountId, keyLabel(KEY))
  assert.ok(!auth.accountId.includes(KEY), "accountId 绝不能是完整 key")
  assert.ok(!auth.access.includes(KEY), "access 绝不能是完整 key")
  assert.equal(auth.key, KEY, "认证用的 key 仍要完整")
})

// BUG AA：validate 接受 fm_td 但 loginWithCookies 拒绝，用户先通过再失败
test("浏览器登录的校验与回调要求一致：fm_td 不算会话凭证", async () => {
  const { freeModelAuth, loginWithCookies } = await import("../src/auth.mjs")
  const m = freeModelAuth({}).find((x) => x.label.includes("浏览器授权"))
  const v = m.prompts[0].validate
  assert.notEqual(v("fm_td=abc123; other=1"), undefined, "只有 fm_td 应被校验挡下，不能放进回调再失败")
  assert.equal(v("PHPSESSID=abc; fm_td=1"), undefined, "带 PHPSESSID 应通过")
  assert.equal(v("fm_remember=abc"), undefined, "带 fm_remember 应通过")
  assert.equal(v("fm_live_synthetic0123456789abcdef"), undefined, "fm_ 密钥应通过")
  assert.notEqual(v("随便一段文本"), undefined, "无关文本应被挡下")
  // 校验通过的两种 Cookie 必须真能进回调（不再抛「没认出会话 Cookie」）
  for (const c of ["PHPSESSID=abc", "fm_remember=abc"]) {
    await assert.rejects(
      () => loginWithCookies({ cookies: c, fetchImpl: async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }) }),
      (e) => !/没认出会话 Cookie/.test(e.message),
      `${c} 不应因「认不出 Cookie」被拒`,
    )
  }
})

// 四个登录方法的结构契约：authorize 必须快、网络只在 callback
test("四个登录方法结构一致：oauth/auto、authorize 不触网、callback 才发请求", async () => {
  const { freeModelAuth } = await import("../src/auth.mjs")
  let touched = 0
  const methods = freeModelAuth({ fetchImpl: async () => { touched++; return new Response("{}", { status: 200 }) } })
  assert.equal(methods.length, 4)
  for (const m of methods) {
    assert.equal(m.type, "oauth")
    assert.ok(Array.isArray(m.prompts) && m.prompts.length >= 1, `${m.label} 应有 prompts`)
    const inputs = {}
    for (const p of m.prompts) {
      inputs[p.key] = p.key === "password" ? "YOUR_KEY_HERE" : p.key === "email" ? "a@b.com" : p.key === "key" || p.key === "secret" ? "{{SECRET_gv57h678}}" : "N"
    }
    const a = await m.authorize(inputs)
    assert.equal(a.method, "auto")
    assert.equal(typeof a.callback, "function")
    assert.ok(a.instructions, `${m.label} 应给出 instructions`)
  }
  assert.equal(touched, 0, "authorize 阶段不得发起任何网络请求（网络只在 callback）")
})

// BUG AJ：流式不索取 usage，宿主账本对每条流式请求记 in=0/out=0
// （实测 usage.jsonl：195 条 200 里 175 条零 token；上游带 include_usage 立刻返回真实 usage）
test("流式请求自动注入 stream_options.include_usage，且不覆盖调用方设置", async () => {
  const { createRelay } = await import("../src/relay.mjs")
  const seen = []
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_synthetic0123456789abcdefghij", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
      seen.push(JSON.parse(init.body))
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const post = (b) => relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b),
  })
  // 1) 流式且未设置 → 注入
  const r1 = await post({ model: "glm-5.3-flash", stream: true, messages: [] })
  await r1.text()
  assert.deepEqual(seen[0].stream_options, { include_usage: true }, "流式应注入 include_usage")
  // 2) 调用方显式 false → 不覆盖
  const r2 = await post({ model: "glm-5.3-flash", stream: true, stream_options: { include_usage: false }, messages: [] })
  await r2.text()
  assert.equal(seen[1].stream_options.include_usage, false, "不得覆盖调用方显式设置")
  // 3) 非流式 → 不注入（非流式响应体本来就带 usage）
  const r3 = await post({ model: "glm-5.3-flash", stream: false, messages: [] })
  await r3.text()
  assert.equal(seen[2].stream_options, undefined, "非流式不应注入 stream_options")
  // 4) 注入必须真的发出去（模型名未改写时 outBody 会复用原始 text，这里守住）
  assert.ok(JSON.stringify(seen[0]).includes("include_usage"), "注入必须体现在实际发出的请求体里")
})

// BUG AK：UA 版本号硬编码 0.2，发到 0.4.9 都没变
test("上游 UA 带真实插件版本，不再是硬编码 0.2", async () => {
  const { createRelay } = await import("../src/relay.mjs")
  const { readFileSync } = await import("node:fs")
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  let ua = ""
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_synthetic0123456789abcdefghij", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async (_u, init) => {
      ua = init.headers?.["user-agent"] ?? init.headers?.get?.("user-agent") ?? ""
      return new Response(JSON.stringify({ id: "x", choices: [{ message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
  })
  await res.text()
  assert.equal(ua, `magpie-freemodel/${pkg.version}`, "UA 必须跟随 package.json 版本")
  assert.ok(!/\/0\.2$/.test(ua), "不得再是硬编码 0.2")
})

// BUG AJ 回归：注入的 stream_options 必须在降级与 empty_answer 重试后仍然保留
test("降级与 empty_answer 重试都保留 stream_options.include_usage", async () => {
  const { createRelay } = await import("../src/relay.mjs")
  const bodies = []
  let n = 0
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_synthetic0123456789abcdefghij", metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async (_u, init) => {
      bodies.push(JSON.parse(init.body))
      n++
      // 第一发回 empty_answer（触发抬 max_tokens 重试），第二发正常
      if (n === 1) return new Response(JSON.stringify({ error: { code: "empty_answer", message: "empty" } }),
        { status: 200, headers: { "content-type": "application/json" } })
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "glm-5.3-flash", stream: true, max_tokens: 12, messages: [] }),
  })
  await res.text()
  assert.ok(bodies.length >= 2, "应发生 empty_answer 重试")
  for (const [i, b] of bodies.entries()) {
    assert.deepEqual(b.stream_options, { include_usage: true }, `第 ${i + 1} 发必须仍带 include_usage`)
  }
})

// ===== 第十一轮：register 落盘可靠性 + 参数防护 =====
test("registerMany 非法 accounts 给可读错误而非静默空结果", async () => {
  for (const bad of [null, "x", { email: "a@b.c" }, 42]) {
    const out = await registerMany({ accounts: bad })
    assert.equal(out.ok, false)
    assert.match(out.error, /accounts 必须是数组/, `入参 ${JSON.stringify(bad)} 应报可读错误`)
  }
})

test("registerMany 落盘失败必须显著告知（key 丢失风险），且每条成功结果标 keySaved:false", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "fm-regfail-"))
  try {
    // 让 accountsPath 的父路径是一个「文件」→ mkdirSync 必失败 → 触发 saveError
    const blocker = join(dir, "blocker")
    writeFileSync(blocker, "i am a file, not a dir")
    const accountsPath = join(blocker, "sub", "accounts.json")
    const fakeAuth = { key: "fm_" + "b".repeat(40), metadata: { tgVerifyUrl: "" } }
    const out = await registerMany({
      accounts: [{ email: "u1@example.com", password: "p1" }],
      registerImpl: async () => fakeAuth,
      accountsPath,
      fetchImpl: async () => { throw new Error("no network") },
    })
    assert.equal(out.registered, 1, "注册本身应成功")
    assert.equal(out.savedToFile, false, "落盘失败必须如实报告")
    assert.ok(out.saveError, "必须带 saveError")
    assert.match(out.saveWarning, /密钥写入.*失败/, "必须给用户显著警告")
    assert.equal(out.results[0].keySaved, false, "成功结果要标 keySaved:false")
    assert.ok(!out.results[0].key.includes("b".repeat(20)), "返回里不得出现完整 key")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("registerMany 原子追加：保留历史账号、文件是合法 JSON、不留 .tmp 残骸", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "fm-regok-"))
  try {
    const accountsPath = join(dir, "accounts.json")
    const prev = [{ email: "old@example.com", apiKey: "fm_" + "a".repeat(40) }]
    writeFileSync(accountsPath, JSON.stringify(prev, null, 2))
    const fakeAuth = { key: "fm_" + "c".repeat(40), metadata: { tgVerifyUrl: "https://t.me/x" } }
    const out = await registerMany({
      accounts: [{ email: "new@example.com", password: "p" }],
      registerImpl: async () => fakeAuth,
      accountsPath,
      fetchImpl: async () => { throw new Error("no network") },
    })
    assert.equal(out.savedToFile, true)
    assert.equal(out.saveError, null)
    const all = JSON.parse(readFileSync(accountsPath, "utf8"))
    assert.equal(all.length, 2, "历史账号必须保留（追加而非覆盖）")
    assert.equal(all[0].email, "old@example.com")
    assert.equal(all[1].email, "new@example.com")
    assert.equal(readdirSync(dir).filter((f) => f.includes(".tmp")).length, 0, "不得留临时文件残骸")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("usageInfo 非法 range 直接给可读错误，不打上游", async () => {
  const out = await usageInfo({
    range: "90d",
    store: { freemodel: { key: "fm_" + "d".repeat(40), metadata: {} } },
    fetchImpl: async () => { throw new Error("不应发生网络请求") },
  })
  assert.equal(out.ok, false)
  assert.match(out.error, /range 只支持/)
})

test("register 工具对非法/空 accounts 给可读错误（不再静默返回一堆 0）", async () => {
  const mod = await import("../index.mjs")
  const plugin = await mod.default({}, {})
  for (const args of [{}, { accounts: [] }, { accounts: "x" }, { accounts: { email: "a@b.c" } }]) {
    const out = await plugin.tool.register.execute(args, {})
    assert.equal(out.ok, false)
    assert.match(out.error, /accounts 必须是非空数组/)
  }
})

// ===== 第十二轮：账本并发丢失更新（BE）=====
test("两个 registerMany 并发写同一账本：四条账号全部保留（不丢失更新）", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "fm-conc-"))
  try {
    const accountsPath = join(dir, "accounts.json")
    const tick = () => new Promise((r) => setTimeout(r, 5))
    const mk = (tag) => async ({ email }) => {
      await tick() // 让两个调用在落盘前充分交错
      return { key: "fm_" + tag.repeat(40), metadata: { tgVerifyUrl: "" } }
    }
    const [a, b] = await Promise.all([
      registerMany({
        accounts: [{ email: "a1@x.com", password: "p" }, { email: "a2@x.com", password: "p" }],
        registerImpl: mk("a"), accountsPath, fetchImpl: async () => { throw new Error("no net") },
      }),
      registerMany({
        accounts: [{ email: "b1@x.com", password: "p" }, { email: "b2@x.com", password: "p" }],
        registerImpl: mk("b"), accountsPath, fetchImpl: async () => { throw new Error("no net") },
      }),
    ])
    assert.equal(a.savedToFile, true)
    assert.equal(b.savedToFile, true)
    const all = JSON.parse(readFileSync(accountsPath, "utf8"))
    const emails = all.map((r) => r.email).sort()
    assert.deepEqual(emails, ["a1@x.com", "a2@x.com", "b1@x.com", "b2@x.com"], "并发不得互相覆盖")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("同一账号重复落盘按 email+apiKey 去重，不产生重复条目", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "fm-dedup-"))
  try {
    const accountsPath = join(dir, "accounts.json")
    const fake = { key: "fm_" + "e".repeat(40), metadata: {} }
    const args = {
      accounts: [{ email: "dup@x.com", password: "p" }],
      registerImpl: async () => fake, accountsPath, fetchImpl: async () => { throw new Error("no net") },
    }
    await registerMany(args)
    await registerMany(args)
    const all = JSON.parse(readFileSync(accountsPath, "utf8"))
    assert.equal(all.length, 1, "同 email+apiKey 只留一条")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("陈旧目录锁（>30s）会被清理，不会永久卡死后续落盘", async () => {
  const { mkdtempSync, mkdirSync, utimesSync, readFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "fm-lock-"))
  try {
    const accountsPath = join(dir, "accounts.json")
    const lockPath = `${accountsPath}.lock`
    mkdirSync(lockPath)
    const old = new Date(Date.now() - 60_000) // 伪装成 60s 前的死锁
    utimesSync(lockPath, old, old)
    const out = await registerMany({
      accounts: [{ email: "stale@x.com", password: "p" }],
      registerImpl: async () => ({ key: "fm_" + "f".repeat(40), metadata: {} }),
      accountsPath, fetchImpl: async () => { throw new Error("no net") },
    })
    assert.equal(out.savedToFile, true, "陈旧锁应被清理后成功落盘")
    assert.equal(JSON.parse(readFileSync(accountsPath, "utf8")).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ===== 第十三轮：实时目录能力映射（BF）=====
test("modelEntryFromApi 上游只回 id/name 时用静态实测表兜底，tool_call 不得为 false", async () => {
  const { modelEntryFromApi, FREE_MODELS } = await import("../src/context.mjs")
  // 复刻真实上游形状：只有 id/object/created/owned_by/name，无能力字段
  for (const def of FREE_MODELS) {
    const e = modelEntryFromApi({ id: def.id, object: "model", created: 0, owned_by: "freemodel", name: def.name })
    assert.equal(e.tool_call, true, `${def.id} 实时目录必须 tool_call=true（否则宿主不发 tools）`)
    assert.equal(e.toolcall, true)
    assert.equal(e.capabilities.toolcall, true)
    assert.equal(e.attachment, def.vision !== false, `${def.id} 视觉能力须与静态实测表一致`)
    assert.equal(e.capabilities.input.image, def.vision !== false)
    assert.equal(e.limit.context, 128000, "context 缺失时兜底免费档硬限")
  }
  // astra 的 1.5× 计费倍率要从静态表带过来
  const astra = modelEntryFromApi({ id: "gpt-6.2-astra", name: "GPT-6.2 Astra" })
  assert.equal(astra.rate, "1.5×")
})

test("modelEntryFromApi 上游显式给了 capabilities 时以上游为准", async () => {
  const { modelEntryFromApi } = await import("../src/context.mjs")
  const noTools = modelEntryFromApi({ id: "gpt-6.2-astra", capabilities: ["reasoning"], input_modalities: ["text"] })
  assert.equal(noTools.tool_call, false, "上游明确无 tools 时应尊重上游")
  assert.equal(noTools.capabilities.reasoning, true)
  assert.equal(noTools.attachment, false)
  const withTools = modelEntryFromApi({ id: "glm-5.3-flash", capabilities: ["tools", "reasoning"], input_modalities: ["text", "image"] })
  assert.equal(withTools.tool_call, true)
  assert.equal(withTools.attachment, true, "上游显式给 image 时即便静态表是纯文本也尊重上游")
})

test("modelEntryFromApi 未知模型保守默认：tool_call=true 但不臆造视觉", async () => {
  const { modelEntryFromApi } = await import("../src/context.mjs")
  const e = modelEntryFromApi({ id: "some-new-model", name: "New" })
  assert.equal(e.tool_call, true, "未知免费模型默认支持 tools，保证 agent 可用")
  assert.equal(e.attachment, false, "未知模型不臆造视觉，避免往纯文本模型发图")
  assert.equal(e.limit.context, 128000)
  assert.equal(modelEntryFromApi({ id: "" }), null)
  assert.equal(modelEntryFromApi({}), null)
})

// ===== 第十四轮：额度状态诚实性（BI）+ checkin signIn 一致性（BL）=====
test("buildUsage tg 读取失败且无 meta 验证态时不误报「未解锁」", async () => {
  const { buildUsage } = await import("../src/usage.mjs")
  const auth = { key: "fm_" + "a".repeat(40), metadata: {} }
  const failed = buildUsage({ auth, tg: null, series: null, tgFailed: true })
  assert.ok(failed.windows.some((w) => /状态读取失败/.test(w.name)), "应报读取失败")
  assert.ok(!failed.windows.some((w) => /未解锁/.test(w.name)), "不得误报未解锁")
  // 真未验证（tg 成功返回 verified:false）才报未解锁
  const unverified = buildUsage({ auth, tg: { verified: false }, series: null, tgFailed: false })
  assert.ok(unverified.windows.some((w) => /未解锁/.test(w.name)))
  // tg 失败但 meta 已验证 → 用 meta 兜底出真实额度窗口
  const metaVerified = buildUsage({
    auth: { key: "fm_" + "b".repeat(40), metadata: { tgVerified: true, tokensAllowance: 1000000, tokensUsed: 500000 } },
    tg: null, series: null, tgFailed: true,
  })
  assert.ok(metaVerified.windows.some((w) => w.limit === 1000000 && w.amount === 500000), "meta 兜底应给真实 used/limit")
})

test("buildUsage 以上游此刻的 verified 为准，陈旧 meta 不得覆盖（R18-2）", async () => {
  const { buildUsage } = await import("../src/usage.mjs")
  // 生产现场：换绑/撤销后上游回 verified:false，meta 里还留着上次的 tgVerified:true，
  // 旧写法 `tg?.verified || meta.tgVerified` 让卡面继续显示「已解锁 1M/月」。
  const stale = buildUsage({
    auth: { key: "fm_" + "d".repeat(40), metadata: { tgVerified: true, tokensAllowance: 1000000, tokensUsed: 0 } },
    tg: { verified: false },
    tgFailed: false,
  })
  assert.equal(stale.plan, "free（TG 未验证）", "上游说未验证就是未验证")
  assert.ok(!stale.windows.some((w) => w.limit === 1000000), "不得再报 1M 额度窗口")
  assert.ok(stale.windows.some((w) => /未解锁/.test(w.name)))
})

test("buildUsage 已验证但上游没给额度数字时不得返回空窗口（R18-3）", async () => {
  const { buildUsage } = await import("../src/usage.mjs")
  // 1M 额度耗尽那天实测：tg 成功、verified:true、tokens_allowance 缺省 → 旧分支全落空，windows=[]，
  // 宿主卡面什么都不显示。
  const noNumber = buildUsage({
    auth: { key: "fm_" + "e".repeat(40), metadata: {} },
    tg: { verified: true },
    tgFailed: false,
  })
  assert.equal(noNumber.windows.length, 1, "必须有且只有一条如实说明")
  assert.match(noNumber.windows[0].name, /状态读取失败/)
  assert.match(noNumber.windows[0].display, /没有返回额度数字/)
  assert.equal(noNumber.windows[0].used, undefined, "没有 used 就不许填 0（§4）")
})

// R18-4: quota exhaustion is terminal, not a retryable rate limit.
test("relay 把上游额度耗尽文案翻成 402 quota_exhausted，不带 retry-after", async () => {
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_" + "q".repeat(40), metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    gateStore: () => async () => () => {},
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { message: "Your free 1M tokens are used up. Your next free claim opens on Jan 6, 09:33 UTC", code: null } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "60" } },
    ),
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6.2-astra", messages: [] }),
  })
  assert.equal(res.status, 402, "额度耗尽必须是终局 402")
  assert.equal(res.headers.get("retry-after"), null, "额度耗尽不得带 Retry-After")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await res.json()
  assert.equal(body.error.code, "quota_exhausted")
  assert.equal(body.error.quotaExhausted, true)
  assert.match(body.error.message, /next free claim opens/)
})

test("relay 真限流仍保留 429 rate_limited + Retry-After（R18-4 不误伤）", async () => {
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_" + "r".repeat(40), metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    gateStore: () => async () => () => {},
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { message: "rate limit exceeded: 30 requests per minute", code: "rate_limit" } }),
      { status: 429, headers: { "content-type": "application/json" } },
    ),
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6.2-astra", messages: [] }),
  })
  assert.equal(res.status, 429)
  assert.equal((await res.json()).error.code, "rate_limited")
  assert.ok(Number(res.headers.get("retry-after")) > 0)
})

test("checkin 一律不替凭据下失效判决：瞬时失败/未验证/本地读不到 key 都 kept", async () => {
  const { createCheckinHook } = await import("../src/checkin.mjs")
  const auth = { key: "fm_" + "c".repeat(40), metadata: {} }
  // tg 读取抛错 → kept
  const hookFail = createCheckinHook({ fetchImpl: async () => { throw new Error("net down") } })
  const r1 = await hookFail(async () => auth)
  assert.equal(r1.outcome, "failed")
  assert.equal(r1.signIn, "kept", "瞬时读取失败必须 kept")
  // tg 返回未验证 → kept（账号有效只是没解锁）
  const hookUnver = createCheckinHook({ fetchImpl: async () => new Response(
    JSON.stringify({ success: true, verified: false, stage: "start", tokens_allowance: 0, tokens_used: 0 }),
    { status: 200, headers: { "content-type": "application/json" } }) })
  const r2 = await hookUnver(async () => auth)
  assert.equal(r2.outcome, "failed")
  assert.equal(r2.signIn, "kept", "未验证账号有效，须 kept 而非 expired")
  // getAuth 抛错 → kept
  const r3 = await hookFail(async () => { throw new Error("ipc") })
  assert.equal(r3.signIn, "kept")
  // 无 key → kept（第三十轮 LC 修正）：插件重载 / IPC 抖动时 getAuth 可能解析成 null 或 {}，
  // 旧行为标 expired 会把密钥完好的健康账号打成「已登出」，网关随后 401「no key reached FreeModel」。
  // checkin 拿不到上游终局否认，就不该替凭据下失效判决（§3）。
  const r4 = await hookFail(async () => ({ metadata: {} }))
  assert.equal(r4.signIn, "kept")
})

// ===== 第三十轮：checkin 把「本地读不到 key」当凭据失效，打死健康账号（LC，高）=====
test("checkin 读到空 auth 时标 kept，绝不把健康账号打成 expired（LC）", async () => {
  const { createCheckinHook } = await import("../src/checkin.mjs")
  const hook = createCheckinHook({ fetchImpl: async () => { throw new Error("should not be called") } })
  for (const empty of [null, undefined, {}, { metadata: {} }, { access: "" }]) {
    const r = await hook(async () => empty)
    assert.equal(r.outcome, "failed")
    assert.equal(r.signIn, "kept", "本地读不到 key 必须 kept：" + JSON.stringify(empty))
  }
})

test("checkin 对会话端点 401/5xx 一律 kept，不替凭据下失效判决（LC 对照）", async () => {
  const { createCheckinHook } = await import("../src/checkin.mjs")
  const auth = { key: "fm_" + "j".repeat(40), metadata: { apiKey: "fm_" + "j".repeat(40), cookies: { PHPSESSID: "s" } } }
  // /api/telegram/status 是会话端点：401 代表会话过期，不代表 fm_ key 被吊销。
  // client.telegramStatus 把非 200 映射成 upstream_error、success:false 映射成 session_required，
  // 两者都可恢复，所以 checkin 一律 kept（终局 invalid_key 分支只作防御，当前不可达）。
  for (const status of [401, 403, 500, 503]) {
    const hook = createCheckinHook({
      fetchImpl: async () => new Response("nope", { status, headers: { "content-type": "text/plain" } }),
    })
    const r = await hook(async () => auth)
    assert.equal(r.outcome, "failed")
    assert.equal(r.signIn, "kept", "HTTP " + status + " 必须 kept，不得打死账号")
  }
  // success:false（只有 key 没会话）同样可恢复：用邮箱密码登一次就好
  const noSession = createCheckinHook({
    fetchImpl: async () => new Response(JSON.stringify({ success: false, error: "User not found" }),
      { status: 200, headers: { "content-type": "application/json" } }),
  })
  const rn = await noSession(async () => auth)
  assert.equal(rn.signIn, "kept", "缺会话不等于凭据失效")
})

// ===== 第十五轮：已验证但额度读不到的诚实窗口（BM）+ catalog UA 版本一致（BN）=====
test("buildUsage 已验证但 tg 失败且无 meta allowance 时不静默返回空窗口", async () => {
  const { buildUsage } = await import("../src/usage.mjs")
  const auth = { key: "fm_" + "d".repeat(40), metadata: { tgVerified: true } } // 无 tokensAllowance
  const u = buildUsage({ auth, tg: null, series: null, tgFailed: true })
  assert.ok(u.windows.length > 0, "不得静默空窗口")
  assert.ok(u.windows.some((w) => /状态读取失败/.test(w.name)), "应如实报读取失败")
  // tg 成功带 allowance 时仍出真实窗口
  const ok = buildUsage({ auth, tg: { verified: true, tokens_allowance: 1000000, tokens_used: 161 }, series: null, tgFailed: false })
  assert.ok(ok.windows.some((w) => w.limit === 1000000 && w.amount === 161))
})

test("catalog 拉 /v1/models 的 user-agent 用真实插件版本，不再硬编码 0.3", async () => {
  const { createCatalog } = await import("../src/relay.mjs")
  const { readFileSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const { dirname, join } = await import("node:path")
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const ver = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version
  let ua = null
  const catalog = createCatalog({
    fetchImpl: async (_url, init) => {
      ua = init?.headers?.["user-agent"]
      return new Response(JSON.stringify({ data: [{ id: "glm-5.3-flash", name: "GLM" }] }), { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  await catalog.read("fm_" + "e".repeat(40))
  assert.equal(ua, `magpie-freemodel/${ver}`, "catalog UA 必须与插件版本一致")
  assert.notEqual(ua, "magpie-freemodel/0.3")
})

// ===== 第十六轮：CSRF token 解析鲁棒性（BP）+ cookie Max-Age 误删（BS）=====
test("formToken 与属性顺序/引号/中间属性无关，并兼容 csrf meta", async () => {
  const { formToken } = await import("../src/http.mjs")
  // 上游当前真实渲染
  assert.equal(formToken('<input type="hidden" name="_token" value="T0K" autocomplete="off">'), "T0K")
  // 属性换序：value 在 name 前
  assert.equal(formToken('<input value="T0K" name="_token">'), "T0K")
  // name 与 value 之间夹其它属性
  assert.equal(formToken('<input name="_token" type="hidden" value="T0K">'), "T0K")
  // 单引号
  assert.equal(formToken("<input name='_token' value='T0K'>"), "T0K")
  // csrf-token meta 标签
  assert.equal(formToken('<meta name="csrf-token" content="T0K">'), "T0K")
  assert.equal(formToken('<meta content="T0K" name="csrf-token">'), "T0K")
  // 无 token
  assert.equal(formToken("<div>nothing</div>"), "")
  assert.equal(formToken(null), "")
})

test("cookie jar 按完整 Max-Age 数值判过期，不误删 Max-Age=0123", async () => {
  const { createJar } = await import("../src/http.mjs")
  const jar = createJar()
  jar.absorb(["sid=abc; Max-Age=3600; Path=/"])
  assert.equal(jar.get("sid"), "abc")
  // Max-Age=0123 = 123 秒，有效，不得误删
  jar.absorb(["sid=def; Max-Age=0123; Path=/"])
  assert.equal(jar.get("sid"), "def", "Max-Age=0123 是有效 cookie，不能当过期删掉")
  // Max-Age=0 真过期 → 删
  jar.absorb(["sid=ghi; Max-Age=0; Path=/"])
  assert.equal(jar.has("sid"), false, "Max-Age=0 应删除")
  // 重新种入后正常
  jar.absorb(["sid=jkl; Path=/"])
  assert.equal(jar.get("sid"), "jkl")
})

// ===== 第十七轮：用量主数据不被 logs 拖垮（BU）+ alert 提示容错（BT/BW）=====
test("usage 的 logs 端点失败时仍返回主 data，不整体抛错", async () => {
  const { sessionClient } = await import("../src/client.mjs")
  const dataJson = JSON.stringify({ range: "7d", series: [{ t: 1, label: "x", tokens: 5 }] })
  const client = sessionClient({
    fetchImpl: async (url) => {
      if (/\/usage\/logs/.test(url)) throw new Error("logs endpoint down")
      if (/\/usage\/data/.test(url)) return new Response(dataJson, { status: 200, headers: { "content-type": "application/json" } })
      throw new Error("unexpected " + url)
    },
  })
  const out = await client.usage("7d")
  assert.ok(out.series, "logs 挂掉时主 series 仍要返回")
  assert.equal(out.series.series[0].tokens, 5)
  assert.equal(out.logs, null, "logs 失败归一成 null，不冒泡")
})

test("alertMessage 容忍额外 class、error/danger、success，无匹配返回空", async () => {
  const { alertMessage } = await import("../src/client.mjs")
  assert.equal(alertMessage('<div class="alert alert-error">密码错了</div>'), "密码错了")
  assert.equal(alertMessage('<div class="alert alert-error alert-dismissible">密码错了</div>'), "密码错了", "多一个 class 也要抓到")
  assert.equal(alertMessage('<div class="alert alert-danger">邮箱被拒</div>'), "邮箱被拒", "alert-danger 也认")
  assert.equal(alertMessage('<div class="alert alert-success">领取成功</div>', { success: true }), "领取成功")
  assert.equal(alertMessage('<div class="alert alert-info">提示</div>'), "", "非错误类不抓")
  assert.equal(alertMessage("no alert here"), "")
  assert.equal(alertMessage(null), "")
})

// ===== 第十八轮：拼图求解全区间覆盖（BX）+ 会话失效及时识别（CD）+ 损坏 filter 报错（BF'）=====
test("solvePuzzle 缺口在最左/中间/最右都能命中（BX）", async () => {
  const { solvePuzzle } = await import("../src/captcha.mjs")
  const { deflateSync } = await import("node:zlib")
  function crc32(buf) {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) }
    return (c ^ 0xffffffff) >>> 0
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const t = Buffer.from(type, "ascii")
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
    return Buffer.concat([len, t, data, crc])
  }
  // w×h 灰底图，rows [3,7)、cols [gapX, gapX+gapSize) 是暗缺口
  function makePng(w, h, gapX, gapSize, filterByte = 0) {
    const raw = Buffer.alloc(h * (1 + w * 4)); let o = 0
    for (let y = 0; y < h; y++) {
      raw[o++] = filterByte
      for (let x = 0; x < w; x++) {
        const dark = y >= 3 && y < 7 && x >= gapX && x < gapX + gapSize
        raw[o++] = dark ? 30 : 200; raw[o++] = dark ? 30 : 200; raw[o++] = dark ? 30 : 200; raw[o++] = 255
      }
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
    ])
  }
  const durl = (buf) => "data:image/png;base64," + buf.toString("base64")
  const W = 200, S = 40
  assert.equal(solvePuzzle({ bgB64: durl(makePng(W, 10, 0, S)), y: 3, size: S }).x, 0, "缺口贴最左必须命中 0")
  assert.equal(solvePuzzle({ bgB64: durl(makePng(W, 10, 80, S)), y: 3, size: S }).x, 80, "缺口居中必须命中 80")
  assert.equal(solvePuzzle({ bgB64: durl(makePng(W, 10, W - S, S)), y: 3, size: S }).x, W - S, "缺口贴最右必须命中 maxX")
})

test("solveCaptcha：verify 报会话失效时立即抛 session_expired，不白耗重试（CD）", async () => {
  const { solveCaptcha } = await import("../src/captcha.mjs")
  const { deflateSync } = await import("node:zlib")
  const w = 200, h = 10, s = 40
  const raw = Buffer.alloc(h * (1 + w * 4)); let o = 0
  for (let y = 0; y < h; y++) { raw[o++] = 0; for (let x = 0; x < w; x++) { raw[o++] = 200; raw[o++] = 200; raw[o++] = 200; raw[o++] = 255 } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
  function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) } return (c ^ 0xffffffff) >>> 0 }
  function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]) }
  const bg = "data:image/png;base64," + png.toString("base64")

  const sessionDead = {
    request: async (m, p) => (p === "/captcha/new"
      ? { status: 200, json: { id: "c1", bg, y: 3, size: s } }
      : { status: 200, json: { ok: false, error: "Session expired, please login again" } }),
  }
  let err = null
  try { await solveCaptcha({ request: sessionDead.request }) } catch (e) { err = e }
  assert.ok(err, "会话失效必须抛错")
  assert.equal(err.code, "session_expired", "应报 session_expired 而不是连试 4 次")

  const wrongTwice = {
    request: async (m, p) => (p === "/captcha/new"
      ? { status: 200, json: { id: "c1", bg, y: 3, size: s } }
      : { status: 200, json: { ok: false, error: "captcha position incorrect" } }),
  }
  let err2 = null
  try { await solveCaptcha({ request: wrongTwice.request, attempts: 2 }) } catch (e) { err2 = e }
  assert.ok(err2 && err2.code !== "session_expired", "普通错误不得误判成会话失效")
  assert.match(err2.message, /连续失败/)

  const okOnce = {
    request: async (m, p) => (p === "/captcha/new"
      ? { status: 200, json: { id: "c1", bg, y: 3, size: s } }
      : { status: 200, json: { ok: true, token: "tok123" } }),
  }
  const r = await solveCaptcha({ request: okOnce.request })
  assert.equal(r.token, "tok123")
})

test("decodePng 损坏的 filter 字节显式报错，不静默产出错图（BF'）", async () => {
  const { decodePng } = await import("../src/png.mjs")
  const { deflateSync } = await import("node:zlib")
  function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) } return (c ^ 0xffffffff) >>> 0 }
  function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]) }
  const w = 8, h = 4
  const raw = Buffer.alloc(h * (1 + w * 4)); let o = 0
  for (let y = 0; y < h; y++) { raw[o++] = y === 1 ? 9 : 0; for (let x = 0; x < w; x++) { raw[o++] = 120; raw[o++] = 120; raw[o++] = 120; raw[o++] = 255 } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
  let err = null
  try { decodePng(png) } catch (e) { err = e }
  assert.ok(err, "损坏 filter 必须抛错")
  assert.match(err.message, /filter/)
  // 合法 filter 0 仍正常解码
  const good = Buffer.alloc(h * (1 + w * 4)); let o2 = 0
  for (let y = 0; y < h; y++) { good[o2++] = 0; for (let x = 0; x < w; x++) { good[o2++] = 120; good[o2++] = 120; good[o2++] = 120; good[o2++] = 255 } }
  const goodPng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(good)), chunk("IEND", Buffer.alloc(0))])
  const dec = decodePng(goodPng)
  assert.equal(dec.width, 8); assert.equal(dec.height, 4)
})


// ===== 第十九轮：pickEmail 脆弱正则（CN）+ pickApiKey 重复实现（CJ）=====
test("pickEmail 与属性顺序无关，认 hidden/text/email 且跳过 password", async () => {
  const { pickEmail } = await import("../src/auth.mjs")
  const E1 = "u1@" + "ex.com"
  const E2 = "u2@" + "ex.com"
  const E3 = "u3@" + "ex.com"
  assert.equal(pickEmail('<input name="email" value="' + E1 + '">'), E1)
  assert.equal(pickEmail('<input value="' + E1 + '" name="email">'), E1, "属性换序也要命中")
  assert.equal(pickEmail('<input name="email" type="hidden" value="' + E1 + '">'), E1, "中间夹 type 也要命中")
  assert.equal(pickEmail('<input type="email" name="email" value="' + E2 + '">'), E2)
  assert.equal(pickEmail("<input name='email' value='x@y.z'>"), "x@y.z", "单引号也认")
  assert.equal(pickEmail('<input type="password" name="email" value="not@mail">'), "", "password 型不抓（value 是密码不是邮箱）")
  assert.equal(pickEmail('<input name="email">'), "", "无 value 返回空")
  assert.equal(pickEmail('<input id="s-email" value="' + E3 + '">'), E3, "s-email id 正则仍有效")
  assert.equal(pickEmail('<div class="em truncate">' + E3 + "</div>"), E3, "em truncate 正则仍有效")
})

test("loginWithCookies 的 key 抠取与 http.pickApiKey 同源（CJ：删重复实现后仍工作）", async () => {
  const { loginWithCookies } = await import("../src/auth.mjs")
  const key = "fm_" + "a".repeat(40)
  const E = "user@" + "ex.com"
  const html = '<html><script>var keys = [{"id":1,"name":"Default API Key","key":"' + key + '"}]</script></html>'
  const fake = async (url) => {
    if (url.includes("/api/telegram/status")) return new Response(JSON.stringify({ success: true, verified: true, tokens_allowance: 1000000, tokens_used: 10 }), { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/dashboard/api-keys")) return new Response(html, { status: 200, headers: { "content-type": "text/html" } })
    if (url.endsWith("/dashboard")) return new Response('<input value="' + E + '" name="email">', { status: 200, headers: { "content-type": "text/html" } })
    throw new Error("unexpected " + url)
  }
  const out = await loginWithCookies({ cookies: "PHPSESSID=s1; fm_remember=r1", fetchImpl: fake })
  assert.equal(out.key, key, "重复实现删除后 fm_ 抠取仍要工作")
  assert.equal(out.accountId, E, "属性顺序无关的邮箱抠取也要工作")
  assert.equal(out.metadata.tgVerified, true)
})

// ===== 第二十轮：status 永远静态模型表（DA）+ uid 全库无人写（DB）+ loader UA 硬编码 0.1（DF）=====
test("statusInfo 用 validateKey 拿 live 模型且带 Bearer（DA）", async () => {
  const { statusInfo } = await import("../src/tools.mjs")
  const key = "fm_" + "b".repeat(40)
  let sawAuth = ""
  const fake = async (url, opts = {}) => {
    sawAuth = String(opts.headers?.Authorization ?? opts.headers?.authorization ?? "")
    if (url.includes("/api/telegram/status")) return new Response(JSON.stringify({ success: true, verified: true, tokens_allowance: 1000000, tokens_used: 5 }), { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/v1/models")) {
      // 不带 Bearer 就 401——模拟上游 /v1/models 只认 fm_ key
      if (!sawAuth.startsWith("Bearer fm_")) return new Response("unauthorized", { status: 401 })
      return new Response(JSON.stringify({ data: [{ id: "live-model-1" }, { id: "live-model-2" }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    throw new Error("unexpected " + url)
  }
  const auth = { key, metadata: { apiKey: key, savedAt: new Date().toISOString() } }
  const out = await statusInfo({ fetchImpl: fake, store: { freemodel: auth } })
  assert.deepEqual(out.models, ["live-model-1", "live-model-2"], "live 目录必须真的被拉到而不是永远回退静态表")
  assert.ok(sawAuth.startsWith("Bearer fm_"), "/v1/models 请求必须带 Bearer")
})

test("uid 从 tgStart 深链解析并写进 metadata，status 显示真实 uid（DB）", async () => {
  const { uidFromStart } = await import("../src/auth.mjs")
  const { statusInfo } = await import("../src/tools.mjs")
  assert.equal(uidFromStart("verify_fm_123456_ab12cd34"), "123456")
  assert.equal(uidFromStart("verify_fm_x_ab12cd34"), "", "非数字 uid 不认")
  assert.equal(uidFromStart(""), "")
  const key = "fm_" + "c".repeat(40)
  const fake = async (url) => {
    if (url.includes("/api/telegram/status")) return new Response(JSON.stringify({ success: true, verified: true, tokens_allowance: 1000000, tokens_used: 5, stage: "done" }), { status: 200, headers: { "content-type": "application/json" } })
    throw new Error("unexpected " + url)
  }
  const auth = { key, metadata: { apiKey: key, uid: "987654", savedAt: new Date().toISOString() } }
  const out = await statusInfo({ fetchImpl: fake, store: { freemodel: auth } })
  assert.equal(out.uid, "987654", "metadata.uid 存在时显示真实 uid，不得拿 key 指纹冒充")
  // loginWithCookies 链路：dashboard 深链里的 uid 要落进 metadata
  const { loginWithCookies } = await import("../src/auth.mjs")
  const dashHtml = '<script>x-data=\'{"keys":[{"key":"' + key + '"}],"tgVerify(\\"verify_fm_246810_feedc0de\\")":1}\'</script>'
  const fake2 = async (url) => {
    if (url.includes("/api/telegram/status")) return new Response(JSON.stringify({ success: true, verified: false }), { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/dashboard/api-keys")) return new Response(dashHtml, { status: 200, headers: { "content-type": "text/html" } })
    throw new Error("unexpected " + url)
  }
  const out2 = await loginWithCookies({ cookies: "PHPSESSID=s", fetchImpl: fake2 })
  assert.equal(out2.key, key)
})

test("loader base UA 用真实版本号而不是 0.1（DF）", async () => {
  const { PLUGIN_VERSION } = await import("../src/relay.mjs")
  assert.ok(PLUGIN_VERSION && PLUGIN_VERSION !== "0.1" && PLUGIN_VERSION !== "unknown", "PLUGIN_VERSION 必须从 package.json 读出: " + PLUGIN_VERSION)
  const src = await import("node:fs").then((fs) => fs.promises.readFile(new URL("../index.mjs", import.meta.url), "utf8"))
  assert.ok(!src.includes('magpie-freemodel/0.1'), "index.mjs 不得再硬编码 0.1")
})

// ===== 第二十一轮：usage range 静默改写（EB）+ 签到额度缺值造假数字（EC）+ offset 数字字符串（EE）=====
test("usage 工具不把非法 range 静默改写成 7d（EB）", async () => {
  const mod = await import("../index.mjs")
  const plugin = await mod.default({}, {})
  const bad = await plugin.tool.usage.execute({ range: "5d" })
  assert.equal(bad.ok, false, "非法 range 必须报错，不能静默给 7 天数据")
  assert.match(bad.error, /7d|30d/)
})

test("checkin 已验证但额度缺失时不拼「0 / 0」（EC）", async () => {
  const { createCheckinHook } = await import("../src/checkin.mjs")
  const key = "fm_" + "e".repeat(40)
  const auth = { key, metadata: { apiKey: key, email: "u@ex.com" } }
  const mk = (body) => async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
  const getAuth = async () => auth

  const noAllow = createCheckinHook({ fetchImpl: mk({ success: true, verified: true }) })
  const r1 = await noAllow(getAuth)
  assert.ok(!/0 \/ 0|0 \/ 0 tokens/.test(r1.message), "缺额度时不得拼出 0 / 0：" + r1.message)
  assert.match(r1.message, /没读到额度数字/)
  assert.notEqual(r1.signIn, "expired", "读不到额度不是账号失效")

  const ok = createCheckinHook({ fetchImpl: mk({ success: true, verified: true, tokens_allowance: 1000000, tokens_used: 1000 }) })
  const r2 = await ok(getAuth)
  assert.equal(r2.outcome, "done")
  assert.match(r2.message, /999,000 \/ 1,000,000/)

  const unverified = createCheckinHook({ fetchImpl: mk({ success: true, verified: false }) })
  const r3 = await unverified(getAuth)
  assert.equal(r3.signIn, "kept", "未解锁不得标 expired")
})

test("registerMany 接受数字字符串 offset，不重复注册同一批（EE）", async () => {
  const { registerMany } = await import("../src/tools.mjs")
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "fm-ledger-"))
  const seen = []
  const registerImpl = async ({ email }) => {
    seen.push(email)
    return { key: "fm_" + "f".repeat(40), metadata: {} }
  }
  const accounts = [
    { email: "a@ex.com", password: "password1" },
    { email: "b@ex.com", password: "password1" },
    { email: "c@ex.com", password: "password1" },
  ]
  const out = await registerMany({
    accounts, offset: "2", registerImpl,
    accountsPath: join(dir, "ledger.json"),
  })
  assert.deepEqual(seen, ["c@ex.com"], "字符串 offset=2 必须从第三个开始，不能归 0 重注册 a/b")
  assert.equal(out.processed, 1)
  assert.equal(out.remaining, 0)
  rmSync(dir, { recursive: true, force: true })
})

// ===== 第二十一轮（并行审计）：cookie 删除漏负 Max-Age/过去 Expires（EF）+ 预 abort 仍发请求（EG）+ resetsAt 随 range 漂移（EH）=====
test("cookie jar 认负 Max-Age 与过去 Expires 的删除型 Set-Cookie（EF）", async () => {
  const { createJar } = await import("../src/http.mjs")
  const jar = createJar({ sid: "abc" })
  jar.absorb(["sid=; Max-Age=-1"])
  assert.equal(jar.has("sid"), false, "负 Max-Age 必须删 cookie（Laravel 登出常用 -1）")

  const jar2 = createJar({ sid: "abc" })
  jar2.absorb(["sid=; expires=Thu, 01 Jan 1970 00:00:00 GMT"])
  assert.equal(jar2.has("sid"), false, "过去 Expires 必须删 cookie")

  // 有效 cookie 不被误删
  const jar3 = createJar()
  jar3.absorb(["sid=xyz; Max-Age=0123"])
  assert.equal(jar3.get("sid"), "xyz", "Max-Age=0123 是 123 秒有效，不得误删")
  const jar4 = createJar()
  jar4.absorb(["sid=xyz; expires=" + new Date(Date.now() + 3600000).toUTCString()])
  assert.equal(jar4.get("sid"), "xyz", "未来 Expires 是有效 cookie")
})

test("预 abort 的 signal 不再发起请求（EG）", async () => {
  const { createHttp } = await import("../src/http.mjs")
  let calls = 0
  const fetchImpl = async () => { calls++; return new Response("ok", { status: 200 }) }
  const http = createHttp({ fetchImpl })
  const c = new AbortController()
  c.abort()
  let err = null
  try { await http.request("GET", "https://example.in/x", { signal: c.signal }) } catch (e) { err = e }
  assert.equal(calls, 0, "预取消的请求不得真的发出去")
  assert.ok(err && err.name === "AbortError", "应抛 AbortError")
})

test("buildUsage 不再编造随 range 漂移的 resetsAt（EH）", async () => {
  const { buildUsage } = await import("../src/usage.mjs")
  const auth = { key: "fm_" + "g".repeat(40), metadata: { apiKey: "fm_" + "g".repeat(40) } }
  const tg = { verified: true, tokens_allowance: 1000000, tokens_used: 1000 }
  const now = Math.floor(Date.now() / 1000)
  const a = buildUsage({ auth, tg, series: { start: now - 7 * 86400 } })
  const b = buildUsage({ auth, tg, series: { start: now - 30 * 86400 } })
  assert.equal(a.resetsAt, undefined, "无权威周期字段时不得报 resetsAt")
  assert.equal(b.resetsAt, undefined, "7d/30d 两个 range 都不该编造重置日")
  assert.equal(a.windows.length, 1, "额度窗口仍正常")
  assert.match(a.windows[0].display, /999,000 \/ 1,000,000/)
})

// ===== 第二十二轮：空数组当显式声明关掉能力（FA）+ usage 302 漏 session_required（FB）=====
test("modelEntryFromApi 空 capabilities/input_modalities 走兜底而非关能力（FA）", async () => {
  const { modelEntryFromApi } = await import("../src/context.mjs")
  // 已知模型 + 上游给空数组：不得把 tool_call/vision 判 false
  const e1 = modelEntryFromApi({ id: "gpt-6.2-astra", capabilities: [], input_modalities: [] })
  assert.equal(e1.toolcall, true, "空 capabilities 不得关掉 tools")
  assert.equal(e1.tool_call, true)
  assert.equal(e1.capabilities.input.text, true, "空 input_modalities 不得让模型失去文本输入（会被踢出 chat）")
  assert.equal(e1.capabilities.input.image, true, "已知 vision 模型空数组时仍按静态表给 image")
  assert.equal(e1.capabilities.reasoning, true)
  // 未知模型 + 空数组：保守默认 text + toolcall true
  const e2 = modelEntryFromApi({ id: "brand-new-model", capabilities: [], input_modalities: [] })
  assert.equal(e2.capabilities.input.text, true)
  assert.equal(e2.toolcall, true)
  // 上游非空数组仍以上游为准
  const e3 = modelEntryFromApi({ id: "gpt-6.2-astra", capabilities: ["tools"], input_modalities: ["text"] })
  assert.equal(e3.capabilities.input.image, false, "上游显式只给 text 时不得硬塞 image")
  assert.equal(e3.toolcall, true)
})

test("client.usage 会话失效 302 报 session_required（FB）", async () => {
  const { sessionClient } = await import("../src/client.mjs")
  const fake = async (url) => {
    if (url.includes("/dashboard/usage/data")) return new Response("", { status: 302, headers: { location: "https://freemodel.in/login" } })
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = sessionClient({ fetchImpl: fake })
  let err = null
  try { await c.usage("7d") } catch (e) { err = e }
  assert.ok(err, "302 跳登录必须抛错")
  assert.equal(err.code, "session_required", "应报 session_required 而非 upstream_error，usageInfo 才能给 needsSession")
})

// ===== 第二十三轮：重包流保留上游 content-length（GA）+ 403 Telegram 码只在 message 里漏翻（GC）=====
test("relay 重包 SSE 流后删除上游 content-length（GA）", async () => {
  const sse = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n"
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_" + "h".repeat(40), metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async () => new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream", "content-length": String(sse.length) },
    }),
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "claude-haiku-5.5", stream: true, messages: [] }),
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-length"), null, "重包后不得保留上游 content-length（会截断）")
  assert.equal(res.headers.get("transfer-encoding"), null)
  const body = await res.text()
  assert.match(body, /\[DONE\]/, "SSE 正文仍完整透传")
})

test("relay 403 的 Telegram 码只写在 message 里也翻译成 unlock 提示（GC）", async () => {
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_" + "i".repeat(40), metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore: new Map(),
    fetchImpl: async () => new Response(JSON.stringify({
      error: { code: null, message: "telegram_verification_required: verify your telegram to unlock free tokens" },
    }), { status: 403, headers: { "content-type": "application/json" } }),
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "claude-haiku-5.5", messages: [] }),
  })
  assert.equal(res.status, 429, "应翻成 429+retry_after 而不是原样 403（403 会被宿主当模型不支持搁置）")
  assert.ok(res.headers.get("retry-after"), "429 必须带 Retry-After")
  const j = await res.json()
  assert.equal(j.error.code, "telegram_verification_required")
  assert.match(j.error.message, /unlock/)
})

// ===== 第二十四轮：调色板图缺 PLTE 静默产黑图（HA）+ verify HTTP 错误被当答错烧尝试（HB）+ 参数异常无 code（HC）=====
test("decodePng 调色板图缺 PLTE 直接报错，不产黑图（HA）", async () => {
  const { decodePng } = await import("../src/png.mjs")
  const { deflateSync } = await import("node:zlib")
  const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) } return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]) }
  const w = 4, h = 2
  const raw = Buffer.alloc(h * (1 + w)); let o = 0
  for (let y = 0; y < h; y++) { raw[o++] = 0; for (let x = 0; x < w; x++) raw[o++] = 1 }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 3
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
  assert.throws(() => decodePng(png), /PLTE|调色板/, "缺 PLTE 必须报错（黑图会算错 x 白耗尝试次数）")
})

test("solveCaptcha：verify 回 HTTP 500/419 立即停止，不烧 4 次尝试（HB）", async () => {
  const { solveCaptcha } = await import("../src/captcha.mjs")
  const { deflateSync } = await import("node:zlib")
  const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) } return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]) }
  const w = 200, h = 10, s = 40
  const raw = Buffer.alloc(h * (1 + w * 4)); let o = 0
  for (let y = 0; y < h; y++) { raw[o++] = 0; for (let x = 0; x < w; x++) { raw[o++] = 200; raw[o++] = 200; raw[o++] = 200; raw[o++] = 255 } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const bg = "data:image/png;base64," + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64")

  let news = 0
  const request = async (m, p) => {
    if (p === "/captcha/new") { news += 1; return { status: 200, json: { id: "c1", bg, y: 3, size: s } } }
    return { status: 419, json: null, text: "CSRF token mismatch" }
  }
  let err = null
  try { await solveCaptcha({ request }) } catch (e) { err = e }
  assert.ok(err, "HTTP 层失败必须抛错")
  assert.equal(err.code, "captcha_submit_failed", "应报 captcha_submit_failed")
  assert.equal(news, 1, "只应拉 1 次验证码，不能 4 轮全打在同一处烧尝试次数")
})

test("solvePuzzle 参数异常带 captcha_broken 码（HC）", async () => {
  const { solvePuzzle } = await import("../src/captcha.mjs")
  const { deflateSync } = await import("node:zlib")
  const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) } return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]) }
  const w = 40, h = 4
  const raw = Buffer.alloc(h * (1 + w * 4)); let o = 0
  for (let y = 0; y < h; y++) { raw[o++] = 0; for (let x = 0; x < w; x++) { raw[o++] = 200; raw[o++] = 200; raw[o++] = 200; raw[o++] = 255 } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
  let err = null
  try { solvePuzzle({ bgB64: "data:image/png;base64," + png.toString("base64"), y: 0, size: w }) } catch (e) { err = e }
  assert.ok(err)
  assert.equal(err.code, "captcha_broken", "参数异常要带 code，调用方能区分站点异常与答错")
})

// ===== 第二十五轮：tg 读失败把 false/0 固化进 metadata（IA）+ validateKey 只判 data 真值（IB）=====
test("登录时 tg 读失败不得把「未解锁/额度 0」写进 metadata（IA）", async () => {
  const { loginWithCookies, tgMeta } = await import("../src/auth.mjs")
  const key = "fm_" + "b".repeat(40)
  const html = '<html><script>var keys = [{"id":1,"name":"Default API Key","key":"' + key + '"}]</script></html>'
  const fake = async (url) => {
    if (url.includes("/api/telegram/status")) return new Response(JSON.stringify({ success: false, error: "User not found" }), { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/dashboard/api-keys")) return new Response(html, { status: 200, headers: { "content-type": "text/html" } })
    if (url.endsWith("/dashboard")) return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })
    throw new Error("unexpected " + url)
  }
  const out = await loginWithCookies({ cookies: "PHPSESSID=s1", fetchImpl: fake })
  assert.equal(out.key, key)
  assert.notEqual(out.metadata.tgVerified, false, "读失败不得断言「未解锁」")
  assert.equal(out.metadata.tgReadFailed, true, "应如实标记读取失败")
  assert.equal(out.metadata.tokensAllowance, undefined, "读失败不得写额度 0（0=用完了）")

  // 读成功但缺额度字段：也不得写 0
  const m = tgMeta({ verified: true })
  assert.equal(m.tgVerified, true)
  assert.equal(m.tokensAllowance, undefined, "缺 allowance 不得写 0")
  // 读成功且字段齐全：正常落库
  const m2 = tgMeta({ verified: true, tokens_allowance: 1000000, tokens_used: 500 })
  assert.equal(m2.tokensAllowance, 1000000)
  assert.equal(m2.tokensUsed, 500)
  // null -> 只标失败
  assert.deepEqual(tgMeta(null), { tgReadFailed: true })
})

test("validateKey 要求 data 是数组，畸形信封不算有效 Key（IB）", async () => {
  const { sessionClient } = await import("../src/client.mjs")
  const mk = (payload) => sessionClient({ fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }) })
  const bad1 = await mk({ data: {} }).validateKey("fm_" + "c".repeat(40))
  assert.equal(bad1.ok, false, "data:{} 不得当成有效 Key")
  const bad2 = await mk({ data: "abc" }).validateKey("fm_" + "c".repeat(40))
  assert.equal(bad2.ok, false, "data 字符串不得当成有效 Key")
  const good = await mk({ data: [{ id: "gpt-6.2-astra" }] }).validateKey("fm_" + "c".repeat(40))
  assert.equal(good.ok, true)
  assert.equal(good.models.length, 1)
})

// ===== 第二十六轮：statusInfo 的 ?? 0 兜底在展示层重建假额度（JA）=====
test("statusInfo 在 tg 读失败且 meta 无额度时不得展示 0（JA）", async () => {
  const { statusInfo } = await import("../src/tools.mjs")
  const key = "fm_" + "d".repeat(40)
  const store = {
    freemodel: {
      key,
      metadata: {
        apiKey: key,
        savedAt: new Date().toISOString(),
        // 模拟第二十五轮后 tgMeta 的正确行为：读失败时不落 tokensAllowance/tokensUsed
        tgReadFailed: true,
      },
    },
  }
  const out = await statusInfo({
    store,
    fetchImpl: async (url) => {
      if (url.includes("/api/telegram/status")) return new Response(JSON.stringify({ success: false, error: "timeout" }), { status: 200, headers: { "content-type": "application/json" } })
      if (url.includes("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "claude-haiku-5.5" }] }), { status: 200, headers: { "content-type": "application/json" } })
      return new Response("", { status: 404 })
    },
  })
  assert.equal(out.signedIn, true)
  assert.ok(out.quota, "quota 应存在（描述失败状态），不能是 null 假装正常")
  assert.equal(out.quota.readFailed, true, "应标记额度读取失败")
  assert.notEqual(out.quota.allowance, 0, "不得展示 0（0=用完了，会误导用户）")
  assert.match(out.quota.note, /读取失败|兜底/)

  // 对照：tg 有真实数值时必须正常产出数字 quota
  const out2 = await statusInfo({
    store,
    fetchImpl: async (url) => {
      if (url.includes("/api/telegram/status")) return new Response(JSON.stringify({ success: true, verified: true, tokens_allowance: 1000000, tokens_used: 250 }), { status: 200, headers: { "content-type": "application/json" } })
      if (url.includes("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "claude-haiku-5.5" }] }), { status: 200, headers: { "content-type": "application/json" } })
      return new Response("", { status: 404 })
    },
  })
  assert.equal(out2.quota.allowance, 1000000)
  assert.equal(out2.quota.used, 250)
  assert.equal(out2.quota.remaining, 999750)
})

// ===== 第二十八轮：成功正文被当错误体做关键词匹配（KA，高危）=====
test("成功回答里含 capacity/overloaded/no content 不得被误判成过载或空答案（KA）", async () => {
  const { createRelay } = await import("../src/relay.mjs")
  for (const content of [
    "The server capacity is 1000 requests per second.",
    "This engine is overloaded when traffic spikes.",
    "There is no content in that file.",
    "The service is temporarily unavailable during maintenance.",
  ]) {
    let calls = 0
    const seenModels = [];
    const cooldownStore = new Map()
    const relay = createRelay({
      getAuth: async () => ({ key: "fm_" + "e".repeat(40), metadata: {} }),
      sleepImpl: async () => {},
      cooldownStore,
      fetchImpl: async (_u, init) => {
        calls += 1
        seenModels.push(JSON.parse(init.body).model)
        return new Response(JSON.stringify({
          id: "chatcmpl-ok", object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
        }), { status: 200, headers: { "content-type": "application/json" } })
      },
    })
    const res = await relay("https://freemodel.in/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "claude-haiku-5.5", messages: [{ role: "user", content: "q" }] }),
    })
    const txt = await res.text()
    assert.equal(res.status, 200, "成功回答必须 200 透出：" + content)
    assert.equal(calls, 1, "不得重试/降级：" + content)
    assert.deepEqual(seenModels, ["claude-haiku-5.5"], "不得改写模型：" + content)
    assert.equal(cooldownStore.size, 0, "不得熔断模型：" + content)
    const parsed = JSON.parse(txt)
    assert.equal(parsed.choices[0].message.content, content, "正文必须原样保留")
    assert.ok(!parsed.error, "不得凭空造 error")
  }
})

test("真过载/空答案仍然被正确识别（KA 对照，防守卫过宽）", async () => {
  const { createRelay } = await import("../src/relay.mjs")
  const cooldownStore = new Map()
  let calls = 0
  const relay = createRelay({
    getAuth: async () => ({ key: "fm_" + "f".repeat(40), metadata: {} }),
    sleepImpl: async () => {},
    cooldownStore,
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ error: { code: "overloaded", message: "at peak capacity" } }),
        { status: 503, headers: { "content-type": "application/json" } })
    },
  })
  const res = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "no-such-model-x", messages: [] }),
  })
  await res.text()
  assert.ok(cooldownStore.size > 0, "真过载必须熔断")
  assert.ok(calls >= 1)
})

// ===== 第二十九轮：注册把密码 trim 了（LA，高）+ offset 越界静默返回一堆 0（LB）=====
test("registerMany 不得 trim 密码，必须原值传给上游与账本（LA）", async () => {
  const { registerMany } = await import("../src/tools.mjs")
  const { mkdtempSync, readFileSync: rf, rmSync } = await import("node:fs")
  const { tmpdir: td } = await import("node:os")
  const { join: jn } = await import("node:path")
  const dir = mkdtempSync(jn(td(), "fm-la-"))
  const ledger = jn(dir, "accounts.json")
  const seen = [];
  const rawPw = "  pass1234  "
  try {
    const out = await registerMany({
      accounts: [{ email: "a@" + "ex.com", password: rawPw }],
      accountsPath: ledger,
      registerImpl: async ({ email, password }) => {
        seen.push({ email, password })
        return { type: "success", key: "fm_" + "g".repeat(40), metadata: { email, tgVerifyUrl: "" } }
      },
    })
    assert.equal(out.ok, true)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].password, rawPw, "传给上游的密码必须是原值，不能 trim")
    const rows = JSON.parse(rf(ledger, "utf8"))
    assert.equal(rows[0].password, rawPw, "账本里的密码也必须是原值")
    assert.ok(!String(out.results[0].key ?? "").includes("g".repeat(20)), "回显必须打码")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("registerMany 全空白密码仍判缺参数，纯空格不算有效密码（LA 对照）", async () => {
  const { registerMany } = await import("../src/tools.mjs")
  let called = 0
  const out = await registerMany({
    accounts: [{ email: "b@" + "ex.com", password: "    " }],
    accountsPath: "unused-should-not-write.json",
    registerImpl: async () => { called += 1; return { type: "success", key: "fm_" + "h".repeat(40), metadata: {} } },
  })
  assert.equal(called, 0, "全空白密码不得真的去注册")
  assert.equal(out.results[0].ok, false)
  assert.match(out.results[0].error, /缺 email 或 password/)
})

test("registerMany offset 越界给可读错误，不再静默返回一堆 0（LB）", async () => {
  const { registerMany } = await import("../src/tools.mjs")
  let called = 0
  const out = await registerMany({
    accounts: [{ email: "c@" + "ex.com", password: "pass1234" }],
    offset: 5,
    accountsPath: "unused2.json",
    registerImpl: async () => { called += 1; return { type: "success", key: "fm_" + "i".repeat(40), metadata: {} } },
  })
  assert.equal(called, 0)
  assert.equal(out.ok, false)
  assert.ok(out.error, "必须有可读错误")
  assert.match(out.error, /offset=5 超出范围/)
  assert.match(out.error, /只有 1 条/)
})
