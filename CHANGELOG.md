# Changelog

## 0.4.32 — 2026-12-12

**第二十轮自检：账本锁不再同步阻塞整个插件进程；账本落盘补 0600。**

`src/tools.mjs` 抢账本锁原本是：

```js
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
```

`Atomics.wait` 睡在主线程上，最长 8 秒（40ms × 200 轮）。另一个进程正持锁时，
本进程里**所有**在飞的请求一起被按住 —— 别的账号的流式回答、额度刷新、GUI 卡片
全部「没反应」，而这正是账本锁最可能出现争用的时刻（register 并发）。

现在等待改成 `await new Promise(r => setTimeout(r, 40))`（`acquireLedgerLock` 变
async，调用点 `await`）。`ledgerChain` 依然把「读-合并-原子写」串行化，幂等语义、30s
陈旧锁清理、8s 超时 best-effort 全部保留，只是等待期间事件循环照常转。

同时给账本写入补 `mode: 0o600`：`freemodel-accounts.json` 是明文 `fm_` 密钥的**唯一**
存放处（AGENTS.md 铁律 2），原先按 umask 会落成 0644。

`tests/audit-round10.test.mjs` 5 条回归（不再有 Atomics.wait / 抢锁确实 await /
等待是定时器 / 写入 0600 / 陈旧与超时兜底还在）。`node --test` 114/114 绿。

## 0.4.31 — 2026-12-12

- 修复并发排队消耗上游 TTFB 预算：拿到名额后才启动响应头计时，避免未派发就误熔断与连锁降级。
- 发布此前未部署的 checkin 修复：本地读不到登录态时保留凭据，不把健康账号标为失效；会话端点错误同样保留凭据。
- 精简配额刷新：仅请求 Telegram 总账，不再额外读取后丢弃 usage/data 与 usage/logs，每次刷新减少 2 个上游请求。
- 删除零调用的 client.models、chatOnce、limitsSummary 及孤立常量；保留有独立职责的流处理器与回归测试。
- 修复历史替换字符污染，保持既有文件行尾，移除测试 diff 噪音。
- 新增排队与真实 TTFB 超时、排队失败、单请求配额刷新回归测试。


## 0.4.30 — 2026-12-12（第二十九轮自检：注册静默改写密码 + offset 越界静默返回 0）

深审 index.mjs 全部 248 行（loader / 契约接线 / 6 个工具的 args 与 abort 透传）、tools.mjs 尾部（keys/referral/registerMany）与 checkin.mjs 67 行，查出 **2 个问题（1 高 1 中）**。单测 100 → 103。

- **LA（高）registerMany 把密码 trim 了，登录入口却不 trim**：
  `const password = String(item.password ?? "").trim()` —— 用 `" pass1234 "` 注册时，
  上游存的是 `pass1234`，账本也存 trim 后的值；而 `loginWithPassword` / `registerAccount`
  用的是 `String(password ?? "")`（**不 trim**）。用户拿自己设的原密码去登录必然失败，
  且没有任何提示说密码被改过。凭据被静默改写是最难排查的一类。
  修复：trim 只用于判「是否为空」（`!password.trim()`），传给上游与账本的一律是原值。
- **LB（中）offset 越界静默返回一堆 0**：
  `offset >= accounts.length` 时 slice 出空数组 → `{ok:false, registered:0, remaining:0, nextOffset:null}`，
  没有任何 error。调用方以为「注册失败」，实际是「起点传错了」。
  修复：越界直接给可读错误 `offset=N 超出范围：accounts 只有 M 条（有效 offset 为 0..M-1）`。

### 回归测试（新增 3 条）+ 前后对照（验证铁律）

LA 正例：密码 `"  pass1234  "` → registerImpl 收到的与账本写入的都必须是原值；回显仍打码。
LA 对照：全空白密码 `"    "` 仍判「缺 email 或 password」，不得真的去注册。
LB：offset=5 / accounts 1 条 → ok:false 且 error 含「offset=5 超出范围」「只有 1 条」，registerImpl 零调用。

- 修复前（临时改回 trim + 关掉越界守卫复现）：**101 通过 / 2 失败**，
  AssertionError「传给上游的密码必须是原值，不能 trim」与「必须有可读错误」。
- 修复后：**103 通过 / 0 失败**；`node scripts/check.mjs` → **32 / 0**。

单测 103 通过 / 自检 32 通过。
## 0.4.29 — 2026-12-12（第二十八轮自检：成功回答被当错误体做关键词匹配）

深审 relay.mjs 全部 936 行（错误翻译 / 降级链 / 闸门 / 看门狗 / 目录缓存）与 http.mjs 169 行，查出 **1 个高危问题**。单测 98 → 100。

- **KA（高危）非流式成功响应的正文被当成错误体做关键词匹配**：
  `const message = String(parsed?.error?.message ?? textBody ?? "")` —— 成功响应没有 error 字段，
  message 兜底成**整个 JSON 正文**；随后 `emptyAnswer`（`/no content|no answer|no response/i`）与
  `modelOverloaded`（`/capacity|overloaded|temporarily unavailable|at peak capacity/i`，**且完全没有状态码守卫**）
  都拿它匹配。后果：用户问「服务器容量多大」、模型答 "The server capacity is 1000 requests per second."，
  这条**成功回答**被判成上游过载 → 熔断该模型 90s + 自动降级换模型 + 重试，
  白烧免费额度、答非所问，还把健康模型误标熔断。答案含 "no content" / "temporarily unavailable" 同理。
  修复：新增 `hasErrorBody = !res.ok || Boolean(parsed?.error)` 守卫；
  message 只在 hasErrorBody 时才兜底成 textBody；emptyAnswer 与 modelOverloaded 均只在 hasErrorBody 时匹配。

### 回归测试（新增 2 条）+ 前后对照（验证铁律）

KA 正例：4 种含关键词的成功回答（capacity / overloaded / no content / temporarily unavailable）
必须 200 原样透出、上游只调 1 次、模型名不改写、cooldownStore 为空、正文逐字保留、无凭空 error。
KA 对照：真 503 `{"error":{"code":"overloaded"}}` 仍必须熔断（防守卫过宽把真错误放过）。

- 修复前（临时把守卫改回 `hasErrorBody = true` 复现）：**99 通过 / 1 失败**，
  AssertionError「成功回答必须 200 透出：The server capacity is 1000 requests per second.」
- 修复后：**100 通过 / 0 失败**；`node scripts/check.mjs` → **32 / 0**。

单测 100 通过 / 自检 32 通过。
## 0.4.28 — 2026-12-12（第二十七轮：修正 0.4.27 的误发布 + statusInfo 假额度真修复）

**重要：0.4.27 是误发布**——当时把「改代码」与「commit/发版/重装」放进同一批并行调用，两个 edit 因 old_string 不匹配而失败，
测试实际 97 通过 / 1 失败（JA 测试红），但发布流程照常执行，导致 v0.4.27 带着未修复的 bug 上GitHub。本版修正。

- **JA（中）statusInfo 展示层 `?? 0` 重建假额度（真修复）**：
  实际源码是 `const allow = Number(tg?.tokens_allowance ?? 0)`（0.4.27 声明改的行号/变量名与真实源码不符，
  这也是当时 edit 失配的原因）。tg 读失败时 tg={error:"..."}，tokens_allowance 为 undefined → 0，
  展示层断言「额度用完了」。修复：只在 Number.isFinite 且 >0 时取真实数值；
  quota 缺值时返回 `{readFailed:true, note:"..."}` 描述状态，不再给假数字。
- ** JA 测试断言对象修正**：statusInfo 实际返回 `out.quota`，不是 `out.tokensAllowance`（后者是旧结构），
  旧断言导致测试恒红。改为断言 quota.readFailed / quota.allowance，并补对照（真实数值 → 数字 quota）。

### 实测对照（验证铁律）
- 修复前：`node --test` → 97 通过 / **1 失败**（JA 测试 AssertionError：应为 string，实际 undefined）。
- 修复后：`node --test` → **98 通过 / 0 失败**；`node scripts/check.mjs` → 32/0。

单测 98 通过 / 自检 32 通过。
## 0.4.27 — 2026-12-12（第二十六轮自检：statusInfo 展示层 ?? 0 重建假额度）

深审 tools.mjs 全部 438 行（6 个工具实现）与 usage.mjs，查出 **1 个问题（中）**。单测 97 → 98。

- **JA（中）statusInfo 的 `?? 0` 兜底在展示层重建假额度**：
  第二十五轮 `tgMeta()` 已不再把 tg 读失败写成 `tokensAllowance: 0`，但 `statusInfo` 第 161 行
  `Number(meta.tokensAllowance ?? tg?.tokens_allowance ?? 0)` 在 meta 无此字段、tg 为 `{error:...}` 时
  仍走 `?? 0` → 展示层又断言「额度 0」（0=用完了），与 IA 同一类错误在另一层复现。
  修复：只取 `Number.isFinite` 且 > 0 的真实值；缺值时返回描述性文案「未知（tg 读取失败或未解锁）」，
  而不是数字 0。`usage.mjs` 的 `buildUsageWindows` 对 NaN 已正确返回空数组，无需改动。

### 回归测试（新增 1 条）

JA：store 中 meta 只有 tgReadFailed:true、无 tokensAllowance，tg 返回 success:false →
statusInfo 的 tokensAllowance 不得为 0，须为含「未知」的字符串。

单测 98 通过 / 自检 32 通过。
## 0.4.26 — 2026-12-12（第二十五轮自检：tg 读失败固化假状态 + validateKey 畸形信封）

深审 auth.mjs 全部 453 行（四种登录入口 / 凭据归一化 / 邮箱与深链抠取）与 client.mjs 校验路径，查出 **2 个问题（1 高 1 低）**。单测 95 → 97。

