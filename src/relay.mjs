// OpenAI 兼容反代：把 magpie 的 /chat/completions 请求原样打到 https://freemodel.in/v1
//
// 实测的错误面（2026-12-07）：
//   401 invalid key            -> 登录失效
//   403 telegram_verification_required -> 需要 TG 验证才解锁 1M 免费额度
//   429 -> 免费档 30 RPM / 400K TPM / 3 并发
//   某模型免费档不可用： 403 permission_error upgrade_required

import { ORIGIN, BASE, PROVIDER, modelsForProvider, modelEntryFromApi, stripModelPrefix } from "./context.mjs"
import { keyOf } from "./auth.mjs"

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  upstreamUnavailable: "upstream_unavailable",
  upstreamError: "upstream_error",
  rateLimited: "rate_limited",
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

export function errorResponse(status, code, message, extra = {}) {
  return jsonResponse(status, { error: { message, type: "freemodel_error", code, ...extra } })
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

export function createRelay({ getAuth, fetchImpl = globalThis.fetch, catalog, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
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

    const text = await bodyTextOf(input, init)
    let body = {}
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      return errorResponse(400, CODES.invalidRequest, `请求体不是合法 JSON：${String(text).slice(0, 160)}`)
    }
    const rawModel = String(body?.model ?? "").trim()
    const model = stripModelPrefix(rawModel)
    if (!model) return errorResponse(400, CODES.invalidRequest, "请求里没有 model")
    if (rawModel !== model) {
      body.model = model
    }
    const stream = body?.stream === true

    // 可变的请求体：empty_answer 重试时会把 max_tokens 抬到 256
    let currentBody = body
    let outBody = rawModel === model ? text : JSON.stringify(body)
    const MIN_TOKENS_FOR_REASONING = 256

    const headers = {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept: stream ? "text/event-stream" : "application/json",
      "user-agent": "magpie-freemodel/0.2",
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

    // 统一响应处理：重试 / 错误映射 / 透传
    // 实测坑：freemodel.in 的 glm-5.3-flash 等线路过载时返回 200 + {"error":{code:"empty_answer"}}
    // （非流式与流式都是这个 JSON 错误体，流式时 content-type 是 application/json 而不是 text/event-stream），
    // 客户端会误判成「200 但没有回答」。这里识别它并重试一次，再失败就返回明确错误。
    const sleep = sleepImpl

    async function send(attempt = 1) {
      let res
      try {
        res = await fetchImpl(`${BASE}/chat/completions${search}`, {
          method: "POST",
          headers,
          body: outBody,
          signal,
          redirect: "manual",
        })
      } catch (error) {
        if (signal?.aborted) return errorResponse(499, CODES.clientCanceled, "客户端已取消请求")
        if (attempt < 2) {
          await sleep(1200)
          return send(attempt + 1)
        }
        return errorResponse(503, CODES.upstreamUnavailable, `连接 freemodel.in 失败：${error?.message ?? error}`)
      }

      const ctype = String(res.headers.get("content-type") || "")
      const isSse = /text\/event-stream/i.test(ctype)

      // 真 SSE 且 2xx：原样透传，不读流
      if (isSse && res.ok) return res

      const textBody = await res.text().catch(() => "")
      let parsed = null
      try {
        parsed = textBody ? JSON.parse(textBody) : null
      } catch {
        parsed = null
      }
      const code = String(parsed?.error?.code ?? "")
      const message = String(parsed?.error?.message ?? textBody ?? "").slice(0, 400)

      // 上游过载空答案：200 或流式空体都算
      const emptyAnswer = code === "empty_answer"
        || code === "overloaded_error"
        || /no answer|no response|no content|returned no answer/i.test(message)
      if (emptyAnswer) {
        if (attempt < 2) {
          // 实测（2026-12-07）：glm-5.3-flash 是推理型，max_tokens≤12 时预算全给 reasoning，
          // 正文为空 → 上游报 empty_answer。此时把 max_tokens 抬到 256 再试，通常立刻正常。
          const asked = Number(currentBody?.max_tokens ?? currentBody?.max_completion_tokens ?? 0)
          if (!Number.isFinite(asked) || asked < MIN_TOKENS_FOR_REASONING) {
            currentBody.max_tokens = MIN_TOKENS_FOR_REASONING
            delete currentBody.max_completion_tokens
            outBody = JSON.stringify(currentBody)
          }
          await sleep(1200)
          return send(attempt + 1)
        }
        return errorResponse(
          429,
          "empty_answer",
          `模型 ${model} 返回了空回答（上游 empty_answer）：推理型模型把 max_tokens 全用在思考上了，`
            + `插件已自动把 max_tokens 抬到 ${MIN_TOKENS_FOR_REASONING} 重试仍为空，请稍后重试或换模型`,
          { retry_after: 10 },
        )
      }

      // 上游 5xx：重试一次再透传
      if (res.status >= 500 && attempt < 2) {
        await sleep(1500)
        return send(attempt + 1)
      }

      // HTTP 200 但带 error 体（其它情况）
      if (res.status === 200 && parsed?.error) {
        return errorResponse(502, "upstream_error", `FreeModel 返回了错误体（HTTP 200）：${message}`)
      }

      if (res.ok) {
        return new Response(textBody, {
          status: 200,
          headers: { "content-type": ctype || "application/json; charset=utf-8" },
        })
      }

      if (res.status === 401) {
        return errorResponse(401, CODES.sessionExpired, `FreeModel 不认这个 Key（可能被吊销/轮换）：${message}`)
      }

      if (res.status === 403 && code === CODES.telegramRequired) {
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
          `模型 ${model} 不在免费档（免费档只有 GPT-6.2 Astra / GPT-6 Luna / Claude Haiku 5.5 / GLM-5.3 Flash / DeepSeek V4.1 Flash / Grok 4.7）：${message}`,
          { retry_after: 300 },
        )
      }

      if (res.status === 429) {
        return errorResponse(429, CODES.rateLimited, `FreeModel 限流（免费档 30 RPM / 400K TPM / 3 并发）：${message}`, {
          retry_after: Number(res.headers.get("retry-after")) || 5,
        })
      }

      if (res.status === 402) {
        return errorResponse(429, CODES.rateLimited, `FreeModel 额度不足：${message}`, { retry_after: 60 })
      }

      return jsonResponse(res.status, parsed ?? { error: { message, type: "freemodel_error", code: "upstream_error" } })
    }

    return send()
  }
}

// 模型目录缓存：auth 时拉一次 /v1/models，provider.models() 直接用
export function createCatalog({ fetchImpl = globalThis.fetch, ttlMs = 10 * 60_000, now = () => Date.now() } = {}) {
  let cache = { at: 0, models: null, key: "" }

  async function read(key) {
    if (!key) return null
    if (cache.models && cache.key === key && now() - cache.at < ttlMs) return cache.models
    try {
      const res = await fetchImpl(`${BASE}/models`, {
        headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": "magpie-freemodel/0.1" },
      })
      if (!res.ok) return cache.models
      const json = await res.json()
      const list = Array.isArray(json?.data) ? json.data : []
      const out = {}
      for (const m of list) {
        const entry = modelEntryFromApi(m)
        if (entry) out[entry.id] = entry
      }
      if (Object.keys(out).length > 0) {
        cache = { at: now(), models: out, key }
        return out
      }
      return cache.models
    } catch {
      return cache.models
    }
  }

  return { read, current: () => cache.models }
}

