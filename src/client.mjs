// FreeModel 站点客户端：登录 / 注册 / TG 验证状态 / 用量 / 邀请 / API Key
//
// 全部契约来自 2026-12-07 实测（真实注册账号跑通）：
//   GET  /login 或 /register        -> HTML，含 name="_token"（Laravel CSRF）
//   GET  /captcha/new               -> 拼图（见 captcha.mjs）
//   POST /login                     {_token,email,password,remember,captcha_token}
//   POST /register                  {_token,name,phone,email,password,password_confirmation,captcha_token}
//   GET  /dashboard/api-keys        -> HTML 内联 keys 数组（含 fm_ 明文）
//   GET  /api/telegram/status       -> {success,verified,stage,tokens_allowance,tokens_used}
//   GET  /dashboard/usage/data?range=7d|30d -> {series:[{t,label,requests,tokens,input,output,cached,reasoning,cost,errors}]}
//   GET  /dashboard/usage/logs?range=7d&page=1 -> {rows,page,per,total,pages}
//   GET  /dashboard/referral        -> HTML，含邀请链接 register?ref=FM-xxxx
//   POST /dashboard/referral/claim  {code}
//   POST /logout

import { ORIGIN, CHAT_TIMEOUT_MS } from "./context.mjs"
import { createHttp, formToken, pickApiKey, pickTelegramState, pickReferralLink } from "./http.mjs"
import { solveCaptcha } from "./captcha.mjs"

