// 登录态：三种入口统一收敛成 { access, key, uid, email, cookies, tg*, plan }
//
// magpie 的 auth 记录里：
//   access   = 展示用的账号标识（邮箱）
//   key      = 实际调 API 的 fm_ 密钥（loader 里取它，缺失时用 metadata.apiKey）
//   metadata = { email, uid, apiKey, cookies, tgVerifyUrl, tgVerified, tokensAllowance, tokensUsed, plan, savedAt }

import { createHash } from "node:crypto"
import { ORIGIN } from "./context.mjs"
import { sessionClient, FreeModelError } from "./client.mjs"
// auth.mjs -> client.mjs -> http.mjs 已存在依赖链，auth 直接引 http 的 pickApiKey 不构成循环
// （http.mjs 只依赖 context.mjs）。复制一份正则的写法会在改一处漏一处。
import { pickApiKey } from "./http.mjs"

// 账号标识绝不能含密钥material：accountId / access 会进 magpie 账号列表与 GUI，
// 而 `magpie accounts` 的输出常被 agent 贴进对话（项目铁律 #2：密钥不进对话/日志）。
// 拿不到邮箱时用**不可逆指纹**代替，既稳定（同一 key 同一标识）又不泄露任何原文字符。
export function keyLabel(key) {
  const h = createHash("sha256").update(String(key ?? "")).digest("hex").slice(0, 10)
  return `fm-key-${h}`
}

export function keyOf(auth) {
  const direct = String(auth?.key ?? "").trim()
  if (direct.startsWith("fm_")) return direct
  const meta = auth?.metadata ?? {}
  const fromMeta = String(meta.apiKey ?? "").trim()
  if (fromMeta.startsWith("fm_")) return fromMeta
  const access = String(auth?.access ?? "").trim()
  return access.startsWith("fm_") ? access : ""
}

export function metaOf(auth) {
  return auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
}

export function emailOf(auth) {
  const meta = metaOf(auth)
  return String(meta.email ?? "").trim() || (String(auth?.access ?? "").includes("@") ? String(auth.access).trim() : "")
}

export function cookiesOf(auth) {
  const meta = metaOf(auth)
  const c = meta.cookies
  return c && typeof c === "object" ? c : {}
}

export function uidOf(auth) {
  return String(metaOf(auth).uid ?? "").trim()
}

