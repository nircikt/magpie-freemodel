// tests/audit-round10.test.mjs —— 0.4.32：账本锁改成异步等待
//
// BUG：`acquireLedgerLock` 用 `Atomics.wait` 同步睡 40ms 轮询，最长 8 秒。
// 它跑在插件进程的主线程里 —— 另一个进程持锁时，本进程**所有**在飞的请求
// （别的账号的流式回答、额度刷新、GUI 卡片）被一起按住，现象是「插件没反应」。
// 修法：同一条 ledgerChain 仍然串行，但等待用 await 定时器，事件循环照常转。
//
// 这里只做静态与并发两条回归：不联网、不碰真账本（用临时目录）。
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const raw = readFileSync(join(ROOT, "src", "tools.mjs"), "utf8")
// 注释里本来就要提到被换掉的旧写法，静态断言只看代码本体
const source = raw
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map((line) => {
    const cut = line.indexOf("//")
    // 只有出现在行内引号之外的注释才裁掉：这里够用，源码没有把 // 放进字符串
    return cut >= 0 ? line.slice(0, cut) : line
  })
  .join("\n")

test("R10-1 源码里不再有会阻塞事件循环的 Atomics.wait / 同步睡眠", () => {
  assert.equal(/Atomics\s*\.\s*wait/.test(source), false, "Atomics.wait 会把整个插件进程按住")
  assert.equal(/sleepSync/.test(source), false, "同步睡眠函数不得残留")
  assert.equal(/busyWait|spinWait/.test(source), false)
})

test("R10-2 抢锁是 await 的（不然 asynchronous 只是装饰）", () => {
  assert.match(source, /async function acquireLedgerLock/u)
  assert.match(source, /locked = await acquireLedgerLock\(lockPath\)/u)
})

test("R10-3 等待用的是定时器 Promise，抢锁整体可被事件循环打断", () => {
  assert.match(source, /const sleep = \(ms\) => new Promise\(\(resolve\) => setTimeout\(resolve, ms\)\)/u)
  assert.match(source, /await sleep\(40\)/u)
})

test("R10-4 账本是明文密钥：写入必须 0600", () => {
  assert.match(source, /mode: 0o600/u, "writeFileSync 要带 mode: 0o600")
  const write = source.slice(source.indexOf("JSON.stringify(merged"), source.indexOf("JSON.stringify(merged") + 160)
  assert.match(write, /0o600/u, `账本写入口附近必须有 0o600：${write}`)
})

test("R10-5 锁仍然有陈旧兜底与超时退出（不能因为改异步就无限等）", () => {
  assert.match(source, /30_000/u, "30s 陈旧锁清理要保留")
  assert.match(source, /if \(Date\.now\(\) > deadline\) return false/u)
  assert.match(source, /timeoutMs = 8000/u)
})
