# VeilRelay · 帷渡     
*** 声明，我不是代码的原作者！，代码不是我写的，原作者[github](https://github.com/LinlinMou/VeilRelay)，我只是顺手放上来做个备份 ***   

> 把 key 借给别人用，又不想连 base URL 和真 key 一起交出去。

VeilRelay 是一个**零 npm 依赖**的自托管模型中继。它把上游 `baseUrl + key` 加密托管，只对外暴露一条
`/u/用户名/slug` 地址：**没有 slug 就没有明文**，落盘只有 AES-256-GCM 密文与 slug 哈希。
客户端可以用 OpenAI Chat / OpenAI Responses / Anthropic / Gemini 任意一种协议说话，服务端负责互译（含 SSE 流式），
并按 Key 限流 + 总量配额，逐笔记账（不再按客户端 IP 限流）。

- 运行时：Node.js ≥ 22.5（依赖内置 `node:sqlite`），无 `node_modules`、无构建步骤、无 CDN。
- 数据：单个 SQLite 文件 `data/veil.db`（WAL）+ `data/.secret`（pepper），可整目录备份/迁移。
- 界面：原生 HTML/CSS/JS，暗色设计系统，320px–2560px 自适应，零横向溢出。

## 1. 快速开始

```bash
node server.js             # 前台运行（默认监听所有网卡的内置默认端口）
PORT=8080 node server.js   # 换端口
```

Windows PowerShell 里写成 `$env:PORT=8080; node server.js`。

首次打开 `/register` 会引导创建站点第一个账号：**用户名由你自选**（留空默认 `admin`），角色是
「首位管理员」；之后所有人都必须凭邀请码注册。

管理员在「站点管理 → 邮箱验证码（SMTP）」里接入第三方 SMTP 并启用之后，注册还要额外验证邮箱
（先过人机验证，再收取 6 位邮箱验证码）。详见第 7 节。

登录也走同一道人机验证：`/login` 的密码表单和「发送验证码」前都要点一次复选框（浏览器侧自动解工作量证明），
服务端 `POST /api/auth/login` 缺票直接 `400 captcha_invalid`。

> 内网穿透：把服务端口暴露出去即可（frp / ngrok / cloudflared）。服务本身不做 TLS，
> 需要 HTTPS 请在前置反代（Caddy / Nginx / Cloudflare）终止。

Windows 下另有 `start.bat`（前台新窗口，端口占用即退出）、`start-silent.vbs`（隐藏窗口启动，
日志写 `data/service.log`、PID 写 `data/service.pid`）、`stop.bat`（按 PID → 端口 → 窗口标题停止）。
根目录的 `VeilRelay.lnk` 是等价的前台快捷入口：直接调用 `cmd` + `node`，不经过 `.bat`，
可以绕开 Windows 对下载脚本的「无法验证发布者」安全提示。

- 用 `start.bat` / 快捷方式这类**前台**方式启动时，那个窗口会实时打印日志（同时照旧写
  `data/veil.log`），方便直接看着服务跑；隐藏启动不打印，避免和 `service.log` 重复。
  开关注释见 `lib/logger.js` 头部：`VEIL_LOG_CONSOLE=1` 强制开、`=0` 强制关，不设则按
  stdout 是不是控制台自动判断。窗口按 UTF-8 代码页（`chcp 65001`）显示，中文不乱码。

## 2. 数据与备份

所有业务数据都在一个 SQLite 文件里，不再是一堆 JSON：

| 路径 | 内容 |
| --- | --- |
| `data/veil.db` | 账号、令牌摘要、Key 密文、邀请码、统计、兑换码、文档 |
| `data/veil.db-wal` / `data/veil.db-shm` | WAL 运行时文件，跟库文件一起备份才完整 |
| `data/.secret` | 32 字节 hex pepper（slug 哈希 / 令牌摘要 / IP 指纹都依赖它） |
| `data/veil.log` / `data/veil.log.1` | 脱敏日志，单文件 10MB 轮转 |
| `data/legacy-json/` | 旧版本 JSON 导入数据库后归档到这里的原始文件 |

- 从旧版本升级：首次启动自动把 `data/*.json` 导入 `data/veil.db`，再把原文件挪进
  `data/legacy-json/`；之后 JSON 不再是数据源，也不会再写新的 JSON 数据文件。
- 备份与恢复：**停服后整目录复制 `data/`**（含 `.secret`；缺了它 slug 哈希全部失效，所有 Key
  都找不回来）。恢复时把整个目录换回去再启动即可，不需要额外迁移步骤。

### `.secret` 损坏时不会「自动重建」

`.secret` 是整个站点的根：slug 哈希、访问令牌摘要、设备指纹、邮箱验证码、SMTP 口令封装、
红包凭据封装都由它派生。把它换掉等于把库里所有摘要一次性作废（Key 还在，但任何托管地址
都解不开、所有人登录失效），而且**不可逆**。所以：

- 文件存在但内容不是 64 位 hex（空文件、被截断、换行之外夹了别的东西）时，**服务拒绝启动**，
  日志只写 `secret_init_failed`（带路径与原因，不写文件内容），不会覆盖你的文件。
  先把备份里的 `.secret` 放回去再启动。
- 确实要重建（例如老文件彻底丢了、已经接受历史摘要作废）时，显式设置 `VEIL_SECRET_RECOVER=1`：
  服务会把原文件原样备份成 `data/.secret.bak-<时间戳>`，生成新的 pepper 后继续启动，
  并在日志里写一条 `secret_recovered`（带备份文件名）。
- 新建 pepper 用「临时文件 + rename」原子写入，权限 `0600`；大写 hex 也接受，且**按原文使用**
  （不会改写成小写，否则历史摘要会跟着变）。

### 写给压测/运维看的写入节奏

所有写操作都是「只写变化的部分」，不会因为一次小改动重写整表，因此**周期任务不会把事件循环按住**：

| 写什么 | 什么时候 | 粒度 |
| --- | --- | --- |
| 用量统计 | 每 30s 或每 200 次调用 | 只 UPSERT 变过的 5 分钟桶 / 生命周期 / 最近调用时间 / 计数器 |
| 最近调用时间（lastProxyAt） | 每 60s | 只 `UPDATE users.last_proxy_at` 一列 |
| Key 增删改 | 有改动时 | 行级 upsert + 删除消失的行（不再整表 DELETE/重插） |
| 明细修剪 | 每 60s | 一条 `DELETE ... WHERE bucket_start < 保留窗口` |

窗口聚合也有缓存：历史 5 分钟桶不可变，只把「当前桶」的增量现算，dashboard 一次合计是 O(1)，
不会随 30 天保留期到顶而变慢。`scratch/bench-writes.js` 与 `scratch/bench-server.js` 是配套的
零依赖压测脚本（临时数据目录，不碰 `data/`）。

### 静态资源与响应压缩（2.6.0）

- **静态文件**：内存缓存里的条目自带 1 秒 `stat` 有效期，命中期间不再每请求做一次系统调用
  （SPA 外壳、CSS、JS 每次导航都要取）。代价是改 `public/**` 后最多晚 1 秒生效；
  `VEIL_STATIC_STAT_TTL_MS=0` 可退回逐请求 `stat`。ETag / 304 / gzip 协商逻辑不变。
- **API JSON**：`/api/*` 的响应 ≥1KB 且客户端接受 gzip 时压缩（密钥列表、用户列表、统计
  这类响应实测压到 **1/4.5 ~ 1/11**），带 `Vary: Accept-Encoding`，小响应不压。
- **中继 JSON**：非流式 JSON（普通 completion、模型清单）同上，隧道后面通常省 5–7 倍带宽；
  **SSE 与媒体二进制绝不压缩**（会破坏流式语义与字节透传），上游始终按 `identity` 拉取
  以保证 usage 可解析。
- 压测脚本：`scratch/bench-api-gzip.js`（各接口的明文/压缩体积）、`scratch/bench-sse-usage.js`
  （SSE 记账旁路的两种实现对比）。

## 3. 积分制

| 行为 | 积分 |
| --- | --- |
| 每日签到（24h 冷却） | **+10 ~ +30**（随机） |
| 创建 Key（固定，与时长无关） | **−10** |
| 发一个红包 | **−20** |
| 生成邀请码（一次性） | **−100** |
| 注册赠送 | +100 |
| 管理员 / 首位管理员 | 创建 Key、发邀请码均**免费** |

创建失败会自动退回积分。积分流水保留最近 100 条，可在控制台查看。管理员还可以发**积分兑换码**
（面额不限、次数与有效期可调），普通用户在控制台兑换，见第 5 节。

## 4. 中继端点

| 路径 | 说明 |
| --- | --- |
| `POST /u/:username/:slug/v1/chat/completions` | OpenAI 兼容（支持 `stream`） |
| `POST /u/:username/:slug/v1/responses` | OpenAI Responses API（`input` / `instructions`，支持流式事件） |
| `POST /u/:username/:slug/v1/messages` | Anthropic 兼容 |
| `POST /u/:username/:slug/v1beta/models/:model:generateContent` | Gemini 兼容（`:streamGenerateContent` 亦可） |
| `GET /u/:username/:slug/*` | 其余路径原样透传到上游（如 `/v1/models`） |
| `POST /u/:username/:slug/v1/images/*` · `/v1/audio/*` · `/v1/videos` · `/v1/files` | 生图 / TTS / STT / 视频 / 文件等媒体请求，原样透传 |
| `ANY /u/:username/:redPacketId/:slug/*` | **红包授权地址**：抢到红包后拿到的临时地址，能力同上，额度与到期时间只属于这一份 |
| `OPTIONS /u/:username/:slug/*` | CORS 预检（204） |

- 客户端鉴权头可随意填（`Authorization` / `x-api-key`），服务端一律替换为解出的真 key；协议由路径
  **端点后缀**推断，与 Key 的上游协议不同时自动互译（请求体 / 响应体 / SSE 逐事件）。
  OpenAI Chat、Anthropic、Gemini、OpenAI Responses 四协议两两互译，包括 Responses 的
  `input`/`instructions`/`output_text` 与 `response.*` 流式事件。
- **版本前缀不影响协议判定**：`/v2/chat/completions`、`/v4/messages` 这类非 `/v1` 路径同样会被识别并互译。
  客户端写 `/v1` 视为「默认别名」，会跟随上游节点自己的版本：节点是 `https://host/v4`（或直接填成
  `https://host/v4/messages` 这样的完整端点）时，`/v1/chat/completions` 自动转发到 `/v4/chat/completions`，
  `/v1/models`、媒体端点同理；客户端显式写 `/v2` / `/v4` 时以客户端为准。上游地址可以只填域名，
  也可以填到 `/v1/messages`、`/v1/chat/completions`、`/v1/responses` 等完整端点，拼接前会自动剥掉
  端点后缀，不会出现 `/v1/messages/v1/messages`。
- Key 的「上游协议」可选 OpenAI Chat / OpenAI Responses / Anthropic / Gemini。选 **Responses** 时上游按原生
  `/v1/responses` 处理（请求体与 `response.*` 流式事件都原样透传），客户端仍可用任意协议访问；
  选 OpenAI Chat 时上游固定走 `/v1/chat/completions`，客户端发 `/v1/responses` 会被互译成 Chat。
- 错误体只有错误码，不泄露上游地址或上游原文。上游超时：连接 10s / 响应头 30s / 响应体 5min；
  3xx 不跟随；JSON 响应体超 64MB 断开（502 `upstream_error`，`stage=response_too_large`），
  二进制媒体响应则边收边发、不占这个缓冲上限。
- 跨协议中继要求 JSON 请求体（否则 400 `translation_requires_json`）且必须带 `model`（否则 400
  `model_required`）；上游地址每次请求复检 SSRF，被拒即 403 `unsafe_base_url`，不会发出连接。
- 托管地址只接受 AI 接口路径（版本命名空间 `/v1/*`、`/v2/*`、`/v1beta/*`、`/api/v1/*`，以及
  `messages` / `chat` / `models` / `images` / `audio` / `videos` / `files` 等）；直接访问根路径、
  `/admin` 或其他业务路径返回 404 `not_an_ai_endpoint`，不会转发上游。
- **上游返回 HTML 也按 `not_an_ai_endpoint` 拦截**：响应 `content-type` 是 `text/html` /
  `application/xhtml+xml` 时不透传正文（baseUrl 填成网站首页、网关错误页、域名停靠页都会命中），
  回 404 `not_an_ai_endpoint` 并附 `upstreamStatus` 便于排查；`text/plain` 与图片/音频/视频等二进制
  仍然原样透传。
- 媒体端点（生图、多模态、视频、TTS、STT、文件）不做协议互译，路径与请求体原样转发：multipart /
  二进制按字节保留，非 JSON 响应边收边发。聊天里的图片（OpenAI `image_url` / Responses `input_image`、
  Anthropic `image`、Gemini `inline_data`）在跨协议时会互译。请求体默认 64MB（`VEIL_MAX_BODY_MB` 可调）；
  媒体响应的 `model`（JSON 或 multipart 字段）同样受黑白名单约束，并按「每次」价格计费。
- 媒体请求不按 base64 长度估算 TPM；图片 / 音频大字段会跳过，不会因为文件大而误触限流。

```bash
SITE='<当前访问地址>'   # 换成浏览器地址栏里的协议 + 主机 + 端口，结尾不带斜杠

# 同协议：OpenAI 客户端 → OpenAI 上游
curl "$SITE/u/alice/9fQ2x7Kd4m/v1/chat/completions" -H 'content-type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'

# 跨协议：OpenAI 客户端 → Anthropic 上游，服务端互译并回流式帧
curl "$SITE/u/alice/9fQ2x7Kd4m/v1/messages" -H 'content-type: application/json' \
  -d '{"model":"claude-3-5-sonnet-latest","max_tokens":64,"stream":true,
       "messages":[{"role":"user","content":"hi"}]}'
```

### 模型范围（黑名单 / 白名单）

每把 Key 自带 `modelPolicy`，在请求转发**之前**判定，被拦下的调用不消耗上游额度、也不产生账单。
在密钥页每行点「模型范围」即可勾选名单并切换模式（创建成功后也能直接进入设置）。
弹窗里填创建 Key 时设置的 **slug**，点「拉取模型」就能向上游请求一次模型清单（slug 只用于当场解密，
不会保存）；拉取结果会并入清单，勾选的模型保持不变。

页面里显示的托管地址会自动使用**当前访问节点**（协议 + 主机 + 端口）：从哪里打开就显示哪里，
换域名或端口访问时自动跟随，不需要手改。

| 模式 | 勾选的模型 | 一个都不勾 |
| --- | --- | --- |
| `blacklist`（默认） | 这些模型被拒绝，其余放行 | 全部允许 |
| `whitelist` | 只有这些模型能用 | 全部拒绝 |

命中返回 `403`：黑名单命中给 `model_blocked`，白名单未命中给 `model_not_allowed`，均附 `model`。
列表路径（如 `/v1/models`）没有具体模型名，不做单模型拦截，但返回前会按名单过滤。
模型清单 `GET /v1/models`（及 Gemini `/v1beta/models`）会按名单过滤后再返回：黑名单剔除命中项，
白名单只保留勾选项，白名单为空则返回空列表；直接按 ID 获取被禁模型同样 403。

### 模型计费

每个模型的价格是 `{in, out, cache, perRequest}`：

- `in` / `out` / `cache`：美元 / 1,000,000 tokens，分别对应输入、输出、缓存命中；
- `perRequest`：美元 / 次，可与按量费用同时收取；
- 未填的项按 0；`cache` 留空时默认与 `in` 同价；没有定价的模型会标记金额未知（`costKnown=false`）。

单次费用 = 输入÷1M×`in` + 输出÷1M×`out` + 缓存÷1M×`cache` + `perRequest`。
在密钥页点每行的「价格」，填 slug 点「拉取模型」即可把上游模型追加成价格行（不会覆盖已经填好的行），
逐行填写后保存。

用量按请求接口解析，避免混用协议字段：OpenAI/Gemini 的 prompt 计数包含缓存，记输入时会先扣除缓存；
Anthropic 的 `input_tokens` 本身不含缓存，缓存单列。同一响应里即使同时出现两家协议的 usage 字段，也只取本协议的字段。

### 限流与配额

| 维度 | 字段 | 超限 |
| --- | --- | --- |
| 整个 Key：RPM / TPM | `keyLimit.rpm` / `keyLimit.tpm` | 429 + `Retry-After` |
| 累计 tokens / 累计金额 | `totalLimit.maxTokens` / `maxCost` | 403 `total_token_limit_exceeded` / `total_cost_limit_exceeded` |
| 累计调用次数 | `totalLimit.maxRequests` | 403 `total_request_limit_exceeded` |

值为 `0` 表示不限制；默认 `keyLimit 600rpm/2M tpm`、`totalLimit 5M tokens/$50`、
`maxRequests 0`（不限调用次数）。配额在转发前判定：累计 token / 花费任一达到上限，
或累计成功调用次数达到 `maxRequests`，都会直接返回 403。
TPM 在请求前按 `ceil(字符数/4) + max_tokens` 预留。

**额度用尽自动销毁**（可选开关）：打开后，这条 Key 的总配额（token / 金额 / 调用次数任一）被打满时，本次仍返回 403，紧接着自动删除该 Key（托管地址立即失效，历史统计保留）。

**定期重置额度**（可选）：在「新建 Key」的折叠项或之后「限额」弹窗里设置，两种方式 —— 每天固定时刻
（本地时间 HH:MM）重置一次，或每隔 1–168 小时重置一次。到点后该 Key 的累计 token / 花费 / 调用次数清零，
总量额度重新开始计算（5 分钟明细曲线保留）；手动「重置累计用量」会把下一次自动重置的计时重新开始。

**页面是实时更新的**：所有显示数据的地方都由 SSE 事件驱动 —— 登录态页面走 `/api/events`（取一次性 ticket 后建流），
首页平台统计与公开 Key 目录走匿名的 `/api/public/events`（只推「有变化」的信号，不带用户数据）。
页面收到事件后自己拉一次最新数据，不需要手动刷新；断线自动重连，标签页隐藏时不拉。
匿名流连不上时（例如服务端还是旧版本）自动退化为「页面可见时每 15 秒拉一次」，不会白屏也不会停更。

**按客户端 IP 限流已停用**：托管入口前面挂着 Cloudflare Tunnel 与 frp 两条隧道，隧道那一跳
拿不到稳定的客户端地址，按 IP 分桶只会把整条隧道算成一个人（实测 2020 条日志只有一个 IP 指纹）。
老记录里的 `ipLimit` 字段仍然保留（兼容旧数据与接口），但不再参与判定；新建/保存时统一写
`{rpm:0,tpm:0}`。需要按调用方区分额度时，请给每个调用方单独发一条 Key。

**站内限流按设备指纹分桶**（注册 / 登录 / 发信 / 验证码 / 签到 / 写接口 / 发红包 / 抢红包等，
以及「猜 slug」防护）：浏览器侧由 `public/js/api.js` 给每个请求带上 `X-Veil-FP`（EventSource 用
`?fp=`），服务端只保存该指纹的 HMAC 摘要当桶键，同一出口 IP 下的不同浏览器互不影响。
没有指纹的客户端（脚本、curl、关闭 JS）退回 IP 桶，否则等于给这类客户端取消限流。
注意指纹是客户端自报的，脚本可以随意伪造，真正守住账号的是密码 + 人机验证（工作量证明）；
指纹负责的是「同一台设备不要一秒几十次」这类误伤最小化。
额度用完不必删 Key：`POST /api/keys/:id/reset-usage`（凭 slug）清零累计用量，配额从头计算，
5 分钟粒度的历史曲线保留（明细保留 30 天，累计总量不修剪）。累计数字在库里是十进制字符串、
用九位分块加法累加，所以请求数、token 与花费可以长期累计而不丢精度（界面展示时才转成数字）。

### 公开 Key（/public）

想把一条 Key 借给不特定的人时，打开 `/public` 页，填入这条 Key 的 slug（创建时设置的开门口令），
就能把它登记到公开目录：

- 目录**对所有人可读**（不登录也能看）。每条显示用户名、协议、到期时间、备注、可用模型，以及可直接复制的
  `baseurl`（`当前访问地址 + /u/用户名/slug`，另有 `/v1`、`/v1beta` 两种写法）；完整地址一律用当前 origin 现拼。
- **剩余额度按需公开**：打开开关后展示 token / 金额 / 调用次数各自还剩多少（只显示设了上限的维度，
  三项都没设上限时显示「不限」）；关掉开关后接口返回 `quota: null`，列表里也不再出现额度。
- **公开 = 公开凭据**：地址里的 slug 就是调用凭据，任何拿到它的人都能用你的 Key 调用上游、消耗你的额度
  （鉴权、Key 维度限流、总额度、模型范围照旧生效）。想收回就在条目上点「取消公开」，条目立即删除。
- 公开接口里**只有** slug 与展示信息；上游 `baseUrl`、上游原始 Key 与密文都不会出现在任何公开响应里。
- 过期 Key 不再出现在公开列表（属主仍能在「我公开的」里看到并取消），删除 Key 会同步摘掉条目；
  周期维护还会清理「Key 已被系统清理」留下的孤儿条目。

### 红包（/redpackets → /red/<红包ID>）

密钥页右上角的「红包」进入 `/redpackets`（**不进主导航**）。发红包 = 把自己一条 Key 的额度切成若干份，
领取者各得一份临时接入地址：

- **入口**：填自己 Key 的 slug（只用于当场确认归属，不落盘）+ 额度。每个红包 20 积分；
  创建失败（slug 不对、参数不合法）不扣分。
- **两种类型**：`拼手气` 填总限额，按「二倍均值法」随机切分（与微信同一思路：每次在
  `1 ~ 剩余均值×2` 里取，且给后面每份留下最小值，合计严格等于总额）；`普通` 填单份限额 × 份数，
  每份一样多。额度单位三选一：**token 数**（默认，任何模型都按 token 计）、**调用次数**
  （每次成功计费的调用算一次，与模型、token 无关）、**金额（美元）**（依赖 Key 已配置模型价格）。
- **两道时限都封顶 24 小时**：`领取截止`（红包还能不能领取）与
  `地址有效期`（领取到的地址可用多久）。
- **领取**：每人每个红包只能领取一次 —— 需要过人机验证（`/api/auth/captcha` 的工作量证明），
  同一台设备（浏览器指纹）与同一个真实 IP 都会被拒；服务端只保存指纹与 IP 的 HMAC 摘要，
  不保存明文。浏览器本地也会记一份，刷新不会重复领取。
- **领取后的地址**：一条独立地址 `/u/<发放者>/<红包ID>/<slug>`，能力与普通托管地址相同
  （协议互译、模型范围照旧），但**额度仅为该份、有效期仅到约定时间**。该地址只能从长路径进入：
  用授权 slug 拼成短地址 `/u/<发放者>/<slug>` 会 401；也不会出现在任何密钥列表里。
  页面会同时给出接入说明：地址作为 baseurl、API Key 留空或任意填写、可用四协议。
- **用量归集**：红包地址消耗的额度会同时计入「发红包的那条 Key」——该 Key 的总消耗、请求数与
  总额度都按「自己用 + 红包发出去」的真实用量计算（用户总用量与平台统计不会重复计一次）。
- **未使用回收**：领取到的地址如果**一直没有被调用**，超过 N 小时（默认 1，`0` 关闭）会被自动删除并立即失效；
  只要真正调用过一次，地址就不再参与回收，只在各自的到期时间失效（所以地址有效期不会被这个窗口截短）。
  N 可以**按红包单独设置**（发红包表单里的「未使用自动回收」：留空 = 跟站点设置，`0` = 这个红包不回收），
  站点默认值在管理页「红包 · 未使用地址回收」里改，**保存即生效、不需要重启服务**；环境变量
  `VEIL_REDPACKET_IDLE_HOURS` 只作为默认值。领取页上有一句删除声明，说明「到期删除、领取后 N 小时内一直没用也失效」。
  只有真正产生 usage 的请求才算用过 —— **拉取模型清单（`GET /v1/models`）不计入调用次数，也不算用过**。
- **状态页**：每个红包有独立页面 `/redpackets/<红包ID>`（仅属主可见），显示总体进度与每一份的
  「已用 / 剩余额度」、授权地址到期时间，以及未使用 / 使用中 / 已用尽 / 已回收 / 已失效状态。
- **撤销**仅停止尚未被领取的部分；已经发出的地址仍有效至各自到期时间。红包记录保留
  24 小时供回看，授权 Key 到期由维护任务删除。
- 上游 Key 与 baseUrl 在「红包文档」里是**服务端封装**（pepper 派生密钥 + AES-256-GCM），
  领取时解封、再用领取者的 slug 重新加密写给 `app_keys`；红包文档里没有 slug 明文。

### Key 查询（/query）

想知道一条地址「还能不能用、还剩多少」，打开 `/query`（主导航「查询」，密钥页右上角也有入口），
把地址整条粘进去即可。页面先解析这段内容，再查它的状态与余额：

- **三种来源**：普通托管地址 `/u/用户名/slug`；红包授权地址 `/u/用户名/红包ID/slug`；
  红包领取链接 `/red/红包ID`。也可以只填 `slug` 或「用户名/slug」（这两种写法只查得到自己的 Key）。
- **解析顺序与中继一致**：先按普通 Key 解析第二段（slug 恰好是 16 位 hex 也合法），
  解析不到且第二段是 16 位 hex 时才按「红包 ID + 授权 slug」处理，所以
  `/u/用户名/<16位hex>/chat` 这类正常地址不会被误判成红包。
- **结论只有三种**：有效 / 已过期 / 额度已用尽（过期优先）；同时给出到期时间、剩余时间、
  token / 金额 / 调用次数各自的「已用 / 上限 / 剩余」、累计请求与花费、整 Key 与单 IP 限流、可用模型。
- **随手看懂红包**：授权地址额外显示这是第几份、这一份的额度、红包总额与已领份数、领取截止；
  领取链接只显示红包本身（它不是 Key）。
- **权限**：普通 Key 必须登录且是属主（`401` / `403`），红包授权地址与领取链接匿名可查 ——
  地址里的 slug 本身就是调用凭据，持有者本来就能用它。输入只走 POST 请求体，
  不写进页面地址、浏览历史或访问日志；返回体里没有别的 Key、上游 `baseUrl`、原始 Key 与 slug 哈希。
- 领取页领到地址后可以直接点「查询这条地址的余额」：地址经 `sessionStorage` 交接给查询页，
  不经过 URL。查询页订阅用量事件，属主视角下自动静默刷新数字。

## 5. 管理 API

鉴权：`Authorization: Bearer <token>`。业务错误形如 `{"error":"code"}`。

| 方法与路径 | 权限 | 说明 |
| --- | --- | --- |
| `GET /api/health` · `GET /api/public/stats` | 公开 | 健康检查 / 平台聚合流量 |
| `GET /api/auth/register-admin` · `GET /api/auth/captcha` · `POST /api/auth/register` · `POST /api/auth/login` | 公开 | 初始化探测（含 `mailEnabled`）/ 验证码 / 注册 / 登录（`username` 可填用户名或邮箱，密码登录需人机验证） |
| `POST /api/auth/login/email` | 公开 | 邮箱 + 验证码登录（`email` + `emailCode`，免密码） |
| `POST /api/auth/email/code` | 公开 / 本人 | 发送邮箱验证码（`register`·`reset`·`login` 需人机验证；`bind` 需登录） |
| `POST /api/auth/password/reset` | 公开 | 凭邮箱验证码重置密码（成功后吊销该账号全部会话） |
| `POST /api/auth/email/bind` · `DELETE /api/auth/email` | `profile:write` | 绑定/换绑邮箱（验证码确认）· 解绑（需当前密码） |
| `GET /api/auth/me` · `POST /api/auth/logout` · `PUT /api/auth/profile` | 本人 | 资料（含 `email`）/ 登出 / 改密改名（需当前密码） |
| `GET/POST /api/auth/tokens` · `PATCH/DELETE /api/auth/tokens/:tid` | `tokens:manage` | API 访问令牌（上限 5；网页登录会话不占名额，可改 scope） |
| `GET /api/points` · `POST /api/user/checkin` · `POST /api/invites` · `GET /api/invites/mine` | 本人 / `profile:write` | 积分 / 签到 / 发码 / 我的码 |
| `POST /api/points/redeem` · `GET /api/points/redemptions` | `profile:write` / 本人 | 用兑换码加积分 / 我的兑换记录 |
| `GET/POST /api/keys` · `GET/PATCH/DELETE /api/keys/:id` | `keys:read` / `keys:write` | Key 列表 / 创建 / 详情 / 改限额 / 删除 |
| `POST /api/keys/lookup` | 公开 / 本人 | 查一条地址的状态与余额（`{input}` 只放请求体；普通 Key 需登录且是属主，红包授权地址匿名可查） |
| `POST /api/keys/:id/refresh\|sync-models\|pricing\|preview\|reveal` | `keys:write` | 续期 / 拉模型 / 设价格 / 验 slug / 取回上游地址 |
| `POST /api/keys/:id/reset-usage` | `keys:write` | 凭 slug 清零该 Key 的累计用量（配额重启） |
| `GET /api/public/keys` | 公开 | 公开 Key 目录（匿名可读；带有效令牌时额外返回 `mine`，含已过期条目） |
| `POST /api/public/keys` | `keys:write` | 凭 `{slug}` 公开自己的 Key（可带 `note` / `showQuota`，重复提交即更新） |
| `PATCH\|DELETE /api/public/keys/:id` | `keys:write` | 改「公开剩余额度」开关与备注 / 取消公开 |
| `GET/POST /api/red-packets` | 本人 / `keys:write` | 我发出的红包（含领取明细）/ 发红包（`{slug,type,unit,count,total\|perAmount,claimHours,grantHours,note}`，20 积分） |
| `GET /api/red-packets/:id` · `POST /api/red-packets/:id/claim` | 公开 | 红包信息 / 领取（需 `captchaId`+`captchaAnswer`+`fp`；成功返回 `{amount,slug,path,expiresAt}`） |
| `DELETE /api/red-packets/:id` | 本人 | 撤销红包（已领走的地址不受影响） |
| `GET /api/red-packets/:id/status` | 本人 | 红包状态：总体进度 + 每一份的已用 / 剩余额度与状态 |
| `GET /api/stats/me\|overview\|keys/:id\|platform?window=24h\|3d\|7d\|all` | `stats:read` | 用量统计 |
| `POST\|GET /api/admin/redeem-codes` · `DELETE /api/admin/redeem-codes/:code` | `admin` | 生成 / 列出 / 撤销积分兑换码 |
| `GET /api/admin/users\|status\|invites` · `POST /api/admin/invites` · `DELETE /api/admin/invites/:code` | `admin` | 管理视图 |
| `POST /api/admin/users/:id/promote\|demote` · `DELETE /api/admin/users/:id` | `root` | 角色与删除 |
| `GET/PUT /api/admin/mail` · `POST /api/admin/mail/test` | `root` | 读 / 改 SMTP 发信配置 · 发测试邮件（口令只进不出） |
| `POST /api/admin/maintenance` | `admin` | 手动维护（`cleanup-expired` / `prune-tokens` / `prune-invites` / `prune-redeem-codes` / `prune-email-codes` / `cleanup-users` / `flush`） |

**令牌 scope**：`keys:read` / `keys:write` / `stats:read` / `playground` / `profile:write` /
`tokens:manage` 可自选；admin/root 还可以显式勾选 `admin`（默认自动带上），普通用户不能申请。
网页登录使用独立的会话记录（30 天有效），**不占用这 5 个访问令牌名额，也不会出现在令牌列表里**；
退出登录会撤销当前网页会话。

**模型范围**：`POST /api/keys` 与 `PATCH /api/keys/:id` 都接受
`modelPolicy: {mode:'blacklist'|'whitelist', models:['…']}`。`PATCH` 只改传了的字段，没传就不变；
传了 `modelPolicy` 就整体替换（模式与名单一起）。模式只能是这两种之一，模型名非空且 ≤200 字符、
最多 2000 个、自动去重，非法即 400 `invalid_model_policy`。

**兑换码**：`POST /api/admin/redeem-codes` 接收 `{amount, maxUses?, ttlHours?, note?}`：

- `amount` 必须是 > 0 的安全整数，**没有业务上限**；`maxUses` 默认 1，`0` = 不限次数；
- `ttlHours` 默认 720，上限 87600，`0` = 永不过期；码本身是 16 位 hex，撤销后立即失效；
- `POST /api/points/redeem` 接收 `{code}`，**同一用户对同一个码只能兑换一次**（不限次的码也一样），
  重复兑换 409 `redeem_already_used`；次数用完 / 过期 / 已撤销 / 不存在分别是 400 / 400 / 400 / 404；
- 列表返回 `amount / uses / maxUses / remaining / expiresAt / revoked / expired / exhausted`。

**邮箱验证码与 SMTP**（`lib/mailer.js`，只有首位管理员能在「站点管理 → 邮箱验证码（SMTP）」里配置）：

- 配置项：`host` / `port` / `secure`（`starttls` 587，`ssl` 465，`none` 25）/ `user` / `password` /
  `from` / `fromName` / `timeoutMs`（3–60 秒）。`enabled` 打开且填了服务器与发件人才算可用（响应里的 `ready`）。
- **只有首位管理员（root）能读写这份配置**（普通管理员也不行）；口令用 AES-256-GCM 封装后落盘，
  密钥由 `data/.secret` 的 pepper 派生，`GET /api/admin/mail` 永远只回 `hasPassword`，不回口令。
- 发件人地址与收件人地址**按填写原样发送**，只校验格式，不做大小写转换；账号邮箱（`users.email`）
  作为身份与唯一索引键才归一化为小写。
- 启用后，注册接口 `POST /api/auth/register` **必须**同时带 `email` 与 `emailCode`，邮箱全局唯一；
  未启用时维持「邀请码即可注册」（否则没人拿得到验证码，注册会整站不可用）。
- 发码：`POST /api/auth/email/code` 接收 `{purpose:'register'|'reset'|'login'|'bind', email}`；
  `register` / `reset` / `login` 额外需要 `captchaId` + `captchaAnswer`（**先人机验证，再发信**），
  `bind` 走登录态。验证码 6 位数字、10 分钟有效、同一邮箱 60 秒内不可重发、每小时最多 5 枚、最多试 5 次，
  库里只存 HMAC 摘要。
- 登录：`POST /api/auth/login` 的 `username` 字段**同时接受用户名与已绑定邮箱**（邮箱不区分大小写）；
  密码登录**必须先过人机验证**：请求体要带 `captchaId` + `captchaAnswer`，外加**必填的 `captchaEnv`
  浏览器环境指纹**（正常部署会核对 UA / webdriver / headless / languages / hardwareConcurrency；
  仅当 `VEIL_CAPTCHA_ENV_OPTIONAL=1` 时跳过 —— 测试目录用这个开关，线上不要开）。
  缺票、指纹可疑或票据不符一律 `400 captcha_invalid`（回 `detail` 会有阶段信息时按接口文档处理）。
  取票：`GET /api/auth/captcha` → 解 `sha256(challenge + ':' + nonce)` 前导 `difficulty` 个 0；
  `test/helpers.js` 的 `loginCaptcha()` 与 `scratch/*.js` 里都有 Node 侧现成的解法（含一份普通浏览器指纹）。
  网页端由 `public/js/pow.js` 自动解 PoW 并补指纹，用户只需要点一次复选框。
  也可以用 `POST /api/auth/login/email`（`{email, emailCode}`）免密码登录——发码那一步已经要过人机验证，
  这一步不再重复要求（否则去邮箱取码超过挑战有效期就会白跑一趟）。两条路径签发的是同一种网页会话。
- 邮件正文是 `multipart/alternative`：HTML 版与站点同风格（深色底 `#0a0a0b`、卡片 `#121214`、
  等宽强调色验证码），纯文本版保证老客户端可读；**正文零外链**（无 CDN、无字体、无图片）。
- 找回密码：`POST /api/auth/password/reset` 接收 `{email, emailCode, newPassword, confirmPassword}`；
  成功后该账号**全部会话与令牌立即失效**。邮箱不存在时发码接口静默返回 `sent:false`（不发信、不暴露账号是否存在）。
- 控制台可自助绑定 / 换绑 / 解绑邮箱：换绑会覆盖旧邮箱（验证码只发新地址），解绑需要当前密码。

| 状态码 | 含义 |
| --- | --- |
| 400 | 参数非法 / JSON 语法错 / 兑换码失效 |
| 401 | 未登录，或托管 slug 无效、过期 |
| 402 | 积分不足（`detail.balance` / `detail.required`） |
| 403 | 权限不足 / 额度耗尽 / 模型被策略拦下 / 上游地址被拒 |
| 404 · 405 | 资源不存在 · 方法不允许 |
| 409 | 用户名冲突、站点已初始化、兑换码已兑换过 |
| 413 · 429 | 请求体 > 1MB · 限流（含 `Retry-After`） |
| 502 | 上游不可达 / 超时 / 密文损坏（`stage` 指出阶段） |

## 6. 安全模型

**保证**

- 上游 key 与 baseUrl 只以 AES-256-GCM 密文落盘；密钥由 `scrypt(slug, salt)` 现场派生，不落盘、不进日志。
- 明文帧带 `marker|…|marker` 自校验，换 slug 撞库必然解密失败。
- 数据库里只有 `sha256(slug + pepper)`；`pepper` 在 `data/.secret`（与 `data/veil.db` 分离）。
- **唯一例外是「公开 Key」目录**：只有你主动公开的条目才保存 slug 明文（不保存就没法给别人复制地址），
  条目里只有 slug 与展示字段，取消公开立即删除；`app_keys` 本身仍然只有哈希。
- 会话与 API 令牌只存 `HMAC-SHA256(pepper, token)` 摘要 + 末 4 位。
- 邮箱验证码只存 `HMAC-SHA256(pepper, purpose|email|code)`；SMTP 口令以 AES-256-GCM 封装落盘，
  密钥由 `data/.secret` 派生，接口与日志都不回显口令。
- **不记录模型输入输出内容**，只提取 usage 数字。
- 日志脱敏 `slug` / 原始 key / `authorization` / `body` / `password`；IP 只存加盐哈希前 16 位。
- 上游地址做 SSRF 校验：回环、私有、CGNAT、link-local、`*.localhost` 一律拒绝；DNS 失败按不安全处理。
- 默认安全响应头：CSP、`nosniff`、`X-Frame-Options`、`Referrer-Policy`。
- 口令用 scrypt 慢哈希（异步，不阻塞事件循环），登录双层 IP 限流（仅 API 侧，中继不限 IP）。

**边界**

- slug 即口令：拿到 slug 的人能消耗你的上游额度，服务端无法区分「分享」与「泄露」。
- 明文 slug 不落盘、不可找回；忘记只能重建 Key。
- 上游是否留存请求内容不在本系统控制范围。
- 单进程部署假设：库启用 WAL，但进程间没有额外协调机制，不要让多个实例同时写同一个数据目录。

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 程序内置默认端口 | 监听端口（`0` = 随机） |
| `VEIL_DATA_DIR` | `./data` | 数据目录（测试用临时目录） |
| `VEIL_SECRET_RECOVER` | 关 | `1` 时允许在 `.secret` 内容非法时**备份原文件并重建**（会让既有摘要全部失效；详见第 2 节） |
| `VEIL_ALLOW_PRIVATE` | 关 | `1` 时允许回环/私有上游（自建 LAN 上游） |
| `VEIL_CORS` | 开 | `0` 关闭中继端点的 CORS 头 |
| `VEIL_SCRYPT_CACHE` | 开 | `0` 关闭派生密钥缓存（每次请求重新 scrypt） |
| `VEIL_MAX_BODY_MB` | 64 | 中继请求体上限（MB），媒体上传/多模态大图可调大 |
| `VEIL_REDPACKET_IDLE_HOURS` | 1 | 红包地址「领取后一直未使用」的回收窗口**默认**小时数（`0` = 关闭，上限 24）；管理页的值优先于它 |
| `VEIL_STATS_FLUSH_INTERVAL_MS` / `VEIL_STATS_FLUSH_EVERY_N` | 30000 / 200 | 统计落库节奏 |
| `VEIL_STATIC_STAT_TTL_MS` | 1000 | 静态文件 `stat` 结果的内存有效期（`0` = 每请求 stat，改文件立即生效；见下「静态资源」） |
| `VEIL_API_GZIP` / `VEIL_API_GZIP_MIN_BYTES` | 开 / 1024 | `/api/*` JSON 响应的 gzip 开关与阈值（字节） |
| `VEIL_RELAY_GZIP` / `VEIL_RELAY_GZIP_MIN_BYTES` | 开 / 1024 | 中继**非流式 JSON** 响应的 gzip 开关与阈值（SSE 与媒体二进制永不压缩） |
| `VEIL_SSE_PENDING_MAX` | 8388608 | 跨协议流式互译的单事件待处理缓冲上限（字符，最小 64KB；超限则发正常结束帧） |

调试页面的样式/脚本时，如果改了 `public/**` 想立刻看到效果，把 `VEIL_STATIC_STAT_TTL_MS=0`
（或等 1 秒）即可；生产保持默认，静态热路径因此少一次 `stat` 系统调用。

运行环境要求 **Node.js ≥ 22.5**（`node:sqlite` 自该版本起可用）；本仓库在 Node 24 上测试通过。

## 7. 角色与生命周期

界面上的角色标签分别是「首位管理员」「管理员」「普通用户」。

| 角色 | 来源 | 能力 |
| --- | --- | --- |
| `root` | 站点第一个账号，用户名由创建者自选（默认 `admin`），唯一 | 不可降级/删除；发放管理员；建永久 Key；免费 |
| `admin` | 由首位管理员授予 | 建永久 Key；免费发码；删普通用户；发兑换码；维护 |
| `user` | 邀请码注册（启用 SMTP 时还需邮箱验证码） | Key 1–168h；签到攒积分；兑换积分；绑定邮箱找回密码 |

- Key 到期自动清理（只回收 Key 本身，**它产生的请求数与 token 用量保留在统计里**）；永久 Key 不受影响。
- 过期访问令牌每 10 分钟清理；**已使用的邀请码在下一轮中周期（≈10 分钟内）就清掉**，过期码 30 天后清理；管理员删除邀请码立即生效；
  已消费/已过期的邮箱验证码 24 小时后清理。
- 降级管理员时，其永久 Key 自动降为 ≤168h；永久 Key 仅 admin/root，`refresh` 续期封顶 `now + 7d`。
- **不活跃清理**：普通账号（`role=user`）在**注册满 365 天、且最近 365 天既没登录、也没调用中转、也没签到**时才注销
  （级联 Key / 令牌 / 统计 / 邀请码）。判定是两个变量一起看：账号年龄（`createdAt`）与最近活动
  （`lastLoginAt` / `lastProxyAt` / `lastCheckInAt` 取最大值）——**注册后还没调用的新账号不会被清**。
  自动维护每 6 小时扫一次，管理后台「清理不活跃账号」走同一门槛；管理员/首位管理员永不参与清理，
  连一个时间戳都没有的历史记录也不擅自删。清理日志会带上被删账号的 id（便于事后追溯/恢复）。

## 8. 测试

```bash
node test/run-all.js          # 全部 30 个套件（每套独立临时数据目录）
node test/flow.test.js        # 单跑某个套件
```

30 个套件：`adapters`、`api`、`auth`、`bignum`、`client-ip`、`crypto`、`crypto-async`、`edge-ip`、`events`、`flow`、
`frp-terminator`、`frontend-api`、`frontend-static`、`integration-a`、`integration-b`、`keys`、`mail`、`maintenance`、
`proxy`、`public-keys`、`ratelimit`、`redeem`、`redpackets`、`secret`、`server`、`smoke`、`sse-e2e`、`stats`、`store`。

覆盖：加密往返与篡改、`.secret` 生命周期（非法即拒绝启动/显式恢复+备份）、SSRF 段判定、四协议互译（JSON 与 SSE，含 Responses）、非 /v1 版本段自动识别与转发、
限流与配额、模型黑/白名单拦截、
累计用量重置、积分与邀请码（含已用码清理）、积分兑换码（面额/次数/有效期/权限）、角色级联、令牌 scope、
统计与重启恢复、SQLite 持久化与旧 JSON 迁移、九位分块大数加法、API 契约与限流、自动维护调度、
SMTP 发信全流程（自带假 SMTP 服务器：配置权限/口令封装/注册强制邮箱验证码/HTML 邮件/换绑解绑/邮箱找回密码/邮箱与验证码登录）、
静态路由与安全头、静态 stat 缓存 TTL、API/中继 JSON 的按需 gzip（解压逐字节相等、`q=0` 与 SSE 不压）、
前端静态校验（语法 / id 一致 / 零外链 / 响应式约束）、前端账号切换与过期缓存、
认证异步凭据竞争、维护任务并发、长 SSE 与晚到 usage、压缩/ETag 协商、批量限流窗口清理。

`scratch/live-check.js` 是对已启动实例的压测脚本（需 `VEIL_ALLOW_PRIVATE=1`）。

## 9. 目录结构

```
server.js                 HTTP 路由、静态服务、守卫、优雅关闭
lib/db.js                 SQLite 表结构与读写、旧 JSON 一次性迁移
lib/store.js              持久化门面（read/write/signature/remove，底层走 lib/db.js）
lib/bignum.js             十进制大数：九位分块竖式加法（无 BigInt），只增计数专用
lib/auth.js               账号 / 令牌（摘要存储）/ 验证码 / 邮箱验证码 / 邀请码 / 积分 / 签到 / 兑换码 / 角色级联
lib/mailer.js             第三方 SMTP 发信（手写协议）+ 配置（口令封装）+ HTML 正文模板
lib/key-manager.js        Key 生命周期、SSRF、索引缓存、限额、模型范围、累计用量重置
lib/key-lookup.js         Key 查询：地址解析（普通 / 红包授权 / 领取链接）、状态与余额视图
lib/red-packets.js        红包：拼手气切分 / 领取（人机验证 + 指纹与 IP 去重）/ 授权地址签发 / 状态用量 / 撤销清理
lib/proxy.js              中继核心：限流、配额、模型范围判定、互译、CORS、超时
lib/adapters/core.js      四协议统一中间表示与 SSE 状态机（openai/anthropic/gemini/responses 为其薄封装）
lib/stats.js              字符串计数（5 分钟桶 + 生命周期累计）+ 周期落库
lib/logger.js             结构化日志（脱敏、10MB 轮转）
lib/ratelimit.js          进程内滑动窗口
lib/crypto-util.js        AES-256-GCM / scrypt / 口令与令牌哈希 / 派生密钥缓存
lib/secret.js             data/.secret 唯一入口（fail-closed、原子写、显式恢复）
lib/accept-encoding.js    Accept-Encoding 解析（静态 / API / 中继共用）
lib/maintenance.js        周期维护（过期 Key / 令牌 / 已用邀请码清理、账号注销）
lib/paths.js              数据目录解析
public/                   页面与前端资源（无外链、无框架）
public/views/docs*.html   公开文档（多页）：docs 总览 + guide / pricing / account / api / security
public/views/docs-admin.html  管理员文档（/admin/docs，仅管理员）
test/                     31 个套件 + helpers + run-all
data/                     veil.db（SQLite）、.secret（pepper）、日志；务必备份
```

### 页面与文档路由

```
/                 首页                 /keys        密钥（登录）
/docs             文档总览             /playground  接口游乐场
/docs/guide       协议与调用           /login       登录
/docs/pricing     模型与计费           /register    注册
/docs/account     账号与积分           /reset       找回密码
/docs/api         API 参考             /dashboard   控制台（登录）
/docs/security    安全与答疑           /admin       管理（管理员）
                                     /admin/docs  管理员文档（管理员）
                                     /query       Key 查询（普通 Key 需登录；红包地址匿名可查）
                                     /redpackets  红包（登录；入口在密钥页，不进主导航）
                                     /red/<红包ID> 领取红包（匿名可开）
                                     /redpackets/<红包ID> 红包状态（登录，仅属主）
```

`/api` 与 `/api.html` 会 301 到 `/docs/api`（只匹配这两个精确路径，`/api/*` 的真实接口不受影响）。
文档在 SPA 内是多页：共用 `public/js/views/docs.js`，各页一份 `public/views/docs*.html` 片段，
分页导航与小节目录都由这个模块生成。文档分两组：`PAGES` 面向普通用户（/docs 及其子页），
`ADMIN_PAGES` 面向管理员（/admin/docs），两组各自一套导航，互不混排；部署、发信、初始管理员与
管理员接口只写进管理员文档。

## 10. 常见问题

- **忘记 slug？** 无法找回，只能删除重建（再耗 10 积分）。
- **双击 start.bat 弹「无法验证发布者 / 打开文件 - 安全警告」？** 这是 Windows 给「从网络下载或复制」
  的文件打的 Mark-of-the-Web 标记，不是程序签名问题。右键脚本 → 属性 → 勾选「解除锁定」，
  或在 PowerShell 里执行 `Get-ChildItem -Recurse | Unblock-File`；也可以直接双击 `VeilRelay.lnk`
  （不经过 `.bat`，不会再触发该提示）。
- **baseUrl 带了 /v1 或 /v4？** 可以。节点尾部或完整端点里的版本段（`/v1`、`/v2`、`/v4`、`/v1beta`）
  都支持：客户端写 `/v1` 会自动跟随节点版本，写 `/v2` / `/v4` 则以客户端为准；地址填到
  `/v1/messages` 这样的完整端点也不会重复拼接。推荐只填到域名。
- **Codex 这类用 Responses API 的客户端能接吗？** 能。把 Base URL 指到托管地址即可，
  `POST /v1/responses` 会与上游的 Chat / Anthropic / Gemini / Responses 自动互译（含流式事件）。
- **上游在内网？** 用 `VEIL_ALLOW_PRIVATE=1` 启动。
- **能改上游地址吗？** 不能原地改；`reveal` 取回地址后重建，或直接用新 key 新建。
- **为什么限制 7 天？** 到期即焚，减少长期留存的密文；续期是显式动作，永久 Key 仅管理员可建。
- **总量额度用完了？** 确认是配额而不是限流后，用「重置累计用量」（`reset-usage`）清零重来。
- **兑换码从哪来？** 管理员在管理页生成，普通用户在控制台输入；一个码每位用户只能兑换一次。
- **红包抢到的地址丢了？** 找不回来：地址里的 slug 是明文凭据，服务端只存它的哈希，
  红包文档里也没有明文（只保留领取金额与摘要）。所以领到后请立刻复制保存，浏览器本地也会留一份。
- **为什么提示「这个红包你已经领过了」？** 同一个红包按设备指纹与真实客户端 IP 双重判定，
  一台设备 / 一个出口 IP 只能领一份。IP 是 Cloudflare 或 frp 隧道解析出的真实客户端地址，
  只保存成不可逆摘要；入口拿不到真实 IP 时（聚合身份）只按设备指纹判定。
- **想备份？** 停服后整目录复制 `data/`（含 `.secret`，缺它则 slug 哈希全失效）。
- **启动报找不到 `node:sqlite`？** Node 版本太旧，升到 22.5 以上（推荐 24）。
