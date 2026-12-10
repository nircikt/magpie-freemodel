#!/usr/bin/env node
// 交付前自检（dsh-plugin-dev §8 B2）：
//   node scripts/check.mjs
// 覆盖：manifest 契约 / 图标 / 单工厂导出 / 模型声明形态 / 工具 schema /
//       浏览器专用全局（宿主里会炸）/ 源码里的本机路径与真实密钥 / provider id 稳定性

import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const failures = []
const passes = []
const ok = (name, detail = "") => passes.push(`✓ ${name}${detail ? ` — ${detail}` : ""}`)
const bad = (name, detail) => failures.push(`✗ ${name} — ${detail}`)
const assert = (cond, name, detail) => (cond ? ok(name, detail) : bad(name, detail))

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))

// ---------- manifest ----------
assert(pkg.type === "module", "package.json type=module")
assert(typeof pkg.main === "string" && pkg.main.length > 0, "package.json 有 main", pkg.main)
assert(pkg.exports === pkg.main || pkg.exports?.["."] === pkg.main, "exports 指向同一入口", String(pkg.exports))
assert(Boolean(pkg.magpie?.name), "magpie.name 存在", pkg.magpie?.name)
const provIds = Object.keys(pkg.magpie?.providers ?? {})
assert(provIds.length === 1, "只声明一个 provider", provIds.join(","))
assert(provIds[0] === "freemodel", "provider id 稳定为 freemodel", provIds[0])
assert(/^data:image\/svg\+xml;base64,/.test(pkg.magpie?.icon ?? ""), "图标是内联 SVG data URL")
// 0.2.4 的坑：base64 里的 SVG 少一个引号 → 宿主按加载失败处理，卡片无图标
const iconSvg = Buffer.from(String(pkg.magpie.icon).split(",")[1] ?? "", "base64").toString("utf8")
const iconTags = iconSvg.match(/<[^>]*>/g) ?? []
const oddQuoteTags = iconTags.filter((t) => ((t.match(/"/g) ?? []).length) % 2 !== 0)
assert(
  /^<svg[\s\S]*<\/svg>$/.test(iconSvg.trim()) && iconTags.length > 2 && oddQuoteTags.length === 0,
  "图标 SVG 合法（<svg> 包裹 + 每个标签引号成对）",
  oddQuoteTags[0] ?? "",
)
const mc = Number(pkg.magpie?.maxConcurrency)
assert(Number.isFinite(mc) && mc >= 1 && mc <= 3, "maxConcurrency ≤ 上游免费档并发 3", String(pkg.magpie?.maxConcurrency))

// ---------- 源码扫描 ----------
const files = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full)
    else if (/\.(mjs|cjs|js|json)$/.test(name)) files.push(full)
  }
}
walk(root)

const sourceFiles = files.filter((f) => !f.includes(`${join(root, "tests")}`) && !f.endsWith("check.mjs"))
const srcText = sourceFiles.map((f) => readFileSync(f, "utf8")).join("\n")

for (const [label, pattern] of [
  ["浏览器专用全局 window.", /\bwindow\./],
  ["浏览器专用全局 document.", /\bdocument\./],
  ["localStorage", /\blocalStorage\b/],
  ["本机绝对路径 C:\\", /[A-Za-z]:\\\\Users|C:\\Users/],
  ["工作区路径", /DSH NEXT\/Harness/],
  ["明文 fm_ 密钥", /\bfm_(live|test)_[A-Za-z0-9]{16,}/],
]) {
  const hits = sourceFiles.filter((f) => pattern.test(readFileSync(f, "utf8")))
  assert(hits.length === 0, `源码无 ${label}`, hits.map((f) => relative(root, f)).join(", "))
}

// ---------- 运行时形状 ----------
const mod = await import(pathToFileURL(join(root, "index.mjs")).href)
const factories = Object.entries(mod).filter(([, v]) => typeof v === "function" && v.length <= 2)
assert(factories.length <= 2, "入口只导出一个工厂（default 另有）", factories.map(([k]) => k).join(","))

const plugin = await factories[0][1]({}, {})
assert(typeof plugin.config === "function", "导出 config()")
assert(typeof plugin.auth?.loader === "function", "导出 auth.loader()")
assert(typeof plugin.auth?.usage === "function", "导出 auth.usage()")
assert(Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length > 0, "auth.methods 非空", String(plugin.auth?.methods?.length))
assert(plugin.auth.provider === "freemodel", "auth.provider = freemodel")
const contextSrc = readFileSync(join(root, "src", "context.mjs"), "utf8")
assert(contextSrc.includes(String(pkg.magpie.icon)), "src/context.mjs 的 ICON 与 manifest 图标一致（auth.icon 用它）")
assert(contextSrc.includes('PROVIDER = "freemodel"') || /PROVIDER\s*=\s*"freemodel"/.test(contextSrc), "context 里 provider id 一致")

const cfg = {}
await plugin.config(cfg)
const models = cfg.provider?.freemodel?.models ?? {}
assert(Object.keys(models).length >= 5, "config() 未登录也给静态模型", `${Object.keys(models).length} 个`)
assert(cfg.provider?.freemodel?.api === "https://freemodel.in/v1", "config api 指向 /v1", cfg.provider?.freemodel?.api)

const five = ["text", "image", "audio", "video", "pdf"]
let capsBad = []
for (const [id, m] of Object.entries(models)) {
  for (const dir of ["input", "output"]) {
    const c = m.capabilities?.[dir] ?? {}
    const missing = five.filter((k) => typeof c[k] !== "boolean")
    if (missing.length) capsBad.push(`${id}.${dir} 缺 ${missing.join("/")}`)
  }
  if (typeof m.api?.id !== "string" || m.api.id !== id) capsBad.push(`${id} api.id 必须等于上游 id`)
  if (!(Number(m.limit?.context) > 0)) capsBad.push(`${id} limit.context 缺失`)
}
assert(capsBad.length === 0, "模型条目 capabilities 五类布尔 + api.id + limit.context", capsBad.slice(0, 4).join("; "))

const toolNames = Object.keys(plugin.tool ?? {})
assert(toolNames.length > 0, "导出 tools", toolNames.join(","))
const badTools = toolNames.filter((n) => !/^[A-Za-z0-9_-]{1,48}$/.test(n))
assert(badTools.length === 0, "工具名符合宿主正则", badTools.join(","))
const badSchemas = toolNames.filter((n) => plugin.tool[n]?.args?.type !== "object" || typeof plugin.tool[n]?.args?.properties !== "object")
assert(badSchemas.length === 0, "工具 args 是 JSON Schema object", badSchemas.join(","))
const badDesc = toolNames.filter((n) => typeof plugin.tool[n]?.description !== "string" || plugin.tool[n].description.length < 10)
assert(badDesc.length === 0, "工具都有 description", badDesc.join(","))

const checkin = plugin.auth?.checkin
assert(typeof checkin === "function", "导出 checkin hook")

// ---------- 输出 ----------
console.log(passes.join("\n"))
if (failures.length) {
  console.error(`\n${failures.join("\n")}`)
  console.error(`\n合计：${passes.length} 通过 / ${failures.length} 失败`)
  process.exit(1)
}
console.log(`\n合计：${passes.length} 通过 / 0 失败 —— 可以交付`)

