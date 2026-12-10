// FreeModel 常量与模型目录
export const PROVIDER = "freemodel"
export const PROVIDER_NAME = "FreeModel"
export const PROVIDER_WEBSITE = "https://freemodel.in"

// 站点根 + OpenAI 兼容入口（实测：/v1/models 与 /v1/chat/completions）
export const ORIGIN = "https://freemodel.in"
export const BASE = `${ORIGIN}/v1`
export const SDK = "@ai-sdk/openai-compatible"

export const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj48c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiM2ZDVlZmMiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMyMmQzZWUiLz48L2xpbmVhckdyYWRpZW50PjwvZGVmcz48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjMwIiBmaWxsPSJ1cmwoI2cpIi8+PGNpcmNsZSBjeD0iNjQiIGN5PSI2NCIgcj0iNDYiIGZpbGw9IiNmZmZmZmYiIG9wYWNpdHk9IjAuMTAiLz48dGV4dCB4PSI2NCIgeT0iODQiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSInU2Vnb2UgVUknLCBIZWx2ZXRpY2EsIEFyaWFsLCBzYW5zLXNlcmlmIiBmb250LXNpemU9IjQ4IiBmb250LXdlaWdodD0iNzAwIiBsZXR0ZXItc3BhY2luZz0iMSIgZmlsbD0iI2ZmZmZmZiI+Rk08L3RleHQ+PC9zdmc+"

// 实测：免费档可用的模型（2026-12-10 复核 /v1/models：已下线 gpt-6-luna，剩 5 个）
// 这里只做离线兜底，真实目录以 /v1/models 为准（catalog 10min 缓存）
export const FREE_MODELS = Object.freeze([
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", rate: "1.5×" },
  { id: "claude-haiku-5.5", name: "Claude Haiku 5.5" },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
  { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
  { id: "grok-4.7", name: "Grok 4.7" },
])

// 免费档硬约束（官网 /docs/free-plan 实测抄录）
export const FREE_LIMITS = Object.freeze({
  tokensPerCycle: 1_000_000,
  cycleDays: 30,
  rpm: 30,
  tpm: 400_000,
  concurrent: 3,
  maxPromptTokens: 128_000,
})

export const TELEGRAM_BOT = "@FreeModels_bbot"
export const TELEGRAM_CHANNEL = "@FreeModel_in"

// 时间预算
export const REQUEST_TIMEOUT_MS = 30_000
export const CHAT_TIMEOUT_MS = 600_000
export const ME_TTL_MS = 60_000

export function modelEntry(def, base = BASE) {
  const id = def.id
  const input = { text: true, image: true, audio: false, video: false, pdf: false }
  const output = { text: true, image: false, audio: false, video: false, pdf: false }
  return {
    id,
    name: def.name || id,
    api: { id, url: base, npm: SDK },
    status: "active",
    free: def.free !== false,
    ...(def.rate ? { rate: def.rate } : {}),
    limit: { context: def.contextK ? def.contextK * 1000 : 1_000_000, output: 32_768 },
    tool_call: true,
    attachment: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: true,
      input,
      output,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

export function modelsForConfig() {
  const out = {}
  for (const def of FREE_MODELS) out[def.id] = modelEntry(def)
  return out
}

export const modelsForProvider = modelsForConfig

// 把 /v1/models 的原始条目映射成 magpie 模型条目
export function modelEntryFromApi(m) {
  const id = String(m?.id ?? "").trim()
  if (!id) return null
  const caps = Array.isArray(m?.capabilities) ? m.capabilities : []
  const mods = Array.isArray(m?.input_modalities) ? m.input_modalities : ["text"]
  const ctx = Number(m?.context_window) || 1_000_000
  const seesImage = mods.includes("image")
  const seesFile = seesImage || mods.includes("pdf")
  return {
    id,
    name: String(m?.name || id),
    api: { id, url: BASE, npm: SDK },
    status: "active",
    description: typeof m?.description === "string" ? m.description : undefined,
    free: true,
    limit: { context: ctx, output: 32_768 },
    tool_call: caps.includes("tools"),
    attachment: seesFile,
    modalities: { input: mods, output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: caps.includes("reasoning"),
      toolcall: caps.includes("tools"),
      attachment: seesFile,
      input: {
        text: mods.includes("text"),
        image: seesImage,
        audio: mods.includes("audio"),
        video: mods.includes("video"),
        pdf: mods.includes("pdf"),
      },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

export function stripModelPrefix(model) {
  const raw = String(model ?? "").trim()
  return raw.startsWith(`${PROVIDER}/`) ? raw.slice(PROVIDER.length + 1) : raw
}
