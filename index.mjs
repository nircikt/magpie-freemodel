// magpie-FreeModel —— freemodel.in 一体化插件
//
// 一个插件里做完这些事：
//   · 登录：fm_ 密钥粘贴 / 邮箱+密码（自动解滑片拼图）/ 自动注册（同样自动解拼图）
//   · 反代：/v1/chat/completions 与 /v1/models 原样透传（含 SSE 流）
//   · 额度：/api/telegram/status 的 1M 免费额度 + /dashboard/usage/data 的按天用量
//   · 活动：Telegram 验证解锁（给深链，验证后自动检测）+ 邀请返利（链接/绑定邀请码）
//   · 工具：status / unlock / usage / referral / keys / register
//   · 签到 hook：不造假签到，如实回读「本月剩余额度 / 未解锁提醒」

import { freeModelAuth, keyOf } from "./src/auth.mjs"
import { createCatalog, createRelay } from "./src/relay.mjs"
import { createUsageReader } from "./src/usage.mjs"
import { createCheckinHook } from "./src/checkin.mjs"
import { keysInfo, referralInfo, registerMany, statusInfo, unlockInfo, usageInfo } from "./src/tools.mjs"
import {
  BASE,
  ICON,
  PROVIDER,
  PROVIDER_NAME,
  PROVIDER_WEBSITE,
  SDK,
  modelsForConfig,
  modelsForProvider,
} from "./src/context.mjs"

export const FreeModelPlugin = async (ctx = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const catalog = createCatalog({ fetchImpl })
  const usageReader = createUsageReader({ fetchImpl })
  const checkin = createCheckinHook({ fetchImpl })
  const logger = (message, level = "info") => {
    try {
      ctx?.client?.app?.log?.({ service: "freemodel", level, message })
    } catch {
      // 没有日志通道就算了
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(),
        searches: false,
        website: PROVIDER_WEBSITE,
      }
      cfg.provider[PROVIDER].website ??= PROVIDER_WEBSITE
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,

      methods: freeModelAuth({ fetchImpl }),

      async loader(getAuth) {
        const base = {
          baseURL: BASE,
          apiKey: "",
          headers: { "user-agent": "magpie-freemodel/0.1" },
        }
        let auth = null
        try {
          auth = await getAuth()
        } catch {
          auth = null
        }
        const key = keyOf(auth)
        if (!key) {
          return {
            ...base,
            fetch: async () => new Response(
              JSON.stringify({
                error: {
                  message: "还没有登录 FreeModel：在 magpie 里选「fm_ 密钥」或「邮箱密码登录」",
                  type: "freemodel_error",
                  code: "sign_in_required",
                },
              }),
              { status: 401, headers: { "content-type": "application/json" } },
            ),
          }
        }
        // 预热模型目录（失败不影响请求）
        catalog.read(key).catch(() => {})
        return {
          ...base,
          fetch: createRelay({ getAuth, fetchImpl, catalog }),
        }
      },

      async usage(getAuth) {
        let auth = null
        try {
          auth = await getAuth()
        } catch {
          return { error: "读取登录态失败", windows: [] }
        }
        return usageReader.read(auth)
      },

      checkin,
    },

    provider: {
      id: PROVIDER,
      async models(_fallback, { auth } = {}) {
        const key = keyOf(auth)
        if (key) {
          const models = await catalog.read(key)
          if (models && Object.keys(models).length > 0) return models
        }
        return modelsForProvider()
      },
    },

    tool: {
      status: {
        description: "查看 FreeModel 账号：登录方式、fm_ 密钥（打码）、Telegram 验证状态、本月 1M 免费额度用量、可用模型与限速。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute() {
          return JSON.stringify(await statusInfo({ fetchImpl }))
        },
      },
      unlock: {
        description: "FreeModel 的「活动」：1M 免费额度需要一次 Telegram 验证。返回验证深链（@FreeModels_bbot）与当前状态；已在 Telegram 验证过则直接给额度。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute() {
          return JSON.stringify(await unlockInfo({ fetchImpl }))
        },
      },
      usage: {
        description: "FreeModel 用量明细：按天曲线（请求数/tokens/成本/错误）与日志条数，可选 range=7d 或 30d。",
        args: {
          type: "object",
          properties: { range: { type: "string", description: "7d 或 30d，默认 7d" } },
          additionalProperties: false,
        },
        async execute(args = {}) {
          const range = String(args.range ?? "7d").trim() || "7d"
          return JSON.stringify(await usageInfo({ range, fetchImpl }))
        },
      },
      referral: {
        description: "FreeModel 邀请返利：返回你的邀请链接（register?ref=FM-xxxx）与规则（双方各 1M tokens，无上限）；带 code 参数则把账号绑定到某人的邀请码。",
        args: {
          type: "object",
          properties: { code: { type: "string", description: "要绑定的邀请码（FM-xxxxxx），可选" } },
          additionalProperties: false,
        },
        async execute(args = {}) {
          return JSON.stringify(await referralInfo({ code: args.code ?? "", fetchImpl }))
        },
      },
      keys: {
        description: "列出 FreeModel 仪表盘里的 API Key（id/名称/权限/限速/用量），密钥打码显示。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute() {
          return JSON.stringify(await keysInfo({ fetchImpl }))
        },
      },
      register: {
        description: "批量注册 FreeModel 账号（自动解滑片拼图、自动建 Default API Key），密钥写入 ~/.config/magpie/freemodel-accounts.json，对话里只回显打码值。accounts 最多 20 条。",
        args: {
          type: "object",
          properties: {
            accounts: {
              type: "array",
              description: "账号列表",
              items: {
                type: "object",
                properties: {
                  email: { type: "string" },
                  password: { type: "string" },
                  name: { type: "string" },
                },
                required: ["email", "password"],
              },
            },
            emailSuffix: { type: "string", description: "备注用的域名后缀，可选" },
          },
          required: ["accounts"],
          additionalProperties: false,
        },
        async execute(args = {}) {
          return JSON.stringify(await registerMany({
            accounts: Array.isArray(args.accounts) ? args.accounts : [],
            emailSuffix: args.emailSuffix ?? "",
            fetchImpl,
          }))
        },
      },
    },
  }
}

export default FreeModelPlugin
