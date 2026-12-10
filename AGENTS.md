# AGENTS.md — magpie-freemodel

## 这个插件是什么

freemodel.in 的 magpie 接入层。**所有站点契约都是实测出来的，不是文档抄的**，
改动前请先读 README 的「逆向出来的接口契约」一节，并用 `node scripts/live-check.mjs` 复测。

## 目录

```
index.mjs              magpie 插件入口（config / auth / provider / tool）
src/context.mjs        常量、免费模型、限速、模型条目映射
src/png.mjs            手写 PNG 解码（无依赖，只服务拼图验证码）
src/captcha.mjs        拼图求解 + 拟人轨迹
src/http.mjs           Cookie Jar、表单/JSON 请求、HTML 里抠 token/key/TG 深链/邀请链接
src/client.mjs         会话客户端：login/register/dashboardKey/telegramStatus/usage/referral/claim/models/validateKey
src/auth.mjs           三种登录入口 + 登录态归一化（keyOf/emailOf/cookiesOf/uidOf/telegramLink）
src/relay.mjs          /v1 反代 + 模型目录缓存 + 错误翻译
src/usage.mjs          额度与按天用量 -> magpie usage windows
src/checkin.mjs        签到 hook（不造假：只回读额度/解锁状态）
src/tools.mjs          status/unlock/usage/referral/keys/register 工具实现
scripts/live-check.mjs 真机自检
```

## 铁律

1. **不要伪造签到**。freemodel.in 没有每日领取端点，额度按 30 天自动刷新；
   `checkin` 只回读真实额度，不要写“签到成功 +N”这种假数据。
2. **密钥不进对话**。工具返回一律打码；完整 key 只写
   `~/.config/magpie/freemodel-accounts.json`。日志里也不要打明文。
3. **拼图只用服务端给的数据**。`/captcha/new` 不给 x，靠图像梯度算；
   失败不要重试超过 4 次（站点错 10 次锁 5 分钟，`locked` 字段会告诉你）。
4. **Telegram 验证不能自动化**。它是 bot 侧的人工动作；插件只负责给深链 + 轮询状态。
5. **反代只放行两个端点**：`/v1/chat/completions` 与 `/v1/models`，其余 501。
6. **登录态优先级**：`auth.key`（fm_）> `metadata.apiKey` > `auth.access`（若本身是 fm_）。
   `access` 平时存邮箱，别把邮箱当 key 用。

## 站点变更怎么查

```bash
# 1) 抓登录页是否有 _token（Laravel CSRF 还在不在）
curl -s https://freemodel.in/login | grep -o 'name="_token" value="[^"]*"'

# 2) 拼图接口形状
curl -s -H 'Accept: application/json' https://freemodel.in/captcha/new | head -c 200

# 3) 用真号跑一遍全链
node scripts/live-check.mjs <session.json>
```

## 已知坑

- 站点会拒一次性邮箱域（`Temporary or disposable email domains are strictly not allowed`）。
- dash 页里 TG 深链是内联 JSON，斜杠被转义（`https:\/\/t.me\/...`），正则要先 `\\/ -> /`。
- `/v1/models` 在没有 TG 验证时也返回 200，但 `/v1/chat/completions` 会 403
  `telegram_verification_required` —— 别把“模型列表能拉到”当成“能用”。
- 免费档模型名单会变：2026-12-10 复核只剩 5 个（`gpt-6-luna` 已下线）。静态表只做离线兜底，
  真实目录一律 `catalog.read()` 走 `/v1/models`。
- 免费档 3 并发是硬限：`auth.maxConcurrency` 与 `package.json` 的 `magpie.maxConcurrency` 都必须 ≤3。
- `gpt-6.2-astra` 按 1.5× 扣免费 tokens；推理型模型（GLM）`max_tokens` < 256 会 `empty_answer`。