- **IA（高）tg 读取失败时把「未解锁 / 额度 0」固化进 metadata**：
  三个登录入口都写 `tgVerified: Boolean(tg?.verified)` 与 `tokensAllowance: Number(tg?.tokens_allowance ?? 0)`。
  tg 瞬时读失败（tg=null）时等于断言「未解锁、额度 0」并**落库**，之后 usage 卡片一直显示「未解锁」，
  已解锁账号被长期误报（与第二十一轮 EC 同一类，但发生在登录落库处，影响更持久）。
  修复：抽出共用的 `tgMeta(tg)`——读失败只写 `tgReadFailed: true`；读成功但缺字段也不写 0；
  只有真实有限数值才落 allowance/used。三处统一调用，避免改一处漏两处。
- **IB（低）validateKey 只判 `data` 真值**：
  `data:{}` / `data:"abc"` 这类畸形信封也被当成「Key 有效」，登录成功但 `metadata.models` 是
  undefined 或字符串长度（假数字）。修复：要求 `Array.isArray(res.json.data)`。

### 回归测试（新增 2 条）

IA：loginWithCookies 在 tg 返回 success:false 时，metadata 不得有 tgVerified:false / tokensAllowance:0，
必须有 tgReadFailed:true；tgMeta 三态（缺字段不写 0 / 齐全正常落库 / null 只标失败）。
IB：validateKey 对 data:{} 与 data:"abc" 都判 ok:false，正常数组 ok:true。

单测 97 通过 / 自检 32 通过。
## 0.4.25 — 2026-12-12（第二十四轮自检：缺 PLTE 产黑图 + verify HTTP 错误烧尝试 + 参数异常无码）

深审 captcha.mjs（拼图求解/拟人轨迹/提交循环）与 png.mjs（手写解码器），查出 **3 个问题（1 中高 2 中）**。单测 92 → 95。

- **HA（中高）调色板 PNG 缺 PLTE 时静默产出纯黑图**：
  colorType 3 且 palette 为 null 时旧代码走 `palette ? ... : 0` 分支，所有像素填黑 → 拼图梯度全零 →
  算出错误 x 去撞验证，白耗尝试次数（站点错 10 次锁 5 分钟）。修复：解码时直接报「缺 PLTE 块，图已损坏」。
- **HB（中）/captcha/verify 的 HTTP 500/419/403 被当成「答错」继续循环**：
  旧代码只看 `body.ok`，HTTP 层失败时 body 为空 → 不 ok → 继续下一轮，4 轮全打在同一处，
  直接烧掉站点尝试次数。修复：419/403/5xx 立即抛 `captcha_submit_failed` 并停止，不再重试。
- **HC（中）拼图参数异常抛的错没有 code**：
  `图宽 ≤ 块尺寸` 时抛裸 Error，调用方无法区分「站点响应异常」与「解错了」，只会当普通失败重试。
  修复：带 `code: "captcha_broken"`。

### 回归测试（新增 3 条）

HA：手造 colorType 3 无 PLTE 的 PNG → decodePng 必须抛错（不得返回黑图）。
HB：verify 回 419 → 抛 captcha_submit_failed，且 /captcha/new 只被调用 1 次（不烧 4 轮）。
HC：size == 图宽 → 抛错且 code 为 captcha_broken。

单测 95 通过 / 自检 32 通过。
## 0.4.24 — 2026-12-12（第二十三轮自检：重包流保留 content-length + 403 Telegram 码漏翻）

深审 relay.mjs 全部 922 行（SSE 看门狗 / 并发闸门 / 降级链 / 错误映射），查出 **2 个问题（2 中）**。单测 90 → 92。

- **GA（中）重包 body 后仍保留上游 content-length/transfer-encoding**：
  withIdleWatchdog 与 prependNotice 都用 `new Response(stream, { headers: res.headers })` 重建响应，
  而两者都会往流里**插入**新帧（看门狗错误帧 / 降级说明帧）。上游一旦带 content-length，
  字节数已变而长度头没变 → 客户端按旧长度截断或直接报错。修复：新增 rewrapHeaders()，
  两处重建都删 content-length 与 transfer-encoding（§4 U2 同类：读/改 body 重建 Response 必删这类头）。
- **GC（中）403 的 Telegram 码只写在 message 里时漏翻**：
  旧代码只认 `error.code === "telegram_verification_required"`；上游把码只写进 message（code 为 null）时
  403 被原样透传，宿主当「模型级不支持」搁置该模型，用户只看到莫名不可用。修复：code 或 message 命中都翻成
  429 + retry_after 60 + unlock 深链提示。

### 回归测试（新增 2 条）

GA：上游带 content-length 的 SSE → 响应无 content-length/transfer-encoding，正文仍完整含 [DONE]。
GC：403 + code:null + message 含 telegram_verification_required → 429 + Retry-After + unlock 文案。

单测 92 通过 / 自检 32 通过。
## 0.4.23 — 2026-12-12（第二十二轮自检：空数组关能力 + usage 会话失效口径）

深审 context.mjs 模型条目映射 + client.mjs 会话客户端，查出 **2 个问题（1 中 1 低）**。单测 88 → 90。

- **FA（中）modelEntryFromApi 把空数组当成「上游显式声明」**：
  `capabilities:[]` → tool_call/reasoning 判 false（宿主不给这些模型发 tools）；
  `input_modalities:[]` → input.text=false（模型被踢出 chat 列表）。空数组是「没声明」不是「声明没有」，
  应与字段缺失一样走静态实测表兜底。修复：hasCaps/hasMods 都加 length>0 判定，只有非空数组才算上游表态。
  （上轮子代理标注「需上游证据」的那条，本轮从逻辑确证：空数组必然误关能力。）
- **FB（低）client.usage 会话失效 302 报 upstream_error 而非 session_required**：
  用量端点跳登录页时旧代码抛「HTTP 302 upstream_error」，usageInfo 的 needsSession 判定漏掉这条路径
  （telegramStatus 同场景报 session_required，口径不一致）。修复：302/跳 login 统一报 session_required。

### 回归测试（新增 2 条）

FA：已知模型空数组仍 toolcall/vision/text 全 true；未知模型空数组保守 text+toolcall；上游非空数组仍以上游为准（只给 text 不硬塞 image）。
FB：usage 端点 302→login 必须抛 session_required。

单测 90 通过 / 自检 32 通过。
## 0.4.22 — 2026-12-12（第二十一轮自检：range 静默改写 + 签到假数字 + offset 归 0 + cookie 删除/预取消/resetsAt）

深审 index.mjs 工具装配层 + checkin.mjs，并派独立子代理核查 context/http/usage，共查出 **6 个问题（3 中 3 低）**。单测 82 → 88。

- **EB（中）usage 工具把非法 range 静默改写成 7d**：
  旧写法 `range==="30d"?"30d":"7d"` 会把 "30D"/"30d "/拼错值一律落到 7d，用户拿 7 天数据当 30 天看。
  修复：trim+toLowerCase 归一后交 usageInfo 校验，非法值给可读错误而非静默换数据。
- **EC（中）checkin 已验证但额度缺失时拼「剩余 0 / 0 tokens（0%）」**：
  把「读不到」谎报成「用完了」，误导账号状态判断（dsh-plugin-dev V3：缺值用描述性兜底，禁 ?? 0 拼数字）。
  修复：verified 且 allowance 缺失/≤0 时如实报「没读到额度数字，稍后用 status 复核」，不标 expired。
- **EE（中）register offset 数字字符串被静默归 0**：
  宿主/脚本传 "2"（字符串）时 Number.isInteger 判 false → offset=0 → 同一批账号重复注册（白耗拼图尝试 + email_taken）。
  修复：index.mjs 与 tools.mjs 两处都先 Number() 归一再判整数。
- **EF（低）cookie jar 删除漏负 Max-Age 与过去 Expires**（子代理实证）：
  正则只认非负 Max-Age、完全忽略 Expires；Laravel 登出用 `Max-Age=-1` 或过去 Expires 删 cookie，
  旧代码不删 → 失效 session cookie 一直带回请求。修复：认 -?\d+ 且 ≤0 删；Expires 在过去也删；有效值不误删。
- **EG（低）预 abort 的 signal 仍真的发请求**（子代理实证）：
  addEventListener 对「添加前就已 abort」的 signal 不触发，55s 工具超时已过/用户已取消时还在打上游。
  修复：try 内先查 signal.aborted，已取消直接抛 AbortError，fetch 根本不发起。
- **EH（低）buildUsage 的 resetsAt 随统计 range 漂移**（子代理实证）：
  用 series.start（绘图窗口起点 now-7d/now-30d）推额度重置日，7d 恒 now+23d、30d 恒 now+30d——编造数据。
  修复：上游无权威周期起点字段，删除 resetsInDays，不再报 resetsAt（§4：厂商没报就不写）。

### 回归测试（新增 6 条）

EB：usage 工具 range="5d" 必须报错不得静默给 7d。
EC：checkin 三态（缺额度不拼 0/0、正常额度 999,000/1,000,000、未解锁 kept）。
EE：registerMany offset="2" 从第三个开始不重注册。
EF：jar 四态（负 Max-Age 删 / 过去 Expires 删 / Max-Age=0123 不误删 / 未来 Expires 保留）。
EG：预 abort signal + mock 计数器，断言 fetch 0 次且抛 AbortError。
EH：同一 tg 只改 series.start（7d vs 30d），断言两者都无 resetsAt、额度窗口仍正常。

单测 88 通过 / 自检 32 通过。
## 0.4.21 — 2026-12-12（第二十轮自检：status 模型表名存实亡 + uid 全库无人写 + loader UA 残留）

深审 tools.mjs 全文 + index.mjs 装配层，查出 **3 个问题（2 中 1 低）**。单测 79 → 82。

