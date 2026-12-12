// OpenAI 兼容反代：把 magpie 的 /chat/completions 请求原样打到 https://freemodel.in/v1
//
// 实测的错误面（2026-12-07）：
//   401 invalid key            -> 登录失效
//   403 telegram_verification_required -> 需要 TG 验证才解锁 1M 免费额度
//   429 -> 免费档 30 RPM / 400K TPM / 3 并发
//   某模型免费档不可用： 403 permission_error upgrade_required

import { ORIGIN, BASE, PROVIDER, FREE_MODELS, modelsForProvider, modelEntryFromApi, stripModelPrefix } from "./context.mjs"
import { keyOf } from "./auth.mjs"
import { readFileSync } from "node:fs"

// UA 里的版本号原来硬编码 "0.2"，一路发到 0.4.9 都没变——上游看到的客户端版本是错的，
// 排障时会误导。改为从 package.json 读一次（读不到就退回 unknown，绝不因此让请求失败）。
export const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "unknown"
  } catch {
    return "unknown"
  }
})()

// 超时预算（dsh-plugin-dev §4：POST 不重试，必须真正 abort 底层 fetch）
const NONSTREAM_TIMEOUT_MS = 300_000   // 非流式整包上限（astra 实测 40s，留足）
const STREAM_IDLE_MS = 120_000         // 流式空闲看门狗：这么久没有新 chunk 就断开

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  upstreamUnavailable: "upstream_unavailable",
  upstreamError: "upstream_error",
  upstreamStalled: "upstream_stalled",
  upstreamReset: "upstream_reset",
  upstreamBusy: "upstream_busy",
  upstreamUnstable: "upstream_unstable",
  rateLimited: "rate_limited",
  quotaExhausted: "quota_exhausted",
  invalidRequest: "invalid_request",
  notImplemented: "not_implemented",
  clientCanceled: "client_canceled",
  telegramRequired: "telegram_verification_required",
})

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

// 重包 body 时必须去掉上游的长度/传输编码头：注入降级说明帧或看门狗错误帧后字节数已变，
// 保留 content-length 会让客户端按旧长度截断（或直接报错），transfer-encoding 同理会自相矛盾。
// dsh-plugin-dev §4：任何读/改 body 后重建 Response 的路径都要删这类头。
// R19-2：undici 会解压 body 但保留 content-encoding，下游再解压一次整条流必炸。
function rewrapHeaders(res) {
  const h = new Headers(res.headers)
  h.delete("content-length")
  h.delete("transfer-encoding")
  h.delete("content-encoding")
  return h
}

export function errorResponse(status, code, message, extra = {}) {
  // Retry-After 必须是**响应头**，不能只塞 body：宿主按头排退避，
  // 缺头时它走自己的指数退避（实测正是 6 次重试拖到 60 秒的土壤）。
  const headers = {}
  const ra = Number(extra?.retry_after)
  if (Number.isFinite(ra) && ra > 0) headers["retry-after"] = String(Math.ceil(ra))
  else if (status === 429 || status === 503) headers["retry-after"] = "5"
  return jsonResponse(status, { error: { message, type: "freemodel_error", code, ...extra } }, headers)
}

function modelsResponse(models) {
  const data = Object.values(models).map((m) => ({
    id: m.id,
    object: "model",
    created: 0,
    owned_by: PROVIDER,
    name: m.name,
  }))
  return jsonResponse(200, { object: "list", data })
}

async function bodyTextOf(input, init) {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.getReader === "function") return new Response(body).text()
  if (input instanceof Request) return input.text()
  return ""
}

