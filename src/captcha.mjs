// FreeModel 滑片拼图验证码求解
//
// 逆向结论（2026-12-07 实测）：
//   1. GET  /captcha/new        -> {id, bg, piece, y, w, h, size}
//      bg/piece 是 data:image/png;base64,...；服务端只给缺口 y 与块尺寸 size，**不给 x**。
//   2. 提交 x 用的是“背景像素坐标”：前端 pieceX() = ratio * (w - size)，ratio ∈ [0,1]。
//      所以 x ∈ [0, w-size]。
//   3. POST /captcha/verify     {id, x, trail: [[elapsedMs, pieceX], ...]}
//      -> {ok:true, token} | {ok:false, error, retry?, locked?}
//      错 10 次锁 5 分钟（locked 字段）。
//
// 求解原理：缺口是一块比周围更暗的 64×64 不规则洞，左边界处竖直梯度最大。
//   score(x) = |grad(x)| + 3 * max(0, mean(left 12 cols) - mean(right 12 cols))
// 实测 3/3、后续多次 100% 命中（误差 0 像素）。

import { decodePng, dataUrlToBuffer } from "./png.mjs"

function luminanceBand(png, y, size) {
  const { width, height, data } = png
  const y0 = Math.max(0, Math.min(height - 1, y))
  const y1 = Math.max(y0 + 1, Math.min(height, y0 + size))
  const rows = y1 - y0
  const band = new Float64Array(width)
  for (let x = 0; x < width; x += 1) {
    let sum = 0
    for (let yy = y0; yy < y1; yy += 1) {
      const o = (yy * width + x) * 4
      sum += 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]
    }
    band[x] = sum / rows
  }
  return band
}

function columnGradient(band) {
  const g = new Float64Array(band.length - 1)
  for (let x = 0; x + 1 < band.length; x += 1) g[x] = Math.abs(band[x + 1] - band[x])
  return g
}

function meanRange(band, from, to) {
  const a = Math.max(0, from)
  const b = Math.min(band.length, to)
  if (b <= a) return 0
  let s = 0
  for (let i = a; i < b; i += 1) s += band[i]
  return s / (b - a)
}

export function solvePuzzle({ bgB64, y, size }) {
  const bg = decodePng(dataUrlToBuffer(bgB64))
  const band = luminanceBand(bg, y, size)
  const grad = columnGradient(band)
  const maxX = bg.width - size
  // size >= 图宽时循环一次都不跑，会静默返回 x=0 去撞验证、白白消耗尝试次数
  // （站点错 10 次锁 5 分钟）。宁可明确报错。
  if (maxX <= 1) {
    // 带上 code：调用方要能区分「站点响应异常」与「解错了」，否则只会被当成普通失败重试
    const err = new Error(`拼图参数不合理：图宽 ${bg.width}，块尺寸 ${size}，没有可滑动区间（站点响应异常）`)
    err.code = "captcha_broken"
    throw err
  }

  let bestScore = -Infinity
  let bestX = 0
  // 合法区间是 [0, maxX]（契约 x ∈ [0, w-size]）。缺口贴最左时明暗过渡在 x=size 处，
  // 普通梯度项会把答案带到缺口右缘（off-by-size 撞错、白耗尝试次数，错 10 次锁 5 分钟），
  // 所以 x=0 要单独加「贴左边界缺口」信号：前 size 列明显偏暗且其后偏亮，只可能是缺口在 0。
  const leftEdgeDark = Math.max(0, meanRange(band, size, size + 12) - meanRange(band, 0, 12))
  for (let x = 0; x <= maxX; x += 1) {
    const left = meanRange(band, x - 12, x)
    const right = meanRange(band, x, x + 12)
    const drop = Math.max(0, left - right)
    const score = (x > 0 ? grad[x - 1] : 0) + drop * 3 + (x === 0 ? leftEdgeDark * 4 : 0)
    if (score > bestScore) {
      bestScore = score
      bestX = x
    }
  }
  return { x: bestX, score: Math.round(bestScore), width: bg.width, height: bg.height }
}

// 拟人轨迹：ease-out + 抖动，末点精确落在 x
export function humanTrail(target, points = 16, rand = Math.random) {
  const out = []
  let t = 0
  for (let i = 0; i < points; i += 1) {
    const p = (i + 1) / points
    let v = target * (1 - (1 - p) ** 2) + (rand() * 2 - 1) * 1.2
    v = Math.max(0, Math.min(target, v))
    if (i === points - 1) v = target
    t += 16 + rand() * 36
    out.push([Math.round(t), Math.round(v * 10) / 10])
  }
  return out
}

export async function solveCaptcha({ request, referer, attempts = 4, rand = Math.random }) {
  for (let i = 0; i < attempts; i += 1) {
    const res = await request("GET", "/captcha/new", { headers: { Accept: "application/json" } })
    if (res.status !== 200) throw new Error(`获取验证码失败：HTTP ${res.status}`)
    const d = res.json
    if (!d || typeof d !== "object") throw new Error("验证码响应不是 JSON")
    if (d.turnstile) {
      const err = new Error("站点已切到 Cloudflare Turnstile 人机校验（无拼图可解），请在浏览器里手动登录一次")
      err.code = "turnstile_required"
      throw err
    }
    const { x } = solvePuzzle({ bgB64: d.bg, y: Number(d.y) || 0, size: Number(d.size) || 64 })
    const v = await request("POST", "/captcha/verify", {
      json: { id: d.id, x, trail: humanTrail(x, 16, rand) },
      headers: { Accept: "application/json", Origin: "https://freemodel.in", Referer: referer },
    })
    // HTTP 层失败（419 CSRF / 500 / 403）不是「答错」：旧代码把它当空 body 继续循环，
    // 4 轮全打在同一处 → 白白消耗站点尝试次数，可能直接撞上「错 10 次锁 5 分钟」。
    if (v.status >= 500 || v.status === 419 || v.status === 403) {
      const err = new Error(`提交验证码失败：HTTP ${v.status}（${String(v.text ?? "").slice(0, 120) || "无响应体"}），不是答错，已停止重试`)
      err.code = "captcha_submit_failed"
      throw err
    }
    const body = v.json || {}
    if (body.ok && body.token) return { token: String(body.token), x }
    // 会话已失效时继续重试拼图只是白耗尝试次数：verify 的 error 文案若指向会话，
    // 立刻抛「请重新登录」，别让用户看到四轮无意义的「连续失败」。
    const msg = String(body.error || "")
    if (/session|expired|not\s+logged|login|csrf|unauthenticated/i.test(msg)) {
      const err = new Error(`会话已失效（${msg || "captcha verify 拒绝"}），请在浏览器里重新登录 FreeModel 后再试`)
      err.code = "session_expired"
      throw err
    }
    if (body.locked) {
      const err = new Error(String(body.error || "验证码已锁定（错太多次，休息 5 分钟）"))
      err.code = "captcha_locked"
      throw err
    }
  }
  throw new Error("拼图验证码连续失败，请稍后在浏览器里登录一次")
}
