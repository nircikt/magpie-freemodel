# Changelog

## 0.2.4 — 2026-12-07（改名 + 修图标）

- **显示名 `magpie-FreeModel` → `FreeModel`**（`package.json` 的 `magpie.name`；provider 名本来就是 FreeModel）。
- **修好图标**：原 `magpie.icon` 的 SVG 里 `font-weight="700 text-anchor="middle"` 少了一个引号，
  整个 `data:image/svg+xml` 不是合法 XML（浏览器/宿主一律按「加载失败」处理 ⇒ 插件卡片空白无图标）。
  换成合法 SVG（圆角渐变方块 + 白色 FM），`src/context.mjs` 的 `ICON` 同步。
- 复现/回归检测：把 `magpie.icon` 的 base64 解码后喂给严格 XML 解析器，必须无异常。

## 0.2.0 — 2026-12-07（新增浏览器授权登录）

- 新增登录方式 **「浏览器授权（Google 登录 / 已登录会话导入）」**：粘贴 `fm_` 密钥**或**整行 Cookie
  （`PHPSESSID=…; fm_remember=…; fm_td=…`）→ 插件读 `/dashboard/api-keys` 自动取出 Default API Key、
  账号邮箱、Telegram 验证状态与额度；会话同时留存，额度/用量/邀请工具立即可用。
- 逆向结论（实测）：**该站没有 Telegram 登录**。`/auth/telegram` → 302 `/login?auth=telegram`（登录页不渲染该入口）、
  `/auth/telegram/redirect` → 404；唯一第三方登录是 `/auth/google/redirect`（Google OIDC，state=`fm.<hex>`）。
  Telegram 只承担「验证解锁 1M」与通知，`/dashboard/settings` 里显示 `Telegram verified` + 用户名。
- `status` / `unlock` 增加 `telegram.username`（来自 `/api/telegram/status` 的 `telegram_username`）。
- `loginWithCookies` 支持邮箱抽取（`#s-email` 与 `.em.truncate` 两种渲染），Cookie 行解析容错。
- 单测 9 条（新增 Cookie 行解析、邮箱抽取）。

## 0.1.2 — 2026-12-07（TG 验证后全链打通，真对话实测通过）

- Telegram 验证后 `/api/telegram/status` 返回 `verified:true, tokens_allowance:1000000`；
  `status` / `unlock` 正确显示满额。
- 网关真对话（`freemodel/gpt-6-luna`）→ **HTTP 200**，`content:"FM_OK"`，`usage.total_tokens:17`。
- 流式（`stream:true`）→ 200 + 10 个 SSE chunk，逐字返回。
- 第二个模型（`freemodel/gpt-6.2-astra`）→ 200，`ASTRA_OK`，3476 tokens（推理 token 计入，1.5× 倍率符合官网口径）。
- `usage` 工具核对：`used:56 / 1,000,000`，`requests:22`，`tokens:56`，日志 22 条——与三次调用完全对账。

## 0.1.0 — 2026-12-07

首个可发布版本。全部契约对 freemodel.in 实测（真实注册账号跑通，非文档抄录）。

### 新增
- **登录三种**：`fm_` 密钥粘贴 / 邮箱 + 密码（自动解滑片拼图）/ 自动注册（自动解拼图 + 自动建 Default API Key）。
- **拼图求解器**：`src/png.mjs` 手写 PNG 解码（无第三方依赖）+ `src/captcha.mjs` 梯度求解 + 拟人轨迹；实测多次 100% 命中。
- **反代**：`/v1/chat/completions`（含 SSE 流）与 `/v1/models` 透传；剩余端点 501。
- **错误翻译**：`telegram_verification_required` / `upgrade_required` / 429 / 401 / 402 都翻成可执行提示。
- **额度**：`/api/telegram/status` + `/dashboard/usage/data` → magpie usage windows（含 30 天周期）。
- **活动**：Telegram 验证解锁 1M/月（给 `t.me/FreeModels_bbot?start=verify_fm_…` 深链）；
  邀请返利 `register?ref=FM-xxxxxx` + `POST /dashboard/referral/claim`。
- **工具**：`status` / `unlock` / `usage` / `referral` / `keys` / `register`（批量 ≤20，key 只落盘不打屏）。
- **签到 hook**：不造假签到，只回读本月额度与解锁状态。