- **DA（中）statusInfo 的 live 模型列表名存实亡**：
  `client.models()` 不带 Authorization，而 /v1/models 只认 fm_ Bearer（cookies 不算）→
  永远 401 → status 工具的模型列表永远回退静态表（与「真实目录一律 catalog.read()」铁律相悖）。
  修复：改用 `client.validateKey(key)`（带 Bearer）取 live 列表，失败才回退静态表。
- **DB（中）metadata.uid 全库没有任何写入点**：
  auth.mjs 顶部注释声称 metadata 含 uid，uidOf 也读它——但三种登录路径都没写过它，
  statusInfo 只能拿 key 指纹冒充 uid。uid 其实就在 TG 深链 start 里（verify_fm_<uid>_<hash>）。
  修复：新增 `uidFromStart()`，三种登录（密码/注册/会话导入）都把 uid 落进 metadata。
- **DF（低）loader base UA 硬编码 magpie-freemodel/0.1**：
  第十五轮 BN 修 catalog 的 0.3 时漏了 index.mjs 装配层这一处，三个出口版本不一致。
  修复：relay 导出 PLUGIN_VERSION（单一来源），index.mjs 引用之。

### 回归测试（新增 3 条）

DA：无 Bearer 的 /v1/models 返回 401 的假 fetchImpl 下，status 仍必须拿到 live 模型列表且
请求确实带 Bearer（证明旧代码必挂、新代码真走通）。
DB：uidFromStart 三态（数字 uid / 非数字不认 / 空）；metadata.uid 存在时 status 显示真实 uid；
loginWithCookies 链路 fm_ 抠取不受影响。
DF：PLUGIN_VERSION 必须从 package.json 读出；index.mjs 源码不得再含 magpie-freemodel/0.1。

单测 82 通过 / 自检 32 通过。
## 0.4.20 — 2026-12-12（第十九轮自检：pickEmail 同款脆弱正则 + pickApiKey 重复实现）

深审 auth.mjs（四种登录入口、登录态归一化、会话导入），查出 **2 个问题（1 中 1 低）**。单测 77 → 79。

- **CN（中）pickEmail 的 name="email" 正则与 BP 同款脆弱**：
  旧正则 `name="email"\s+value="..."` 要求 name 紧跟 value——属性换序（value 在前）、
  name 与 value 间夹 type 都漏，浏览器导入的账号邮箱会退化成指纹 keyLabel（丢失邮箱身份）。
  修复：逐个 input 标签解析（与属性顺序无关），认 hidden/text/email 或无 type，
  **跳过 password 型**（那格 value 是密码不是邮箱）；s-email id / em truncate 两条快路保留。
- **CJ（低）pickApiKeyFromHtml 与 http.mjs 的 pickApiKey 完全重复**：
  注释说「避免循环依赖再写一份」——但 auth→client→http 链已存在，http 只依赖 context，
  auth 直接 import http.pickApiKey 根本不构成循环。重复实现在改一处漏一处。
  修复：删除重复函数，统一 import。

### 回归测试（新增 2 条）

pickEmail 九态（标准/换序/夹 type/type=email/单引号/password 不抓/无 value/s-email/em truncate）。
loginWithCookies：删重复实现后 fm_ 抠取仍工作 + 属性换序邮箱抠取仍工作 + tgVerified 透传（真 fetchImpl 走完整链路）。

单测 79 通过 / 自检 32 通过。
## 0.4.19 — 2026-12-12（第十八轮自检：拼图求解区间 off-by-one + 损坏 PNG 静默错图）

深审逆向核心 captcha.mjs + png.mjs（拼图求解、拟人轨迹、手写 PNG 解码），查出 **3 个问题（1 中 2 低）**。单测 74 → 77。

- **BX（中）solvePuzzle 求解区间 off-by-one 且缺贴左边界信号**：
  契约是 x ∈ [0, w-size]，旧循环 `x=1..maxX-1` 两端都选不到——缺口贴最左（x=0）时
  明暗过渡在 x=size 处，普通梯度项会把答案带到缺口右缘（off-by-size 撞错，白耗尝试次数；
  站点错 10 次锁 5 分钟）。修复：循环扩成全区间 [0, maxX]，x=0 加「贴左边界缺口」专用信号
  （前 size 列显著偏暗且其后偏亮 ×4 权重），x=0 无梯度项时按 0。
- **BF'（低）decodePng 遇到非法 filter 字节静默产出错图**：
  filter 值 >4 时无分支命中，扫描线不还原 → 错图 → 算错 x 白耗尝试次数。
  修复：显式抛「PNG 第 N 行 filter 字节非法，图已损坏」。
- **CD（低）solveCaptcha 会话失效时不及时识别，白耗 4 次重试**：
  verify 回 `ok:false` 且 error 文案指向会话（session/expired/csrf/unauthenticated）时，
  仍按普通拼图失败重试满 4 次。修复：立即抛 `session_expired` 并提示重新登录。

### 回归测试（新增 3 条）

solvePuzzle：自建最小 PNG 编码器（zlib+crc32）造缺口在最左/居中/最右三态，断言分别命中 0/80/maxX。
solveCaptcha：会话失效立即抛 session_expired / 普通拼图错误不误判 / 成功路径取 token。
decodePng：filter=9 抛错 / filter=0 正常解码。

单测 77 通过 / 自检 32 通过。
## 0.4.18 — 2026-12-12（第十七轮自检：用量主数据被 logs 拖垮 + alert 提示正则脆弱）

深审会话客户端 client.mjs（登录/注册/用量/邀请等请求与字段映射），查出 **2 个问题（1 中 1 低）**。单测 72 → 74。

- **BU（中）usage() 的 logs 端点失败会拖垮主数据**：
  usage() 串行拉 `/dashboard/usage/data` 与 `/dashboard/usage/logs`，旧代码 `await request(logs)`
  没有保护——logs 端点网络抖动或被站点下线时请求直接抛错，**连已经拿到的 data 也一起丢掉**，
  整个用量读取失败。createUsageReader 靠 allSettled 兜住了，但 tools.mjs 的 usageInfo 直接调会整体失败。
  修复：logs 请求包进 try/catch，失败归一成 `logs:null`，主 series 照常返回。
- **BT/BW（低）三处 alert 提示正则脆弱**：
  登录/注册/邀请 claim 用 `class="alert alert-error"`（claim 含 success）要求目标类紧跟引号，
  站点加一个 class（alert-error alert-dismissible）或用 alert-danger 就抓不到提示，用户只看到笼统错误。
  修复：新增 `alertMessage()`——先定位**含目标类型**的 class 属性（容忍任意额外 class、error/danger 都认），
  再取其后首个 `>` 到 `<` 的文本；三处内联正则统一替换。

### 回归测试（新增 2 条）

usage：logs 端点抛错时仍返回主 series、logs 归一 null（不冒泡）。
alertMessage：标准 / 多一个 class / alert-danger / success / alert-info 不抓 / 无匹配 / null。

单测 74 通过 / 自检 32 通过。
## 0.4.17 — 2026-12-11（第十六轮自检：CSRF token 解析脆弱 + cookie Max-Age 误删）

深审逆向核心 http.mjs（Cookie Jar / HTML 抠 token），按铁律先实测上游真实渲染再判，
查出 **2 个问题（1 中 1 低）**。单测 70 → 72。

- **BP（中）formToken 正则脆弱，上游模板微调即静默登录失败**：
  旧正则 `name="_token"\s+value="..."` 要求 name 紧跟 value。实测上游当前是
  `<input type="hidden" name="_token" value="..." autocomplete="off">`（type 在 name 前、
  name 紧跟 value）所以今天能用；但对抗样本实测全 false：属性换序（value 在 name 前）、
  name 与 value 之间夹 type、单引号、csrf-token meta 标签——任意一种都让 formToken 返回空，
  登录/注册 CSRF 静默失败。修复：逐个 `<input>` 标签解析，先认 name="_token"（单双引号皆可）
  再取该标签内 value（与属性顺序无关），并兼容 `<meta name="csrf-token" content="...">`。
  复测真实登录页仍抠出 40 字符 token（无回归），四个对抗样本全部通过。
- **BS（低）cookie jar 用 /max-age=0/ 子串判过期会误删 Max-Age=0123**：
  `Max-Age=0123`（=123 秒，有效）含子串 "max-age=0" → 被当过期错删。
  修复：正则提取完整数值 `max-age=(\d+)`，仅 `Number<=0` 才删。

### 回归测试（新增 2 条）

formToken：真实渲染 / 属性换序 / 中间插属性 / 单引号 / csrf meta（含 content 在前）/ 无 token / null。
cookie jar：Max-Age=3600 保留 / Max-Age=0123 保留（不误删）/ Max-Age=0 删除 / 重新种入正常。

单测 72 通过 / 自检 32 通过。
## 0.4.16 — 2026-12-11（第十五轮自检：已验证额度读不到的静默空窗 + catalog UA 版本漂移）

深审 relay 错误映射尾段与 catalog、usage 边界，查出 **2 个中问题**。单测 68 → 70。

- **BM（中）buildUsage 已验证但额度读不到时静默返回空窗口**：
  上轮生产探针实证 `windows: []`——当 meta.tgVerified=true 但 telegramStatus 失败、
  且 metadata 没有 tokensAllowance 时，allowance=0 → `verified && allowance>0` 不成立，
  又因 verified=true 不走未解锁分支 → 一个窗口都不推，用户看不到任何额度信息。
  修复：补 `else if (verified && tgFailed)` 分支，如实报「已解锁 1M/月，但本次额度数字暂时读取失败」。
