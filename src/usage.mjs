// 用量读取：/api/telegram/status（额度总账）+ /dashboard/usage/data（按天曲线）
//
// 实测字段：
//   telegram/status -> {success, verified, stage, tokens_allowance, tokens_used}
//   usage/data       -> {range, now, start, end, step, series:[{t,label,requests,tokens,input,output,cached,reasoning,cost,errors}]}

import { ME_TTL_MS } from "./context.mjs"
import { sessionClient } from "./client.mjs"
import { cookiesOf, emailOf, keyOf, metaOf, uidOf } from "./auth.mjs"

const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString("en-US") : "—")

// 不再从 series.start 推 resetsAt：那是 /dashboard/usage/data 的**绘图窗口起点**（now-7d / now-30d），
// 不是额度周期起点。用它推出来的「重置日」随统计 range 漂移（7d 恒 now+23d、30d 恒 now+30d），
// 是编造的数据（dsh-plugin-dev §4：厂商没报就不写）。上游没有权威的周期起点字段，就不报 resetsAt。

export function buildUsage({ auth, tg, tgFailed = false } = {}) {
  const meta = metaOf(auth)
  const windows = []
  const allowance = Number(tg?.tokens_allowance ?? meta.tokensAllowance ?? 0)
  // R19-4：厂商没报 tokens_used 时绝不填 0（0=已用尽，会让耗尽账号被排到队首）。
  const rawUsed = tg?.tokens_used ?? meta.tokensUsed
  const usedFinite = Number.isFinite(Number(rawUsed)) && String(rawUsed ?? "").trim() !== ""
  const used = usedFinite ? Number(rawUsed) : null
  // R18-2: 上游此刻的答案压过存档。旧写法 `tg?.verified === true || meta.tgVerified === true` 让
  // meta 里那次旧验证永久生效：上游明确回 verified:false（换绑/撤销）后，卡面仍显示「已解锁 1M/月」。
  // tg 读成功就以 tg 为准，只有 tg 失败（拿不到答案）才回退到 meta。
  const verified = tg ? tg.verified === true : meta.tgVerified === true

  if (verified && allowance > 0 && usedFinite && used != null) {
    windows.push({
      name: "免费额度（每 30 天）",
      used: Math.min(100, (Math.max(0, used) / allowance) * 100),
      amount: Math.max(0, used),
      limit: allowance,
      unit: "tokens",
      display: `${fmt(Math.max(0, allowance - used))} / ${fmt(allowance)} 剩余`,
    })
  } else if (verified && allowance > 0) {
    windows.push({
      name: "免费额度（每 30 天）",
      limit: allowance,
      unit: "tokens",
      display: `${fmt(allowance)} / ${fmt(allowance)} 剩余（本次未读到已用量）`,
    })
  } else if (!verified && tgFailed) {
    // tg 读取失败 ≠ 未验证：别把已验证账号误报成「未解锁」（与 statusInfo 的 quotaReadFailed 一致）
    windows.push({
      name: "免费额度（状态读取失败）",
      unit: "tokens",
      display: "额度状态暂时读取失败，不代表未解锁；稍后重试，或用 status / unlock 查看",
    })
  } else if (!verified) {
    windows.push({
      name: "免费额度（未解锁）",
      balance: 0,
      unit: "tokens",
      display: "在 Telegram 里验证一次即解锁 1,000,000 tokens/月（工具 unlock 给深链）",
    })
  } else {
    // R18-3: 走到这里 = 上游说已验证，但**没有可用的额度数字**（tg 没给 tokens_allowance，
    // meta 也没有）。旧写法把这条分支钉在 `verified && tgFailed` 上，于是
    // verified=true + tgFailed=false + allowance=0 会落空，windows 变成空数组 ——
    // 宿主的卡面就什么都不显示（本轮 1M 额度耗尽时实测正是这条路）。
    // 如实报「数字读不到」，措辞按 tg 是否读取失败区分。
    windows.push({
      name: "免费额度（状态读取失败）",
      unit: "tokens",
      display: tgFailed
        ? "已解锁 1M/月，但本次额度数字暂时读取失败；稍后重试，或用 status 查看"
        : "已解锁 1M/月，但上游本次没有返回额度数字；稍后重试，或用 status 查看",
    })
  }

  // 「近 7 天」不放进 windows：宿主会把没有 used 的窗口渲染成 0%，
  // 而这是「用量旁注」不是配额窗口（dsh-plugin-dev §4：没报 used 就绝不填 0）。
  // 按天明细走 `usage` 工具（range=7d|30d），配额窗口只报真实 used/limit。

  return {
    user: emailOf(auth) || uidOf(auth) || undefined,
    plan: verified ? "free（已解锁 1M/月）" : "free（TG 未验证）",
    windows,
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
    // 配额卡片仅消费 TG 总账；按天明细由 usage 工具按需读取。
    // 不再额外请求 usage/data 与 usage/logs 后丢弃结果。
    let tg = null
    let failed = false
    try { tg = await client.telegramStatus() } catch { failed = true }
    const value = buildUsage({ auth, tg, tgFailed: failed })
    cache = { at: now(), authId, value, failed }
    return value
  }

  return { read }
}