export class FreeModelError extends Error {
  constructor(message, { status = 502, code = "upstream_error", extra } = {}) {
    super(message)
    this.name = "FreeModelError"
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const DISPOSABLE_HINT = /disposable|temporary|tempmail|throwaway/i

// Laravel 校验失败时也是 302（跳回表单页），所以「302 即成功」是错的：
// 会把失败登录报成 ok，再到下游抛误导性的「会话已失效」。
// 判定：跳去 dashboard 算成功；跳回 login/register 一律算失败。
export function redirectMeansSuccess(status, location, formPath) {
  const loc = String(location ?? "")
  if (/\/dashboard/.test(loc)) return true
  if (status !== 302 && status !== 303) return false
  if (!loc) return false
  if (new RegExp(formPath).test(loc)) return false
  return true
}

// 抠 Laravel flash 提示。旧正则 `class="alert alert-error"` 要求 alert-error 紧跟引号，
// 站点加一个 class（如 alert-error alert-dismissible）或用 alert-danger 就抓不到提示。
// 这里容忍 class 列表里的任意额外项，error/danger 都算错误、success 算成功。
export function alertMessage(text, { success = false } = {}) {
  const src = String(text ?? "")
  const want = success ? "success" : "error|danger"
  // 先定位含目标 alert 类型的 class 属性（容忍任意额外 class，如 alert-error alert-dismissible）
  const cls = new RegExp(`class="[^"]*\\balert-(?:${want})\\b[^"]*"`, "i").exec(src)
  if (!cls) return ""
  // 从该 class 属性之后，取第一个 > 到下一个 < 之间的文本作为提示
  const after = src.slice(cls.index + cls[0].length)
  const gt = after.indexOf(">")
  if (gt < 0) return ""
  const inner = after.slice(gt + 1)
  const lt = inner.indexOf("<")
  return (lt < 0 ? inner : inner.slice(0, lt)).trim()
}

export function sessionClient({ fetchImpl = globalThis.fetch, cookies = {}, rand = Math.random } = {}) {
  const http = createHttp({ fetchImpl })
  for (const [k, v] of Object.entries(cookies ?? {})) {
    if (k && typeof v === "string") http.jar.absorb([`${k}=${v}`])
  }
  const request = (m, p, o) => http.request(m, p, o)

  async function pageToken(path) {
    const res = await request("GET", path)
    if (res.status >= 400) throw new FreeModelError(`读取 ${path} 失败：HTTP ${res.status}`, { status: 502, code: "upstream_error" })
    return { token: formToken(res.text), html: res.text, status: res.status }
  }

  async function login({ email, password, remember = true }) {
    const { token } = await pageToken("/login")
    if (!token) throw new FreeModelError("登录页没有 CSRF token（站点结构可能变了）", { status: 502, code: "site_changed" })
    const cap = await solveCaptcha({ request, referer: `${ORIGIN}/login`, rand })
    const res = await request("POST", "/login", {
      form: { _token: token, email, password, remember: remember ? "1" : "0", captcha_token: cap.token },
      headers: { Origin: ORIGIN, Referer: `${ORIGIN}/login` },
    })
    const err = alertMessage(res.text)
    if (redirectMeansSuccess(res.status, res.location, "/login")) {
      return { ok: true, cookies: http.jar.all() }
    }
    throw new FreeModelError(err || "登录失败（密码错误或需要人机校验）", {
      status: 401,
      code: "invalid_credentials",
    })
  }

  async function register({ name, email, password, phone = "" }) {
    const { token } = await pageToken("/register")
    if (!token) throw new FreeModelError("注册页没有 CSRF token（站点结构可能变了）", { status: 502, code: "site_changed" })
    const cap = await solveCaptcha({ request, referer: `${ORIGIN}/register`, rand })
    const res = await request("POST", "/register", {
      form: {
        _token: token,
        name: name || "FreeModel User",
        phone,
        email,
        password,
        password_confirmation: password,
        captcha_token: cap.token,
      },
      headers: { Origin: ORIGIN, Referer: `${ORIGIN}/register` },
    })
    if (redirectMeansSuccess(res.status, res.location, "/register")) {
      return { ok: true, cookies: http.jar.all() }
    }
    const message = alertMessage(res.text) || "注册失败"
    const code = DISPOSABLE_HINT.test(message)
      ? "disposable_email"
      : /already|exists|taken/i.test(message)
        ? "email_taken"
        : "register_failed"
    throw new FreeModelError(message, { status: code === "email_taken" ? 409 : 400, code })
  }

  async function dashboardKey() {
    const res = await request("GET", "/dashboard/api-keys")
    if (res.status === 302 || /\/login/.test(res.location || "")) {
      throw new FreeModelError("会话已失效，请重新登录 FreeModel", { status: 401, code: "session_expired" })
    }
    const key = pickApiKey(res.text)
    if (!key) throw new FreeModelError("登录成功但没读到 API Key（账号可能需要先在仪表盘建一个）", { status: 502, code: "no_api_key" })
    const tg = pickTelegramState(res.text)
    return { key, html: res.text, telegram: tg }
  }

  async function telegramStatus() {
    const res = await request("GET", "/api/telegram/status", { headers: { Accept: "application/json" } })
    if (res.status === 200 && res.json) {
      // 只有 fm_ 密钥、没有会话时，站点回 {success:false,error:"User not found"}
      if (res.json.success === false) {
        throw new FreeModelError(
          "这个接口要会话：fm_ 密钥只能调模型，额度/用量/邀请需要用邮箱+密码登录一次",
          { status: 401, code: "session_required" },
        )
      }
      return res.json
    }
    throw new FreeModelError(`读取 Telegram 状态失败：HTTP ${res.status}`, { status: 502, code: "upstream_error" })
  }

  async function usage(range = "7d") {
    const data = await request("GET", `/dashboard/usage/data?range=${encodeURIComponent(range)}`, {
      headers: { Accept: "application/json" },
    })
    // logs 是补充明细，不能让它拖垮主数据：网络抖动/端点下线时 data 已到手，别整体抛错
    let logs = null
    try {
      const logsRes = await request("GET", `/dashboard/usage/logs?range=${encodeURIComponent(range)}&page=1`, {
        headers: { Accept: "application/json" },
      })
      logs = logsRes.status === 200 ? logsRes.json : null
    } catch {
      logs = null
    }
    if (data.status === 302 || /\/login/.test(data.location || "")) {
      // 会话失效跳登录页：与 telegramStatus 同口径报 session_required，
      // 否则 usageInfo 只看到「HTTP 302 upstream_error」，漏掉 needsSession 提示
      throw new FreeModelError("会话已失效，请重新登录 FreeModel", { status: 401, code: "session_required" })
    }
    if (data.status !== 200 || !data.json) {
      throw new FreeModelError(`读取用量失败：HTTP ${data.status}`, { status: 502, code: "upstream_error" })
    }
    return { series: data.json, logs }
  }

  async function referral() {
    const res = await request("GET", "/dashboard/referral")
    if (res.status !== 200) throw new FreeModelError(`读取邀请页失败：HTTP ${res.status}`, { status: 502 })
    const link = pickReferralLink(res.text)
    const token = formToken(res.text)
    return { link, token, html: res.text }
  }

  async function claimReferral(code) {
    const { token } = await referral()
    const res = await request("POST", "/dashboard/referral/claim", {
      form: { _token: token, code: String(code ?? "").trim() },
      headers: { Origin: ORIGIN, Referer: `${ORIGIN}/dashboard/referral` },
    })
    const message = alertMessage(res.text, { success: true })
    return {
      ok: res.status < 400,
      status: res.status,
      message,
      location: res.location,
    }
  }

  async function models() {
    const res = await request("GET", "/v1/models", { headers: { Accept: "application/json" } })
    if (res.status === 401) throw new FreeModelError("API Key 无效", { status: 401, code: "invalid_key" })
    if (res.status !== 200 || !res.json?.data) throw new FreeModelError(`读取模型列表失败：HTTP ${res.status}`, { status: 502 })
    return res.json.data
  }

  async function validateKey(key) {
    const res = await request("GET", "/v1/models", {
      headers: { Accept: "application/json", Authorization: `Bearer ${String(key).trim()}` },
    })
    // data 必须是数组：只判真值时，畸形信封（data:{} / data:"..."）也被当成「Key 有效」，
    // 登录会成功但 models.length 变成 undefined/字符串长度，metadata.models 是假数字
    if (res.status === 200 && Array.isArray(res.json?.data)) return { ok: true, models: res.json.data }
    return { ok: false, status: res.status, body: res.text?.slice(0, 200) ?? "" }
  }

  async function chatOnce({ key, body, stream = false, signal }) {
    return request("POST", "/v1/chat/completions", {
      json: body,
      signal,
      timeout: CHAT_TIMEOUT_MS,
      redirect: "manual",
      headers: { Authorization: `Bearer ${key}`, Accept: stream ? "text/event-stream" : "application/json" },
      raw: true,
    })
  }

  return {
    login,
    register,
    dashboardKey,
    telegramStatus,
    usage,
    referral,
    claimReferral,
    models,
    validateKey,
    chatOnce,
    cookies: () => http.jar.all(),
    request,
  }
}