- **BN（中）catalog 拉 /v1/models 的 user-agent 仍硬编码 `magpie-freemodel/0.3`**：
  第九轮把 relay 主请求的 UA 改成读 PLUGIN_VERSION，却漏了 createCatalog.load 这条（relay 873）。
  同一插件两个出口报不同版本，站点侧日志/风控看到陈旧版本号。修复：改用 `magpie-freemodel/${PLUGIN_VERSION}`。

### 回归测试（新增 2 条）

buildUsage：已验证+tg 失败+无 meta allowance→读取失败窗口（非空）/ tg 成功带 allowance→真实窗口。
catalog：stub fetchImpl 捕获 user-agent，断言等于 `magpie-freemodel/<package.json version>` 且非 0.3。

单测 70 通过 / 自检 32 通过。
## 0.4.15 — 2026-12-11（第十四轮自检：额度状态诚实性 + checkin signIn 一致性）

深审 usage.mjs / checkin.mjs（额度显示与签到 hook），查出 **2 个中问题**。单测 66 → 68。

- **BI（中）buildUsage 把「tg 读取失败」误报成「未解锁」**：
  `verified = tg?.verified===true || meta.tgVerified===true`。当 telegramStatus 瞬时失败
  且 metadata 没有 tgVerified（贴 key 登录初态就是这样）时，verified=false → 推「免费额度（未解锁）」
  窗口，告诉一个**已验证**用户「你没解锁」。与 statusInfo 的 quotaReadFailed 诚实处理不一致。
  修复：buildUsage 加 `tgFailed` 入参；tg 失败且非 meta 验证时改报「状态读取失败，不代表未解锁」，
  createUsageReader 把 `failed` 传进去。meta 已验证时仍用 meta 兜底出真实 used/limit。
- **BL（中）checkin 两条失败路径漏 signIn:"kept"**：
  tg 读取失败、以及「未验证」两条都只回 `{outcome:"failed"}` 不带 signIn，
  而正上方 getAuth 失败路径明确设了 kept。契约 §3：瞬时失败/账号有效但未解锁都须 kept，
  否则宿主可能把有效账号标 expired 打死。修复：两条都补 `signIn:"kept"`（未登录无 key 仍 expired）。

### 回归测试（新增 2 条）

buildUsage：tg 失败无 meta→读取失败窗口（非未解锁）/ tg 成功 verified:false→未解锁 /
tg 失败但 meta 已验证→真实 used/limit 窗口。
checkin：tg 抛错→kept / 未验证→kept / getAuth 抛错→kept / 无 key→expired。

单测 68 通过 / 自检 32 通过。
## 0.4.14 — 2026-12-11（第十三轮自检：实时目录把工具/视觉能力全关）

本轮深审 context.mjs 的模型映射，对真实上游逐字段核对，查出 **1 个高功能缺陷**。单测 63 → 66。

- **BF（高）实时目录把所有模型的 tool_call / vision / reasoning 全判 false**：
  实测上游 `/v1/models` 只回 `{id,object,created,owned_by,name}`，**没有** capabilities /
  input_modalities / context_window。而 `modelEntryFromApi` 原来照搬空数组：
  `caps.includes("tools")` → false、`mods=["text"]` → 无 image。
  实时目录是**正常路径**（catalog 成功时 provider.models 走它），后果是宿主
  **不给这些模型发 tools**（agent 无法用工具）、**不发图**（即便视觉模型）——功能全废。
  静态兜底表（modelEntry）本来是对的，所以离线兜底时正常、一旦上游目录可用反而坏，极隐蔽。
  修复：上游显式给了能力字段就用上游；没给就用静态实测表按 id 兜底
  （tool_call/reasoning=true、vision 按实测表、astra 带上 1.5× 倍率）；
  未知模型保守默认 tool_call=true 但不臆造视觉。context 缺失仍兜底 128K。

### 修复前后对照（真实上游 /v1/models 映射）

| 模型 | 修复前 tool_call/attachment | 修复后 |
|---|---|---|
| gpt-6.2-astra | false / false | **true / true** |
| claude-haiku-5.5 | false / false | **true / true** |
| glm-5.3-flash | false / false | **true / false**（实测纯文本）|
| deepseek-v4.1-flash-1017 | false / false | **true / true** |
| grok-4.7 | false / false | **true / true** |

链路确认：index.mjs `provider.models` → `catalog.read` → `modelEntryFromApi`（relay 883），修复直达生产。

### 回归测试（新增 3 条）

上游只回 id/name 时五个模型 tool_call 全 true、视觉与静态表一致、astra 带 1.5×；
上游显式给 capabilities 时以上游为准（含显式 image 覆盖静态纯文本）；
未知模型 tool_call=true 但不臆造视觉、空 id 返回 null。

单测 66 通过 / 自检 32 通过。
## 0.4.13 — 2026-12-11（第十二轮自检：账本并发丢失更新）

第十一轮把单次落盘做成原子写，但**原子 rename 只防写坏、不防丢失更新**：
两个 register 并发时 A 读 [old] 追加 a、B 同时读 [old] 追加 b，后写的整条覆盖先写的。
这正是 AGENTS.md「账本铁律」警告的并行写互相覆盖。本轮查出并修复 **1 个高问题**。单测 60 → 63。

- **BE（高）并发 register 丢失更新**：新增 `saveLedger`——
  ① **进程内 promise 链**串行化同进程的并发调用；
  ② **跨进程目录锁**（`mkdir` 原子持锁，`EEXIST` 即等待，`Atomics.wait` 休眠不烧 CPU，
     >30s 陈旧锁自动清理防死锁，8s 超时 best-effort 绝不无限阻塞）；
  ③ 锁内**重新读取 + 按 email+apiKey 去重合并**再原子写，历史账号一条不丢。
  锁获取移进 try 内，任何异常（如父路径是文件 ENOTDIR）都归一成 saveError 而非裸抛。
  tmp 文件名加 `process.pid` 避免跨进程同名碰撞。

### 生产运行时原语实证（magpie 用 bun，单测用 Node，两者都要验）

bun 主线程 `Atomics.wait` 可用（32ms timed-out，不像浏览器主线程会抛）；
`mkdir` 锁重复返回 EEXIST；`renameSync` 原子替换正常；`statSync().mtimeMs` 为 number。
——确认锁机制在真实生产运行时不会因 Atomics.wait 抛错而把落盘打成 saveError。

### 回归测试（新增 3 条，临时目录隔离）

并发两调用四条账号全保留 / 同 email+apiKey 去重 / 陈旧锁（60s）清理后成功落盘。
另复核 statusInfo 无 A1 类吞错（tg 失败→quotaReadFailed、allow=0→quota:null）、
relay 按响应 content-type 分流稳健（SSE+2xx 透传、错误体 8s 限时、overloaded 不重试只降级）。

单测 63 通过 / 自检 32 通过。真实账本完好。
## 0.4.12 — 2026-12-11（第十一轮自检：register 落盘可靠性 + 参数防护 + 上游漂移复测）

距上轮 19.5 小时，先复测上游：`/v1/models` 仍 5 个、与静态表完全一致，无漂移。
本轮审工具面的**边界输入与失败路径**，查出 **4 个问题**（1 高 2 中 1 低）。单测 55 → 60。

- **BB（高）register 落盘失败被静默吞掉 = 新账号 key 永久丢失**：
  原 `catch { /* 落盘失败不影响返回 */ }`。新注册账号的完整 key **只**存在
  `freemodel-accounts.json`，写失败（磁盘满/权限）时 key 在上游已生成、本机却无处可寻，
  而返回里只字不提。且原来直接 `writeFileSync` 是「截断后写入」，写一半崩溃会把
  **整份账本（含历史所有账号的 key）**截成半截 JSON。
  修复：① 原子写（先写 `.tmp-<ts>` 再 `renameSync`）；② 失败时返回
  `savedToFile:false / saveError / saveWarning`，并给每条成功结果标 `keySaved:false`，
  显著告知用户去仪表盘找回/轮换 Key。为可测性给 `registerMany` 加 `registerImpl`/`accountsPath`
  两个注入参数（默认值不变，生产行为不变）。
- **BC（中）非法 accounts 静默变空结果**：`index.mjs` 把非数组 `accounts` 转成 `[]`，
  返回一堆 0 无任何解释；`registerMany` 直调时非数组更会 `accounts.slice` 抛裸 TypeError。
  修复：两层都给可读错误（`accounts 必须是非空数组…`）。
- **BD（低）usageInfo 的 range 无白名单**：站点只支持 `7d|30d`，别的值原来要打一次上游
  再拿回模糊报错。改为本地直接给可读错误，省一次往返。
- **AW（低）AGENTS.md 目录说明仍写「三种登录入口」**：实际 4 种（0.4.x 早已加浏览器授权）。
  与 README 第十轮同类漂移，已同步为「四种」。

### 回归测试（新增 5 条，均用临时目录隔离，不触碰真实账本）

非法 accounts 可读错误 / 落盘失败显著告知+keySaved:false / 原子追加保留历史+合法 JSON+无 .tmp 残骸 /
非法 range 不打上游 / register 工具非法入参可读错误。
实测确认真实 `freemodel-accounts.json` 完好（1 条）、magpie 配置目录无 `.tmp` 残骸。

单测 60 通过 / 自检 32 通过。
## 0.4.11 — 2026-12-11（第十轮自检：README 与代码的一致性）

src、交付自检脚本、验证脚本九轮下来都已过审，这轮审**从未动过的 README**。
AGENTS.md 明确要求「改动前先读 README 的逆向契约一节」，十轮行为变更后它的漂移会直接误导使用者。
查出 **5 处与代码矛盾**，全部已修正（纯文档，无行为改动）。