// 流式空闲看门狗：上游「首字节后不再吐数据」是 new-api/中转栈常见故障，
// Promise.race 只管首字节不够用（dsh-plugin-dev §4 / C4）。
function withIdleWatchdog(res, idleMs, model) {
  if (!res?.body || typeof ReadableStream !== "function") return res
  const reader = res.body.getReader()
  const encoder = new TextEncoder()
  let timer = null
  let stalled = false
  const arm = (controller) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(async () => {
      stalled = true
      try {
        await reader.cancel()
      } catch {
        // 上游已经断了
      }
      try {
        const payload = {
          error: {
            message: `FreeModel 上游 ${Math.round(idleMs / 1000)} 秒没有新数据（模型 ${model} 挂起），本条流已断开，可重试或换模型`,
            type: "freemodel_error",
            code: CODES.upstreamStalled,
          },
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
      } catch {
        // controller 已关闭
      }
      try {
        controller.close()
      } catch {
        // 已关闭
      }
    }, idleMs)
  }
  const stream = new ReadableStream({
    start(controller) {
      arm(controller)
    },
    async pull(controller) {
      let chunk
      try {
        chunk = await reader.read()
      } catch (error) {
        if (timer) clearTimeout(timer)
        if (!stalled) {
          // 上游中途 RST（ECONNRESET 等）：给客户端一帧可读的 SSE 错误再收尾，
          // 不要让宿主只留一句 “The model stream was interrupted”。
          stalled = true
          try {
            const payload = {
              error: {
                message: `FreeModel 上游在输出途中断开了连接（${error?.message ?? error}），本条回答不完整，可重试`,
                type: "freemodel_error",
                code: CODES.upstreamReset,
              },
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
          } catch {
            // controller 已关闭
          }
          try {
            controller.close()
          } catch {
            // 已关闭
          }
        }
        return
      }
      if (timer) clearTimeout(timer)
      if (stalled) return
      if (chunk.done) {
        try {
          controller.close()
        } catch {
          // 已关闭
        }
        return
      }
      arm(controller)
      try {
        controller.enqueue(chunk.value)
      } catch {
        // 已关闭
      }
    },
    cancel() {
      if (timer) clearTimeout(timer)
      try {
        reader.cancel()
      } catch {
        // 已断开
      }
    },
  })
  return new Response(stream, { status: res.status, headers: rewrapHeaders(res) })
}

// 把一个 Response 的 body 包一层：body 读完/取消/异常时释放并发闸门名额。
// 兜底守卫按「读取活动」续期，不是固定总时长：
//   - 固定 600s（0.4.2 前）：调用方不读 body 时名额被占 10 分钟，3 个就把 provider 卡死。
//     实测峰值从 3 掉到 2。
//   - 固定调小（如 60s）：会把正在正常输出的长流提前放名额 → 反而超发（astra 实测 94s）。
// 正解：每读到一块就续期，只有「压根没人读 / 彻底不动」才在 UNREAD_IDLE_MS 后回收。
// 取值与流式空闲看门狗一致：超过这个时间不动的流，看门狗本来也已经判死了。
const UNREAD_IDLE_MS = 120_000
function withRelease(res, release) {
  if (!res) {
    release()
    return res
  }
  let done = false
  let guard = null
  const fin = () => {
    if (done) return
    done = true
    if (guard) clearTimeout(guard)
    try {
      release()
    } catch {
      // 已释放
    }
  }
  const arm = () => {
    if (done) return
    if (guard) clearTimeout(guard)
    guard = setTimeout(fin, UNREAD_IDLE_MS)
    guard?.unref?.()
  }
  arm()
  if (!res.body || typeof ReadableStream !== "function") {
    fin()
    return res
  }
  const reader = res.body.getReader()
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          fin()
          try {
            controller.close()
          } catch {
            // 已关闭
          }
          return
        }
        arm() // 有进展就续期，长流不会被误回收
        controller.enqueue(chunk.value)
      } catch (error) {
        fin()
        try {
          controller.error(error)
        } catch {
          // 已关闭
        }
      }
    },
    cancel() {
      fin()
      try {
        reader.cancel()
      } catch {
        // 已断开
      }
    },
  })
  return new Response(stream, { status: res.status, headers: rewrapHeaders(res) })
}

// 模型级过载熔断：ES module 单实例，状态放模块级才能跨请求共享
// （网关每次请求可能重建 relay 闭包，放闭包内的 Map 形同虚设——实测 0.3.6 三次 grok 仍各挂 40s）。
const COOLDOWN_MS = 90_000
const RETRY_BUDGET_MS = 35_000 // 整条重试链总时长上限（宿主 55s 硬限，留余量）
const GLOBAL_COOLDOWN = new Map() // model -> 恢复时间戳