// 从 /dashboard 页里拿 Telegram 验证深链（bot @FreeModels_bbot + start=verify_fm_<uid>_<hash>）
// 注意：dashboard 里这段是内联在 x-data 属性里的 JSON，斜杠被转义成 \/，两种写法都要认。
export function telegramLink(html) {
  const src = String(html ?? "").replace(/\\\//g, "/")
  const m = /https:\/\/t\.me\/([A-Za-z0-9_]+)\?start=(verify_[A-Za-z0-9_]+)/.exec(src)
  if (!m) return null
  return {
    bot: `@${m[1]}`,
    start: m[2],
    url: `https://t.me/${m[1]}?start=${m[2]}`,
    tgUrl: `tg://resolve?domain=${m[1]}&start=${m[2]}`,
  }
}

// 深链的 start 形如 verify_fm_<uid>_<hash>，uid 是账号真实 ID：
// 不解析的话 metadata.uid 全库没人写，statusInfo 只能拿 key 指纹冒充 uid
export function uidFromStart(start) {
  const m = /^verify_fm_(\d+)_/.exec(String(start ?? ""))
  return m ? m[1] : ""
}

// tg 读取结果 -> metadata 片段（三个登录入口共用，避免改一处漏两处）。
// 读失败/缺字段时**不写** tgVerified / tokensAllowance：写 false / 0 等于断言「未解锁 / 额度用完」，
// 会把一次瞬时读失败固化成错误状态，之后 usage 卡片一直显示「未解锁」（dsh-plugin-dev V3：
// 缺值用描述性兜底，禁止 ?? 0 拼数字）。
export function tgMeta(tg) {
  if (!tg || typeof tg !== "object") return { tgReadFailed: true }
  const out = { tg, tgVerified: tg.verified === true }
  const allow = Number(tg.tokens_allowance)
  const used = Number(tg.tokens_used)
  if (Number.isFinite(allow) && allow > 0) out.tokensAllowance = allow
  if (Number.isFinite(used) && used >= 0) out.tokensUsed = used
  return out
}

// 用 fm_ 密钥直接完成登录
export async function loginWithKey({ key, fetchImpl = globalThis.fetch }) {
  const clean = String(key ?? "").trim().replace(/^Bearer\s+/i, "")
  if (!/^fm_[A-Za-z0-9_\-]{12,}$/.test(clean)) {
    throw new FreeModelError("这不像是 FreeModel 的 API Key（应以 fm_ 开头）", { status: 400, code: "invalid_key_format" })
  }
  const client = sessionClient({ fetchImpl })
  const check = await client.validateKey(clean)
  if (!check.ok) {
    throw new FreeModelError(
      `FreeModel 不认这个 Key（HTTP ${check.status}）${check.body ? `：${check.body}` : ""}`,
      { status: 401, code: "invalid_key" },
    )
  }
  return {
    type: "success",
    access: clean,
    key: clean,
    refresh: "",
    expires: 0,
    accountId: keyLabel(clean),
    metadata: {
      // R19-3: 顶层 key 已是权威，不再把明文密钥复制进 metadata。
      // apiKey: clean,
      plan: "free",
      models: check.models.length,
      savedAt: new Date().toISOString(),
      site: ORIGIN,
    },
  }
}

// 邮箱 + 密码登录：自动解拼图 -> 会话 -> 读 dashboard 里的 Default API Key
export async function loginWithPassword({ email, password, fetchImpl = globalThis.fetch }) {
  const mail = String(email ?? "").trim()
  const pw = String(password ?? "")
  if (!mail.includes("@")) throw new FreeModelError("邮箱格式不对", { status: 400, code: "invalid_request" })
  if (pw.length < 8) throw new FreeModelError("密码至少 8 位，因拼图验证已通过，输错也算失败", { status: 400, code: "invalid_request" })

  const client = sessionClient({ fetchImpl })
  await client.login({ email: mail, password: pw })
  const { key, html, telegram } = await client.dashboardKey()
  let tg = null
  try {
    tg = await client.telegramStatus()
  } catch {
    tg = null
  }
  const link = telegramLink(html)
  return {
    type: "success",
    access: mail,
    key,
    refresh: "",
    expires: 0,
    accountId: mail,
    metadata: {
      email: mail,
      // R19-3: 顶层 key 已是权威，不再把明文密钥复制进 metadata。
      // apiKey: key,
      cookies: client.cookies(),
      ...(uidFromStart(link?.start) ? { uid: uidFromStart(link?.start) } : {}),
      ...(link ? { tgVerifyUrl: link.url, tgStart: link.start, tgBot: link.bot } : {}),
      ...tgMeta(tg),
      plan: "free",
      savedAt: new Date().toISOString(),
      site: ORIGIN,
    },
  }
}

// 自动注册：解拼图 -> 建号（自动登录并生成 Default API Key）-> 拉 TG 深链
export async function registerAccount({ name, email, password, phone = "", fetchImpl = globalThis.fetch }) {
  const mail = String(email ?? "").trim()
  const pw = String(password ?? "")
  if (!mail.includes("@")) throw new FreeModelError("邮箱格式不对", { status: 400, code: "invalid_request" })
  if (pw.length < 8) throw new FreeModelError("密码至少 8 位", { status: 400, code: "invalid_request" })

  const client = sessionClient({ fetchImpl })
  await client.register({ name, email: mail, password: pw, phone })
  const { key, html } = await client.dashboardKey()
  const link = telegramLink(html)
  let tg = null
  try {
    tg = await client.telegramStatus()
  } catch {
    tg = null
  }
  return {
    type: "success",
    access: mail,
    key,
    refresh: "",
    expires: 0,
    accountId: mail,
    metadata: {
      email: mail,
      // R19-3: 顶层 key 已是权威，不再把明文密钥复制进 metadata。
      // apiKey: key,
      cookies: client.cookies(),
      ...(uidFromStart(link?.start) ? { uid: uidFromStart(link?.start) } : {}),
      ...(link ? { tgVerifyUrl: link.url, tgStart: link.start, tgBot: link.bot } : {}),
      ...tgMeta(tg),
      plan: "free",
      savedAt: new Date().toISOString(),
      site: ORIGIN,
      registered: true,
    },
  }
}

// ---------------------------------------------------------------------------
// 浏览器授权（Google OAuth）与会话导入
//
// 上游事实（2026-12-07 实测）：freemodel.in 唯一的第三方登录是 Google
//   GET /auth/google/redirect -> accounts.google.com/...&redirect_uri=/auth/google/callback
//   GET /auth/telegram          -> 302 /login?auth=telegram（登录页并不渲染 Telegram 按钮）
//   GET /auth/telegram/redirect -> 404
// 也就是说站点没有 "Telegram 登录"，Telegram 只做「验证解锁 1M」和通知。
// 因此这里提供真实可行的授权路径：浏览器完成 Google 登录 -> 把会话 cookie 交给插件
// -> 插件读出 Default API Key（并顺带拿到 Telegram 验证状态），跑通 Google 注册的账号。
// ---------------------------------------------------------------------------

export function parseCookieString(raw) {
  const out = {}
  const text = String(raw ?? "").trim()
  if (!text) return out
  // 允许整行粘贴：PHPSESSID=xxx; fm_remember=yyy; fm_td=zzz
  for (const part of text.split(/;\s*/)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name) continue
    out[name] = value
  }
  return out
}