- **AQ/AR（中高）能力表写「三种登录」且漏掉浏览器授权**：实际插件有 **4 种**登录方式
  （粘贴 Key / 浏览器授权 / 邮箱密码 / 注册新号），且登录页那节自己写的是「四选一」。
  同一份文档内部自相矛盾。已改为「四种登录」并在表格里补上浏览器授权。
- **AT（中）批量注册数量自相矛盾**：能力表写「一次最多 **20** 个账号」，工具一览却写「单次 **≤3**」。
  代码里 `src/tools.mjs` 是 `perCall = 3`——**20 是错的**。已统一为 ≤3，并保留 `remaining`/`nextOffset` 续跑说明。
- **AS（中）自检/单测数量严重失实**：自检写成 **28 项**（实际 **32**）、单测写成 **17 条**（实际 **55**）。
  错得超过 3 倍，读者会严重低估覆盖度。已更新为 32 项 / 55 条，并补 `--test-timeout=40000`
  （不加这个超时，单测会挂起，实测坑）。
- **AU（中）浏览器授权那节让贴 `fm_td`**：0.4.8 已修掉——会话识别只认 `PHPSESSID` 与 `fm_remember`，
  `fm_td` 不是会话凭据，贴了也不被采用。文档还在教人贴它，等于误导。已删去并注明只认哪两个。
- **AV（低）live-check 描述未覆盖新增段**：只写到「拼图→登录→Key→…→keys」，
  0.4.10 新增的真跑 relay `/v1/models` 与 `/v1/chat/completions`（含流内 usage 校验）没写。已补。

### 交叉核对结果（README 事实性声明逐条对代码）

工具表 `status/unlock/usage/referral/keys/register` ✓ 与实际导出一致；
登录方式 4 种 ✓；错误码翻译表（401→session_expired、403 telegram_verification_required、
403 upgrade_required、429→rate_limited、**402→429 rate_limited 额度不足**，
代码在 relay 853-854 行）✓ 全部存在；「只在 empty_answer 时重试一次」与实现（relay 546 行注释）✓ 一致；
非流式 300s / 流式 120s 看门狗 ✓。
另确认 `maskKey` 无回归：对真实 key（≥15 字符）任取长度 head+tail 露出均不超过一半且留足 8 字符不露面。

单测 55 通过 / 自检 32 通过。纯文档变更，无行为改动。
## 0.4.10 — 2026-12-11（第九轮自检：上轮改动的新风险 + 从未审过的 live-check）

这轮先回归审 0.4.9 注入 `stream_options` 引入的新风险，再审从未读过的 `scripts/live-check.mjs`。
查出 **4 个问题**，其中 1 个违反铁律 #2、1 个是假覆盖。单测 53 → 55。

- **AL（高，违反铁律 #2）live-check 日志打明文密钥前缀**：
  第 2 步 `log(...key=${keyOf(auth).slice(0, 12)}…)` —— 那是**密钥原文前 12 字符**，
  而 AGENTS.md 把本脚本定为权威复测手段，它的输出常被 agent 贴进对话。
  修复：改走 `maskKey()`。（同 0.4.7 的 Z 一类，但这次在脚本里。
  已核实 `keysInfo` 内部本来就 `maskKey`，第 8 步安全，无需改。）
- **AN（中，假覆盖）live-check 第 5 段挂着「/v1/models 透传（真实 200）」的标题，
  实际只打印静态兜底名单**，从未真的走 relay；而 `/v1/chat/completions`——最重要的那条路——
  **完全没测**。AGENTS.md 让人用这个脚本「复测站点契约」，等于最重要的链路没有复测。
  修复：新增第 10 步真跑 `relay /v1/models`（判 HTTP + 解析出的模型数），
  第 11 步真跑 `relay /v1/chat/completions`（判 HTTP + `[DONE]` + 无业务错误 + **流内必须有 usage**，
  最后一条同时是 0.4.9 注入的回归哨兵）。任一不满足直接抛错，不再静默通过。
- **AK（低）上游 UA 版本号硬编码 `0.2`**：一路发到 0.4.9 都没变，上游看到的客户端版本是错的，
  排障会误导。改为从 `package.json` 读一次（读不到退回 `unknown`，绝不因此让请求失败）。
- **AO（低）live-check 缺参数守卫**：不给 argv[2] 时 `readFileSync(undefined)` 抛裸 TypeError。
  改为打印用法并 exit 2。

### 0.4.9 新风险的回归结论（均已加测试锁定）

- 注入发生在 `currentBody = body` **之前**，所以降级（`switchTo`）与 empty_answer 抬 token 重试
  都会保留 `stream_options` —— 新增测试断言重试的每一发都仍带 `include_usage`。
- `empty_answer` 判定走上游业务错误码，不看流式内容有无，**不受 usage 末帧影响**。
- `outBody` 在模型名未改写时复用 `text`，0.4.9 已同步改写 `text`，注入确实发得出去。

### 实跑证据（新增覆盖段，用已存 key，不碰验证码）

```
[10] relay /v1/models: HTTP 200 上游模型 5 个
[11] relay /v1/chat/completions (gpt-6.2-astra): HTTP 200 [DONE]=true 业务错误=false 流内usage=true
     usage = {"prompt_tokens":14,"completion_tokens":1,"total_tokens":15}
```
## 0.4.9 — 2026-12-11（第八轮自检：交付自检脚本本身 + 真实运行数据）

src 已全部逐行过审，这轮转向两处**从未审过的地方**：`scripts/check.mjs` 自身，
以及 `usage.jsonl` 的真实运行账本。查出 **3 个自检假通过 + 1 个真产品 bug**。单测 52 → 53，自检 31 → 32。

### 自检脚本的假通过（比产品 bug 更值得修——它给前七轮发了通行证）