// 流式请求的「软错误」：用 200 + 一帧 SSE error 返回。
// 原因（实测 2026-12-10 23:32）：magpie host 对 503 会自动重试（日志 `failed: 503 after 1m0.456s`
// 中间夹着 6 条「熔断中，快速失败」），插件明明毫秒级返回，host 重试 6 次把总耗时拖到 60 秒。
// 200 视为成功，host 不再重试，客户端立刻拿到可读错误帧。
function sseErrorResponse(message, code) {
  const encoder = new TextEncoder()
  const payload = { error: { message, type: "freemodel_error", code } }
  const stream = new ReadableStream({
    start(controller) {
      try {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
      } catch {
        // 已关闭
      }
      try {
        controller.close()
      } catch {
        // 已关闭
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

// 统一出口：流式走 200+SSE 错误帧，非流式走状态码。
// 注意（下面 FALLBACK_CHAIN 的注释有实测数据）：SSE 错误帧**并不能**避免 host 重试，
// host 一样判失败重试 6 次。这里只在降级链全部用尽后作为最后出口——
// 真正避免重试靠的是让请求成功（自动降级），不是靠错误帧的封装形式。
function busyResponse(stream, status, code, message, extra = {}) {
  return stream ? sseErrorResponse(message, code) : errorResponse(status, code, message, extra)
}

// 自动降级链：某模型容量满载时，按此顺序挑一个未熔断的健康模型代答。
// 为什么必须降级而不是回错误（实测 2026-12-10 23:39）：magpie host 对失败响应会重试 6 次
// （503 重试、200+SSE error 帧也判失败重试，日志 `failed: 529 after 57.894s`），
// 每次退避 2~8 秒 → 总耗时 50~60 秒，插件毫秒级熔断也救不了。
// 只有让请求真的成功，host 才不重试。降级并在流首帧标注，透明且用户拿到真答案。
const FALLBACK_CHAIN = ["claude-haiku-5.5", "glm-5.3-flash", "deepseek-v4.1-flash-1017", "gpt-6.2-astra"]
const MAX_FALLBACK = 2

// 在成功 SSE 流最前面插一帧 delta，说明发生了降级（不伪造模型输出，只是系统说明）
function prependNotice(res, notice) {
  if (!notice || !res.body) return res
  const encoder = new TextEncoder()
  const frame = {
    id: "chatcmpl-freemodel-fallback",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: notice }, finish_reason: null }],
  }
  const reader = res.body.getReader()
  let headSent = false
  const stream = new ReadableStream({
    // 用 pull 而不是 start：start 里 while 读完整个上游流会忽略消费者速度、
    // 把整段回答驻留内存，破坏零拷贝透传。pull 按下游需求逐块取，保持背压。
    async pull(controller) {
      if (!headSent) {
        headSent = true
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
        return
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        // 绝不静默 close（那会把中断吞成「正常结束」= A1 灾难）：给一帧可读错误再收尾
        try {
          const payload = {
            error: {
              message: `降级后的回答中途被上游中断：${error?.message ?? error}。已收到的内容有效，重新发送可重试。`,
              type: "freemodel_error",
              code: CODES.upstreamReset,
            },
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
        } catch {
          // 队列已关闭
        }
        try {
          controller.close()
        } catch {
          // 已关闭
        }
      }
    },
    cancel() {
      try {
        reader.cancel()
      } catch {
        // 已关闭
      }
    },
  })
  return new Response(stream, { status: res.status, headers: rewrapHeaders(res) })
}

// 非流式降级也要告知：把说明并入正文，否则用户不知道换了模型
function noticeInJson(textBody, notice) {
  if (!notice) return textBody
  try {
    const parsed = JSON.parse(textBody)
    const choice = parsed?.choices?.[0]
    if (typeof choice?.message?.content === "string") {
      choice.message.content = `${notice}${choice.message.content}`
      return JSON.stringify(parsed)
    }
  } catch {
    // 不是 JSON 就原样返回
  }
  return textBody
}

// 上游并发闸门：**必须放模块级**。
// 实测 2026-12-11：index.mjs 的 loader() 每次请求都 createRelay 一个新实例，
// 闸门放闭包内时「每请求新建 relay」峰值并发 = 6（突破免费档 3 硬限），
// 共用实例才 = 3。放闭包内等于没有闸门 —— 这是 ECONNRESET 风暴的成因之一。
// 按账号 key 隔离（免费档 3 并发是「每账号」硬限，多账号各自 3）。
const GATES = new Map() // accountKey -> { inflight, waiters, acquire }
const QUEUE_MAX_WAIT_MS = 45_000 // 宿主工具 55s 硬限，排太久不如直接告诉客户端稍后重试

function makeGate(maxInflight) {
  let inflight = 0
  const waiters = []
  // 每次 acquire 返回**独立的一次性** release：共享闭包若被重复调用，
  // inflight 会变负数，闸门从此永久超发（免费档 3 并发硬限会被打穿）。
  // 当前 send() 没有重复释放路径，这是防御性加固，避免以后改出回归。
  const makeRelease = () => {
    let used = false
    return () => {
      if (used) return
      used = true
      inflight -= 1
      const next = waiters.shift()
      if (next) next()
    }
  }
  async function acquire(signal) {
    if (inflight < maxInflight) {
      inflight += 1
      return makeRelease()
    }
    // R18-1: 宿主可能交来一个**已经 abort** 的 signal（用户点了停止、回合已被 deadline 掐断、
    // 或上游在排队期间就被取消）。`addEventListener("abort")` 对已发生的事件不会回调，
    // 于是这个请求会一路排到 QUEUE_MAX_WAIT_MS（45 s）才以 QueueTimeoutError 收场：
    // 用户早就放弃了，却还占着并发槽的队位。排队前先看 signal 状态，立刻退出。
    if (signal?.aborted) throw Object.assign(new Error("aborted before queueing"), { name: "AbortError" })
    const queuedAt = Date.now()
    await new Promise((resolve, reject) => {
      const waiter = () => {
        cleanup()
        inflight += 1
        resolve()
      }
      const onAbort = () => {
        cleanup()
        const at = waiters.indexOf(waiter)
        if (at >= 0) waiters.splice(at, 1)
        reject(Object.assign(new Error("aborted while queued"), { name: "AbortError" }))
      }
      const timer = setTimeout(() => {
        cleanup()
        const at = waiters.indexOf(waiter)
        if (at >= 0) waiters.splice(at, 1)
        reject(Object.assign(new Error(`waited ${Date.now() - queuedAt}ms for a slot`), { name: "QueueTimeoutError" }))
      }, QUEUE_MAX_WAIT_MS)
      timer?.unref?.()
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
      }
      signal?.addEventListener?.("abort", onAbort, { once: true })
      waiters.push(waiter)
    })
    return makeRelease()
  }
  return acquire
}

function gateFor(accountKey, maxInflight) {
  const existing = GATES.get(accountKey)
  if (existing) return existing
  const acquire = makeGate(maxInflight)
  GATES.set(accountKey, acquire)
  return acquire
}

export function createRelay({ getAuth, fetchImpl = globalThis.fetch, catalog, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), onEvent = null, maxInflight = 3, cooldownStore = GLOBAL_COOLDOWN, gateStore = null, ttfbMs = 25_000 } = {}) {
  // Stream-only header watchdog, overridable so tests can prove the choice without waiting 25 s.
  // Non-positive / non-finite falls back to the default (an empty option is not "0 = disabled").
  const TTFB_LIMIT_MS = Number.isFinite(Number(ttfbMs)) && Number(ttfbMs) > 0 ? Number(ttfbMs) : 25_000
  const note = (message, level = "warn") => {
    try {
      onEvent?.(message, level)
    } catch {
      // 日志通道异常不影响转发
    }
  }
  const cooldown = cooldownStore
  const cooldownLeft = (model) => Math.max(0, (cooldown.get(model) ?? 0) - Date.now())

  return async function relayFetch(input, init = {}) {
    let auth = null
    try {
      auth = await getAuth()
    } catch (error) {
      return errorResponse(503, CODES.upstreamUnavailable, `读取 FreeModel 登录态失败：${error?.message ?? error}`)
    }
    const key = keyOf(auth)
    if (!key) return errorResponse(401, CODES.signInRequired, "还没有登录 FreeModel（粘贴 fm_ 密钥或邮箱密码登录）")

    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : (input?.url ?? "")
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const full = new URL(url, ORIGIN)
    const path = full.pathname
    const search = full.search

    // magpie 的 model 列表：优先用缓存的 /v1/models，离线兜底内置 6 个免费模型
    if (/\/models\/?$/u.test(path) && method === "GET") {
      const cached = catalog?.current?.()
      return modelsResponse(cached && Object.keys(cached).length > 0 ? cached : modelsForProvider())
    }

    if (!/\/chat\/completions\/?$/u.test(path) || method !== "POST") {
      return errorResponse(501, CODES.notImplemented, `本插件只反代 /chat/completions 与 /models，收到 ${method} ${path}`)
    }

    let text = await bodyTextOf(input, init)
    let body = {}
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      return errorResponse(400, CODES.invalidRequest, `请求体不是合法 JSON：${String(text).slice(0, 160)}`)
    }
    const rawModel = String(body?.model ?? "").trim()
    const originalModel = stripModelPrefix(rawModel)
    let model = originalModel
    if (!model) return errorResponse(400, CODES.invalidRequest, "请求里没有 model")
    if (rawModel !== model) {
      body.model = model
    }
    const stream = body?.stream === true
    // 流式默认索取 usage：OpenAI 兼容上游只有在 stream_options.include_usage 时才在末帧发 usage。
    // 不给这个参数，宿主的用量账本对每条流式请求都记 in=0/out=0
    // （实测 usage.jsonl：195 条 200 里 175 条零 token，而带该参数上游立刻返回真实 usage）。
    // 只在调用方没显式设置时注入，不覆盖调用方的选择。
    if (stream && body.stream_options === undefined) {
      body = { ...body, stream_options: { include_usage: true } }
      text = JSON.stringify(body)
    }
    // 降级链累计说明：切换过模型时在成功流首帧告知用户
    let fallbackNotice = null

    // 挑一个未熔断的健康替代模型
    const triedModels = new Set([model])
    const pickFallback = (exclude) =>
      FALLBACK_CHAIN.find((m) => m !== exclude && !triedModels.has(m) && cooldownLeft(m) === 0) ?? null
    // 切到替代模型：改写请求体并重发（depth 限制最多 2 跳）
    const switchTo = (alt, reason, depth) => {
      note(`模型 ${model} 不可用（${reason}），自动降级到 ${alt}`)
      fallbackNotice = `⚠️ 模型 ${model} 上游暂时不可用（${reason}），已自动改用 ${alt} 回答。\n\n`
      model = alt
      triedModels.add(alt)
      currentBody = { ...currentBody, model: alt }
      outBody = JSON.stringify(currentBody)
      return send(1, depth + 1)
    }

    // 可变的请求体：empty_answer 重试时会把 max_tokens 抬到 256
    let currentBody = body
    let outBody = rawModel === model ? text : JSON.stringify(body)
    const MIN_TOKENS_FOR_REASONING = 256

    const headers = {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept: stream ? "text/event-stream" : "application/json",
      "user-agent": `magpie-freemodel/${PLUGIN_VERSION}`,
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const requestStartedAt = Date.now()

    // 统一响应处理：重试 / 错误映射 / 透传
    // 实测坑：freemodel.in 的 glm-5.3-flash 等线路过载时返回 200 + {"error":{code:"empty_answer"}}
    // （非流式与流式都是这个 JSON 错误体，流式时 content-type 是 application/json 而不是 text/event-stream），
    // 客户端会误判成「200 但没有回答」。这里识别它并重试一次，再失败就返回明确错误。
    const sleep = sleepImpl

    async function send(attempt = 1, depth = 0) {
      // 熔断检查：该模型刚被标记为过载 —— 优先降级到健康模型，而不是回错误
      const cooling = cooldownLeft(model)
      if (cooling > 0) {
        const alt = depth < MAX_FALLBACK ? pickFallback(model) : null
        if (alt) return switchTo(alt, `熔断中，剩 ${Math.ceil(cooling / 1000)}s`, depth)
        note(`模型 ${model} 熔断中（剩 ${Math.ceil(cooling / 1000)}s），快速失败`)
        return busyResponse(
          stream,
          503,
          CODES.upstreamBusy,
          `模型 ${model} 上游容量满载，插件已临时熔断 ${Math.ceil(cooling / 1000)} 秒；`
            + `这是站点侧过载，不是账号或插件问题。换 claude-haiku-5.5 / glm-5.3-flash / deepseek-v4.1-flash-1017 通常立刻可用`,
          { retry_after: Math.ceil(cooling / 1000) },
        )
      }
      // 总时长预算：重试链累计超时就停，绝不撞宿主 55s 硬限产生 400s 那种灾难
      if (Date.now() - requestStartedAt > RETRY_BUDGET_MS) {
        note(`模型 ${model} 重试累计超过 ${RETRY_BUDGET_MS / 1000}s，停止重试`)
        return errorResponse(
          504,
          CODES.upstreamStalled,
          `FreeModel 上游持续过载/无响应，重试累计已超过 ${RETRY_BUDGET_MS / 1000} 秒，已停止（避免卡住整条会话）；`
            + `请稍后重试或换 claude-haiku-5.5 / glm-5.3-flash`,
          { retry_after: 10 },
        )
      }
      // TTFB 超时：上游过载时实测会先挂 70 秒才回 503，熔断拿到响应才生效，
      // 因此必须在「等响应头」阶段就限时断开。拿到响应头后立刻 clearTimeout，
      // body 交给 idle watchdog，不误伤正常慢流（grok 正常整条流可达 30~90 秒）。
      let res
      let release
      const acquire = gateStore ? gateStore(maxInflight) : gateFor(key, maxInflight)
      try {
        release = await acquire(signal)
      } catch (error) {
        if (signal?.aborted) return errorResponse(499, CODES.clientCanceled, "客户端已取消请求（等待并发名额）")
        if (String(error?.name) === "QueueTimeoutError") {
          return errorResponse(503, CODES.upstreamBusy, "FreeModel 并发名额排队超时，请稍后重试", { retry_after: 5 })
        }
        return errorResponse(503, CODES.upstreamUnavailable, `等待上游并发名额失败：${error?.message ?? error}`)
      }
      // 上游计时只覆盖实际派发后的等待，不把本地排队算成模型过载。
      // The TTFB watchdog only exists for streaming: an SSE call must send response headers before
      // it can stream, so 25 s of silence really is a hang. A NON-stream call produces the entire
      // answer before sending headers (the file budget above records 40 s for astra), so arming
      // 25 s there aborted healthy answers, cooled the model down for 90 s and re-sent the whole
      // prompt to a fallback model — double generation for one answer (audit R17-1).
      const TTFB_MS = TTFB_LIMIT_MS
      const ttfb = stream ? new AbortController() : null
      const ttfbTimer = ttfb
        ? setTimeout(
          () => ttfb.abort(Object.assign(new Error(`等待上游响应头超过 ${TTFB_MS / 1000}s`), { name: "TTFBTimeout" })),
          TTFB_MS,
        )
        : null
      ttfbTimer?.unref?.()
      const signals = []
      if (ttfb) signals.push(ttfb.signal)
      if (signal) signals.push(signal)
      if (!stream && typeof AbortSignal?.timeout === "function") signals.push(AbortSignal.timeout(NONSTREAM_TIMEOUT_MS))
      const upstreamSignal = typeof AbortSignal?.any === "function"
        ? (signals.length ? AbortSignal.any(signals) : undefined)
        : (signal ?? ttfb?.signal)
      try {
        res = await fetchImpl(`${BASE}/chat/completions${search}`, {
          method: "POST",
          headers,
          body: outBody,
          signal: upstreamSignal,
          redirect: "manual",
        })
        clearTimeout(ttfbTimer) // 响应头已到，取消 TTFB 定时器；body 由 idle watchdog 接管
      } catch (error) {
        clearTimeout(ttfbTimer)
        release?.()
        if (signal?.aborted) return errorResponse(499, CODES.clientCanceled, "客户端已取消请求")
        const name = String(error?.name ?? "")
        // TTFB 超时 = 上游挂起不响应头，通常就是过载前兆：熔断模型 + 立刻返回
        if (name === "TTFBTimeout") {
          cooldown.set(model, Date.now() + COOLDOWN_MS)
          note(`模型 ${model} 等待响应头超 ${TTFB_MS / 1000}s，疑似过载，熔断 ${COOLDOWN_MS / 1000}s`)
          // 与 overload 一致：先降级，别回错误（回错误 host 会重试 6 次拖到 60 秒）
          const alt = depth < MAX_FALLBACK ? pickFallback(model) : null
          if (alt) return switchTo(alt, `${TTFB_MS / 1000}s 未返回响应头`, depth)
          return busyResponse(
            stream,
            504,
            CODES.upstreamBusy,
            `模型 ${model} 上游 ${TTFB_MS / 1000} 秒没有返回响应头（站点侧过载/挂起），插件已熔断 ${COOLDOWN_MS / 1000} 秒；`
              + `不是账号或插件问题，换 claude-haiku-5.5 / glm-5.3-flash 通常立刻可用`,
            { retry_after: COOLDOWN_MS / 1000 },
          )
        }
        if (name === "TimeoutError" || name === "AbortError") {
          return errorResponse(
            504,
            CODES.upstreamStalled,
            `FreeModel 上游 ${Math.round(NONSTREAM_TIMEOUT_MS / 1000)} 秒没有回完整响应（模型 ${model} 挂起），已断开`,
          )
        }
        // 站点在「建连/派发阶段」直接 RST（ECONNRESET、socket closed unexpectedly）时，
        // 上游一个 token 都没产出、也没计费 —— 属于可安全重发的一类（实测 22:15 一轮
        // 连续 6 条全挂在同一个 40 秒窗口里，重试就能过去）。超时不在此列。
        const text = String(error?.message ?? error)
        const resetLike = /ECONNRESET|ECONNREFUSED|EPIPE|socket (connection )?(was )?closed|socket hang up|connection reset/i.test(text)
        if (resetLike && attempt < 3) {
          const wait = attempt === 1 ? 600 : 1800
          note(`FreeModel 建连被重置（第 ${attempt} 次，${text}），${wait}ms 后重试`)
          await sleep(wait)
          return send(attempt + 1, depth)
        }
        note(`FreeModel 连接失败：${text}`)
        return errorResponse(
          503,
          resetLike ? CODES.upstreamReset : CODES.upstreamUnavailable,
          resetLike
            ? `FreeModel 站点在建连阶段重置了连接（连续 ${attempt} 次，通常是站点侧 1~2 分钟的窗口性断连）：${text}`
            : `连接 freemodel.in 失败：${text}`,
          { retry_after: resetLike ? 5 : undefined },
        )
      }

      const ctype = String(res.headers.get("content-type") || "")
      const isSse = /text\/event-stream/i.test(ctype)

      // 真 SSE 且 2xx：原样透传（零拷贝），只加空闲看门狗；名额随 body 结束释放
      // 发生过降级时在最前面插一帧说明（透明告知用户实际用了哪个模型）
      if (isSse && res.ok) {
        return withRelease(prependNotice(withIdleWatchdog(res, STREAM_IDLE_MS, model), fallbackNotice), release)
      }

      // 错误体读取限时：实测上游过载时先回 503 响应头，再挂 ~59 秒才吐错误体。
      // 成功 SSE 已在上面短路返回，这里只剩非 2xx / 200+JSON，8 秒足够，超时按过载熔断。
      const ERROR_BODY_MS = 8_000
      let bodyTimer = null
      const bodyGuard = new Promise((resolve) => {
        bodyTimer = setTimeout(() => resolve({ __timeout: true }), ERROR_BODY_MS)
        bodyTimer?.unref?.()
      })
      const bodyResult = await Promise.race([
        // Keep the read error. Swallowing it into "" made a 200 whose body died mid-transfer look
        // like a successful empty answer: no error branch fires and the 200 falls through below
        // (audit R17-2 — the A1 disaster the file's own error rules forbid).
        res.text().then((t) => ({ text: t })).catch((e) => ({ text: "", readError: e })),
        bodyGuard,
      ])
      clearTimeout(bodyTimer)
      release?.()
      if (bodyResult.readError) {
        const why = String(bodyResult.readError?.message ?? bodyResult.readError)
        note(`模型 ${model} 响应体读取中断（${res.status}）：${why}`)
        return busyResponse(
          stream,
          503,
          CODES.upstreamReset,
          `FreeModel 上游回了响应头但响应体传输中断（${why}）；这是连接问题，不是账号或插件问题，重试一次通常就好`,
          { retry_after: 5 },
        )
      }
      if (bodyResult.__timeout) {
        cooldown.set(model, Date.now() + COOLDOWN_MS)
        note(`模型 ${model} 错误体读取超 ${ERROR_BODY_MS / 1000}s（${res.status}），按过载熔断`)
        const alt = depth < MAX_FALLBACK ? pickFallback(model) : null
        if (alt) return switchTo(alt, `响应后卡住不返回详情（${res.status}）`, depth)
        return busyResponse(
          stream,
          503,
          CODES.upstreamBusy,
          `模型 ${model} 上游响应后卡住不返回错误详情（站点侧 ${res.status} 过载），插件已熔断 ${COOLDOWN_MS / 1000} 秒；`
            + `不是账号或插件问题，换 claude-haiku-5.5 / glm-5.3-flash 通常立刻可用`,
          { retry_after: COOLDOWN_MS / 1000 },
        )
      }
      const textBody = bodyResult.text ?? ""
      let parsed = null
      try {
        parsed = textBody ? JSON.parse(textBody) : null
      } catch {
        parsed = null
      }
      const code = String(parsed?.error?.code ?? "")
      // 成功响应没有 error 字段，旧代码把 message 兜底成**整个正文**，再拿它做错误关键词匹配：
      // 模型答案里出现 "capacity" / "overloaded" / "no content"（问服务器容量、答"无内容"都会命中）
      // 就被误判成过载/空答案 → 熔断 + 降级 + 重试，白烧额度还答非所问。
      // 错误关键词只允许在「非 2xx 或确实带 error 体」时参与匹配。
      const hasErrorBody = !res.ok || Boolean(parsed?.error)
      const message = String(parsed?.error?.message ?? (hasErrorBody ? textBody : "")).slice(0, 400)

      // 上游过载空答案：200 或流式空体都算
      // 注意：不要把 overloaded/overloaded_error 归到这里——那是容量满载，抬 max_tokens 重试没用，
      // 由下面的 modelOverloaded 分支单独熔断处理。
      const emptyAnswer = hasErrorBody
        && (code === "empty_answer"
          || /no answer|no response|no content|returned no answer/i.test(message))
      if (emptyAnswer) {
        if (attempt < 2) {
          // 实测（2026-12-07）：glm-5.3-flash 是推理型，max_tokens≤12 时预算全给 reasoning，
          // 正文为空 → 上游报 empty_answer。此时把 max_tokens 抬到 256 再试，通常立刻正常。
          // 这是唯一允许对 chat/completions 重试的情形：上游明确「没有产出答案」，未计费。
          const asked = Number(currentBody?.max_tokens ?? currentBody?.max_completion_tokens ?? 0)
          if (!Number.isFinite(asked) || asked < MIN_TOKENS_FOR_REASONING) {
            currentBody.max_tokens = MIN_TOKENS_FOR_REASONING
            delete currentBody.max_completion_tokens
            outBody = JSON.stringify(currentBody)
          }
          await sleep(1200)
          return send(attempt + 1, depth)
        }
        return errorResponse(
          429,
          "empty_answer",
          `模型 ${model} 返回了空回答（上游 empty_answer）：推理型模型把 max_tokens 全用在思考上了，`
            + `插件已自动把 max_tokens 抬到 ${MIN_TOKENS_FOR_REASONING} 重试仍为空，请稍后重试或换模型`,
          { retry_after: 10 },
        )
      }

      const errType = String(parsed?.error?.type ?? "")

      // 【最高优先级】模型级容量满载（overloaded）——绝不重试。
      // 实测 2026-12-10 grok-4.7 持续回 503 {"code":"overloaded","message":"...at peak capacity. Please retry shortly."}
      // 6/6 全过载。此前误把 "Please retry" 当"可重试断流"重试 3 次，每次上游挂 4~100s，
      // 叠加到 400s 撞穿宿主硬限。正解：熔断该模型 + 快速失败 + 建议换模型。
      // 上游 overloading 时重试不会更快恢复，只会浪费并发名额和拖垮会话。
      const modelOverloaded = hasErrorBody
        && (code === "overloaded"
          || errType === "overloaded_error"
          || /at peak capacity|capacity|overloaded|temporarily unavailable|engine is temporarily at peak/i.test(message))
      if (modelOverloaded) {
        cooldown.set(model, Date.now() + COOLDOWN_MS)
        note(`模型 ${model} 容量满载（${res.status} ${code}），熔断 ${COOLDOWN_MS / 1000}s：${message}`)
        // 关键：优先自动降级到健康模型。回错误会被 magpie host 重试 6 次拖到 60 秒。
        const alt = depth < MAX_FALLBACK ? pickFallback(model) : null
        if (alt) return switchTo(alt, `上游容量满载 ${res.status}`, depth)
        return busyResponse(
          stream,
          503,
          CODES.upstreamBusy,
          `模型 ${model} 上游容量满载（站点侧 ${res.status} overloaded）——不是账号或插件问题，重试也不会更快恢复。`
            + `插件已临时熔断该模型 ${COOLDOWN_MS / 1000} 秒，请在模型列表换 claude-haiku-5.5 / glm-5.3-flash / deepseek-v4.1-flash-1017；`
            + `稍后再回来用它：${message}`,
          { retry_after: COOLDOWN_MS / 1000 },
        )
      }

      // 上游偶发断流：实测 glm-5.3-flash 约 1/6 概率在**首字节前**就回
      // 502 {"error":{"message":"The model stream was interrupted. Please retry."}}
      // 此时上游零输出、未计费，重试一次完全安全（实测重试后基本立刻成功）。
      // 注意：上面 modelOverloaded 已拦截所有容量满的情形，这里的 "please retry" 只剩真断流。
      const upstreamSaysRetry = !isSse
        && res.status >= 500
        && /stream (was )?interrupted|please retry|try again|overloaded|temporarily (unavailable|at peak)|at peak|server (is )?busy|too busy|capacity/i.test(message)
      if (upstreamSaysRetry && attempt < 3) {
        const wait = attempt === 1 ? 1200 : 2500
        note(`FreeModel 上游 ${res.status}（${code || "5xx"}）零输出：${message}，${wait}ms 后重试（第 ${attempt} 次）`)
        await sleep(wait)
        return send(attempt + 1, depth)
      }
      if (upstreamSaysRetry) {
        note(`FreeModel 上游 ${res.status} 连续 ${attempt} 次拒绝：${message}`)
        // 回错误会被宿主重试 6 次拖到 ~60s；先试降级（与过载分支同一策略）
        const altRetry = depth < MAX_FALLBACK ? pickFallback(model) : null
        if (altRetry) return switchTo(altRetry, `连续 ${attempt} 次断流 ${res.status}`, depth)
        return errorResponse(
          503,
          CODES.upstreamBusy,
          `FreeModel 站点侧连续三次拒绝（${message}）——这是上游容量/断流问题，不是账号或插件问题；先换 claude-haiku-5.5 或 glm-5.3-flash 通常就好`,
          { retry_after: 10 },
        )
      }

      if (res.status >= 500) {
        note(`FreeModel 上游 ${res.status}：${message}`)
        const alt5xx = depth < MAX_FALLBACK ? pickFallback(model) : null
        if (alt5xx) return switchTo(alt5xx, `上游 ${res.status}`, depth)
        return errorResponse(
          503,
          CODES.upstreamUnstable,
          `FreeModel 上游 ${res.status}（不是本机问题，站点侧偶发断流，重试通常就好）：${message}`,
          { retry_after: 3 },
        )
      }

      // HTTP 200 但带 error 体（其它情况）
      if (res.status === 200 && parsed?.error) {
        const alt200 = depth < MAX_FALLBACK ? pickFallback(model) : null
        if (alt200) return switchTo(alt200, `HTTP 200 带错误体（${code || "unknown"}）`, depth)
        return errorResponse(502, CODES.upstreamError, `FreeModel 返回了错误体（HTTP 200）：${message}`)
      }

      if (res.ok) {
        return new Response(noticeInJson(textBody, fallbackNotice), {
          status: 200,
          headers: { "content-type": ctype || "application/json; charset=utf-8" },
        })
      }

      if (res.status === 401) {
        return errorResponse(401, CODES.sessionExpired, `FreeModel 不认这个 Key（可能被吊销/轮换）：${message}`)
      }

      // 上游有时只把码写在 message 里（error.code 为 null），只认 code 会漏翻：
      // 403 原样透出去会被宿主当「模型级不支持」搁置该模型，用户看到的是莫名其妙的不可用。
      const telegramRequired = code === CODES.telegramRequired
        || /telegram[_ ]?verification[_ ]?required|verify (your )?telegram|telegram verification/i.test(message)
      if (res.status === 403 && telegramRequired) {
        return errorResponse(
          429,
          CODES.telegramRequired,
          "FreeModel 要求先完成 Telegram 验证才解锁每月 100 万免费 tokens："
            + "打开插件工具 `unlock` 拿验证深链（@FreeModels_bbot），验证后本插件自动恢复。",
          { retry_after: 60 },
        )
      }

      if (res.status === 403 && code === "upgrade_required") {
        return errorResponse(
          429,
          "upgrade_required",
          `模型 ${model} 不在免费档（当前免费档：${FREE_MODELS.map((m) => m.id).join(" / ")}）：${message}`,
          { retry_after: 300 },
        )
      }

      // R18-4: 额度耗尽是终局状态，跟「30 RPM 限流」不是一回事。上游 2026-12-12 的文案
      // 「Your free 1M tokens are used up. Your next free claim opens on ...」被旧代码一律映射成
      // 429 rate_limited + retry_after，宿主看到限流会继续重试，白等 60 秒也拿不到 token。
      // 用文案识别成 quota_exhausted，并给出上游明示的下次开放时间；不带 retry_after。
      const quotaExhausted = /free 1m tokens are used up|tokens are used up|free quota (?:has been )?exhausted|next free claim opens/i.test(message)
      if (quotaExhausted) {
        const res402 = errorResponse(402, CODES.quotaExhausted, `FreeModel 免费额度已用完：${message}`, {
          quotaExhausted: true,
        })
        // 402 不是 429，errorResponse 不会自动塞 retry-after；显式删掉上游可能带的头，
        // 免得宿主照着重试（quota 是终局，只有下次 claim 日才有意义）。
        res402.headers.delete("retry-after")
        res402.headers.set("x-magpie-sign-in", "kept")
        return res402
      }

      if (res.status === 429) {
        const raRaw = String(res.headers.get("retry-after") ?? "").trim()
        const raSeconds = /^\d+(?:\.\d+)?$/u.test(raRaw)
          ? Number(raRaw)
          : Number.isFinite(Date.parse(raRaw))
            ? Math.max(0, (Date.parse(raRaw) - Date.now()) / 1000)
            : 5
        return errorResponse(429, CODES.rateLimited, `FreeModel 限流（免费档 30 RPM / 400K TPM / 3 并发）：${message}`, {
          retry_after: Math.min(300, Math.max(1, raSeconds || 5)),
        })
      }

      if (res.status === 402) {
        const res402 = errorResponse(402, CODES.quotaExhausted, `FreeModel 额度不足：${message}`, {
          quotaExhausted: true,
        })
        // R19-5: kept 必须写响应头，宿主不读 body 里的 xMagpieSignIn。
        res402.headers.delete("retry-after")
        res402.headers.set("x-magpie-sign-in", "kept")
        return res402
      }

      return jsonResponse(res.status, parsed ?? { error: { message, type: "freemodel_error", code: "upstream_error" } })
    }

    return send()
  }
}

// 模型目录缓存：TTL 10min / 失败短 TTL 30s / inflight 去重（dsh-plugin-dev §5）
export function createCatalog({ fetchImpl = globalThis.fetch, ttlMs = 10 * 60_000, failTtlMs = 30_000, now = () => Date.now() } = {}) {
  let cache = { at: 0, models: null, key: "", failed: false }
  let inflight = null
  let inflightKey = ""

  async function load(key) {
    try {
      const res = await fetchImpl(`${BASE}/models`, {
        headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": `magpie-freemodel/${PLUGIN_VERSION}` },
      })
      if (!res.ok) {
        cache = { ...cache, at: now(), key, failed: true, models: cache.key === key ? cache.models : undefined }
        return cache.models
      }
      const json = await res.json()
      const list = Array.isArray(json?.data) ? json.data : []
      const out = Object.create(null)
      for (const m of list) {
        const entry = modelEntryFromApi(m)
        if (entry && !["__proto__", "prototype", "constructor"].includes(entry.id)) out[entry.id] = entry
      }
      if (Object.keys(out).length > 0) {
        cache = { at: now(), models: out, key, failed: false }
        return out
      }
      cache = { ...cache, at: now(), key, failed: true, models: cache.key === key ? cache.models : undefined }
      return cache.models
    } catch {
      cache = { ...cache, at: now(), key, failed: true, models: cache.key === key ? cache.models : undefined }
      return cache.models
    }
  }
  async function read(key) {
    if (!key) return null
    const ttl = cache.failed ? failTtlMs : ttlMs
    if (cache.models && cache.key === key && now() - cache.at < ttl) return cache.models
    // 失败短 TTL 必须在「没有缓存模型」时也生效：否则命中判断被 cache.models 短路，
    // 上游挂掉时每个请求都重拉一次 /v1/models（loader 每请求预热 → 实测 5 次 read = 5 次上游调用）。
    if (cache.failed && cache.key === key && now() - cache.at < failTtlMs) return cache.models
    // 并发请求共享同一次拉取，避免 loader 里的预热把 /v1/models 打爆
    if (inflight && inflightKey === key) return inflight
    const myKey = key
    inflightKey = myKey
    const p = load(myKey).finally(() => {
      // 只清自己那次：多账号交替时别把别人的 inflight 抹掉
      if (inflight === p) {
        inflight = null
        inflightKey = ""
      }
    })
    inflight = p
    return p
  }

  return { read, current: () => cache.models }
}

