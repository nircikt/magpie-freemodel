// 签到 hook
//
// freemodel.in 没有「每日领取」端点（官网 /docs/free-plan：额度每 30 天自动刷新，
// 免费档还要求一次 Telegram 验证）。所以这个 hook 不做假签到，只做三件真实的事：
//   1) 刷新 Telegram 验证状态（解锁后额度立刻变成 1,000,000）
//   2) 回读本月额度 used/allowance
//   3) 把「未解锁 / 快到期 / 额度将尽」如实报出来

import { sessionClient } from "./client.mjs"
import { cookiesOf, emailOf, keyOf, metaOf } from "./auth.mjs"

export function createCheckinHook({ fetchImpl = globalThis.fetch } = {}) {
  return async function checkin(getAuth) {
    let auth
    try {
      auth = await getAuth()
    } catch (error) {
      // 瞬时读取失败（IPC/文件抖动）≠ 账号坏：标 kept 让宿主下次重试。
      // 标 expired 会把一个有效账号直接打死（dsh-plugin-dev §3：只有终局码才 expired）。
      return { outcome: "failed", message: `读取 FreeModel 登录态失败：${error?.message ?? error}`, signIn: "kept" }
    }
    if (!keyOf(auth)) {
      return { outcome: "failed", message: "FreeModel 未登录", signIn: "expired" }
    }
    const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })
    let tg
    try {
      tg = await client.telegramStatus()
    } catch (error) {
      // 瞬时读取失败 ≠ 账号坏：与上面 getAuth 失败一致标 kept，别让宿主把有效账号打死（§3）
      return { outcome: "failed", message: `读取额度失败：${error?.message ?? error}`, signIn: "kept" }
    }

    const allowance = Number(tg?.tokens_allowance ?? 0)
    const used = Number(tg?.tokens_used ?? 0)
    const who = emailOf(auth) || "FreeModel"

    if (tg?.verified !== true) {
      const link = metaOf(auth).tgVerifyUrl
      return {
        outcome: "failed",
        // 账号有效、只是没解锁：标 kept，不是 expired（§3：只有终局码才 expired）
        signIn: "kept",
        message: `${who}：1M 免费额度还没解锁，需要在 Telegram 验证一次`
          + (link ? `（打开 ${link}）` : "（仪表盘点 Unlock free tokens）"),
      }
    }

    const remaining = Math.max(0, allowance - used)
    const pct = allowance > 0 ? Math.round((remaining / allowance) * 100) : 0
    return {
      outcome: "done",
      message: `${who}：本月剩余 ${remaining.toLocaleString("en-US")} / ${allowance.toLocaleString("en-US")} tokens（${pct}%），每 30 天自动刷新`,
    }
  }
}
