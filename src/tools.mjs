// 工具集：status / unlock / usage / referral / keys / register
//
// 工具从 magpie 的登录记录里取当前账号（和插件自己请求用同一份凭据），
// 与 magpie-yuankong 的 account/checkin/activity 工具同一套写法。
//
// 重要：`fm_` 密钥只能调 /v1；额度 / 用量 / 邀请 / Key 管理都要 Laravel 会话（cookies），
// 所以用「密钥」方式登录的账号在这些工具里会拿到 needsSession 提示，而不是假装成功。

import { readFileSync, mkdirSync, writeFileSync, renameSync, statSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname } from "node:path"

import { PROVIDER, FREE_LIMITS, FREE_MODELS, ORIGIN, TELEGRAM_BOT } from "./context.mjs"
import { sessionClient } from "./client.mjs"
import { cookiesOf, emailOf, keyOf, metaOf, registerAccount, telegramLink, uidOf } from "./auth.mjs"

export const CONFIG_HOME = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
export const STORE_PATH = join(CONFIG_HOME, "magpie", "plugin-auth.json")
export const ACCOUNTS_PATH = join(CONFIG_HOME, "magpie", "freemodel-accounts.json")

// 账本写入串行化：进程内 promise 链 + 跨进程目录锁，杜绝两个 register 并发
// 「读-改-写」互相覆盖（AGENTS.md 账本铁律）。原子 rename 只防写坏，不防丢失更新：
// A 读 [old] 追加 a、B 同时读 [old] 追加 b，后写的会把先写的整条覆盖掉。
let ledgerChain = Promise.resolve()
// 0.4.32：等待锁不能同步阻塞。原写法 `Atomics.wait(...)` 把**整个插件进程**的
// 事件循环按住最长 8 秒：另一个进程正持锁时，本进程里所有在飞的请求（别的账号的
// 流式回答、额度刷新、GUI 的卡面）一起卡住，看起来就是「插件没反应」。
// 改成 await 定时器：同一条 ledgerChain 仍然串行，但等待期间事件循环照常跑。
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function acquireLedgerLock(lockPath, timeoutMs = 8000) {
  // R19-6: 抢锁前先建父目录；原写法在全新 XDG 目录下直接 ENOENT，账本永远写不进去。
  mkdirSync(dirname(lockPath), { recursive: true })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      mkdirSync(lockPath) // mkdir 是原子的：成功即持锁
      return true
    } catch (e) {
      if (e?.code !== "EEXIST") throw e
      try {
        const st = statSync(lockPath)
        // 持锁进程崩溃会留下死锁；超 30s 视为陈旧，清掉重试
        if (Date.now() - st.mtimeMs > 30_000) {
          rmSync(lockPath, { recursive: true, force: true })
          continue
        }
      } catch { /* 锁刚被别人释放，下轮再抢 */ }
      if (Date.now() > deadline) return false // 超时则best-effort继续，绝不无限阻塞
      await sleep(40)
    }
  }
}
// 返回 null=成功，字符串=失败原因。读-合并-原子写全程在锁内。
async function saveLedger(saved, accountsPath) {
  const run = ledgerChain.then(async () => {
    const lockPath = `${accountsPath}.lock`
    let locked = false
    try {
      locked = await acquireLedgerLock(lockPath)
      let prev = []
      try {
        prev = JSON.parse(readFileSync(accountsPath, "utf8"))
      } catch {
        prev = []
      }
      const base = Array.isArray(prev) ? prev : []
      const seen = new Set(base.map((r) => `${r.email}\u0000${r.apiKey}`))
      const merged = base.slice()
      for (const rec of saved) {
        const id = `${rec.email}\u0000${rec.apiKey}`
        if (!seen.has(id)) {
          seen.add(id)
          merged.push(rec)
        }
      }
      mkdirSync(dirname(accountsPath), { recursive: true })
      const tmp = `${accountsPath}.tmp-${Date.now()}-${process.pid}`
      // 账本里是**明文 fm_ 密钥**（AGENTS.md 铁律 2 的唯一存放处）：新建文件必须
      // 0600，否则 POSIX 上按 umask 落成 0644，同机其他用户可读。
      writeFileSync(tmp, JSON.stringify(merged, null, 2), { encoding: "utf8", mode: 0o600 })
      renameSync(tmp, accountsPath)
      return null
    } catch (error) {
      return String(error?.message ?? error)
    } finally {
      if (locked) {
        try { rmSync(lockPath, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
  })
  ledgerChain = run.catch(() => {})
  return run
}

const NO_SESSION_HINT =
  "fm_ 密钥只能调模型；额度 / 用量 / 邀请 / Key 管理需要会话，请在 magpie 里用「邮箱 + 密码登录」再登录一次同一账号"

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
  let best = null
  for (const k of keys) {
    const v = store[k]
    if (!v || typeof v !== "object") continue
    const at = String(v?.metadata?.savedAt ?? "")
    if (!best || at > String(best?.metadata?.savedAt ?? "")) best = v
  }
  return best
}

export function maskKey(key) {
  const k = String(key ?? "")
  if (!k) return ""
  // 短 key 时 head+tail 会重叠、几乎泄露全文（违反「密钥不进对话」）。
  // 保证至少留 8 个字符不露面，露出的不超过一半。
  const head = Math.min(10, Math.max(0, Math.floor(k.length / 2) - 4))
  const tail = head > 0 ? Math.min(4, k.length - head - 8) : 0
  if (head <= 0 || tail <= 0) return `${k.slice(0, 3)}…（已打码）`
  return `${k.slice(0, head)}…${k.slice(-tail)}`
}

function hasSession(auth) {
  return Object.keys(cookiesOf(auth)).length > 0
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
  const session = Object.keys(cookies).length > 0
  const client = sessionClient({ fetchImpl, cookies })

  let tg = null
  let needsSession = false
  try {
    tg = await client.telegramStatus()
  } catch (e) {
    needsSession = String(e?.code ?? "") === "session_required" || !session
    tg = { error: String(e?.message ?? e) }
  }

  let models = null
  let keyValid = false
  try {
    // 带 key 读取账号可用目录；匿名端点返回的是公开目录，不代表账号权益。
    if (key) {
      const vr = await client.validateKey(key)
      keyValid = vr?.ok === true
      models = keyValid ? vr.models : null
    }
  } catch {
    models = null
  }

  // 第二十五轮 tgMeta 已不再把读失败写成 0；这里若用 ?? 0 兜底，tg={error:"..."} 时
  // tokens_allowance 为 undefined → 0，等于在展示层重新断言「额度用完了」。只取真实有限数值。
  const rawAllow = tg?.tokens_allowance
  const rawUsed = tg?.tokens_used
  const allowance = Number.isFinite(Number(rawAllow)) && Number(rawAllow) > 0 ? Number(rawAllow) : NaN
  const used = Number.isFinite(Number(rawUsed)) && Number(rawUsed) >= 0 ? Number(rawUsed) : NaN
  const remaining = Number.isFinite(allowance) && Number.isFinite(used) ? Math.max(0, allowance - used) : NaN
  const out = {
    signedIn: true,
    keyValid,
    site: ORIGIN,
    email: emailOf(auth) || undefined,
    uid: uidOf(auth) || undefined,
    apiKey: maskKey(key),
    hasSession: session,
    telegram: {
      verified: tg?.verified === true,
      stage: tg?.stage ?? null,
      bot: TELEGRAM_BOT,
      ...(tg?.telegram_username ? { username: tg.telegram_username } : {}),
      verifyUrl: metaOf(auth).tgVerifyUrl ?? null,
      note: tg?.error
        ? `额度状态读取失败（${tg.error}）——不代表未验证，稍后重试或用 unlock 查看`
        : tg?.verified
          ? "已解锁 1,000,000 tokens/月"
          : "未验证：1M 免费额度处于锁定状态",
      ...(tg?.error ? { quotaReadFailed: true } : {}),
      ...(needsSession ? { needsSession: true, hint: NO_SESSION_HINT } : {}),
    },
    quota: Number.isFinite(allowance) && Number.isFinite(used)
      ? { allowance, used, remaining }
      : { readFailed: true, note: "额度状态读取失败或未解锁，无法给出数字（0 表示已用完，不能用来兜底）" },
    models: models ? models.map((m) => m.id) : FREE_MODELS.map((m) => m.id),
    limits: FREE_LIMITS,
  }
  return out
}

export async function unlockInfo({ fetchImpl = globalThis.fetch, store = readStore() } = {}) {
  const auth = storedAuth(store)
  if (!auth) return { ok: false, error: "未登录 FreeModel" }
  const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })

  let tg = null
  try {
    tg = await client.telegramStatus()
  } catch (e) {
    if (String(e?.code ?? "") === "session_required") {
      return {
        ok: false,
        needsSession: true,
        error: e.message,
        hint: NO_SESSION_HINT,
        fallback: "或自己打开 https://freemodel.in/dashboard → Unlock free tokens，用同一账号登录后拿深链",
      }
    }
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
    verifyUrl: link?.url ?? "https://t.me/FreeModels_bbot",
    steps: link
      ? [`在 Telegram 打开 ${link.url}`, "点 Start（/start），等 bot 回复 Verified", "回到 magpie 再调一次 status，额度即为 1,000,000"]
      : ["打开 https://freemodel.in/dashboard 点 Unlock free tokens 拿深链", "在 Telegram 完成 /start verify", "回 magpie 调 status"],
    message: "1M 免费额度需要一次 Telegram 验证；验证是人工点一下，插件不能替你做，但会自动检测结果",
  }
}

export async function usageInfo({ range = "7d", fetchImpl = globalThis.fetch, store = readStore() } = {}) {
  // 站点只支持 7d|30d；别的值直接给可读错误，不浪费一次上游往返再拿回模糊报错
  if (range !== "7d" && range !== "30d") {
    return { ok: false, error: `range 只支持 "7d" 或 "30d"，收到：${String(range).slice(0, 24)}` }
  }
  const auth = storedAuth(store)
  if (!auth) return { ok: false, error: "未登录 FreeModel" }
  if (!hasSession(auth)) return { ok: false, needsSession: true, error: NO_SESSION_HINT }

  const client = sessionClient({ fetchImpl, cookies: cookiesOf(auth) })
  const [tg, usage] = await Promise.all([
    client.telegramStatus().catch((e) => ({ error: String(e?.message ?? e), code: e?.code })),
    client.usage(range).catch((e) => ({ error: String(e?.message ?? e), code: e?.code })),
  ])
  if (tg?.code === "session_required" || usage?.code === "session_required") {
    return { ok: false, needsSession: true, error: NO_SESSION_HINT }
  }
  // 读取失败不能粉饰成「ok + 全 0」：那等于告诉用户「你这周没用过量」（A1 类错误吞成成功）。
  if (usage?.error) {
    return { ok: false, error: `读取用量失败：${usage.error}`, range, telegram: tg?.error ? { error: tg.error } : tg }
  }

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
  if (!hasSession(auth)) return { ok: false, needsSession: true, error: NO_SESSION_HINT }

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
  if (!hasSession(auth)) return { ok: false, needsSession: true, error: NO_SESSION_HINT }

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
// 宿主工具硬限 55s，单次最多 3 个 + 45s 软预算；超出的部分通过 nextOffset/remaining 续跑
export async function registerMany({
  accounts = [],
  offset = 0,
  emailSuffix = "",
  fetchImpl = globalThis.fetch,
  perCall = 3,
  budgetMs = 45_000,
  // 可注入以便单测：默认走真实注册与真实账本路径，生产行为不变
  registerImpl = registerAccount,
  accountsPath = ACCOUNTS_PATH,
} = {}) {
  // 非法入参不能静默变成空结果：调用方（含直调本函数的脚本）拿到的必须是可读错误
  if (!Array.isArray(accounts)) {
    return {
      ok: false,
      error: 'accounts 必须是数组，例如 [{"email":"…","password":"…"}]（可选 name）',
      results: [], registered: 0, processed: 0, remaining: 0, nextOffset: null,
    }
  }
  // offset 可能来自脚本的数字字符串（"2"）：Number.isInteger("2") 为 false，静默归 0 会重复注册同一批
  const offsetNum = Number(offset)
  const start = Number.isInteger(offsetNum) && offsetNum > 0 ? offsetNum : 0
  // offset 越界时旧代码 slice 出空数组 → 返回 ok:false + 一堆 0，没有任何解释，
  // 调用方以为「注册失败」而实际是「起点传错了」。给可读错误。
  if (accounts.length > 0 && start >= accounts.length) {
    return {
      ok: false,
      error: `offset=${start} 超出范围：accounts 只有 ${accounts.length} 条（有效 offset 为 0..${accounts.length - 1}）`,
      results: [], registered: 0, processed: 0, remaining: 0, nextOffset: null,
    }
  }
  const slice = accounts.slice(start, start + perCall)
  const deadline = Date.now() + budgetMs
  const results = []
  const saved = []
  let timedOut = false
  for (const item of slice) {
    if (Date.now() > deadline) {
      timedOut = true
      break
    }
    const email = String(item.email ?? "").trim()
    // 密码绝不能 trim：注册时 trim 会把 " pass1234 " 变成 "pass1234" 存进上游，
    // 而登录入口（loginWithPassword / registerAccount）不 trim → 用户用原密码登录必然失败。
    // trim 只用来判「是否为空」，传给上游和账本的必须是原值。
    const password = String(item.password ?? "")
    if (!email || !password.trim()) {
      results.push({ email, ok: false, error: "缺 email 或 password" })
      continue
    }
    try {
      const auth = await registerImpl({ name: item.name ?? "FreeModel User", email, password, fetchImpl })
      const rec = {
        email,
        password,
        apiKey: auth.key,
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
  // 落盘失败必须让用户知道：新注册账号的完整 key 只存在这份文件里，
  // 静默吞掉写失败 = key 永久丢失且用户不知情。串行+锁+去重合并见 saveLedger。
  let saveError = null
  if (saved.length > 0) {
    saveError = await saveLedger(saved, accountsPath)
  }
  if (saveError) {
    for (const r of results) if (r.ok) r.keySaved = false
  }
  const done = start + results.length
  const remaining = Math.max(0, accounts.length - done)
  return {
    ok: results.some((r) => r.ok),
    registered: saved.length,
    results,
    processed: results.length,
    remaining,
    nextOffset: remaining > 0 ? done : null,
    timedOut: timedOut || undefined,
    hint: remaining > 0
      ? `还剩 ${remaining} 个未注册：再调一次并在 offset 里填 ${done}（每次最多 ${perCall} 个，宿主工具限时 55 秒）`
      : undefined,
    accountsFile: accountsPath,
    // 注册成功但没写进文件 = key 只在上游存在，本机 nowhere。必须显著告知。
    savedToFile: saveError ? false : saved.length > 0,
    saveError,
    saveWarning: saveError
      ? `⚠️ ${saved.length} 个账号已注册成功，但密钥写入 ${accountsPath} 失败（${saveError}）。` +
        "完整 key 未落盘将无法找回：请排除磁盘/权限问题后，到 freemodel.in 仪表盘重新查看或轮换这些账号的 Key。"
      : null,
  }
}
