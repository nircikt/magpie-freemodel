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
import { createCatalog, createRelay, PLUGIN_VERSION } from "./src/relay.mjs"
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

  // 工具执行时把宿主的 abort（55s 硬限）透传到底层 fetch
  // 工具执行时把宿主的 abort（55s 硬限）透传到底层 fetch。
  // 坑（0.4.4 实测）：不能写 `init.signal ?? signal`——createHttp 总会传自己的
  // ctrl.signal，于是宿主 signal 永远被挤掉，abort 被静默丢弃（实测底层收不到中断）。
  // 正解：两个 signal 合并，任一触发都中断。
  const fetchFor = (signal) => {
    if (!signal || typeof signal.addEventListener !== "function") return fetchImpl
    return (url, init = {}) => {
      const own = init.signal
      let merged = signal
      if (own && typeof own.addEventListener === "function") {
        if (typeof AbortSignal.any === "function") {
          merged = AbortSignal.any([own, signal])
        } else {
          const ctrl = new AbortController()
          const trip = () => ctrl.abort()
          if (own.aborted || signal.aborted) ctrl.abort()
          else {
            own.addEventListener("abort", trip, { once: true })
            signal.addEventListener("abort", trip, { once: true })
          }
          merged = ctrl.signal
        }
      }
      return fetchImpl(url, { ...init, signal: merged })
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
      // 上游免费档硬限 3 并发（FREE_LIMITS.concurrent），给 4 会稳定吃 429
      maxConcurrency: 3,

      methods: freeModelAuth({ fetchImpl }),

      async loader(getAuth) {
        const base = {
          baseURL: BASE,
          apiKey: "",
          // 第十五轮修 catalog 的 0.3 时漏了这里：base UA 还停在 0.1，与 relay/catalog 两个出口不一致
          headers: { "user-agent": `magpie-freemodel/${PLUGIN_VERSION}` },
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
          fetch: createRelay({ getAuth, fetchImpl, catalog, onEvent: logger }),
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
        async execute(_args = {}, ctx2 = {}) {
          return statusInfo({ fetchImpl: fetchFor(ctx2?.abort) })
        },
      },
      unlock: {
        description: "FreeModel 的「活动」：1M 免费额度需要一次 Telegram 验证。返回验证深链（@FreeModels_bbot）与当前状态；已在 Telegram 验证过则直接给额度。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args = {}, ctx2 = {}) {
          return unlockInfo({ fetchImpl: fetchFor(ctx2?.abort) })
        },
      },
      usage: {
        description: "FreeModel 用量明细：按天曲线（请求数/tokens/成本/错误）与日志条数，可选 range=7d 或 30d。",
        args: {
          type: "object",
          properties: { range: { type: "string", enum: ["7d", "30d"], description: "7d 或 30d，默认 7d" } },
          additionalProperties: false,
        },
        async execute(args = {}, ctx2 = {}) {
          // 归一化大小写/空白后交给 usageInfo 校验：旧写法把 "30D"/"30d " 静默改写成 7d，
          // 用户拿着 7 天数据当 30 天看（静默错误比报错更糟）；非法值现在会拿到可读错误
          const range = String(args?.range ?? "7d").trim().toLowerCase()
          return usageInfo({ range, fetchImpl: fetchFor(ctx2?.abort) })
        },
      },
      referral: {
        description: "FreeModel 邀请返利：返回你的邀请链接（register?ref=FM-xxxx）与规则（双方各 1M tokens，无上限）；带 code 参数则把账号绑定到某人的邀请码。",
        args: {
          type: "object",
          properties: { code: { type: "string", description: "要绑定的邀请码（FM-xxxxxx），可选" } },
          additionalProperties: false,
        },
        async execute(args = {}, ctx2 = {}) {
          return referralInfo({ code: String(args?.code ?? ""), fetchImpl: fetchFor(ctx2?.abort) })
        },
      },
      keys: {
        description: "列出 FreeModel 仪表盘里的 API Key（id/名称/权限/限速/用量），密钥打码显示。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args = {}, ctx2 = {}) {
          return keysInfo({ fetchImpl: fetchFor(ctx2?.abort) })
        },
      },
      register: {
        description: "批量注册 FreeModel 账号（自动解滑片拼图、自动建 Default API Key），密钥写入 ~/.config/magpie/freemodel-accounts.json，对话里只回显打码值。单次最多 3 个（宿主工具限时 55 秒），注册更多请连续调用，remaining 会告诉你还剩多少。",
        args: {
          type: "object",
          properties: {
            accounts: {
              type: "array",
              description: "账号列表，单次最多 3 条",
              maxItems: 3,
              items: {
                type: "object",
                properties: {
                  email: { type: "string" },
                  password: { type: "string" },
                  name: { type: "string" },
                },
                required: ["email", "password"],
                additionalProperties: false,
              },
            },
            offset: { type: "integer", description: "本次从第几个开始（用于分批续跑），可选，默认 0" },
            emailSuffix: { type: "string", description: "备注用的域名后缀，可选" },
          },
          required: ["accounts"],
          additionalProperties: false,
        },
        async execute(args = {}, ctx2 = {}) {
          // 非法/空 accounts 原来被静默转成 []，返回一堆 0 没有任何解释——给可读错误
          if (!Array.isArray(args?.accounts) || args.accounts.length === 0) {
            return { ok: false, error: 'accounts 必须是非空数组：[{"email":"…","password":"…"}]（可选 name），单次最多 3 个' }
          }
          const list = args.accounts
          // 宿主/脚本可能把 offset 传成数字字符串（"3"）；Number.isInteger 直接判 false 会静默归 0，
          // 于是同一批账号被重复注册（白耗拼图尝试次数 + 拿到 email_taken）。归一成数字。
          const offsetNum = Number(args?.offset)
          const offset = Number.isInteger(offsetNum) && offsetNum > 0 ? offsetNum : 0
          const result = await registerMany({
            accounts: list,
            offset,
            emailSuffix: String(args?.emailSuffix ?? ""),
            fetchImpl: fetchFor(ctx2?.abort),
          })
          return result
        },
      },
    },
  }
}

export default FreeModelPlugin
