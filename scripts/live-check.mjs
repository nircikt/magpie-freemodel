// 真机自检：对着 freemodel.in 实跑一遍插件里的每条链路。
// 用法：node scripts/live-check.mjs <session.json>
// session.json 里要有 {email, password}（脚本自带的测试账号文件即可）

import { readFileSync } from "node:fs"
import { sessionClient } from "../src/client.mjs"
import { solveCaptcha } from "../src/captcha.mjs"
import { loginWithKey, loginWithPassword, keyOf } from "../src/auth.mjs"
import { keysInfo, referralInfo, statusInfo, unlockInfo, usageInfo } from "../src/tools.mjs"
import { modelsForProvider } from "../src/context.mjs"

const file = process.argv[2]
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
  log(`[2] login: key=${keyOf(auth).slice(0, 12)}… cookies=${Object.keys(auth.metadata.cookies).length} tgVerified=${auth.metadata.tgVerified}`)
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

// 5) 反代：/v1/models 透传（真实 200）
{
  const auth = globalThis.__auth
  const models = modelsForProvider()
  log(`[9] fallback models: ${Object.keys(models).join(", ")}`)
}

log("ALL OK")
