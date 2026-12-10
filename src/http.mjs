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
      // 过期 cookie（Max-Age=0）直接删掉
      if (/max-age=0/i.test(raw)) jar.delete(name)
      else jar.set(name, value)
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

    let res
    try {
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
  const m = /name="_token"\s+value="([^"]+)"/.exec(String(html ?? ""))
  return m ? m[1] : ""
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
