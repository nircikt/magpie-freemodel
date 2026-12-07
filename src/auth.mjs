// 登录态：三种入口统一收敛成 { access, key, uid, email, cookies, tg*, plan }
//
// magpie 的 auth 记录里：
//   access   = 展示用的账号标识（邮箱）
//   key      = 实际调 API 的 fm_ 密钥（loader 里取它，缺失时用 metadata.apiKey）
//   metadata = { email, uid, apiKey, cookies, tgVerifyUrl, tgVerified, tokensAllowance, tokensUsed, plan, savedAt }

import { ORIGIN, FREE_LIMITS } from "./context.mjs"
import { sessionClient, FreeModelError } from "./client.mjs"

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
    accountId: clean.slice(0, 12),
    metadata: {
      apiKey: clean,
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
      apiKey: key,
      cookies: client.cookies(),
      ...(link ? { tgVerifyUrl: link.url, tgStart: link.start, tgBot: link.bot } : {}),
      tg: tg ?? undefined,
      tgVerified: Boolean(tg?.verified),
      tokensAllowance: Number(tg?.tokens_allowance ?? 0),
      tokensUsed: Number(tg?.tokens_used ?? 0),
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
      apiKey: key,
      cookies: client.cookies(),
      ...(link ? { tgVerifyUrl: link.url, tgStart: link.start, tgBot: link.bot } : {}),
      tg: tg ?? undefined,
      tgVerified: Boolean(tg?.verified),
      tokensAllowance: Number(tg?.tokens_allowance ?? 0),
      tokensUsed: Number(tg?.tokens_used ?? 0),
      plan: "free",
      savedAt: new Date().toISOString(),
      site: ORIGIN,
      registered: true,
    },
  }
}

export function limitsSummary() {
  return { ...FREE_LIMITS }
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