export async function loginWithCookies({ cookies, fetchImpl = globalThis.fetch }) {
  const jar = typeof cookies === "string" ? parseCookieString(cookies) : { ...(cookies ?? {}) }
  if (!jar.PHPSESSID && !jar.fm_remember) {
    throw new FreeModelError(
      "没认出会话 Cookie：至少要带 PHPSESSID（浏览器 DevTools → Application → Cookies → freemodel.in）",
      { status: 400, code: "invalid_request" },
    )
  }
  const client = sessionClient({ fetchImpl, cookies: jar })
  const res = await client.request("GET", "/dashboard/api-keys")
  if (res.status === 302 || /\/login/.test(res.location || "")) {
    throw new FreeModelError("这个会话已失效（Cookie 过期或已退出登录），请在浏览器里重新登录后复制一次", {
      status: 401,
      code: "session_expired",
    })
  }
  const key = pickApiKey(res.text)
  if (!key) {
    throw new FreeModelError("会话有效但没读到 API Key：先在仪表盘 API keys 页建一个再导入", { status: 502, code: "no_api_key" })
  }
  const link = telegramLink(res.text)
  let tg = null
  try {
    tg = await client.telegramStatus()
  } catch {
    tg = null
  }
  // 邮箱：api-keys 页侧栏就有 .d-user 区块；没有就再看 dashboard
  let email = pickEmail(res.text)
  if (!email) {
    try {
      const dash = await client.request("GET", "/dashboard")
      email = pickEmail(dash.text)
    } catch {
      email = ""
    }
  }
  return {
    type: "success",
    access: email || keyLabel(key),
    key,
    refresh: "",
    expires: 0,
    accountId: email || keyLabel(key),
    metadata: {
      ...(email ? { email } : {}),
      // R19-3: 顶层 key 已是权威，不再把明文密钥复制进 metadata。
      // apiKey: key,
      cookies: client.cookies(),
      ...(uidFromStart(link?.start) ? { uid: uidFromStart(link?.start) } : {}),
      authVia: "browser",
      ...(link ? { tgVerifyUrl: link.url, tgStart: link.start, tgBot: link.bot } : {}),
      ...tgMeta(tg),
      tgUsername: tg?.telegram_username ?? "",
      plan: "free",
      savedAt: new Date().toISOString(),
      site: ORIGIN,
    },
  }
}

// 账号邮箱 helpers 在上方；fm_ 抠取统一用 http.mjs 的 pickApiKey（见顶部 import）

