// 工具集：status / unlock / usage / referral / keys / register
//
// 工具从 magpie 的登录记录里取当前账号（和插件自己请求用同一份凭据），
// 与 magpie-yuankong 的 account/checkin/activity 工具同一套写法。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { PROVIDER, FREE_LIMITS, FREE_MODELS, ORIGIN, TELEGRAM_BOT } from "./context.mjs"
import { sessionClient } from "./client.mjs"
import { cookiesOf, emailOf, keyOf, metaOf, registerAccount, telegramLink, uidOf } from "./auth.mjs"

export const CONFIG_HOME = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
export const STORE_PATH = join(CONFIG_HOME, "magpie", "plugin-auth.json")
export const ACCOUNTS_PATH = join(CONFIG_HOME, "magpie", "freemodel-accounts.json")

export function readStore() {
  try {
    return JSON.parse(readFileSync(STORE_PATH, "utf8")) ?? {}
  } catch {
    return {}
  }
}

export function storedAuth(store = readStore()) {
  const keys = Object.keys(store).filter((k) => k === PROVIDER || k.startsWith(`${PROVIDER}#`))
  if (keys.length === 0) return null
  // 取最近保存的一条（多账号时以 last used 为准，这里按 savedAt 兜底）
  let best = null
  for (const k of keys) {
    const v = store[k]
    if (!v || typeof v !== "object") continue
    const at = String(v?.metadata?.savedAt ?? "")
    if (!best || at > String(best?.metadata?.savedAt ?? "")) best = v
  }
  return best
}

function maskKey(key) {
  const k = String(key ?? "")
  return k ? `${k.slice(0, 10)}…${k.slice(-4)}` : ""
}

export async function statusInfo({ fetchImpl = globalThis.fetch, store = readStore() } = {}) {
  const auth = storedAuth(store)
  if (!auth) {
    return {
      signedIn: false,
      message: "未登录 FreeModel：在 magpie 里用「fm_ 密钥」或「邮箱密码」登录一次",
      site: ORIGIN,
      freeModels: FREE_MODELS.map((m) => m.id),
      limits: FREE_LIMITS,
    }
  }
  const key = keyOf(auth)
  const cookies = cookiesOf(auth)
  const client = sessionClient({ fetchImpl, cookies })
  let tg = null
  let models = null
  try {
    tg = await client.telegramStatus()
  } catch (e) {
    tg = { error: String(e?.message ?? e) }
  }
  try {
    models = key ? await client.models() : null
  } catch {
    models = null
  }
  const allow = Number(tg?.tokens_allowance ?? 0)
  const used = Number(tg?.tokens_used ?? 0)
  return {
    signedIn: true,
    site: ORIGIN,
    email: emailOf(auth) || undefined,
    uid: uidOf(auth) || undefined,
    apiKey: maskKey(key),
    hasSession: Object.keys(cookies).length > 0,
    telegram: {
      verified: tg?.verified === true,
      stage: tg?.stage ?? null,
      bot: TELEGRAM_BOT,
      verifyUrl: metaOf(auth).tgVerifyUrl ?? null,
      note: tg?.verified ? "已解锁 1,000,000 tokens/月" : "未验证：1M 免费额度处于锁定状态",
    },
    quota: allow > 0 ? { allowance: allow, used, remaining: Math.max(0, allow - used) } : null,
    models: models ? models.map((m) => m.id) : FREE_MODELS.map((m) => m.id),
    limits: FREE_LIMITS,
  }
}

export async function unlockInfo({ fetchImpl = globalThis.fetch, store = readStore() } = {}) {
  const auth = storedAuth(store)
  if (!auth) return { ok: false, error: "未登录 FreeModel" }
  const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })
  let tg = null
  try {
    tg = await client.telegramStatus()
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
  if (tg?.verified) {
    return {
      ok: true,
      verified: true,
      allowance: tg.tokens_allowance,
      used: tg.tokens_used,
      message: "Telegram 已验证，1,000,000 tokens/月已生效",
    }
  }
  // 深链优先用登录时存下的；没有就重新打开 dashboard 抓一次
  let link = metaOf(auth).tgVerifyUrl ? { url: metaOf(auth).tgVerifyUrl } : null
  if (!link) {
    try {
      const res = await client.request("GET", "/dashboard")
      link = telegramLink(res.text)
    } catch {
      link = null
    }
  }
  return {
    ok: true,
    verified: false,
    stage: tg?.stage ?? "start",
    bot: TELEGRAM_BOT,
    verifyUrl: link?.url ?? `https://t.me/FreeModels_bbot`,
    steps: link
      ? [`在 Telegram 打开 ${link.url}`, "点 Start（/start），等 bot 回复 Verified", "回到 magpie 再调一次 status，额度即为 1,000,000"]
      : ["打开 https://freemodel.in/dashboard 点 Unlock free tokens 拿深链", "在 Telegram 完成 /start verify", "回 magpie 调 status"],
    message: "1M 免费额度需要一次 Telegram 验证；验证是人工点一下，插件不能替你做，但会自动检测结果",
  }
}

