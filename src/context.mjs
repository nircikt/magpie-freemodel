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

// 实测：免费档可用的模型（2026-12-11 复核 /v1/models 的 capabilities/input_modalities）
// 这里只做离线兜底，真实目录以 /v1/models 为准（catalog 10min 缓存）
// vision 字段来自实测：glm-5.3-flash 的 caps 无 vision、input_modalities 只有 text —— 纯文本模型。
// 兜底表若给它写 image:true，catalog 失败时 magpie 会往纯文本模型发图 → 上游报错。
export const FREE_MODELS = Object.freeze([
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", rate: "1.5×", vision: true },
  { id: "claude-haiku-5.5", name: "Claude Haiku 5.5", vision: true },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash", vision: false },
  { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", vision: true },
  { id: "grok-4.7", name: "Grok 4.7", vision: true },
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

// 声明给 magpie 的上下文上限：免费档 maxPromptTokens=128K 是硬限，
// 即便上游报 context_window=1000000，超过 128K 的 prompt 一样被拒。
// 声明 1M 会让 agent 迟迟不压缩 → 上游拒长输入（dsh-plugin-dev §5：limit.context 禁止凭印象填）。
export const DECLARED_CONTEXT = FREE_LIMITS.maxPromptTokens

// 上游 context_window 为 0 / 缺失时不作凭印象猜测，直接用免费档硬限兜底
export function contextOf(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DECLARED_CONTEXT
  return Math.min(n, DECLARED_CONTEXT)
}

export function modelEntry(def, base = BASE) {
  const id = def.id
  const vision = def.vision !== false
  const input = { text: true, image: vision, audio: false, video: false, pdf: false }
  const output = { text: true, image: false, audio: false, video: false, pdf: false }
  return {
    id,
    name: def.name || id,
    api: { id, url: base, npm: SDK },
    status: "active",
    free: def.free !== false,
    ...(def.rate ? { rate: def.rate } : {}),
    limit: { context: contextOf(def.contextK ? def.contextK * 1000 : 0), output: 32_768 },
    // 两个位置两种拼写：config 静态顶层 tool_call，provider.models 顶层 toolcall（§5）
    tool_call: true,
    toolcall: true,
    attachment: vision,
    modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: vision,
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

// 静态实测表按 id 索引：上游 /v1/models 不带能力字段时用它兜底
const FREE_BY_ID = new Map(FREE_MODELS.map((m) => [m.id, m]))

// 把 /v1/models 的原始条目映射成 magpie 模型条目
export function modelEntryFromApi(m) {
  const id = String(m?.id ?? "").trim()
  if (!id) return null
  const known = FREE_BY_ID.get(id)
  // 实测（2026-12-11）：上游 /v1/models 只回 {id,object,created,owned_by,name}，
  // 没有 capabilities / input_modalities / context_window。若照搬空数组，会把
  // tool_call / vision / reasoning 全判 false——而实时目录是正常路径（catalog 成功时），
  // 等于宿主不给这些模型发 tools、不发图，功能全废。
  // 正解：上游显��给了就用上游；没给就用静态实测表兜底（未知模型保守默认）。
  // 空数组 = 「没声明」，不是「声明没有」：capabilities:[] 若当成显式声明会把 tool_call/reasoning
  // 判 false（宿主不发 tools）；input_modalities:[] 会让 input.text=false（模型被踢出 chat 列表）。
  // 两者都必须与「字段缺失」一样走静态实测表兜底，只有非空数组才算上游真的表了态。
  const hasCaps = Array.isArray(m?.capabilities) && m.capabilities.length > 0
  const hasMods = Array.isArray(m?.input_modalities) && m.input_modalities.length > 0
  const caps = hasCaps ? m.capabilities : []
  const mods = hasMods
    ? m.input_modalities
    : known
      ? (known.vision !== false ? ["text", "image"] : ["text"])
      : ["text"]
  const toolcall = hasCaps ? caps.includes("tools") : true
  const reasoning = hasCaps ? caps.includes("reasoning") : true
  const ctx = contextOf(m?.context_window)
  const seesImage = mods.includes("image")
  const seesFile = seesImage || mods.includes("pdf")
  return {
    id,
    name: String(m?.name || known?.name || id),
    api: { id, url: BASE, npm: SDK },
    status: "active",
    description: typeof m?.description === "string" ? m.description : undefined,
    free: true,
    ...(known?.rate ? { rate: known.rate } : {}),
    limit: { context: ctx, output: 32_768 },
    tool_call: toolcall,
    toolcall,
    attachment: seesFile,
    modalities: { input: mods, output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning,
      toolcall,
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