// 账号邮箱：dashboard / settings 两种渲染都认
export function pickEmail(html) {
  const src = String(html ?? "")
  const a = /id="s-email"[^>]*value="([^"]+@[^"]+)"/.exec(src)
  if (a) return a[1].trim()
  const b = /class="em truncate"[^>]*>([^<]+@[^<]+)</.exec(src)
  if (b) return b[1].trim()
  // name="email" 的 input：逐个标签解析（与属性顺序无关，同 BP 教训）
  const tagRe = /<input\b[^>]*>/gi
  let m
  while ((m = tagRe.exec(src))) {
    const tag = m[0]
    if (!/name\s*=\s*["']email["']/i.test(tag)) continue
    if (/type\s*=\s*["'](?:hidden|text|email)["']/i.test(tag) || !/type\s*=/i.test(tag)) {
      const v = /value\s*=\s*["']([^"']*@[^"']*)["']/i.exec(tag)
      if (v && v[1].includes("@")) return v[1].trim()
    }
  }
  return ""
}

// ---------------------------------------------------------------------------
// magpie 登录方式（三种入口，全部落成同一份 auth 记录）
// ---------------------------------------------------------------------------
export function freeModelAuth({ fetchImpl = globalThis.fetch } = {}) {
  return [
    {
      type: "oauth",
      label: "粘贴 fm_ API Key（最快）",
      get prompts() {
        return [
          {
            type: "text",
            key: "key",
            message: "FreeModel API Key（fm_ 开头，仪表盘 → API keys 可复制）",
            placeholder: "fm_xxxxxxxx…",
            validate: (value) => (/^fm_[A-Za-z0-9_\-]{12,}$/.test(String(value ?? "").trim()) ? undefined : "应以 fm_ 开头"),
          },
        ]
      },
      async authorize(inputs) {
        const key = String(inputs?.key ?? "").trim()
        if (!key) throw new Error("Key 为空")
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: "正在向 freemodel.in 校验这个 Key…",
          callback: async () => loginWithKey({ key, fetchImpl }),
        }
      },
    },

    {
      type: "oauth",
      label: "浏览器授权（Google 登录 / 已登录会话导入）",
      get prompts() {
        return [
          {
            type: "text",
            key: "secret",
            message: "先打开 https://freemodel.in/auth/google/redirect 用 Google 登录（或已登录就跳过），再粘贴 fm_ 密钥 或 整行 Cookie",
            placeholder: "fm_xxxx… 或 PHPSESSID=…; fm_remember=…",
            validate: (value) => {
              const v = String(value ?? "").trim()
              if (/^fm_[A-Za-z0-9_\-]{12,}$/.test(v)) return undefined
              // 只认真正的会话凭证：fm_td 不是会话，loginWithCookies 也不接受它。
              // 放它过校验会让用户「先通过、再在回调里失败」，白跑一趟。
              if (/PHPSESSID=|fm_remember=/.test(v)) return undefined
              return "粘贴 fm_ 密钥，或浏览器里的整行 Cookie（含 PHPSESSID 或 fm_remember）"
            },
          },
        ]
      },
      async authorize(inputs) {
        const raw = String(inputs?.secret ?? "").trim()
        if (!raw) throw new Error("没有拿到密钥或 Cookie")
        const isKey = /^fm_/i.test(raw)
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: isKey
            ? "按 fm_ 密钥校验…"
            : "正在用这个会话读 /dashboard/api-keys（会自动取出 Default API Key 与 Telegram 验证状态）…",
          callback: async () => (isKey
            ? loginWithKey({ key: raw, fetchImpl })
            : loginWithCookies({ cookies: raw, fetchImpl })),
        }
      },
    },

    {
      type: "oauth",
      label: "邮箱 + 密码登录（自动解拼图）",
      get prompts() {
        return [
          {
            type: "text",
            key: "email",
            message: "FreeModel 账号邮箱",
            placeholder: "you@example.com",
            validate: (value) => (String(value ?? "").includes("@") ? undefined : "邮箱格式不对"),
          },
          {
            type: "password",
            key: "password",
            message: "密码（≥8 位）",
            placeholder: "••••••••",
            validate: (value) => (String(value ?? "").length >= 8 ? undefined : "至少 8 位"),
          },
        ]
      },
      async authorize(inputs) {
        const email = String(inputs?.email ?? "").trim()
        const password = String(inputs?.password ?? "")
        if (!email || !password) throw new Error("邮箱或密码为空")
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: "正在登录 freemodel.in：解滑片验证码 → 建会话 → 读取 Default API Key…",
          callback: async () => loginWithPassword({ email, password, fetchImpl }),
        }
      },
    },

    {
      type: "oauth",
      label: "注册新账号（自动解拼图 + 自动建 Key）",
      get prompts() {
        return [
          {
            type: "text",
            key: "email",
            message: "注册邮箱（不要用一次性邮箱域，站点会直接拒）",
            placeholder: "you@example.com",
            validate: (value) => (String(value ?? "").includes("@") ? undefined : "邮箱格式不对"),
          },
          {
            type: "password",
            key: "password",
            message: "设置密码（≥8 位）",
            placeholder: "••••••••",
            validate: (value) => (String(value ?? "").length >= 8 ? undefined : "至少 8 位"),
          },
          {
            type: "text",
            key: "name",
            message: "显示名（可留空，默认 FreeModel User）",
            placeholder: "Your Name",
          },
        ]
      },
      async authorize(inputs) {
        const email = String(inputs?.email ?? "").trim()
        const password = String(inputs?.password ?? "")
        const name = String(inputs?.name ?? "").trim() || "FreeModel User"
        if (!email || !password) throw new Error("邮箱或密码为空")
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: "正在注册：解滑片验证码 → 建号 → 自动登录 → 读取 Default API Key…",
          callback: async () => registerAccount({ name, email, password, fetchImpl }),
        }
      },
    },
  ]
}