### 实测记录（2026-12-07）
- 注册：`POST /register` 带拼图 token → 302 `/dashboard`，cookies `PHPSESSID/fm_remember(/fm_td)`；注册即生成 `Default API Key`（id 380975）。
- 登录：`POST /login` → 302 `/dashboard`；错密码返回 `These credentials do not match our records.`
- `/v1/models` 未验证也可用（24 个模型）；`/v1/chat/completions` 未验证返回 403 `telegram_verification_required`。
- 一次性邮箱域被拒：`Temporary or disposable email domains are strictly not allowed.`

## 0.1.1 — 2026-12-07（装进 magpie 后实测修正）

- `fm_` 密钥登录只能调 `/v1`；额度/用量/邀请/Key 管理需要 Laravel 会话（cookies）。
  只用密钥登录时这些工具改为返回 `needsSession` + 操作提示，**不再假装成功**。
- `/api/telegram/status` 无会话时返回 `{"success":false,"error":"User not found"}`（不是 401），
  `telegramStatus()` 现在识别这个形状并抛 `session_required`。
- 实测通过 `magpie plugin login freemodel` 两种方式登录成功；`magpie provider freemodel`
  暴露 6 个模型（`freemodel/claude-haiku-5.5` 等）；网关 `/v1/models` 可见。
- 网关调用 `freemodel/gpt-6-luna` → 429 `telegram_verification_required`（预期：账号未做 TG 验证），
  说明反代 + 错误翻译链路通。

## 0.2.1 — 2026-12-07（修：GUI「暂时无法获取额度」）

- **Bug**：`src/usage.mjs` 里残留一行调试代码 `...window.__FM_DEBUG...`，magpie 宿主没有 `window`，
  `auth.usage()` 直接抛 `window is not defined` → 账号卡片显示「暂时无法获取额度 — 悬停查看原因」。
- **修复**：删掉该调试分支。
- **回归测试**：新增「usage 钩子在无浏览器环境下不抛错」（断言 `globalThis.window` 未定义时
  `buildUsage` 正常返回 windows），并全仓扫过一遍没有其它 `window.` / `document.` / `localStorage` 引用。
- **实测**：`usage` → `999,412 / 1,000,000 剩余`、`resetsAt 2026-12-31`；
  `checkin` → `done · 本月剩余 999,412 / 1,000,000 tokens（100%），每 30 天自动刷新`。

## 0.2.2 — 2026-12-07（修：GLM 等上游「200 但没有回答」）

- **现象**：GUI 测试模型报 `glm-5.3-flash 通过 OpenAI 协议没有响应: 200 · The model returned no answer this time`。
- **根因（直连上游确诊，非本插件问题）**：freemodel.in 的 `glm-5.3-flash` 线路 2026-12-07 当日在过载/故障：
  非流式与流式都返回 `200 + {"error":{"code":"empty_answer","type":"overloaded_error"}}`（流式时 content-type 是
  application/json 而不是 text/event-stream），有时直接挂起 40 秒+。同一时刻其它 5 个模型全部正常。
- **修复**：relay 统一响应处理重构——
  - 识别 `empty_answer` / `overloaded_error` / "no answer"（无论 200 还是流式空体），**自动重试 1 次**；
  - 重试仍失败 → 返回 `429 empty_answer` + `retry_after:10`，客户端看到明确原因而不是「200 但没内容」；
  - 上游 5xx 与连接失败也各自动重试 1 次；
  - 真 SSE 仍原样透传，不读流。
- **回归测试**：新增「relay 识别 200 空答案并重试后报 429」与「relay 正常 200 透传内容」，12/12 通过。

## 0.2.3 — 2026-12-07（真凶：max_tokens 太小，不是线路坏）

- **真凶**（三组对照，直连上游）：
  | max_tokens | 结果 |
  |---|---|
  | 12 | 200 + `empty_answer`（推理烧光预算，正文空） |
  | 256 | 200，`completion_tokens:186`，正常回答 |
  | 1024 | 200，`completion_tokens:243`，正常回答 |
  `glm-5.3-flash` 是推理型模型，`max_tokens` 给得小时预算全给 reasoning，正文为空，上游就回
  `{"code":"empty_answer"}`。客户端（含 magpie 的「测试模型」）给了小 `max_tokens`，于是显示
  「200 · The model returned no answer」。
- **修复**：relay 遇 `empty_answer`/`overloaded_error`/“no answer” 时，若本次 `max_tokens < 256`，
  自动抬到 256 重试一次；仍空才返回 429 `empty_answer`，消息里直接点明「推理型模型把 max_tokens 全用在思考上」。
- **回归测试**：13 条（新增「抬高 max_tokens 重试并成功」与「连续空答案返回可读 429」）。
