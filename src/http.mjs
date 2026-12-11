// HTTP 层：Cookie Jar + 表单/JSON 请求 + 手动重定向（Laravel 会话靠 Set-Cookie 串起来）

import { ORIGIN, REQUEST_TIMEOUT_MS } from "./context.mjs"

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"

export function createJar(initial = {}) {
  const jar = new Map()
  for (const [k, v] of Object.entries(initial ?? {})) {
    if (k && typeof v === "string") jar.set(k, v)
  }

  function absorb(setCookies = []) {
    for (const raw of setCookies) {
      if (!raw) continue
      const pair = String(raw).split(";")[0]
      const eq = pair.indexOf("=")
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (!name) continue
      // 过期 cookie 直接删掉：Max-Age<=0（含负数，Laravel 登出常用 -1）或 Expires 在过去。
      // 按完整数值判，别用 /max-age=0/ 子串——那会把 Max-Age=0123（=123 秒，有效）误判成过期。
      // 不处理负 Max-Age / 过去 Expires 会让登出后的失效 session cookie 一直带在请求里。
      const ma = /(?:^|;)\s*max-age\s*=\s*(-?\d+)/i.exec(raw)
      if (ma && Number(ma[1]) <= 0) {
        jar.delete(name)
        continue
      }
      const ex = /(?:^|;)\s*expires\s*=\s*([^;]+)/i.exec(raw)
      if (ex) {
        const t = Date.parse(ex[1].trim())
        if (Number.isFinite(t) && t <= Date.now()) {
          jar.delete(name)
          continue
        }
      }
      jar.set(name, value)
    }
  }

  return {
    absorb,
    header() {
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
    },
    all() {
      return Object.fromEntries(jar)
    },
    has: (k) => jar.has(k),
    get: (k) => jar.get(k) ?? "",
    clear: () => jar.clear(),
  }
}

export async function readBody(res) {
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { text, json }
}

export function createHttp({ fetchImpl = globalThis.fetch, jar = createJar(), timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  async function request(method, path, { json, form, headers = {}, signal, timeout, redirect = "manual", raw = false } = {}) {
    const url = path.startsWith("http") ? path : `${ORIGIN}${path}`
    const h = {
      "user-agent": UA,
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
      ...headers,
    }
    if (jar.header()) h.cookie = jar.header()
    let body
    if (json !== undefined) {
      h["content-type"] = "application/json"
      body = JSON.stringify(json)
    } else if (form !== undefined) {
      h["content-type"] = "application/x-www-form-urlencoded"
      body = new URLSearchParams(
        Object.entries(form).map(([k, v]) => [k, v == null ? "" : String(v)]),
      ).toString()
    }

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeout ?? timeoutMs)
    const onAbort = () => ctrl.abort()
    signal?.addEventListener?.("abort", onAbort, { once: true })
    // 监听器对「添加��就已 abort」的 signal 不触发：不补这一刀，预取消的请求仍会真的发出去
    // （55s 工具超时已过/用户已取消时还在打上游，白耗额度与拼图尝试次数）
    let res
    try {
      if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError")
      res = await fetchImpl(url, { method, headers: h, body, redirect, signal: ctrl.signal })

      const setCookies = typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [res.headers.get("set-cookie")].filter(Boolean)
      jar.absorb(setCookies)

      if (raw) return { status: res.status, headers: res.headers, res }

      // 超时必须在 body 读完之后才解除：只保护到响应头的话，
      // 服务器「回完头再挂住 body」会让 res.text() 无限期挂死（登录/签到卡住）。
      const { text, json: data } = await readBody(res)
      return {
        status: res.status,
        headers: res.headers,
        location: res.headers.get("location") || "",
        text,
        json: data,
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
    }
  }

  return { request, jar, fetchImpl }
}

export function formToken(html) {
  const src = String(html ?? "")
  // 上游当前是 <input type="hidden" name="_token" value="...">，name 紧跟 value 才命中旧正则。
  // 但属性换序（value 在 name 前）、中间插属性（name 与 value 之间夹 type）、单引号都会让旧正则漏掉，
  // 上游模板微调即静默登录失败。这里逐个 input 标签解析，与属性顺序/引号无关。
  const tagRe = /<input\b[^>]*>/gi
  let m
  while ((m = tagRe.exec(src))) {
    const tag = m[0]
    if (!/name\s*=\s*["']_token["']/i.test(tag)) continue
    const v = /value\s*=\s*["']([^"']*)["']/i.exec(tag)
    if (v) return v[1]
  }
  // 兼容 Laravel csrf-token meta 标签（部分页面用 meta 而非 hidden input）
  const meta = /<meta\b[^>]*name\s*=\s*["']csrf-token["'][^>]*>/i.exec(src)
  if (meta) {
    const c = /content\s*=\s*["']([^"']*)["']/i.exec(meta[0])
    if (c) return c[1]
  }
  return ""
}

export function pickApiKey(html) {
  // dash 页把 keys 数组内联在 script 里：{"id":380975,"name":"Default API Key","key":"fm_...",...}
  const m = /"key"\s*:\s*"(fm_[A-Za-z0-9_\-]{16,})"/.exec(String(html ?? ""))
  return m ? m[1] : ""
}

export function pickTelegramState(html) {
  const src = String(html ?? "")
  const m = /x-data="tgVerify\((\{[\s\S]*?\})\)"/.exec(src)
  if (!m) return null
  const decoded = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'")
  try {
    return JSON.parse(decoded)
  } catch {
    return null
  }
}

export function pickReferralLink(html) {
  const m = /https:\/\/freemodel\.in\/register\?ref=(FM-[A-Za-z0-9]+)/.exec(String(html ?? ""))
  return m ? { code: m[1], url: `https://freemodel.in/register?ref=${m[1]}` } : null
}
