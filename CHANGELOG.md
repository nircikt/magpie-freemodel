# Changelog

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
