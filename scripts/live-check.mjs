// 真机自检：对着 freemodel.in 实跑一遍插件里的每条链路。
// 用法：node scripts/live-check.mjs <session.json>
// session.json 里要有 {email, password}（脚本自带的测试账号文件即可）

import { readFileSync } from "node:fs"
import { sessionClient } from "../src/client.mjs"
import { solveCaptcha } from "../src/captcha.mjs"
import { loginWithKey, loginWithPassword, keyOf } from "../src/auth.mjs"
import { maskKey, keysInfo, referralInfo, statusInfo, unlockInfo, usageInfo } from "../src/tools.mjs"
import { modelsForProvider } from "../src/context.mjs"
import { createRelay } from "../src/relay.mjs"

const file = process.argv[2]
if (!file) {
  console.error("用法：node scripts/live-check.mjs <session.json>\nsession.json 需含 {email, password}")
  process.exit(2)
}
const seed = JSON.parse(readFileSync(file, "utf8"))
const email = seed.email
const password = seed.password

const log = (...a) => console.log(...a)

// 1) 拼图求解（纯 JS PNG 解码 + 梯度）
{
  const c = sessionClient({})
  await c.request("GET", "/register")
  const t0 = Date.now()
  const { token, x } = await solveCaptcha({
    request: (m, p, o) => c.request(m, p, o),
    referer: "https://freemodel.in/register",
  })
  log(`[1] captcha: x=${x} tokenLen=${token.length} ${Date.now() - t0}ms`)
}

// 2) 邮箱密码登录 -> 自动读 Default API Key
{
  const auth = await loginWithPassword({ email, password })
  // 铁律 #2：日志里也不许打明文。原来是 keyOf(auth).slice(0, 12) —— 那是密钥原文前缀，
  // 而本脚本的输出常被 agent 贴进对话。一律走 maskKey。
  log(`[2] login: key=${maskKey(keyOf(auth))} cookies=${Object.keys(auth.metadata.cookies).length} tgVerified=${auth.metadata.tgVerified}`)
  globalThis.__auth = auth
}

// 3) key 直连校验
{
  const auth = await loginWithKey({ key: globalThis.__auth.key })
  log(`[3] key-validate: models=${auth.metadata.models}`)
}

// 4) 工具面（注入 store，避免依赖 magpie 已安装）
{
  const auth = globalThis.__auth
  const store = { freemodel: { ...auth, access: auth.metadata?.email || auth.access } }
  const st = await statusInfo({ store })
  log(`[4] status: signedIn=${st.signedIn} email=${st.email} tg=${st.telegram?.verified} quota=${JSON.stringify(st.quota)} models=${st.models?.length}`)
  const un = await unlockInfo({ store })
  log(`[5] unlock: verified=${un.verified} url=${un.verifyUrl || "-"} steps=${Array.isArray(un.steps) ? un.steps.length : 0}`)
  const us = await usageInfo({ range: "7d", store })
  log(`[6] usage: totals=${JSON.stringify(us.totals)} days=${us.days}`)
  const rf = await referralInfo({ store })
  log(`[7] referral: ${rf.invite}`)
  const ks = await keysInfo({ store })
  log(`[8] keys: ${JSON.stringify(ks.keys?.map((k) => ({ id: k.id, name: k.name, key: k.key })))}`)
}

// 5) 反代真跑：原来这一段只打印静态兜底名单，却挂着「/v1/models 透传（真实 200）」的标题——
// 假覆盖。AGENTS.md 把本脚本当权威复测手段，就必须真的走一遍 relay，
// 且必须覆盖 /v1/chat/completions（最重要的那条路，原来完全没测）。
{
  const auth = globalThis.__auth
  const models = modelsForProvider()
  log(`[9] static fallback models: ${Object.keys(models).join(", ")}`)

  const relay = createRelay({ getAuth: async () => auth })
  const list = await relay("https://freemodel.in/v1/models", { method: "GET" })
  const listBody = await list.text()
  let liveIds = []
  try {
    liveIds = (JSON.parse(listBody)?.data ?? []).map((m) => m.id)
  } catch {
    // 下面按 status 判定
  }
  log(`[10] relay /v1/models: HTTP ${list.status} 上游模型 ${liveIds.length} 个`)
  if (list.status !== 200 || liveIds.length === 0) throw new Error(`relay /v1/models 失败：${listBody.slice(0, 200)}`)

  const pick = liveIds.find((id) => models[id]) ?? liveIds[0]
  const chat = await relay("https://freemodel.in/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: pick,
      stream: true,
      max_tokens: 300,
      messages: [{ role: "user", content: "用一句话说明什么是 DNS" }],
    }),
  })
  const chatBody = await chat.text()
  const done = chatBody.includes("[DONE]")
  const bizErr = /"error"\s*:\s*\{/.test(chatBody)
  const hasUsage = /"usage"\s*:\s*\{[^}]*total_tokens/.test(chatBody)
  log(`[11] relay /v1/chat/completions (${pick}): HTTP ${chat.status} [DONE]=${done} 业务错误=${bizErr} 流内usage=${hasUsage}`)
  if (chat.status !== 200 || !done || bizErr) throw new Error(`relay chat 失败：${chatBody.slice(0, 240)}`)
  if (!hasUsage) throw new Error("流内没有 usage —— stream_options.include_usage 注入失效（0.4.9 回归）")
}

log("ALL OK")