export async function usageInfo({ range = "7d", fetchImpl = globalThis.fetch, store = readStore() } = {}) {
  const auth = storedAuth(store)
  if (!auth) return { ok: false, error: "未登录 FreeModel" }
  const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })
  const [tg, usage] = await Promise.all([
    client.telegramStatus().catch((e) => ({ error: String(e?.message ?? e) })),
    client.usage(range).catch((e) => ({ error: String(e?.message ?? e) })),
  ])
  const series = usage?.series?.series ?? []
  const totals = series.reduce(
    (acc, d) => ({
      requests: acc.requests + (Number(d.requests) || 0),
      tokens: acc.tokens + (Number(d.tokens) || 0),
      input: acc.input + (Number(d.input) || 0),
      output: acc.output + (Number(d.output) || 0),
      errors: acc.errors + (Number(d.errors) || 0),
    }),
    { requests: 0, tokens: 0, input: 0, output: 0, errors: 0 },
  )
  return {
    ok: true,
    range,
    telegram: tg,
    totals,
    days: series.length,
    last7: series.slice(-7).map((d) => ({ day: d.label, requests: d.requests, tokens: d.tokens })),
    logs: usage?.logs?.total ?? null,
  }
}

export async function referralInfo({ code = "", fetchImpl = globalThis.fetch, store = readStore() } = {}) {
  const auth = storedAuth(store)
  if (!auth) return { ok: false, error: "未登录 FreeModel" }
  const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })
  const page = await client.referral()
  const out = {
    ok: true,
    program: "邀请好友：对方用你的链接注册并完成 TG 验证后，双方各得 1,000,000 tokens，好友数无上限",
    invite: page.link?.url ?? null,
    inviteCode: page.link?.code ?? null,
  }
  const arg = String(code ?? "").trim()
  if (arg) {
    const r = await client.claimReferral(arg)
    out.claim = { ok: r.ok, status: r.status, message: r.message || (r.ok ? "已提交" : "提交失败") }
  }
  return out
}

export async function keysInfo({ fetchImpl = globalThis.fetch, store = readStore() } = {}) {
  const auth = storedAuth(store)
  if (!auth) return { ok: false, error: "未登录 FreeModel" }
  const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })
  const res = await client.request("GET", "/dashboard/api-keys")
  const m = /keys:\s*(\[[\s\S]*?\])\s*,\s*planRpm/.exec(res.text || "")
  if (!m) return { ok: false, error: "没读到 keys 数组（页面结构可能变了）" }
  let keys = []
  try {
    keys = JSON.parse(m[1])
  } catch {
    return { ok: false, error: "keys 数组解析失败" }
  }
  return {
    ok: true,
    count: keys.length,
    keys: keys.map((k) => ({
      id: k.id,
      name: k.name,
      key: maskKey(k.key),
      scopes: k.scopes,
      rpm: k.rpm,
      requests: k.requests,
      tokens: k.tokens,
      lastUsedAt: k.last_used_at,
      createdAt: k.created_at,
      revoked: Boolean(k.revoked_at),
    })),
  }
}

// 批量注册入口：注册 -> 自动登录 -> 自动拿 fm_ -> 落盘（key 只写文件，不进对话）
export async function registerMany({ accounts = [], emailSuffix = "", fetchImpl = globalThis.fetch, rand = Math.random } = {}) {
  const results = []
  const saved = []
  for (const item of accounts.slice(0, 20)) {
    const email = String(item.email ?? "").trim()
    const password = String(item.password ?? "").trim()
    if (!email || !password) {
      results.push({ email, ok: false, error: "缺 email 或 password" })
      continue
    }
    try {
      const auth = await registerAccount({ name: item.name ?? "FreeModel User", email, password, fetchImpl })
      const rec = {
        email,
        password,
        apiKey: auth.key,
        uid: auth.metadata?.uid ?? "",
        tgVerifyUrl: auth.metadata?.tgVerifyUrl ?? "",
        createdAt: new Date().toISOString(),
        suffix: emailSuffix || undefined,
      }
      saved.push(rec)
      results.push({
        email,
        ok: true,
        key: maskKey(auth.key),
        tgVerifyUrl: rec.tgVerifyUrl || null,
        note: rec.tgVerifyUrl ? "TG 验证后即解锁 1M tokens" : "没拿到 TG 深链，登录 dashboard 点 Unlock free tokens",
      })
    } catch (error) {
      results.push({ email, ok: false, error: String(error?.message ?? error), code: error?.code ?? null })
    }
  }
  if (saved.length > 0) {
    try {
      let prev = []
      try {
        prev = JSON.parse(readFileSync(ACCOUNTS_PATH, "utf8"))
      } catch {
        prev = []
      }
      const all = Array.isArray(prev) ? prev.concat(saved) : saved
      const { writeFileSync, mkdirSync } = await import("node:fs")
      mkdirSync(join(CONFIG_HOME, "magpie"), { recursive: true })
      writeFileSync(ACCOUNTS_PATH, JSON.stringify(all, null, 2), "utf8")
    } catch {
      // 落盘失败不影响返回
    }
  }
  return { ok: results.some((r) => r.ok), registered: saved.length, results, accountsFile: ACCOUNTS_PATH }
}