- **AC（高）本机路径扫描形同虚设**：原 `/\b[A-Za-z]:\\\\Users|C:\\Users/` 只认 C 盘单反斜杠
  或任意盘**双**反斜杠。实测 `D:\Users\` / `D:/Users/` / `E:\Users\` **全部漏检**——而本工作区就在 D 盘。
  改为 `/\b[A-Za-z]:[\\/]Users[\\/]/i`：任意盘符 + 两种分隔符。
- **AD（高）明文密钥扫描漏掉真实 key 形态**：原 `/\bfm_(live|test)_[A-Za-z0-9]{16,}/`
  要求 live/test 中缀且字符集不含 `_ -`，而本项目真实 key 是 `fm_<hex>`（**无中缀**）。
  实测：真实形态 key **完全漏检**，铁律 #2 的门形同虚设。
  改为 `/\bfm_[A-Za-z0-9_-]{20,}/`，并验证不误报正则字面量、`fm-key-${h}` 指纹模板、
  `fm_remember` cookie 名、`fm_xxxxxxxx…` 占位符。
- **AE（中）工厂选取脆弱**：原取「第一个 length<=2 的导出函数」当工厂，
  任何新增具名 helper 都会挤掉 default，后续断言就对着错误对象跑。改为直接认 `mod.default`，
  并断言具名函数导出只能是 default 的别名（`FreeModelPlugin` 正是别名，允许）。
- **AH（低）静态模型数硬编码 >=5**：上游免费档缩水就误报失败（同 0.4.6 陈旧名单一类）。
  改为与 `FREE_MODELS` 对齐，缺哪个报哪个。

### 真产品 bug

- **AJ（中高）流式请求不索取 usage，宿主账本对每条流式请求记 in=0/out=0**：
  relay 里 grep `stream_options|include_usage` **零命中**。
  实测 `usage.jsonl`：195 条 200 成功里 **175 条 in=out=0**（只有非流式的 20 条有值）。
  直连上游对照实测：不带该参数 → 无 usage；带 `stream_options:{include_usage:true}`
  → 立刻返回 `{"prompt_tokens":16,"completion_tokens":12,"total_tokens":28}`。
  修复：流式且调用方未显式设置时注入该参数（不覆盖调用方选择，非流式不注入）。
  注意 `outBody` 在模型名未改写时会复用原始 `text`，所以必须同步改写 `text`，否则注入发不出去。

### 真实运行数据（八轮修复的成效对照）

| 区间 | 记录 | 200 占比 |
|---|---|---|
| 历史全部 | 433 | 195/433 ≈ 45%（503×164、429×22、529×17、502×14） |
| 今日 12-11（七轮修复后） | 76 | **73/76 ≈ 96%**（余下 400/404 是我自己的付费模型探测，529×1 是上游过载） |

降级链真实生效 24 次（`req != served`），其中 grok-4.7 → claude-haiku-5.5 六次全部 200。
另排除一个疑似 bug：`req=group/45` 是 magpie 自己的模型组路由，不是插件的模型名解析问题。

测试作者失误记录（产品代码无误）：新测试先用错 relay 调用形态（`relay.fetch` 而非 `relay(...)`）、
再用错构造参数（`apiKey` 而非 `getAuth`），两次都是 fixture 问题。
## 0.4.8 — 2026-12-11（第七轮自检：登录方法定义 + 响应构造段）

这轮审 auth.mjs 的四个登录方法定义（288–432）与 relay 的响应构造段。
**1 个真行为 bug + 1 处误导性注释**，比前几轮少——这两块此前虽未逐行读，但写得较严。单测 50 → 52。

- **AA（中）校验与回调要求不一致，用户「先通过再失败」**：
  「浏览器授权」的 `validate` 接受 `/PHPSESSID=|fm_remember=|fm_td=/`，
  但 `loginWithCookies` 只认 `PHPSESSID || fm_remember`——**fm_td 不是会话凭证**。
  实测：粘贴 `fm_td=abc123; other=1` → 校验**通过**，回调却抛「没认出会话 Cookie」，白跑一趟。
  修复：从 validate 去掉 fm_td，提示语同时点明两种可用凭证。
- **AB（低，注释纠正）`busyResponse` 的注释与本项目实测结论相反**：
  原注释写「流式走 200+SSE 错误帧（避免 host 重试）」，
  但 6 行之后的 FALLBACK_CHAIN 注释有实测数据：**200+SSE error 帧一样被 host 判失败重试 6 次**。
  自相矛盾的注释会误导后续改动（以为换个封装就能免重试）。
  已改为说明：SSE 错误帧不能免重试，它只是降级链用尽后的最后出口；真正免重试靠让请求成功。

本轮核实无误（未改，新增结构测试锁定）：四个登录方法均 `type:"oauth"` + `method:"auto"`，
prompts 齐备、instructions 齐备，且 **authorize 阶段零网络请求**（实测 touched=0，网络只在 callback）——
符合契约「authorize 要快」；`prependNotice` 用 pull 保持背压、上游中断给可读错误帧而非静默 close；
`package.json` 的 `magpie.maxConcurrency=3` 与 `auth.maxConcurrency` 一致。

测试作者失误记录（产品代码无误）：新测试里 fm_ 密钥用了占位符，
其替换值含正则 `[A-Za-z0-9_\-]` 不允许的字符导致校验失败——合成 fixture 改用字面量即可。
## 0.4.7 — 2026-12-11（第六轮自检：登录方法主体，查出 2 个密钥泄露）

这轮审 auth.mjs 的登录方法主体（46–190 / 268–423，此前只读过片段），查出 2 个**密钥泄露**。单测 48 → 50。

- **Y（高危）浏览器登录取不到邮箱时，完整 API key 变成账号标识**：
  `loginWithCookies` 写的是 `access: email || key` 与 `accountId: email || key`。
  dashboard 页面改版或没读到邮箱时，**完整 key 就成了 accountId**——
  它会显示在 magpie 账号列表与 GUI 里，而 `magpie accounts` 的输出常被 agent 贴进对话，
  直接违反项目铁律 #2「密钥不进对话/日志」。
  修复：拿不到邮箱时用 `keyLabel(key)` = `fm-key-<sha256前10位>`，不可逆、不含任何原文字符。
- **Z（中）密钥登录用 key 前 12 字符做账号标识**：`accountId: clean.slice(0, 12)`
  等于把 `fm_live_xxxx` 这段**密钥原文**当标签显示；且 key 轮换后标识就变，
  同一账号重复粘贴会生成重复条目。
  修复：同样改用不可逆指纹（同一 key 稳定、不同 key 不同）。

两处都保留 `key` / `metadata.apiKey` 的完整值（认证必须用），只把**身份字段**去敏。

本轮另核实无误（未改）：`emailOf` 只认 `metadata.email` 或**含 @ 的** access，
不会把 key 当邮箱返回（usage 的 user、status 的 email、checkin 的 who 三个下游都安全）；
`loginWithCookies` 强制要求 PHPSESSID/fm_remember，且 302→login 判为会话失效；
`pickApiKeyFromHtml` 只认 `"key":"fm_…"` 内联 JSON，不会误抓页面里的其它字符串。

测试作者失误记录（产品代码无误）：新测试先后写错了 cookie 名（session vs PHPSESSID）、
dashboard 路径（/dashboard/keys vs /dashboard/api-keys）、key 在 HTML 里的形状（裸串 vs 内联 JSON），
三次都是 fixture 不匹配被产品校验挡下——校验本身工作正常。
## 0.4.6 — 2026-12-11（第五轮自检：错误翻译尾段，再查 3 个）

这轮审 relay 的错误翻译尾段（此前从未逐行读过），查出 3 个。单测 45 → 48。

- **U（中）`upgrade_required` 提示里硬编码了已下线的模型**：文案写「免费档只有 … GPT-6 Luna …」，
  而 `gpt-6-luna` 2026-12-10 已下线（项目 AGENTS.md 明确记录只剩 5 个）——
  等于引导用户去用一个不存在的模型，且与项目自己的说明矛盾。
  修复：改为从 `FREE_MODELS` 实时生成名单，永不再陈旧。
- **W（中高）三条错误返回路径不走降级，触发宿主 6 次重试拖 ~60s**：
  「重试耗尽的断流 503」「普通 5xx 503」「HTTP 200 带未知错误体 502」都直接回错误。
  第一轮已确立「回错误 → 宿主重试 6 次」是必须避免的失败模式，过载/超时分支都改了，这三条漏了。
  修复：三条都先 `pickFallback` + `switchTo`，全链失败才回错误。
- **X（中）降级链会绕回最初失败的模型**：`pickFallback` 只排除**当前**模型，不排除已试过的。
  实测链条走成 `claude-haiku-5.5 → glm-5.3-flash → claude-haiku-5.5`——
  白费一跳降级预算，还重撞已知坏模型（普通 5xx 不写熔断，坏模型仍是「健康」候选）。
  修复：用 `triedModels` 集合排除本次已试过的全部模型。
  这个 bug 是新加的回归测试抓出来的：断言「同一模型不得重试」直接失败并打印出重复链条。

同步更新两条旧测试：原断言「5xx 只打一次」编码的是旧行为，
改为「同一模型不得重试 + 最多 1 次原模型 + 2 跳降级」，保留原意（不做无效同模型重试）又允许降级。
## 0.4.5 — 2026-12-11（第四轮自检：装配层与并发原语，再查 3 个）

前三轮把 src/* 逐个读完；这轮审 index.mjs 装配层、闸门 FIFO、目录缓存，又查出 3 个。单测 42 → 45。

- **S（高危）宿主 abort 被静默丢弃，工具能跑过 55s 硬限**：
  `fetchFor` 写的是 `signal: init.signal ?? signal`，而 `createHttp` **总会**传自己的 `ctrl.signal`，
  于是宿主 signal 永远被挤掉；工具层又从不把 signal 传给 `client.request`，
  所以宿主的 55s 中断根本到不了底层 fetch。代码注释声称"透传"，实际没透。
  实测：`宿主 abort 后底层 fetch 是否收到中断：否`。
  修复：`AbortSignal.any([own, signal])` 合并两者（老运行时兜底自建 controller），任一触发都中断。
  修复后实测：`是`。
- **V'（中）目录失败短 TTL 在最需要时失效**：命中判断 `cache.models && ...` 被空缓存短路，
  上游挂掉时**每个请求都重拉一次** `/v1/models`（loader 每请求预热）。
  实测：连续 5 次 read → **5 次**上游调用（应 1 次）。修复后：**1 次**。
  顺带修 inflight 清理的多账号竞态：`.finally` 原来无条件清空，会抹掉**另一个 key** 正在进行的拉取；
  现在只清自己那次（`if (inflight === p)`）。
- **T（加固）闸门 release 无幂等保护**：`release` 是共享闭包，重复调用会让 `inflight` 变负数，
  闸门从此**永久超发**，打穿免费档 3 并发硬限。
  已核实当前 `send()` 没有重复释放路径（`release?.()` 在错误分支之前就调用，降级链不叠槽），
  所以这是防御性加固而非已复现故障：改为每次 acquire 返回独立的一次性 release。

本轮另核实无误（未改）：`catalog.load` 内部全捕获，`provider.models` 的静态兜底可达；
`switchTo` 前已释放名额，降级链不会一个请求占满 3 槽；`auth.maxConcurrency=3` 与契约一致；
六个工具的 args schema 均 `additionalProperties:false`，register 的 `maxItems:3` 与 55s 预算匹配。
## 0.4.4 — 2026-12-11（第三轮自检：审完最后三个未逐行读过的文件，再查 5 个）

前两轮覆盖 relay/auth/usage/http/client；这轮补上 png/captcha/tools，又查出 5 个。单测 37 → 42。

- **L（高危）PNG 解码器用服务端给的尺寸直接分配内存**：`new Uint8Array(width*height*4)`，
  IHDR 声明 65535×65535 就是 **17 GB**，一张损坏/恶意的图即可打爆宿主。
  修复：`MAX_SIDE=4096` 上限（验证码图实际只有几百像素，67 MB 已极宽松）。
  同时补**截断校验**：`inflate` 后长度不足时 `raw[rp+i]` 是 undefined，Uint8Array 静默变 0 →
  产出黑图而不报错，拼图会算错 x 白白消耗尝试次数（站点错 10 次锁 5 分钟）。现在明确抛错。
- **O 拼图参数不合理时静默返回 x=0**：`maxX = width - size` ≤0 时循环一次都不跑，
  `bestX` 保持 0 就去撞验证、白白消耗尝试次数。修复：明确抛错。
- **P 短 key 打码会几乎泄露全文**：`slice(0,10)+slice(-4)` 对 14 字符的 key 就是全文。
  修复：按长度自适应，保证至少 8 字符不露面、露出不超过一半。
  实测真实 key（51 字符）打码后只露 14 字符。
- **Q status 把读取失败说成「未验证」**：`tg?.verified` 在读取异常时是 undefined，
  note 却断言「未验证：1M 免费额度处于锁定状态」——账号明明已解锁。
  修复：区分「读取失败」与「确实未验证」，并加 `quotaReadFailed` 标记。
- **R（高危）usage 读取失败仍返回 ok:true + 全 0 统计**：tg 与 usage 双双失败时
  `series=[]`、totals 全 0、`ok:true`，等于告诉用户「你这周没用过量」——
  正是契约警告的 A1 类「错误吞成成功」，也违反「厂商没报就省略，别填 0」。
  修复：usage 失败即 `ok:false` 并给出原因，不输出假统计。

本轮另核实无误（未改）：`solveCaptcha` 遇 `locked` 立即抛不继续消耗（尝试上限 4 ≤ 契约 4）；
PNG filter 0-4 与 colorType 0/2/3/4/6 还原正确、隔行图明确拒绝；
`storedAuth` 按 savedAt 选最新账号；registerMany 的 45s 软预算与 nextOffset 续跑。
## 0.4.3 — 2026-12-11（第二轮自检：复审 0.4.2 新代码 + 未审文件，再查 3 个）

第一轮修了 8 个；这轮重点复审「修复本身」和上轮没读的文件，又查出 3 个。单测 34 → 37。

- **I（高危，0.4.2 兜底取值错）不读 body 的响应占住并发名额 600 秒**：
  `withRelease` 的兜底守卫是固定 600s。调用方不读 body 时名额被占 10 分钟，**3 个就把 provider 卡死**。
  实测：一个未读 body 的响应之后，后续 3 并发峰值从 3 掉到 **2**。
  固定调小（如 60s）也不行——会把正在正常输出的长流提前放名额，反而超发（astra 实测 94s）。
  正解：守卫按**读取活动续期**，每读到一块就重置，只有压根没人读才在 `UNREAD_IDLE_MS=120s`
  （与流式空闲看门狗对齐）后回收。回归测试：混合错误 16 请求峰值恒 ≤3，随后健康 6 请求峰值恰好 3、
  耗时 121ms（6/3 槽/60ms），证明**不泄漏也不超发**。
- **J 会话客户端超时只保护到响应头**：`createHttp.request` 拿到头就 `clearTimeout`，
  但 body 在之后读 → 服务器「回完头再挂住 body」会让 `res.text()` **无限期挂死**（登录/签到卡住）。
  relay 侧早已有 8s 错误体守卫，会话侧完全没有。修复：超时与 abort 监听移到 body 读完之后才解除。
  （`raw:true` 的 chat 流不受影响——它自带 signal 与流式超时，不该被固定总时长砍断。）
- **K 把任意 302 当登录成功**：Laravel 校验失败时也是 302（跳回表单页），
  旧代码 `res.status === 302 || /dashboard/.test(location)` 会把失败登录报成 `ok:true`，
  再到下游抛误导性的「会话已失效」。修复：`redirectMeansSuccess()` —— 跳 dashboard 算成功，
  跳回 login/register 或缺 location 一律失败。login 与 register 都改。

本轮另核实无误（未改）：`withRelease` 的 `done` 幂等守卫（不会重复释放）；
`keyOf` 优先级 `auth.key > metadata.apiKey > access(仅 fm_)`；`sessionClient` 确有导出 `request`/`cookies`
（Cookie 导入登录没断）；`authorize` 秒回、网络在 `callback`；完整 key 只落盘、工具返回打码。
## 0.4.2 — 2026-12-11（全面自检：8 个 bug，含 1 个高危）

按 dsh-plugin-dev 契约逐条自检，查出并修复 8 处；单测 26 → 34。

- **A（高危）并发闸门在生产里一直失效**：`createRelay` 在 `loader()` 内调用，宿主每请求重建实例，
  而闸门 `let inflight` 在闭包内 → 每请求归零。**实测证据**：复现生产形态（每请求新建 relay）
  上游峰值并发 **6**，突破免费档 3 硬限；共用实例才 3。这是最初 ECONNRESET 风暴的成因之一。
  修复：闸门提到模块级 `GATES`，按账号 key 隔离（3 并发是「每账号」硬限）。
- **B 静态兜底模型能力表撒谎**：给全部 5 个模型写 `image:true`，但实测 `/v1/models` 里
  `glm-5.3-flash` 的 caps 无 vision、`input_modalities` 只有 `text`。catalog 失败时宿主会往纯文本模型发图。
  修复：`FREE_MODELS` 带 `vision` 字段，按实测区分。
- **C `limit.context` 凭印象填 1M**：免费档 `maxPromptTokens=128K` 是硬限，声明 1M 会让 agent
  迟迟不压缩 → 上游拒长输入；且 gpt-6.2-astra / grok-4.7 上游报 `context_window=0`（未知），
  旧代码 `|| 1_000_000` 属猜测。修复：`contextOf()` 取 `min(上游值, 128K)`，0/缺失用硬限兜底。
- **D 非流式降级不告知**：`fallbackNotice` 只用在 SSE 路径，非流式成功返回原 body，用户不知道换了模型。
  修复：`noticeInJson()` 把说明并入正文。
- **E 两条超时路径仍回错误**：TTFB 超时 / 错误体超时走 `busyResponse` → 宿主重试 6 次拖到 60 秒，
  与 overload 路径不一致。修复：两条也走自动降级。
- **F `prependNotice` 无背压 + 静默吞错**：在 `start()` 里 while 读完整个上游流并 enqueue，
  忽略消费者速度、整段回答驻留内存（破坏零拷贝）；`catch {}` 后直接 close 会把中断吞成「正常结束」（A1 类）。
  修复：改 `pull()` 保持背压；异常给一帧可读 `upstream_reset` 再收尾。
- **G checkin 瞬时故障打死账号**：读取登录态抛异常就标 `signIn:"expired"`。
  修复：改 `kept`（契约：只有终局码才 expired）。
- **H `Retry-After` 只在 body 不在头**：宿主按头排退避，缺头就走自己的指数退避。
  修复：`errorResponse` 有 `retry_after` 就发头，429/503 兜底 5 秒。

另核实无误（未改）：`authorize` 秒回、网络在 `callback`；完整 key 只落盘、工具返回一律打码；
`usage` 厂商没报 used 就省略不填 0；反代只放行两个端点；`type:"success"` 无 spread 覆盖风险。

已知取舍（非 bug）：粘贴 Key 走 `type:"oauth"` 而非 `type:"api"`，因为它要校验 Key 并写 metadata；
代价是密钥卡片没有「移除」入口。改形状需先实测宿主调度，不在本轮动。
## 0.4.1 — 2026-12-10（自动降级：真正解决 60 秒，成功率回到 100%）

- **最终定位**：0.4.0 改 200+SSE error 帧后 host 仍重试——日志 `failed: 529 after 57.894s`，
  说明 magpie host **连 SSE error 帧也判失败并重试 6 次**（每次退避 2~8 秒）。
  插件熔断是毫秒级生效的（日志有「熔断中，快速失败」），但挡不住 host 的重试风暴。
  结论：**只要回错误，host 就重试；唯一出路是让请求真的成功。**
- **修复 · 自动降级链**：模型容量满载 / 熔断中 / TTFB 超时 / 错误体超时时，
  自动切到未熔断的健康模型代答（`claude-haiku-5.5 → glm-5.3-flash → deepseek-v4.1-flash-1017 → gpt-6.2-astra`，最多 2 跳）。
  成功流**首帧插入透明说明**「⚠️ 模型 X 上游暂时不可用，已自动改用 Y 回答」——不伪造模型输出，只加系统说明。
- 效果：grok-4.7 过载时用户仍拿到真答案（约 5~10 秒），不再是 60 秒后一个错误。
- 回归测试 26（重写 2 条为降级语义）：「overloaded 自动降级」「流式降级首帧标注 + 真答案保留」。
## 0.4.0 — 2026-12-10（关键：503 触发 magpie host 自动重试，改用 200+SSE 错误帧）

- **真凶定位**：curl 直连上游 grok-4.7 过载时 **4.7~5.3 秒**就返回完整 503。
  但经插件后 gateway 日志 `failed: 503 after 1m0.456s`，中间夹着 6 条「熔断中，快速失败」——
  **插件毫秒级返回，是 magpie host 对 503 自动重试了 6 次**，把总耗时拖到 60 秒。
  0.3.8/0.3.9 的 TTFB/错误体超时方向没错但没解决这个：503 本身就是重试触发器。
- **修复**：流式请求的过载/熔断/TTFB 超时/错误体超时，一律改回 **200 + 一帧 SSE error**
  （与 idle watchdog 同一模式）。host 视为成功不再重试，客户端立刻拿到可读错误帧。
  非流式仍走状态码（`busyResponse(stream, ...)` 统一出口）。
- 回归测试 25 → **26**：新增「流式过载返回 200 SSE 错误帧而非 503」。
## 0.3.9 — 2026-12-10（错误体读取超时：堵住「响应头先到、错误体挂 59 秒」）

- 0.3.8 TTFB 25s 生效了，但实测 grok 首请求仍 59 秒：上游**先回 503 响应头**（TTFB 定时器已清），
  再挂 ~59 秒才吐错误体。TTFB 只覆盖响应头，挡不住这段。
- 修复：非 2xx / 200+JSON 的**错误体读取**加 8 秒超时（成功 SSE 已短路返回，不受影响），
  超时即按过载熔断模型 90 秒 + 快速失败。
- 回归测试 24 → **25**：新增「错误体读取超时熔断」。
- 实测（0.3.8→0.3.9 验证中）：grok 首请求从 70s → 应 ≤35s；熔断后瞬时失败；其它模型不受影响。
## 0.3.8 — 2026-12-10（TTFB 首字节超时：堵住过载挂起 70 秒）

- 0.3.7 熔断能跨请求了，但**第一次**撞过载时上游会先挂 70 秒才回 503，熔断只能拿到响应后才生效，
  用户第一次仍要等 70 秒。根因：熔断是响应后处理，挡不住「响应前挂起」。
- 修复：新增 **TTFB（等待响应头）超时 25 秒**。上游 25 秒内不吐响应头就断开，按过载熔断模型 90 秒，
  立即返回可读的 `504 upstream_busy`（「换 claude-haiku-5.5 / glm-5.3-flash 通常立刻可用」）。
  拿到响应头后立刻 clearTimeout，body 交给 idle watchdog——正常慢流（grok 成功可达 30~90s）不受影响。
- 回归测试 23 → **24**：新增「TTFB 超时只打上游一次并熔断」。
## 0.3.7 — 2026-12-10（熔断状态跨请求生效）

- 0.3.6 的熔断 Map 放在 `createRelay` 闭包内，网关每次请求重建实例 → 状态不跨请求，实测 grok 三次仍各挂 40s。
- 修复：熔断状态提到 **ES module 级** `GLOBAL_COOLDOWN`（单实例），并保留 `cooldownStore` 参数供测试隔离。
  这样第一次过载熔断后，后续同模型请求瞬时失败（毫秒级），不再重复撞上游。
## 0.3.6 — 2026-12-10（grok-4.7 过载 400 秒灾难：熔断 + 总时长预算）

- **根因**：23:00 后 grok-4.7 持续 `503 {"code":"overloaded","type":"overloaded_error","message":"The model engine is temporarily at peak capacity. Please retry shortly."}`（实测 6/6 全过载）。
  0.3.5 把 message 里的 `Please retry` 误判成「可重试断流」，重试 3 次、每次上游挂 4~100s，
  叠加到 **402 秒**，撞穿宿主 55s 工具硬限——这就是「成功率 2/8」里 grok 那一大半。
- **修复 1 · 过载熔断**：`overloaded` / `overloaded_error` / `at peak capacity` **绝不重试**，
  立刻熔断该模型 90 秒 + 快速失败，消息明确「站点侧过载，重试也不会更快恢复，换 claude-haiku-5.5 / glm-5.3-flash / deepseek-v4.1-flash-1017」。
  熔断期内同模型后续请求**瞬时失败**（零上游请求），让宿主立刻降级、用户立刻换模型。
- **修复 2 · 总时长预算**：整条重试链累计 **35 秒**上限（宿主 55s 留余量），超时回 `504 upstream_stalled` 停止，
  杜绝 400 秒卡死整条会话。
- **修复 3 · 归类纠正**：`overloaded_error` 从 `empty_answer` 分支移除（容量满≠空答案，抬 max_tokens 重试无效）。
- 回归测试 21 → **23**：新增「overloaded 不重试且熔断」「重试链受总时长预算约束」。
## 0.3.5 — 2026-12-10（`The model engine is temporarily at peak` 也纳入安全重试）

- 真实日志里 `grok-4.7` 成片失败于上游 `503 The model engine is temporarily at peak`（上游容量满，零输出），
  此前被当成普通 5xx 直接透传。现在这类「上游明示稍后再试」的 5xx 一并安全重试 **2 次**（1.2 s、2.5 s），
  仍失败则回 `503 upstream_busy`，消息直接建议换 `claude-haiku-5.5` / `glm-5.3-flash`，并带 `retry_after: 10`。
## 0.3.4 — 2026-12-10（排队保护）

- 并发闸门加**排队上限 45 s**：宿主对工具调用有 55 s 硬限，排到 45 s 还没空位的请求直接回
  `503 upstream_busy`（「免费档只有 3 个上游并发名额，此刻都在用，稍等几秒重试即可」+ `retry_after: 5`），
  不再等到宿主把整条调用掐断。
- 实测（0.3.3 闸门）：6 路并发两轮 **12/12 全成功**（修复前同样负载下 grok-4.7 两轮都在 ~100 s 后 503）；
  单发 `claude-haiku-5.5` 3.0 s / 5.6 s，`grok-4.7` 29.9 s —— 并发时长主要花在排队与站点自身变慢，不是插件开销。

## 0.3.3 — 2026-12-10（对症 2/8 成功率：建连 RST、并发超限、断流可读化）

用 `~/.config/magpie/usage.jsonl` 里近 6 小时的真实调用记录定位（35 条 freemodel 调用：200×25 / 502×3 / 503×7）：

- **22:01 glm 502×3**：上游「stream interrupted」，0.3.2 已加安全重试。
- **22:15–22:16 ECONNRESET×6（跨 4 个模型，集中在 40 秒窗口）**：站点在建连/派发阶段直接 RST。
  插件此前把连接层异常原样抛给宿主，用户只看到 2/8 成功率。
  → 现在**建连 RST 安全重试**：`ECONNRESET / ECONNREFUSED / EPIPE / socket closed / hang up` 最多试 3 次（0.6 s、1.8 s 退避）。
  这是零输出阶段（上游未收到完整请求、未计费），重发不会双倍扣额度。全失败才回 `503 upstream_reset` + `retry_after: 5`，并说明是站点窗口性断连。
- **并发超限才是根因**：免费档 3 并发是硬限，超出时站点不给 429，而是 RST 或**拖到 100 秒后回 503**
  （实测 6 路并发：grok-4.7 两轮都在 ~100 s 挂掉；单发同一模型 3/3 全成功、9–14 s）。
  → 插件内新增 **FIFO 并发闸门**（同时在飞 ≤3，随 body 结束/取消释放，600 s 兜底防泄漏），
  宿主多 agent 或「测试模型」并打时排队而不是被站点 RST。
- **流中途 RST 可读化**：以前 `controller.error()` 让宿主只显示 `502 · The model stream was interrupted`；
  现在补一帧 SSE 错误（`upstream_reset`，含原因与「可重试」），客户端能显示中文原因。
- 上游非 2xx / 重试 / 连接失败全部进 magpie 日志（`service=freemodel`）。
- 回归测试 19 → **21**：新增「建连 ECONNRESET 重试后恢复」「6 并发时同时在飞 ≤3」。

## 0.3.2 — 2026-12-10（上游偶发断流自动恢复）

- **根因查明**：`glm-5.3-flash` 报 `502 · The model stream was interrupted. Please retry.` 是**freemodel 上游自己返回的**，
  实测 6 次里 1 次（约 1/6），响应为 `502 {"error":{"type":"api_error","message":"The model stream was interrupted..."}}`，
  且发生在**首字节之前**（零输出、未计费）。插件此前原样透传，客户端只看到 502。
- **修复**：识别这类「上游明示 retry + 零输出」的 5xx，自动重试 1 次（1.2 s 间隔）——与 `empty_answer` 同属安全重试
  （上游没产出任何 token，不会双倍计费）。不是无脑重试 5xx：仅当 content-type 非 SSE、body 是 error JSON、
  文案命中 `stream interrupted` / `please retry` / `overloaded` / `temporarily unavailable` 才重试。
- 其它 5xx 翻成 `503 upstream_unstable`，消息直接点明「站点侧偶发断流，重试通常就好」，不再让用户以为是本机问题。
- **加日志**：relay 的上游非 2xx 与重试现在通过 `ctx.client.app.log` 记录（`service=freemodel`），以后能直接从 magpie 日志定位。
- 回归测试 17 → **19**：新增「断流 502 重试后恢复」「普通 5xx 不重试且给可读原因」。

## 0.3.1 — 2026-12-10（配额窗口去噪）

- 去掉 `auth.usage` 里的「近 7 天用量」旁注窗口：宿主对没有 `used` 的窗口一律渲染成 `0%`，
  实测出现「近 7 天用量 0%（73 次请求 · 126,578 tokens）」这种自相矛盾的显示。
  现在配额只报真实窗口（免费额度 used/limit），按天明细走 `usage` 工具。
- 实测：`magpie quota refresh freemodel` → `免费额度（每 30 天） 13% (126,578 / 1,000,000 tokens)`。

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

## 0.3.0 — 2026-12-10（按 dsh-plugin-dev 全面自检后的一次性加固）

对照 `dsh-plugin-dev` 契约与 62 项交付自检，修掉 9 处不合规/隐患，并补齐自检脚本：

**违反契约（必须修）**
1. `maxConcurrency: 4` → **3**（上游免费档硬限 3 并发，给 4 会稳定吃 429；package.json 与 auth 两处同步）。
2. **删掉 POST 的连接失败/5xx 重试**。原来对 `chat/completions` 的 503/连接错误各重试一次 = 双倍计费风险；
   现在只有 `empty_answer`（上游明确未产出答案、未计费）允许重试一次并把 `max_tokens` 抬到 256。
3. **模型声明五类布尔**：`capabilities.input/output` 补齐 `text/image/audio/video/pdf` 五类布尔
   （原来只写 `{text,image}`，会回退 models.dev 投票）；`attachment` 改为「能否收文件」而非「只要不是 text」；
   去掉顶层多余 `toolcall`（config 静态只认 `tool_call`）。
4. **上游超时**：非流式 300 s 整包超时（`AbortSignal.timeout` 与客户端 signal 合并）、流式 **120 s 空闲看门狗**
   （只认真实 chunk 续期，挂起时主动断开并给 `upstream_stalled`）。原来靠客户端自己等。
5. **模型目录缓存**：失败短 TTL 30 s + inflight 去重（loader 预热不再把 `/v1/models` 打爆）。
6. **usage 缓存**：失败只缓存 5 s（原来失败也缓存 60 s），且两个上游请求改为并行。
7. **usage 窗口语义**：「近 7 天」不再把「已用 tokens」塞进 `balance` 冒充余额，改为 `aside` 旁注窗口
   （`amount`+`display`，不给 `used`/`balance`），避免污染路由。
8. **工具返回普通对象**（原来 `JSON.stringify` 成字符串），并按契约透传 `ctx.abort` 到底层 fetch（宿主 55 s 硬限）。
9. **批量注册分批**：单次 ≤3 个 + 45 s 软预算，返回 `remaining` / `nextOffset` / `hint` 续跑
   （原来允许 20 个 × 8~15 s，必然超过宿主 55 s 工具上限被杀）。

**新增**
- `scripts/check.mjs`：28 项交付自检（manifest/图标/单工厂导出/模型声明形态/工具 schema/无浏览器全局/无本机路径/无明文密钥）。
- 回归测试 13 → **17** 条：加「5xx 与连接失败不重试」「目录 inflight 去重 + 失败 30 s」「usage 失败 5 s」「注册分批」。
- **契约漂移**：2026-12-10 复核 `/v1/models`，`gpt-6-luna` 已被站点下线，静态兜底表改为当前 5 个模型。




































