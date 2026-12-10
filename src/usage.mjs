// 用量读取：/api/telegram/status（额度总账）+ /dashboard/usage/data（按天曲线）
//
// 实测字段：
//   telegram/status -> {success, verified, stage, tokens_allowance, tokens_used}
//   usage/data       -> {range, now, start, end, step, series:[{t,label,requests,tokens,input,output,cached,reasoning,cost,errors}]}

import { FREE_LIMITS, ME_TTL_MS } from "./context.mjs"
import { sessionClient } from "./client.mjs"
import { cookiesOf, emailOf, keyOf, metaOf, uidOf } from "./auth.mjs"

const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString("en-US") : "—")

function resetsInDays(nowMs, startMs, cycleDays) {
  if (!Number.isFinite(startMs) || startMs <= 0) return undefined
  const cycleMs = cycleDays * 24 * 3600 * 1000
  let next = startMs
  while (next <= nowMs) next += cycleMs
  return next
}

export function buildUsage({ auth, tg, series } = {}) {
  const meta = metaOf(auth)
  const windows = []
  const allowance = Number(tg?.tokens_allowance ?? meta.tokensAllowance ?? 0)
  const used = Number(tg?.tokens_used ?? meta.tokensUsed ?? 0)
  const verified = tg?.verified === true || meta.tgVerified === true

  if (verified && allowance > 0) {
    windows.push({
      name: "免费额度（每 30 天）",
      used: Math.min(100, (used / allowance) * 100),
      amount: used,
      limit: allowance,
      unit: "tokens",
      display: `${fmt(Math.max(0, allowance - used))} / ${fmt(allowance)} 剩余`,
    })
  } else if (!verified) {
    windows.push({
      name: "免费额度（未解锁）",
      balance: 0,
      unit: "tokens",
      display: "在 Telegram 里验证一次即解锁 1,000,000 tokens/月（工具 unlock 给深链）",
    })
  }

  if (series?.series?.length) {
    const recent = series.series.slice(-7)
    const tokens = recent.reduce((s, d) => s + (Number(d.tokens) || 0), 0)
    const requests = recent.reduce((s, d) => s + (Number(d.requests) || 0), 0)
    windows.push({
      // 旁注窗口：只报「用了多少」，不冒充剩余额度（used/balance 都不给，避免污染路由）
      name: "近 7 天用量",
      amount: tokens,
      unit: "tokens",
      aside: true,
      display: `${fmt(requests)} 次请求 · ${fmt(tokens)} tokens`,
    })
  }

  const nowMs = Date.now()
  const startMs = Number(series?.start) ? Number(series.start) * 1000 : 0
  const next = resetsInDays(nowMs, startMs, FREE_LIMITS.cycleDays)

  return {
    user: emailOf(auth) || uidOf(auth) || undefined,
    plan: verified ? "free（已解锁 1M/月）" : "free（TG 未验证）",
    windows,
    ...(next ? { resetsAt: new Date(next).toISOString() } : {}),
  }
}

export function createUsageReader({
  fetchImpl = globalThis.fetch,
  ttlMs = ME_TTL_MS,          // 成功缓存 60s
  failTtlMs = 5_000,          // 失败只缓存 5s（dsh-plugin-dev §4）
  now = () => Date.now(),
} = {}) {
  let cache = { at: 0, authId: "", value: null, failed: false }

  async function read(auth) {
    const key = keyOf(auth)
    if (!key) return { error: "未登录 FreeModel", windows: [] }
    const cookies = cookiesOf(auth)
    const authId = `${emailOf(auth)}|${key.slice(0, 8)}`
    const ttl = cache.failed ? failTtlMs : ttlMs

    if (cache.value && cache.authId === authId && now() - cache.at < ttl) return cache.value

    const client = sessionClient({ fetchImpl, cookies })
    const hasSession = Object.keys(cookies).length > 0
    // 两个请求并行，省掉一半等待
    const [tgRes, usageRes] = await Promise.allSettled([
      client.telegramStatus(),
      hasSession ? client.usage("7d") : Promise.resolve(null),
    ])
    const tg = tgRes.status === "fulfilled" ? tgRes.value : null
    const series = usageRes.status === "fulfilled" ? usageRes.value?.series ?? null : null
    const failed = tgRes.status !== "fulfilled"
    const value = buildUsage({ auth, tg, series })
    cache = { at: now(), authId, value, failed }
    return value
  }

  return { read }
}
