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
      // 缺 key ≠ 凭据被吊销：插件重载 / IPC 抖动时 getAuth() 可能解析成 null 或 {}。
      // 旧代码在这里标 expired，把一个密钥完好的健康账号直接打成「已登出」——
      // 实测 0.4.30 重装窗口里 providers 显示 ○ signed out，网关随后 401「no key reached FreeModel」。
      // §3：只有上游终局否认（401 invalid_key）才 expired；本地读不到一律 kept，让宿主下次重试。
      return {
        outcome: "failed",
        message: "FreeModel 登录态暂时读不到（本机状态问题，不代表凭据失效）；若确实未登录，请在 magpie 里登录一次",
        signIn: "kept",
      }
    }
    const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })
    let tg
    try {
      tg = await client.telegramStatus()
    } catch (error) {
      // 此端点验证会话而非 API key：会话过期或网络错误均保留凭据。
      return { outcome: "failed", message: `读取额度失败：${error?.message ?? error}`, signIn: "kept" }
    }

    const who = emailOf(auth) || "FreeModel"
    const allowanceRaw = tg?.tokens_allowance
    const usedRaw = tg?.tokens_used
    if (tg?.verified === true && (!Number.isFinite(Number(allowanceRaw)) || Number(allowanceRaw) <= 0)) {
      // 已验证但上游没给额度数字：不能 `?? 0` 拼出「剩余 0 / 0 tokens（0%）」——
      // 那是把「读不到」谎报成「用完了」，会让宿主/用户误判账号状态（dsh-plugin-dev V3）。
      return {
        outcome: "done",
        message: `${who}：Telegram 已验证，但本次没读到额度数字（上游未返回或暂时异常），请稍后用 status 工具复核`,
      }
    }

    const allowance = Number(allowanceRaw ?? 0)
    const used = Number(usedRaw ?? 0)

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
