# VeilRelay · PROJECT_STATE

> 内部维护文档（面向后续会话/维护者）。用户向说明见 `README.md`。
> 本文件记录架构契约、不变量、数据结构、测试清单与已知边界。

最后整体重写：2026-11-11（SQLite 持久化 + 字符串大数 + 模型范围 + 积分兑换码）。
当前版本：**2.6.0**（2026-11-22：**数据安全 + 传输成本 + 迭代速度** ——
⓪ 2.6.0 增量（接口契约不变，响应字节在「客户端接受 gzip」时变短，解压后完全一致）：

① **`.secret` 生命周期收敛到唯一入口 `lib/secret.js`，并对「内容非法」fail-closed**。
此前 `crypto-util` 与 `logger` 各读一遍 `.secret`、各自「缺失就生成、非法就覆盖」：文件一旦被截断/写坏，
两份实现都会静默换掉 pepper，而 pepper 是 slug 哈希、令牌摘要、IP/设备指纹、验证码 HMAC、SMTP 口令封装、
红包 sealed 凭据的总钥匙 —— 换掉等于全站摘要一次性作废（Key 还在，但托管地址全 401、所有人登录失效），
不可逆。现在：缺失 → 生成（tmp + rename 原子写、`0600`）；合法（64 hex，大小写均接受且**按原文使用**，
不改写大小写，否则历史摘要会变）→ 直接用；**非法 → 抛 `secret_corrupt`，原文件一字不动**，
`startServer()` 据此拒绝启动（错误码 `secret_unavailable`，消息给出恢复步骤）；只有显式
`VEIL_SECRET_RECOVER=1` 才允许恢复 —— 先把原文件原样备份成 `data/.secret.bak-<时间戳>`，
再生成新 pepper，日志写 `secret_recovered`（只带备份文件名，绝不带内容）。
这直接消掉了第 7 节里「待处理的密钥文件恢复风险」。
测试：新增 `test/secret.test.js` 21 条（生成/原子写/大写原样/非法拒绝且不覆盖/异常不含内容/
crypto-util 与 logger 同源 fail-closed/显式恢复+备份内容断言/启动拒绝+消息可操作）。

② **静态资源 stat 缓存（`VEIL_STATIC_STAT_TTL_MS`，默认 1000ms）**：内存缓存条目自带 stat 有效期，
命中期间不再每请求 `stat`。同机 A/B（`veil-bench-server --only static`，n=1200 c=16，同一次会话内
先 TTL=0 再 TTL=1000）：`/` 2912 → 3389 req/s（cpu 0.554 → 0.345 ms/req）、
`/css/veil.css` 3313 → 3975（0.390 → 0.287）、`/js/app.js` 3556 → 3903（0.449 → 0.293）。
同时把「identity/gzip × 200/304」四种响应头组合在 `loadStatic` 里一次建好，热路径直接引用，
不再每请求 `Object.assign` + 改 headers。`server.test.js` 新增 3 条（TTL 内复用旧实体 / 过期后读到新内容与新 ETag）。

③ **API JSON gzip**（`VEIL_API_GZIP` / `VEIL_API_GZIP_MIN_BYTES`，默认开 / 1024B）：
`sendJson` 一次编码后按需 `gzipSync(level 5)`，带 `Vary: Accept-Encoding`，小响应不压。
实测（`scratch/bench-api-gzip.js`，26 用户 / 42 Key）：`/api/admin/users` 7380 → 643B（11.5×）、
`/api/stats/overview` 637 → 143B（4.5×）、`/api/admin/status` 1014 → 519B（2.0×）、
`/api/auth/me` 502 → 296B（1.7×）；11B 的 `{keys:[]}` 不压（会变大）。
Accept-Encoding 解析抽到 `lib/accept-encoding.js`（静态/API/中继三处共用一份语义 + 64 条缓存），
杜绝「静态能压、API 压了但客户端不认」这类分叉。

④ **中继非流式 JSON gzip**（`VEIL_RELAY_GZIP` / `VEIL_RELAY_GZIP_MIN_BYTES`，默认开 / 1024B）：
只作用于已整体缓冲的 JSON（普通 completion、模型清单），**SSE 与媒体二进制永不压缩**，
上游仍强制 `identity` 以保证 usage 可解析；上游自己带了 `content-encoding` 就不动。
压缩成本实测 4KB→0.05ms、32KB→0.23ms（level 4），同体积 JSON 压缩比 5.6–6.8×。
`proxy.test.js` 新增 4 条（接受 gzip 时压缩且内容不变 / `q=0` 不压 / SSE 不压）。

⑤ **TPM 估算改为惰性**：`keyLimit.tpm = 0`（显式「不限」，很多自用 Key 就是这样）时
`hitTpm` 本来就立即放行，但代码仍会遍历整个请求体 JSON 做估算 —— 100KB 上下文实测 39µs/次纯浪费。
现在只有 `keyTpm > 0` 才算，语义完全一致。

⑥ **更少的小开销**：`stats.recordUsage` 记住 `require('./events')` 的引用（原来每请求两次模块解析）、
每请求只取一次 `Date.now()`；`keyManager.getQuotaState` 同样记住 `require('./stats')`；
`sendJson`（server / proxy）改成「一次 `Buffer.from` → Content-Length 用 buffer 长度」，
不再 `byteLength` + `end(string)` 编码两遍。

⑦ **跨协议流式互译的待处理缓冲加上限**（`VEIL_SSE_PENDING_MAX`，默认 8MB、最小 64KB）：
上游迟迟不发换行时，translator 必须留着尾部才能生成输出，旧实现会随流无限增长（一条连接拖垮进程）。
超限时**发一个正常结束帧**（客户端看到的是「正常结束」而不是半截 JSON），后续字节读出即丢。
`adapters.test.js` 新增 4 条（超限收尾 / 溢出后不再产出 / usage 仍可读 / 正常长流不误伤）。

⑧ **测试套件提速 87s → ~35s**：`crypto.test.js` 验证的是协议本身（marker 帧、GCM 认证、payload 形状、
错 slug/篡改密文一律 null），与 scrypt 代价参数无关；该文件在本进程把 `crypto.scryptSync` 的 N 临时降到
1024（生产代码路径不变、断言一条不减），单文件 30s → 1.2s。

⑨ **一个被实测否决的改动（留档，别再改回去）**：同协议 SSE 的 usage 旁路曾尝试改成
「Buffer 按字节切行 + 只解码命中行」，直觉上更省分配，实测反而慢 3–5 倍
（240–340KB / 2000 事件：0.26–0.73ms → 1.08–1.17ms）——`Buffer.subarray` 每行一个视图对象、
`Buffer.indexOf(字符串)` 每次都要把参数编码成字节，而 V8 的 sliced string + `String#indexOf` 极快。
现有「StringDecoder 一次解码 + 游标切行」保留，`scratch/bench-sse-usage.js` 是这次的对照基准。

测试：**30 个套件 / 2064 条全过**（新增 `secret.test.js` 21 条；`adapters` +4、`proxy` +7、`server` +7）。
服务端 `VERSION` → 2.6.0；`public/**` 未改动，静态资源串仍是 `?v=2.5.10`。

**未发布增量（2026-11-22）：新增 `/query` Key 查询页 + `POST /api/keys/lookup`。**
把托管地址 / 红包授权地址 / 红包领取链接粘进去，解析后给出「有效 / 已过期 / 额度已用尽」与
token·金额·调用次数各自的剩余，以及红包份额信息。解析顺序与 `lib/proxy.resolveRecord` 完全一致
（先按普通 Key 解析第二段，16 位 hex 且解析不到时才按「红包 ID + 授权 slug」）；
普通 Key 必须登录且是属主（401/403），红包授权地址与领取链接匿名可查（slug 本身即凭据）；
输入只走 POST 请求体，不进 URL / 历史 / 访问日志。前端：`public/views/key-query.html` +
`js/views/key-query.js` + `css/views/key-query.css`，导航新增「查询」一项；因为第 7 个导航项在
900–980px 会挤到品牌，导航收进抽屉的断点由 900px 调到 **980px**（`veil.css` 四处 media query +
`FRONTEND_PROMPT.md` 同步）。`public/**` 有改动，静态资源串 → `?v=2.5.11`，`VIEW_VERSION` →
`2026-11-30-key-query`。测试：新增 `test/key-lookup.test.js` 65 条，`frontend-static.test.js` 加 11 条
（套件数 31、断言数 2161）。

Ⓐ 2.5.9（2026-11-21：**服务端性能** ——
⓪ 2.5.9 增量：**写路径全部改为「只写变化的部分」**，功能与接口零变化。
`lib/db.js` 新增 `applyStats(delta)` / `updateLastProxyAt(rows)` / `upsertKeys(list)` / `deleteKeys(ids)`，
`lib/store.js` 作为门面暴露同名函数。具体三处：
① `stats.flush()` 不再 DELETE + 重写整份统计（线上 4389 个桶时一次 ≈43ms 的同步事务，
而它每 30s / 每 200 次调用就触发一次），改为「脏标记 → UPSERT 变过的桶 / 生命周期 / recent /
计数器」，修剪用一条 `DELETE ... WHERE bucket_start < 截止`；失败只把键重新标脏，值下次重读。
实测 p50 43ms → 1.0ms（全量重写保留为 `flushAllState()` 供排障）。
② `auth.flushLastProxyAt()` 只 `UPDATE users.last_proxy_at`（旧实现为几个时间戳重写整张 users 表）。
③ `keyManager.commitKeys()` 行级 upsert + 删除消失的行，并用新 list 就地重建索引
（旧实现整表 DELETE/重插，下一次读取还要把整表读回并 JSON.parse）。
读路径：窗口聚合加「历史 5 分钟桶不可变」缓存（`totalsOf`/`closedView`，按当前桶下标失效，
补写历史桶时精确失效），dashboard/管理页合计 O(1)（`getOverview` 2.5ms → 0.26ms）；
新增 `getUserTotals/getKeyTotals/getPlatformTotals`，`/api/admin/users` 与 `/api/admin/status` 改用它们；
`db.dirSize` 加 5 秒缓存并改为并发 stat（1.7ms → 0.001ms，管理页会周期刷新它）。
中继热路径：上游凭据明文按密文指纹缓存（省掉每请求 2 次 AES-GCM，换凭据即失效）；
`cryptoUtil.slugHash/hashToken` 各加 4096 条有界缓存；静态资源把 ETag / Last-Modified / 头部模板
在缓存条目里预先算好。日志轮转改为估算 + 每 64 行 / 每秒校准一次 fstat（旧实现每行一次系统调用）。
另：`start.bat` 前台窗口现在**实时打印日志**（`VEIL_LOG_CONSOLE=1` + `chcp 65001`，窗口里中文不乱码），
静默启动不打印、不重复；`logger.consoleMirror` 暴露开关值。
测试：新增 `logger.test.js` 11 条；`stats.test.js` 56 条（新增聚合缓存实时性 7 条）、
`proxy.test.js` 125 条（新增「换凭据后明文缓存失效」）、`store.test.js` 34 条（轮转改为 64 行内校准）。
全套 29 个文件 **2025 条全过**。压测脚本：`scratch/bench-writes.js`（写路径 p50）、
`scratch/bench-server.js`（中继 / 静态 / API，带 cpu ms/req）、`scratch/prof-top.js`（CPU profile 汇总）。
2.5.8 增量：**回收规则改为「领了不用才回收」**。`pruneIdleGrants` 不再按「最后一次调用 + 窗口」
删除，而是只删**从未被调用过**的授权地址：`grantUsed(claim)` 先看 `claim.lastUsedAt`，为 0 时再查
`stats.getKeyLifetimeRaw(grantKeyId).requests`（内存计数，O(1)），所以服务刚重启、`useMap` 还没落盘
也不会误删。用过一次的地址只按自身到期时间失效（`grantHours` ≤ 24h），回收窗口不再把有效期截短。
`revokedReason` 由 `idle` 改为 `unused`，`destroyKeys` 理由改为 `red_packet_unused`，日志键改为
`red_packet_unused_revoked`。文案同步：发红包表单「未使用自动回收」、列表与状态页「未使用回收」、
管理页「未使用地址回收」、领取页声明「领取后 N 小时内一直没有使用也将失效」。
领取页声明已去掉「声明：领取到的地址仅显示一次；」这段（地址在领取结果里可直接复制，本机也留有
记录，说「仅显示一次」不准确；结果区的「地址仅显示一次，请自行保存」也一并删掉）。
测试：`redpackets.test.js` 123 条（新增「用过的地址不被回收」「抹掉 lastUsedAt 也能靠请求计数兜底」、
「用过的地址没有失效」；不再有「窗口外无调用回收」）、`frontend-static.test.js` 577 条（文案与声明）。
顺手修掉 `keys.test.js`「满 2 小时重置一次」的时钟脆性：断言前先把 daily 策略的 `lastResetAt`
挪到未来，避免 10:00–12:00 之间跑测试时 daily 也到期、把计数从 1 变成 2（与本轮改动无关）。
前端 `VIEW_VERSION` → `2026-11-30-rp-claim-notice`、静态资产 `?v=2.5.10`（纯前端，不需要重启）。
2.5.7 增量：**红包授权地址的用量归集到原 Key**。`app_keys` 新增 `red_source_key_id`
（`ensureSchemaUpgrades()` 幂等补列），`keyManager.createKey` 收 `redSourceKeyId`，红包领取出
`env.keyId`；`lib/stats.js` 的 `recordUsage` 新增 `rollupKeyId`：同一份 token / 请求数只再累加一条
`k:<原 Key>` 的明细桶与 lifetime，不重复计平台/用户 scope 与请求计数器（指向自己时只加一次）。
金额口径：授权 Key 一般没有自己的 `model_pricing`，归集金额按原 Key 的定价现算，仍算不出才标
`costKnown=false`。效果：`/keys`、公开 Key 页面、额度判定里原 Key 的「总消耗 / 已用额度」等于
「自己用 + 红包发出去」，红包不再绕开原 Key 的总额度。`GET /v1/models` 无 usage，不参与归集。
测试：`stats.test.js` 49 条（归集两项 scope、不重复计用户、计数器只加一次、自指只加一次、
两边都无定价时金额未知）、`redpackets.test.js` 122 条（中继后原 Key lifetime / 接口口径、
授权 Key 落盘带原 Key id）。同轮前端（纯静态，不重启）：红包列表卡片在确实发生过回收时多一格
「已回收 N 份」（读 `claims[].revokedAt`，0 时不占位），`VIEW_VERSION` → `2026-11-30-rp-revoked-count`，
静态资产 `?v=2.5.8`，服务端版本仍是 2.5.7。
2.5.6 增量：**空闲窗口支持按红包单独配置**。envelope 新增 `idleHours`（`null` = 跟站点设置、
`0` = 这个红包不回收、`1–24` = 自定义），`create()` 收 `idleHours`（越界 400 `invalid_idle_hours`），
`pruneIdleGrants()` 逐红包用 `resolveIdle(env, siteIdle)` 取窗口（站点关闭时，单独开了窗口的红包仍然生效）。
视图多一个 `idleHoursOwn`：`idleHours` 是生效值（领取页删除声明用），`idleHoursOwn` 是红包自己的设置
（null 表示跟站点），发红包卡片与状态页都显示「跟站点（N 小时）/ 不回收 / N 小时」。
发红包表单新增 `#rp-idle`（留空 = 跟站点，0 = 关闭）。测试：`redpackets.test.js` 117 条
（新增单独配置 / 单独关闭 / 越界 / 站点关闭时只回收配了窗口的那个）、`frontend-static.test.js` 574 条。
2.5.5 增量：**空闲窗口改为站内设置（管理页可改，保存即生效）**。优先级：管理页保存值
（docs 自由文档 `site_settings` 的 `redPacketIdleHours`）> `VEIL_REDPACKET_IDLE_HOURS` > 默认 1。
`lib/red-packets.js` 新增 `storedIdleHours()/idleHours()（异步，按 store 签名缓存）/saveIdleHours()/
idleSettings()`；`viewOwn/viewPublic` 改为接收 idle 参数（调用方 await 一次）。新增管理接口
`GET|PUT /api/admin/settings`（`{redPacket:{idleHours,stored,env,maxHours}}`，PUT 收
`redPacketIdleHours`：0–24 或 null=恢复默认）。管理页新增「红包 · 地址空闲回收」卡片
（`#admin-rp-idle` 表单，`admin.js` 的 `loadSettings/saveIdle`），保存后下一次判定即用新值，
**不需要重启服务**。测试：`redpackets.test.js` 108 条（新增设置读写 / 权限 / 立即生效 / 关闭 / 越界）、
`frontend-static.test.js` 573 条（管理页配置项）。
2.5.4 增量：**站内限流改为按设备指纹分桶**。`public/js/api.js` 新增 `deviceFingerprint()`
（UA / 语言 / 屏幕 / 时区 / 并发数 + canvas 绘制 → 16 hex，结果存 `localStorage['veil.fp']` 保持稳定），
并给每个请求带 `X-Veil-FP`；EventSource 不能带头，`public/js/events.js` 用 `?fp=` 传。
`server.js` 新增 `fingerprintOf()/deviceHash()/deviceKeyOf()`：桶键 = `fp:<HMAC(pepper, 指纹) 前 32 位>`，
`limited()` 全部改用它；`/api/public/events` 的「单 IP 3 条」改成「单设备 3 条」（`events.subscribePublic`
参数改名 `bucket`，旧 `{ip}` 兼容）；`lib/proxy.js` 的「猜 slug」限流同样优先按指纹分桶，且带指纹时
不再因入口聚合身份关闭该防护。**没有指纹的客户端（脚本 / curl / 关闭 JS）退回 IP 桶**，否则等于给
这类客户端取消限流；指纹是自报的，脚本可伪造，账号安全仍靠密码 + 人机验证，详见 README「限流与配额」。
指纹计算整段 try/catch：缺 `Date` / canvas / 隐私模式下只用静态字段，仍然出 16 位 hex；真算不出来才不发头。
测试：`api.test.js` 125 条（新增设备分桶 / 另一设备不受影响 / `?fp=` 与请求头同桶）、
`frontend-api.test.js` 9 条（指纹降级与请求头注入）。
2.5.3 增量：**空闲回收 + 领取页删除声明**。领取到的授权地址若在
`VEIL_REDPACKET_IDLE_HOURS`（默认 1，`0` = 关闭，上限 24）小时内没有任何调用，自动删除：
`keyManager.destroyKeys` 批量移除 Key（一次写库，地址立即 401），claims 打 `revokedAt` 标记
（份额仍算已领，不回炉）。「调用」与调用次数额度同口径 —— **只有真正产生 usage 的请求才算**，
`GET /v1/models` 不计入调用次数、也不刷新空闲计时。中继命中后只写内存 Map（`noteGrantUse`），
维护快周期（60s）先把 `lastUsedAt` flush 进红包文档、再跑 `pruneIdleGrants`；文档里没有
`lastUsedAt` 的份额按领取时间起算，所以从没调用过的地址同样会被回收。已自然到期的地址不在这里处理
（交给 `cleanupExpired`），避免状态说法打架。领取页新增删除声明（`#rpc-notice`，`.rp-claim__notice`）：
「地址仅显示一次；到期后自动删除，连续 N 小时未调用也将失效」（关闭时只提前半句，`idleHours` 由
公开视图下发）；状态页多一个 `revoked` →「已回收」。`runOnce` 新增 `prune-idle-red-packets`。
测试：`redpackets.test.js` 108 条（新增回收开关 / 模型清单不算调用 / 窗口内外 / 状态页已回收 / 站内设置）。
2.5.2 增量：**接入说明**（纯前端，未重启服务）：`U.relayUsage()`（`public/js/ui.js`）输出同一段三行说明
——地址作 baseurl（OpenAI / Anthropic 末尾 `/v1`，Gemini `/v1beta`）、API Key 留空或任意填写、
可用 OpenAI / OpenAI Responses / Anthropic / Gemini 协议（按端点自动互译）；样式 `.usage` 进
`css/veil.css`。三处接入：密钥页「查看地址」弹窗 + 页头一句、公开页每张卡片、红包领取页结果块
（`#rpc-usage`）。静态资产 `?v=2.5.3`、`VIEW_VERSION=2026-11-29-usage`，`server.js` 运行版本仍 2.5.2。
**每个红包一个状态页** `/redpackets/<红包ID>`（仅属主），接口
`GET /api/red-packets/:id/status`（`lib/red-packets.viewStatus`）返回 `{packet, summary, grants}`：
每一份按红包自己的额度维度给出 `used / remaining / progress / state`，`state ∈ idle / active /
exhausted / expired / gone`（`usage` 另附实际 token / 次数 / 金额）；`used` 封顶在这一份的额度上
（实际烧掉更多时也只显示份额），授权记录被清理后标记 `gone`。页面 `views/redpacket-status.html`
+ `js/views/redpacket-status.js`，列表卡片新增「查看状态」入口；`SPA_DYNAMIC_ROUTES` 补
`/redpackets/<16hex>`。2.5.1 增量：额度单位增加 `requests`（调用次数，映射到 `totalLimit.maxRequests`）；
用户页面文案精简、统一书面表达，不再出现「管理员免费 / 管理员也一样」这类面向管理员的提示
（管理员免积分的规则仍在服务端生效）；发红包限流 10→20/min。
① 新模块 `lib/red-packets.js`：属主凭自己 Key 的 slug 发红包，把这条 Key 的额度切成若干份；
`拼手气`（二倍均值法随机切分，与微信同一思路，创建时一次切好、合计严格等于总额）或 `普通`
（单份 × 份数）。额度单位 `tokens`（默认，任何模型都能计）、`requests`（调用次数，与模型和
token 无关）或 `cost`（依赖 Key 的模型定价）。
`claimHours`（领取截止）与 `grantHours`（授权地址时效）都封顶 24 小时；
普通用户 20 积分 / 个，admin/root 免费，**创建失败不扣分**（先建后扣，扣分失败即撤销刚建的红包）。
② 存储：docs 自由文档 `red_packets`（`{version:1, items:[envelope]}`），envelope 里存
`id(16hex) / userId / username / keyId / type / unit / total / count / shares / claims / sealed /
protocolFormat / modelPolicy / keyLimit`。`sealed` 是 `cryptoUtil.sealServer('redpacket:<id>', {b,k})`
——密钥由 `HMAC(pepper, 'seal|scope')` 派生，只有服务端能解；红包文档里没有 slug 明文、
没有 baseUrl 明文、没有上游 Key 明文。领取时解封，再用**领取者的 slug** 重新加密写入 `app_keys`。
③ 抢到的东西：`claim()` 调用 `keyManager.createKey` 生成一条临时 Key（`redPacketId` 标记、
`expiresAt` 精确到毫秒且 ≤ 红包截止、`totalLimit` = 这一份的 token / 调用次数 / 金额、`keyLimit` 与
`modelPolicy` 继承原 Key、`autoExtend=false`），对外地址是
`/u/<发放者>/<红包ID>/<slug>/v1/…`。`lib/proxy.js` 新增 `resolveRecord()`：先按普通地址解析，
未命中且第二段是 16 位 hex 时才按「红包 ID + 第三段 slug」再解析一次并剥掉红包 ID；授权 Key
**只能**从长路径进入（短地址 401），也不会出现在密钥列表 / 计数里（`listKeysByUser`、
`countKeysByUser`、`countKeys` 都按 `redPacketId` 过滤）。
④ 领取防护：必须过人机验证（复用 `auth.verifyCaptcha`）；同一红包按**设备指纹**（前端 canvas +
UA + 屏幕 + 时区哈希，服务端再 HMAC）与**真实客户端 IP**（`lib/client-ip.js`：Cloudflare / frp
隧道后的真地址）双重去重；拿不到真实 IP（聚合身份）时只按指纹判定，避免整条隧道被一人锁死。
IP 与指纹都只存摘要（各取前 12 位给属主核对），不存明文。浏览器另外写 `localStorage`
（`veil.redpacket.<id>`）挡住「刷新再抢一次」。
⑤ 接口：`GET/POST /api/red-packets`、`GET /api/red-packets/:id`（公开，领取页用）、
`POST /api/red-packets/:id/claim`（公开 + 人机验证 + 新限流器 `red-packet-claim` 20/min）、
`DELETE /api/red-packets/:id`（撤销未领部分；已发出的地址仍有效到自己的到期时间）、
`GET /api/red-packets/:id/status`（仅属主：`{packet, summary, grants}`，每一份的已用 / 剩余与状态）。
创建走 `red-packet-create` 限流（10/min）。
⑥ 前端：`/redpackets`（管理页：发红包、进度、领取明细、复制领取链接、撤销）与
`/red/<红包ID>`（匿名领取页，复用 `pow.js` 的 `mountCaptcha`）；两条路由都**不进主导航**，
入口是密钥页右上角的「红包」按钮；`app.js` 的 `matchRoute` 新增 `:id` 参数支持并把
`ctx.params` 交给视图。`VIEW_VERSION` → `2026-11-28-redpackets`，静态资产 `?v=2.5.0`。
⑦ 维护：`maintenance` 中周期多了 `prune-red-packets`（清掉「结束超过一天」的红包记录）；
授权 Key 由既有的 `cleanupExpired` 按自己的到期时间删除。`db.js` 的 `app_keys` 补列
`red_packet_id`（幂等 `ALTER TABLE`）。
测试：`redpackets.test.js` 117 条（切分之和 / 24h 上限 / 积分 / 三种额度单位 / 领取与去重 /
授权地址中继与额度 / 短地址拒绝 / 撤销与过期 / 过期后不再签发（不产生新 Key） / 状态页用量与权限 /
空闲回收（站点设置 + 每个红包单独配置） / 清理 / 落盘无明文），`frontend-static.test.js` 574 条
（红包路由、导航排除、领取页接线与删除声明、状态页、管理页与发红包表单的回收配置），
`api.test.js` 125 条（`/redpackets`、`/redpackets/<id>`、`/red/<id>` 回外壳与设备分桶），
`frontend-api.test.js` 9 条（设备指纹）。全套 28 套件 / 1986 条；后续 2.5.7 归集与 2.5.8 未使用回收
把 `redpackets.test.js` 推到 123 条、`frontend-static.test.js` 到 576 条。
2.4.5 （2026-11-27：**所有展示数据的地方改为 SSE 实时刷新** ——
① 数据展示全部由事件驱动：首页平台统计与公开 Key 目录走新增的匿名公开流 `GET /api/public/events`
（无鉴权、只推 `public` 事件、单 IP 3 条 / 全局 120 条、`stats` 额外 4s 节流、20s 心跳）；
控制台、密钥页、管理后台、用户列表继续走 `/api/events`，事件类型补上 `account`。
② 发布点补齐：`lib/stats.js` 记账后 `publishUsageAndAdmin` + `publishPublic('stats')`；
`key-manager.notifyKeys` 附带 `publishAdmin('keys')`；`public-keys.saveEntries` 写盘后
`publishPublic('keys')` + `publishAdmin('keys')`；server 侧管理员操作（发邀请码、兑换码增删、
改身份、删账号、维护任务）按 `invites` / `codes` / `users` 推 `admin` 事件，积分、签到、邀请码、
访问令牌变化推 `account`。
③ 前端：`VeilEvents.openPublic()` 订阅匿名流（SSE 起不来时退化为「页面可见时 15s 轮询」），
各视图按事件重拉（home / public / dashboard / keys / admin / admin-users）；弹窗打开、标签页隐藏、
以及纯 `stats` 事件不重排列表，避免打断输入与无谓重建。
测试：`events.test.js` 24 条（新增公开流上限与节流、account 隔离）、`frontend-static.test.js` 472 条
（新增实时刷新接线断言）。
④ 顺手修掉实时刷新带来的数字滚动副作用：`U.countUp` 以前每次都从 0 起滚、且同一节点可能有多条 rAF 抢着写，
现在按节点记「上一次的目标值」接着滚、目标没变就直接写最终值、并且先取消该节点上没跑完的上一轮动画。
静态资产版本串升到 `2.4.6`（`server.js` 运行版本仍是 2.4.5，纯前端改动）。
⑤ 首页统计条四格全部改成千分位精确值（`U.fmt.int`，不再用 `1.7B` / `1.2M` 这种缩写），
位数超过 10 位时自动加 `.is-long` 缩字号，避免撑破 `.stats` 单元格。
⑥ 密钥页与公开页的 SSE 自动刷新改为**软刷新**：只替换卡片里的数据块（密钥页＝头部徽章 + 四个统计 +
额度条；公开页＝到期徽章 + 额度条），卡片节点、展开状态与滚动位置都保留；只有条目增删/翻页/搜索命中
变化这类结构变化才退回 `render()`。手动刷新（`#keys-reload`、`#pub-reload`）仍是整页重建。
`cardHTML` 因此拆成 `cardHeadHTML / noteHTML / statsHTML / actionsHTML` 四段，两套路径共用同一批模板。
⑦ 同一规则铺到其余页面（`U.softRows / U.softText / U.softHTML` 三个助手）：控制台的 Key 卡片、
令牌表、邀请码表，管理后台的邀请码/兑换码表，用户列表，SSE 自动刷新时都只改带 `data-soft` 的格子与
徽章；行数/顺序/操作按钮集合变化（新增、删除、翻页、改身份）才整块重建。控制台的 KPI 与平台曲线
本来就是就地写值（`countUp` / SVG 重绘），不涉及卡片重建。）。
2.4.4 （2026-11-27：**文档按受众拆分 + 新增 /admin/docs** ——
① 用户文档（`/docs` 六页）只保留普通用户能看到、能操作的内容：注册与登录、Key 创建与调用、限流与总额度、
模型范围与价格、公开目录、令牌权限；功能由管理员控制时统一写成「由管理员统一管理」，不出现「请联系管理员配置 SMTP」式暗示。
② 新增管理员文档 `/admin/docs`（`views/docs-admin.html`，路由 `auth + admin`，`server.js` 的 `SPA_ROUTES` 同步），
承载站点初始化与首位管理员、邮箱验证码（SMTP）配置、积分兑换码生成、身份与账号管理、管理员接口一览，
以及 `PORT` / `VEIL_MAX_BODY_MB` / `VEIL_AUTO_VERSION` / 边缘入口 / 备份等运行参数。
③ `docs.js` 拆成 `PAGES`（用户）与 `ADMIN_PAGES`（管理员）两组，`groupOf()` 决定分页导航、主题卡片与上一篇/下一篇，
两组互不混排；`pageOf()` 与旧锚点兜底改用 `ALL_PAGES`，管理员页标题不再重复「文档」后缀。
④ 口语文案改为书面表达：`/admin`、首页、登录页、注册初始化、找回密码与注册的错误文案；`VIEW_VERSION` 升到
`2026-11-27-admin-docs`。
测试：`frontend-static.test.js` 463 条（新增受众分离、管理员文档分组与路由守卫断言）、`api.test.js` 116 条
（新增 `/admin/docs` 回外壳 200）。）。
2.4.3 （2026-11-25：**裸端点自动补版本段 + /models 按 Key 协议路由** ——
① 客户端不写版本段（OpenAI SDK 的 base_url 已带 /v1、代码里再写 `/chat/completions`，或 base_url 只填域名）时，
以前直接拼成 `https://host/chat/completions` → 404，且 `isChatPath` 要求 `^/v\d+/…` 连协议互译都不触发。
现在 `core.insertVersion(path, version, {protocol})` 在发上游前把根级 AI 端点（`chat/completions`、`complete`、
`completions`、`responses`、`messages(/count_tokens)`、`models(/*)`、`embeddings`、`moderations`、`images/*`、
`audio/*`、`videos*`、`files/*`、`batches/*`）补上版本命名空间：默认 `DEFAULT_VERSION[protocol]`，节点是
`/v4` 这类命名空间就跟随节点（`/chat/completions` → `/v4/chat/completions`）；客户端显式写了 `/v2`、`/v4`
则原样保留（`insertVersion` 只补不改）。`CHAT_PATH_RE` / `GEMINI_CHAT_PATH_RE` 的版本段改成可选，
所以裸 `/responses`、裸 `/messages`、裸 `/models/<m>:generateContent` 同样能互译。
`/api/chat`（Ollama）、`/openai/deployments/<x>/…`（Azure）这类非标准根级路径不补；上游 baseUrl 自身带完整端点
前缀（`…/openai/deployments/<x>`、Cloudflare AI Gateway）时也不补（`baseCarriesEndpoint`），
`VEIL_AUTO_VERSION=0` 可整体关掉自动补版本。
② **`/models` 按 Key 创建时的协议决定拉取路径** —— `modelPath`（`MODEL_ONLY_PATH_RE`：`/models`、`/models/<id>`，
不含 gemini 的 `:generateContent`）走 `core.withVersion(restPath, translatedVersion(baseVersion, upstreamTarget))`：
Gemini Key 拉 `/v1beta/models`，openai / responses / anthropic Key 拉 `/v1/models`（节点是 `/v4` 就 `/v4/models`），
客户端写的 `/v1/models` 会被改成 `/v1beta/models` 而不是原样打过去 404。
③ **模型清单形状跟着客户端协议转** —— `core.adaptModelList(body, from, to)`：Gemini 的
`{models:[{name:'models/x'}]}` ↔ OpenAI/Anthropic 的 `{data:[{id:'x'}]}`（清单与单条 `/models/<id>` 都支持），
所以 Gemini Key 也能被 OpenAI 客户端列模型、OpenAI Key 也能被 Gemini 客户端列模型；黑白名单过滤在转换前做
（按上游原始形状匹配）。
测试：`adapters.test.js` 164 条（新增 17 条版本段/清单适配断言），`proxy.test.js` 121 条（新增 10 条裸端点与 `/models`
路由断言）；全套 27 套件 / 1722 条全过。）。
2.4.2 **跨协议把「历史思维链」也带上** —— 2.4.1 只让思维链在响应里活着，
请求方向（多轮历史）跨协议仍会整段丢：客户端把上一轮 `reasoning_content` / `thinking` 块塞回 messages 时，
`parseRequest → IR → buildRequest` 重建会丢掉它们。现在按目标协议分级携带：
① `parseRequest` 四家都抽历史思维链（openai 的 `reasoning_content`、anthropic `content[]` 的 `thinking` 块
+ `signature`、gemini 的 `thought:true` part、responses 的独立 `type:'reasoning'` 条目——后者会挂到紧随其后的
assistant 轮上）；
② `buildRequest` 按目标协议回填：openai → `assistant.reasoning_content`；gemini → model 轮开头
`{text, thought:true}` part；responses → 消息前的 `type:'reasoning'` 条目；anthropic → `content[]` 开头的
`{type:'thinking'}` 块。
③ **anthropic 目标默认只在源块自带 `signature` 时才带**（Anthropic 会校验签名，无签名直接 400）；
自建的宽松 Anthropic 兼容上游用 `VEIL_REASONING_HISTORY=all` 强制带上无签名块，`off` 则完全不带。
④ 优化：单条无签名思维链上限 20000 字符（超了截断；**有签名的绝不截**，截断即失效），
全历史合计 64000 字符预算，从最新往回分配，预算不够的整条丢弃（不做半截）；
`buildRequest` 不改动 IR，预算每请求只算一次。
⑤ 顺带修掉一处请求侧泄漏：Gemini 历史里的 `thought:true` part 以前会被 `parseContentParts` 拼进正文。
测试：`adapters.test.js` 147 条（含 12 条历史/预算/签名断言）。）。
2.4.1 互译补上思维链（响应方向）—— 互译层以前完全不认识 reasoning/thinking/thought
（`adapters/core.js` 里除了两处「直接丢弃」的注释，一个相关字段都没有），所以 OpenAI 兼容 → Anthropic 一定丢思维链，
另外三个方向还更糟：Anthropic 的 `thinking` 块被 `flattenContent` 丢掉、Gemini 的 `thought: true` part 被
`flattenParts` **当成正文拼进答案**、Responses 的 `reasoning` 条目被跳过。现在：
① IR 增加 `ir.reasoning`（响应）与 `ir.thinking`（请求预算）；`usableModels` 之外新增 `reasoningFromResponse` /
`parseThinkingConfig` / `clampBudget` 等。
② **请求开关也翻译**（这是"没思维链"的真正根因：不翻译成 `thinking` 上游根本不会产出思维链）——
`reasoning_effort` / `thinking.budget_tokens` / `thinkingConfig` / `reasoning.effort` 四家互转（effort ↔ budget：
minimal/low=1024、medium=4096、high=8192、xhigh=16384）；客户端没要求就不擅自开；Anthropic 侧保证
`budget_tokens < max_tokens`（必要时抬 max_tokens），并在开 thinking 时清掉它会拒的 `temperature/top_p/top_k`。
③ 响应按目标协议重建：OpenAI `message.reasoning_content`、Anthropic `content[]` 里 `type:'thinking'` 块、
Gemini `parts[]` 里 `thought:true`、Responses `output[]` 里 `type:'reasoning'`（正文条目仍是 `output[0]`，兼容旧客户端）。
④ 流式：新增 `emitReasoning`，四家的增量（`reasoning_content` / `thinking_delta` / thought part /
`response.reasoning_summary_text.delta`）都能落到目标帧；Anthropic 目标的 content block 下标改成动态分配
（思考块 0、正文块 1，以前硬编码 0 会重号）。
⑤ 测试：`adapters.test.js` 钉住 16 个非流式方向、16 个流式方向、16 个请求开关方向，外加「思考不能串进正文」
「下标不重号」「没要求不开启」。）。
2.4.0 ① **公开页的模型名按黑白名单过滤** —— `public-keys.viewEntry` 原来直接把
`record.models`（上游拉到的完整清单）透出去，于是黑名单里被禁的模型、白名单外的模型都会出现在公开页，别人照着
复制模型名调用只会拿到 403；现在新增 `usableModels(record)`：黑名单剔除命中项、白名单只保留命中项、白名单且上游
清单还没拉过时回落到白名单本身，`modelCount` 同口径。② **管理员用户列表拆成独立页 `/admin/users`** —— 原来是
`/admin` 里的一张表（只能按用户名模糊过滤、一次全渲染）；现在是独立视图（`views/admin-users.html` +
`js/views/admin-users.js` + `css/views/admin-users.css`），可按**用户名 / 邮箱 / ID / 身份**查询（另有身份分段筛选），
`/admin` 里只留一张入口卡。③ **统一分页** —— 新增 `U.pager()`（`public/js/ui.js`）与 `.pager` 样式：页码条 +
「每页 N 条」输入（1–100，`localStorage` 按页面记忆），应用到密钥页、公开页、用户列表、邀请码、兑换码；
上一版邀请码是 `slice(0, 40)` 硬截断，现在全部走真分页。④ **密钥页「模型价格」弹窗分页** —— 以前没有价格时只显示前
8 个模型（`slice(0, 8)`，用户根本看不到其余模型），定价后又是一次性渲染所有行；现在 `entries` 是唯一真相，翻页只重画
当前页，编辑即时写回 `entries`（翻页/保存都不会丢），「拉取模型」后自动跳到新增行所在的页。⑤ **游乐场支持粘贴
托管链接** —— 新增「托管链接」输入框，粘贴 `https://站点/u/用户名/slug/v1/…`（或只有 `/u/<user>/<slug>` 一段、带
`?query#hash`、百分号编码）即自动拆出用户名与 slug 并填好，认不出来时只弹一句横幅、不覆盖已填内容）。
2.3.9 密钥页执行反馈统一到顶部横幅 —— 七个弹窗（查看地址的 slug 校验、新建 Key、模型范围、
价格、限额、续期、删除）里的红字 `<p class="msg">` 全部删掉，成功 / 失败 / 校验提示一律走 `U.toast()` 的顶部横幅
（横幅 z-index 130 在弹窗 100 之上，面板不会挡住它）；列表读取失败不再往列表里塞红块，改成横幅报错 + 列表位一个
可点「重试」的空态；校验失败同时把焦点打回出错的输入框；点「刷新」给一句 `列表已刷新` 的成功横幅）。
2.3.8 竖屏可用性 —— ① `.tbl--stack` 的移动端单元格从「标签左 / 值右两端对齐」改成
「标签固定 56px + 值紧跟其后左对齐并允许折行」（`min-width: 0` + `overflow-wrap: anywhere`），长 URL / 模型名 /
`not_an_ai_endpoint` 不再被挤到右半边从单词中间硬断；`td code` 在竖屏允许折行；② 文档移动端目录从「藏滚动条的
横向滚动条」改成换行的胶囊条且不再吸顶（吸顶会吃掉阅读区）；③ 文档代码块在竖屏改为 `pre-wrap` 折行，不再需要
在 curl 示例里左右拖；④ `docs-guide` 的长路径加上 `<wbr>` 断点，折行落在 `/` 与 `:` 上）。
2.3.7 清理链路修复 —— ① 已用邀请码的保留窗口从 24 小时缩到一个中周期（10 分钟），
用过即自动消失（保留期内的「已使用」回看靠 `users.invite_code`，不依赖这条记录）；② `inviteUsed()` 不再把
`maxUses <= 0`（不限次）的码当成「已用」，后台「N 枚可用」同口径修正；③ `maintenance.status()` 补 `lastTask`
（后台「上次任务」不再永远显示「—」），手动清理结果回填 `lastResult`；④ `runOnce('all')` 补上自动中周期已有的
`prune-public-keys`；⑤ 后台「清理不活跃账号」确认文案改成两变量说法。
2.3.6 修复「不活跃账号清理」误删 —— 旧实现只看 `lastProxyAt`，注册后还没调用过中转的
账号被当成「从未活跃」，在下一轮慢周期或管理员点一次「清理不活跃账号」时立刻删除（当天就误删了一个注册 30 分钟、
已登录并签到过的账号）。现在按 **两个变量**判定：账号年龄（`createdAt`）与最近活动
（`lastLoginAt` / `lastProxyAt` / `lastCheckInAt` 取最大），都超过 365 天才删；没有任何时间戳的记录不删；
清理日志补上被删账号的 `ids`；`/api/admin/users` 增补 `lastLoginAt` / `lastActiveAt`，后台「最后登录」列改为「最后活动」。
2.3.5 为登录人机验证 —— 密码登录 `POST /api/auth/login` 与注册、发信共用同一套
无状态挑战（`verifyCaptcha`：HMAC 签名票据 + sha256 前导零工作量证明 + 浏览器环境粗检），缺票 / 假票回
`400 captcha_invalid`；`/login` 密码表单新增复选框验证码块（`#login-pw-captcha-*`），注册后自动登录也补上了票据；
`.captcha` 组件样式从 `register.css` 提到 `veil.css` 由三个表单共用。`login/email` 不再重复要求（发码时已验人机）。
2.3.4 为「公开 Key」页面 `/public` 与公开目录 —— 凭 slug 公开自己的一条 Key，
匿名可浏览 / 复制 baseurl（含 `/v1`、`/v1beta`）/ 查看按需公开的剩余额度，属主可随时取消公开；
所有执行反馈（成功 / 失败 / 普通提示）统一收敛到顶部横幅，不再有右下角 toast。
2.3.3 为密钥页「新建 Key」弹窗的开关位置调整。此前 2.3.2：文档分页导航改回「一项一块」——
桌面端常驻纵排（「文档」小标题 + 每页一行：序号 / 页名 / 行间分隔线 / 当前页左侧强调条），
移动端两列卡片；视图 CSS 改为带 `?v=<VIEW_VERSION>`，避免旧样式缓存压住新样式。
此前 2.3.0：页面改为 SSE 事件被动刷新（不再靠手动/轮询）；Key 新增「定期重置额度」（每天 HH:MM 或每 N 小时，1–168）；
文档分页导航曾改成折叠抽屉；此前 2.2.6 为删除 / 过期清理 Key 时不再级联删除它的历史用量 —— 请求数、token、花费
保留在 `k:<id>` scope，平台与用户累计、账单核对与滥用追溯不受影响；2.2.5 为服务端热点优化 —— 客户端 IP 解析 28× 提速（预解析 CIDR + 有界缓存 +
每请求只解析一次），静态资源在非严格模式下不再触发解析；功能与配置零变化。此前 2.2.4 为「累计调用次数」
总量配额 `totalLimit.maxRequests`（0=不限，转发前判定，403 `total_request_limit_exceeded`）；2.2.3 为
边缘入口统一客户端 IP 解析（`lib/client-ip.js` + 按监听端口绑定
profile）、新增 frp 本地 TLS 终结器（PROXY v2 透传真实 IP）、**中继取消按客户端 IP 限流**（只保留 Key 维度），
存量 Key 的 `ipLimit` 统一改为 `0/0`；2.2.2 为密钥页「新建 Key」弹窗重排 —— 模型范围收进默认折叠的
details、调用后自动延期开关移到提交按钮上方；2.2.1 为公开文档拆成多页 —— /docs 总览 +
guide/pricing/account/api/security 五个子页，`/api`、`/api.html` 301 到 `/docs/api`；2.2.0 为前后端性能优化、
登录页单表单加固、静态资源版本串、调用后自动延期、模型范围/价格弹窗凭 slug 拉取上游模型）。
零 npm 依赖，仅 Node 内置模块；运行时要求 **Node.js ≥ 22.5**（`node:sqlite`），仓库在 Node 24 上测试。

## 1. 目标与不变量

核心用例：把上游 `baseUrl + key` 托管，只对外暴露 `/u/:username/:slug`。slug 是唯一解密凭据。

必须始终成立的不变量：

1. **落盘零明文**：`app_keys` 表不含 slug 明文、baseUrl 明文、原始 key 明文（只有 `enc_*` 密文与 `slug_hash`）。
2. **无 slug 无明文**：解密必须同时持有 slug；进程内只有派生密钥缓存（可关）。
3. **不记录模型输入输出**：只提取 usage 数字；日志/错误体不含正文。
4. **错误体不泄露上游**：502 只用固定码（`upstream_error` / `key_record_corrupted` / `bad_upstream_url` /
   `proxy_internal_error`）；`upstream_error` 可附通用 `stage`（timeout / network_error / response_too_large），
   不含地址与正文。
5. **零外链**：页面不引 CDN/字体/图标库；`public/**` 无 `http(s)://` 资源引用。
6. **无横向溢出**：`html/body { overflow-x: clip }` + `min-width: 0` + `clamp()` + 表格滚动容器；任何宽度可用。
7. **令牌只存摘要**：`HMAC-SHA256(pepper, token)` + 末 4 位 tail；明文只在签发响应中出现一次。
8. **限流 0 = 不限**：`keyLimit/totalLimit` 的 0 是显式「不限制」，只有缺失才用默认值；
   `ipLimit` 字段保留兼容，但**已不参与判定**（托管入口在隧道后面，客户端 IP 不可靠）。
9. **只增计数一律十进制字符串**：token / 花费 / 请求数 / 平台计数在库内是 TEXT，进程内累加只走 `lib/bignum`，禁止用 Number 累计（2^53 之后会静默丢精度）。
10. **迁移后没有 JSON 数据文件**：`data/*.json` 一次性导入 `data/veil.db` 后归档到 `data/legacy-json/`，之后不再是数据源（归档目录只读）。
11. **模型范围在转发前判定**：命中 `modelPolicy` 直接 403，绝不发往上游（不消耗上游额度）。
12. **网页会话与访问令牌分离**：网页登录写 `channel:'web'` 会话（30 天、最多 20 个），不占 5 个 API
    访问令牌名额，也不出现在 `/api/auth/tokens` 列表；只有 `channel:'api'` 计入上限。
13. **usage 按请求接口解析**：只读取本协议的 usage 字段；OpenAI / Gemini 的 prompt 计数包含缓存，
    记 `in` 时必须先扣除 `cache`，Anthropic 的 `input_tokens` 本身不含缓存。禁止把同一响应里的
    OpenAI 与 Anthropic usage 混在一起相加，否则缓存会被重复记账。
14. **界面无硬编码地址**：内部链接用站内根路径（浏览器自动补当前 origin）；展示给用户的完整地址用
    `window.location.origin + path` 现算，从哪个主机/端口访问就显示哪个；不写死主机、端口、账号名或绝对文件路径。
15. **协议互译只发生在聊天端点**：Chat Completions、Responses、Messages、Gemini `:generateContent` 四类端点
    做协议互译（版本段无关，`/v2`、`/v4` 同样识别）；生图/音频/视频/文件等端点不改路径、不转 JSON，
    multipart/二进制按字节转发；非 JSON 响应边收边发（例外：上游 HTML 响应按不变量 16 拦成 404，不透传）。
16. **托管地址只代理 AI 接口**：`/u/:user/:slug/*` 只放行版本命名空间（`/v1/*`、`/v2/*`、`/v4/*`、`/v1beta/*`、
    `/api/v1/*`、Azure `/openai/deployments/*`、Ollama `/api/chat` 等）和白名单根端点；根路径、`/admin`、
    任意业务路径直接 404 `not_an_ai_endpoint`，不解析 Key、不连上游；`..` / `//` / 反斜杠等返回 400。
    上游响应 `content-type` 为 `text/html` / `application/xhtml+xml` 时同样拦成 404 `not_an_ai_endpoint`
    （附 `upstreamStatus`），**HTML 正文一律不透传**；`text/plain` 与媒体二进制仍按原样转发。
17. **版本段跟随节点**：客户端 `/v1` 是「默认别名」，转发前按节点 baseUrl 尾部的版本段（`/v2`、`/v4`、
    `/v1beta`… 或完整端点 `/v4/messages`）改写；客户端显式 `/v2`、`/v4` 以客户端为准。拼接上游 URL 前先剥掉
    baseUrl 的完整端点后缀，绝不出现 `/v1/messages/v1/messages`。
17. **发信口令只进不出**：SMTP 口令以 AES-256-GCM 封装落盘（密钥由 pepper 派生），接口只回 `hasPassword`，
    日志/错误体只带 `stage`；邮件正文零外链（无 CDN/字体/图片），HTML 版与纯文本版同时存在。
18. **公开目录只公开「你主动公开的东西」**：`public_keys` 这份展示型文档（docs 表）里保存已公开条目的
    `slug` 明文 —— 不保存就没法给访客一条可复制的地址，这是「公开」动作本身；条目只含
    `keyId / userId / slug / note / showQuota`，用户名、协议、到期时间、模型与额度一律实时读 Key 记录。
    上游 `baseUrl`、上游原始 Key 与任何密文**永不**进入公开响应；取消公开 / 删除 Key 即删除条目。
    没有公开的 Key 仍然只有 `slug_hash`（不变量 1 不变）。
19. **红包授权地址只能从长路径进入，凭据只进不出**：抢到红包得到的是
    `/u/<发放者>/<红包ID>/<slug>/…`，第三段才是解密凭据；把它拼成短地址
    `/u/<发放者>/<slug>` 一律 401，红包 ID 对不上也 401。授权地址在 `app_keys` 里有
    `red_packet_id` 标记，**不出现**在任何密钥列表、计数或公开目录里。红包文档里只存
    `sealServer` 封装过的上游凭据（密钥由 pepper 派生、只有服务端能解）与各份金额，
    不存 slug 明文、baseUrl 明文、原始 Key 明文；领取记录只存 IP 与设备指纹的 HMAC 摘要。
    领取截止与授权时效都封顶 **24 小时**。

破坏任一不变量都算回归。

## 2. 架构

```
HTTP ─┬─ /api、/api.html  → 301 /docs/api（GET/HEAD；精确匹配，/api 子路径不受影响）
      ├─ /api/*            → server.dispatchApi（守卫 → 业务 lib → JSON）
      ├─ /u/:user/:slug/*  → lib/proxy.handle（限流 → 配额 → 模型范围 → 互译 → 转发 → 记账）
      └─ 其余 GET/HEAD     → 静态 public/（内存+gzip 缓存、无后缀页面路由、穿越防护；未命中回 404.html，资源后缀回 JSON）
```

文档是 SPA 内的多页，按受众分两组：**用户文档** `/docs`（总览）、`/docs/guide`、`/docs/pricing`、
`/docs/account`、`/docs/api`、`/docs/security`；**管理员文档** `/admin/docs`。两组共用 `js/views/docs.js`
模块，各自一份 `views/docs*.html` 片段（app.js 路由用 `frag` 指定）。分页导航、本页目录、上一篇/下一篇
由 `docs.js` 的 `PAGES` / `ADMIN_PAGES` 两张表生成（`groupOf()` 选组），加页 = 改对应表 + 路由 + `SPA_ROUTES`。
**受众分离是不变量**：部署、发信、初始管理员、管理员接口、运行参数只写进管理员文档；用户文档需要交代管理员
控制的功能时只写「由管理员统一管理」，错误恢复场景才写「联系管理员」。`frontend-static.test.js` 里有断言守着这条线。
`/api`、`/api.html` 只做 301（`server.isApiDocAlias` → `API_DOC_PATH`），前端 `intercept` 对这两个路径
主动放弃软导航，交给浏览器跟随 301。

`/public` 是公开 Key 页（`views/public.html` + `js/views/public.js` + `css/views/public.css`）：不需要登录即可浏览，
登录后才显示「公开一条 Key」表单。它**不读** Key 的明文，只用 `GET /api/public/keys` 的展示字段；
完整地址由前端 `window.location.origin + relayPath` 现拼（不变量 14）。

| 模块 | 职责 | 关键点 |
| --- | --- | --- |
| `server.js` | 路由、静态、守卫、限流、优雅关闭 | 守卫返回 null 前必已写响应；CSP/nosniff；ETag+gzip；`startServer()` 可注入 `port:0` |
| `lib/db.js` | SQLite 表结构、读写、旧 JSON 迁移 | `DatabaseSync` 同步 API；WAL + `synchronous=NORMAL` + `busy_timeout=5000`；事务包裹整集合替换 |
| `lib/store.js` | 持久化门面 | 保留 `read/write/signature/remove/exists` 契约；写前 JSON 序列化校验（只为验证，不再 `JSON.parse` 深拷贝）；`flushAll` 为空实现；增量入口 `applyStats` / `updateLastProxyAt` / `upsertKeys` / `deleteKeys` |
| `lib/bignum.js` | 十进制大数 | 九位分块（base 1e9）竖式加法，无 BigInt；金额最多 9 位小数；`toNumber` 仅供展示 |
| `lib/auth.js` | 账号/令牌/验证码/邀请码/积分/签到/兑换码/角色 | 令牌摘要 + 随 users 缓存构建的 O(1) 摘要索引（重复 hash 先到先得）；网页会话与 API 令牌分渠道；`withStateLock` 串行读改写；登录标识可为用户名或邮箱 |
| `lib/mailer.js` | 第三方 SMTP 发信 + 配置 | 手写 SMTP（EHLO/STARTTLS/AUTH PLAIN·LOGIN/MAIL/RCPT/DATA）；口令 AES-256-GCM 封装；`multipart/alternative`（与站点同风格的 HTML + 纯文本） |
| `lib/key-manager.js` | Key 生命周期、SSRF、限额、配额、模型范围 | 内存索引（按 store 签名失效；含 byId/byPath/**byUser**）；派生密钥缓存；`modelPolicy` 归一化与判定；重置累计用量 |
| `lib/public-keys.js` | 公开 Key 目录 | `docs` 表里的自由文档 `public_keys`（读改写走进程内互斥链）；凭 slugHash 只认属主自己的 Key；`showQuota` 决定是否返回剩余额度；删除 Key 联动 `removeForKey`，周期维护 `pruneOrphans`（Key 索引损坏时什么都不删） |
| `lib/red-packets.js` | 红包 | 自由文档 `red_packets`；拼手气二倍均值切分（创建时一次切好）；领取需人机验证 + 指纹/IP 去重；每次领取调 `createKey` 签发一条带 `redPacketId` 的临时 Key（长路径 `/u/<用户>/<红包ID>/<slug>`）；上限 24h；`viewStatus` 按份额汇总用量；`pruneExpired` 由中周期清理 |
| `lib/key-lookup.js` | Key 查询（`/query`） | 唯一的地址解析入口（完整 URL / 站内路径 / 用户名+slug / 纯 slug / `/red/:id`）；**解析顺序与 `proxy.resolveRecord` 一致**（先常规、后红包授权）；普通 Key 走「登录 + 属主」，红包授权地址匿名可查；返回体不含 slug 明文 / 哈希 / 上游地址 / 原始 Key；`resolveKeyAnyByPath` 与 `findOwnKeyBySlug` 在 `key-manager` 里，红包份额视图 `lookupGrant` 在 `red-packets` 里 |
| `lib/stats.js` | 用量统计 | 字符串计数（5 分钟桶 + lifetime）；`recordUsage` 同步纯内存；**增量落盘**（脏桶/脏 lifetime/脏 recent/计数器，`applyStats` 一条事务 UPSERT）；窗口聚合带「历史桶不可变」缓存（`totalsOf` O(1)、`aggregate` 只重算当前桶）；定价缓存按 `store.signature('keys')` 失效；`rollupKeyId` 把同一份用量只再累加一条 Key 的 scope（红包归集到原 Key） |
| `lib/proxy.js` | 中继核心 | Key 维度限流（TPM running sum）、配额（上限归一化缓存）、模型范围、CORS、SSE 游标逐行互译、媒体二进制透传、keep-alive、三段超时、版本段跟随节点；上游凭据明文按密文指纹缓存（15min，删 Key 即清） |
| `lib/adapters/core.js` | 四协议 IR + SSE 状态机 | 12 方向互译；文本 + 图片（image_url/input_image/image/inline_data）互译；Responses 的 input/instructions/output_text 与 `response.*` 事件；`openai/anthropic/gemini.js` 是薄封装 |
| `lib/logger.js` | 结构化日志 | 递归脱敏、10MB 轮转（每行只按估算判断，每 64 行 / 每秒才真 fstat 校准）、`ipHash`；`VEIL_LOG_CONSOLE` 控制台镜像（前台窗口实时打印，静默启动不打印）；pepper 取自 `lib/secret.js`（不再自己读文件） |
| `lib/ratelimit.js` | 滑动窗口 | 全局限流器注册表 + 周期清扫 |
| `lib/secret.js` | `data/.secret` 唯一入口 | 缺失→原子生成（tmp+rename、0600）；合法（64 hex，大小写均可、按原文使用）→直接用；**非法→抛 `secret_corrupt`、绝不覆盖**，仅 `VEIL_SECRET_RECOVER=1` 时备份为 `.secret.bak-<时间戳>` 后重建；非 ENOENT 的 IO 错误直接上抛 |
| `lib/accept-encoding.js` | Accept-Encoding 解析 | 静态资源 / API JSON / 中继 JSON 共用同一份语义（显式 gzip 优先于 `*`、`q=0` 拒绝、大小写不敏感）+ 64 条有界缓存 |
| `lib/crypto-util.js` | 加解密/哈希 | AES-256-GCM；scrypt 异步 + LRU（512 条 / 15min）；口令与令牌哈希；pepper 走 `lib/secret.js`（与 logger 同一份缓存） |
| `lib/maintenance.js` | 周期任务 | 快 60s / 中 10min / 慢 6h，全部容错；已用邀请码 24h、过期 30 天、失效邮箱验证码 24h、历史撤销记录直接清 |
| `lib/paths.js` | 数据目录 | `VEIL_DATA_DIR` 覆盖，默认 `<repo>/data` |
| `lib/events.js` | SSE 事件总线 | 一次性 ticket（60s、单次）+ 按用户/管理员隔离推送；keys / stats / account / admin 四类事件；登录态流同一用户最多 4 条、全局 200 条；另有匿名公开流 `/api/public/events`（只推 public 事件，单 IP 3 条、全局 120 条，stats 额外 4s 节流）；20s 心跳 |
| `public/js/events.js` | 前端订阅客户端 | 取票 → EventSource → 断线重新取票重连（指数退避）；`on` 返回退订函数；`openPublic()` 订阅匿名公开流，端点缺失/连不上时退化为「页面可见时 15s 轮询」 |
| `lib/client-ip.js` | 边缘入口 → 客户端 IP | 唯一解析入口；策略由监听端点（`req.__edgeProfile`）决定：`direct`/`cloudflare`/`frp`/`frp-http`/`frp-proxy`；可信代理 CIDR、格式/公网校验、聚合降级 |
| `tools/frp-tls-terminator.js` | frp 入口本地 TLS 终结器 | 解析 PROXY v2/v1 → 用站点证书终止 TLS → 注入 `X-Veil-Client-IP` 转发到 7391；缺失 PROXY 头时按普通 TLS 处理（隧道不会挂） |

### 边缘入口与客户端 IP（2.2.3 起）

托管入口前面有两条隧道，都会从本机 loopback 连进来：Cloudflare Tunnel（`cloudflared` → `localhost:7301`）
与 frp.one（`frpc` → 本地终结器/插件）。只看 socket 会把所有人折叠成 127.0.0.1，因此：

- **一个监听端点 = 一个解析策略**，业务代码不再自己读头：
  `VEIL_EDGE_PROFILE`（主监听，本机部署为 `cloudflare`）+ `VEIL_EXTRA_LISTENERS`
  （格式 `profile@host:port`，本机为 `frp-proxy@127.0.0.1:7391`）。
- 可信代理由 `VEIL_TRUSTED_EDGE`（CIDR 逗号分隔，默认 `127.0.0.1/32,::1/128`）限定；
  对端不在其中就退回 socket 地址、头一律不读。`VEIL_CF_REQUIRE_HEADER=1` 可把「缺 CF-Connecting-IP」
  直接 403（默认只降级 + 告警）。
- `cloudflare` 只读 `CF-Connecting-IP`（不读 XFF 最左项）；`frp`（https2http 插件）拿不到客户端
  IP，直接用聚合身份 `edge:frp`；`frp-http` 从 XFF **右起**取第一个非可信公网 IP；
  `frp-proxy` 只认本地终结器注入的头。解析不出合法公网 IP → 聚合身份 + `ipDegraded=true`，绝不唯一化放行。
- frp 侧要真实 IP：frpc 用 `type=https` + `local_port=7390` + `proxy_protocol_version=v2`（**不要**用
  `https2http` 插件——插件会丢弃 PROXY 头，并把 frps 地址塞进 XFF），本地终结器用
  `tools/frp-tls-terminator.js`：7390 解析 PROXY → 7395 终止 TLS → 7391（VeilRelay 的 frp 入口）。
  启动脚本见 `C:\Users\Windows\.vrfast-cert\start-terminator.bat`，登录自启为 Startup 里的
  `VeilRelay-frp.vbs`（任务计划里的旧任务在 S4U 下连不上 frp.one，已弃用）。
- **中继不再按客户端 IP 限流**：只保留 Key 维度 rpm/tpm 与总量配额；`ipLimit` 字段保留兼容，
  新建/保存时写 `0/0`，存量记录由 `scratch/migrate-ip-limit.js` 一次性归零。
- **API 侧限流（2.5.4 起）按设备指纹分桶**：`X-Veil-FP`（浏览器）/`?fp=`（EventSource）→
  `fp:<HMAC 摘要>`；没有指纹的客户端退回 IP 桶。同一出口 IP 下不同浏览器互不影响，
  详见 `server.js` 的 `deviceKeyOf()` 与 README「限流与配额」。

### 并发与缓存模型

- 进程内互斥链：`auth.withStateLock`（users/invites）、`keyManager.withKeyLock`（keys）。SQLite 同步 API
  本身串行，但「读 → 改 → 整集合写」仍必须走锁，否则并发写会互相覆盖。
- 读路径缓存：`store.signature(name)` 返回 `v<连接代>.<写计数>:sqlite`（连接关闭重开或写入都会变），
  `auth.cache` / `keyManager.idx` 据此失效；进程内直接改库（测试）也能生效。
  `auth.cache.users` 还附带令牌摘要索引 `Map<hash,{user,token}>`（与 sig/list 同生命周期），
  `keyManager.idx` 附带 `byId` / `byPath` / `byUser` 三个派生表。
- `stats.recordUsage` 同步纯内存；每 200 条或 30s `flush()`，只把**变过的部分**UPSERT 进 stat 表
  （2.5.9 起不再全量替换；见「性能」段的脏标记说明）。
- `lastProxyAt` 内存合并，周期落盘（避免每请求写库）；落盘只 `UPDATE users.last_proxy_at` 一列。
- 派生密钥缓存 LRU 512 / TTL 15min；`VEIL_SCRYPT_CACHE=0` 关闭后每请求 2×scrypt。
- 解出的上游凭据（baseUrl / key）按**密文指纹**缓存 15min（`proxy.plainCache`），密文一变即失效；
  删除 Key 时 `onKeyDeleted` 一并清掉。

## 3. 数据结构

`data/` 内（除日志外都可能是运行时文件）：

- `.secret` — 32B hex pepper（`slugHash` / `ipHash` / `tokenHash` / 验证码 HMAC / SMTP 口令封装 / 红包 sealed）。
  **丢失则全部 slug 失联**。生命周期见 `lib/secret.js`（2.6.0）：内容非法时拒绝启动、不覆盖；
  `VEIL_SECRET_RECOVER=1` 恢复时原文件会留成 `.secret.bak-<时间戳>`，**别删这些备份**。
- `veil.db`（+ `-wal` / `-shm`）— 唯一权威数据源，`meta` 表存 `schema_version=1` 与 `legacy_json_migrated`。
- `legacy-json/` — 迁移前的旧 JSON 归档（只读，可整目录挪走）。
- `veil.log` / `veil.log.1` — 日志；`service.log` / `service.pid` — 静默启动脚本产物。

表结构（时间列：users/invites/redeem 用 epoch ms 整数，app_keys 用 ISO 字符串）：

- `users(id PK, username UNIQUE, password_hash, role, points INTEGER, invite_code, created_at,
  last_proxy_at, last_check_in_at, last_login_at, email, tokens TEXT-JSON, points_log TEXT-JSON)`
  —— `email` 是后加的列（`open()` 里 `ensureSchemaUpgrades()` 幂等补列 + `idx_users_email` 唯一索引），
  只有验证过的邮箱才会写入，恒为小写（身份与唯一性判定用）；旧库该列为 NULL 亦合法。
- `email_codes(id PK, purpose, email, user_id, code_hash, created_at, expires_at, attempts, consumed_at, ip_hash)`
  —— 邮箱验证码。`purpose ∈ register|reset|bind|login`；只存 `HMAC(pepper, purpose|email|code)`；
  同一 `(email, purpose)` 同时只保留一条未消费记录（重发即覆盖）；消费是带条件的 `UPDATE`，
  并发下同一枚码只成功一次。索引 `idx_email_codes_lookup(email, purpose, consumed_at)`。
- `invites(code PK, created_by, source, note, created_at, expires_at, max_uses, uses, used_by, used_at, revoked)`
- `app_keys(id PK, user_id, username, slug_hash, enc_key, enc_base_url, protocol_format, expires_at ISO|null,
  created_at, last_refreshed_at, ip_limit, key_limit, total_limit, model_pricing, models, model_policy,
  note, total_usage, red_packet_id, red_source_key_id)`；索引 `idx_app_keys_user(user_id)`、`idx_app_keys_path(username, slug_hash)`。
  `expires_at:null` = 永久；限额/定价/模型清单/用量快照都是 JSON 文本列。`model_pricing` 的每个模型为
`{in,out,cache,perRequest}`，前三项单位是美元 / 100 万 tokens，`perRequest` 是美元 / 次；未填项按 0，
`cache` 缺省时按 `in` 计价。`red_packet_id` 非空表示这条 Key 是某个红包发出的临时授权地址
（`ensureSchemaUpgrades()` 幂等补列；这类 Key 不出现在任何密钥列表与计数里）；`red_source_key_id`
是发红包那条原 Key 的 id，授权地址的用量会同时累计到它上面（用量归集，见 2.5.7）。
- `stat_buckets(scope, bucket_start, tokens_in, tokens_out, tokens_cache, cost, cost_known, requests)`，
  主键 `(scope, bucket_start)`；`stat_lifetime(scope PK, …)`；`stat_last_proxy(user_id PK, ts)`；
  `stat_counters(id=1, started_at, requests, errors, by_status TEXT-JSON)`。scope ∈ `p` / `u:<id>` / `k:<id>`。
- `redeem_codes(code PK, amount INTEGER, created_by, created_at, expires_at|null, max_uses, uses, note, revoked)`
- `redeem_uses(code, user_id, amount, ts)`，主键 `(code, user_id)` —— 数据库层面保证「每人每码一次」。
- `docs(name PK, body TEXT-JSON)` — 门面兼容用的自由文档（`store.read/write('任意名字')`）。放两份：
  `public_keys`：`{version:1, items:[{id, keyId, userId, slug, note, showQuota, createdAt, updatedAt}]}`，
  读取时按 `keyId` 回查 Key 记录并剔除失效条目（见不变量 18）；
  `red_packets`：`{version:1, items:[envelope]}`（见 `lib/red-packets.js` 头部注释）——
  envelope 里有 `sealed`（服务端封装的上游凭据）、`shares`（切好的每一份）与 `claims`
  （领取记录：`index / minor / at / ipHash / fpHash / aggregate / grantKeyId`），
  **没有** slug 明文、baseUrl 明文或上游 Key 明文（见不变量 19）。
- `meta(key PK, value)` — 模式版本与迁移标记。

计数列全部是 TEXT 十进制字符串（`bignum.normalizeInt` / `normalizeDecimal` 归一化）：整数用于
token / 请求数，金额最多 9 位小数。API 出参才转 Number（界面上超过 2^53 只影响显示）。

`app_keys.model_policy` 存 `{"mode":"blacklist"|"whitelist","models":[…]}`
（默认 `{"mode":"blacklist","models":[]}`；读取时 `normalizeModelPolicy` 兜底）。`enc_*` 是
`salt=hex32 / iv=hex24 / ct,tag=base64`；明文帧 `marker|plaintext|marker`（marker 32 hex），
密钥 = `scrypt(slug, salt, 32, {N:16384,r:8,p:1})`。

迁移：`db.migrateLegacyJson()` 幂等（`meta.legacy_json_migrated`），仅在目标表为空时导入
users/keys/invites/stats；成功后把 `*.json`、`*.json.bak`、`*.json.tmp` 挪进 `legacy-json/`，
单个库导入失败则保留原文件、下次启动重试。

## 4. API 一览

公开：`GET /api/health`、`GET /api/public/stats`、`GET /api/auth/register-admin`（回 `needsInit` +
`mailEnabled`）、`GET /api/auth/captcha`、`POST /api/auth/register`（needsInit → 建 root，用户名由创建者自选，
缺省 `admin`；否则凭邀请码，**SMTP 就绪时还必须带 `email` + `emailCode`**）、`POST /api/auth/login`
（`username` 可为用户名或邮箱，**必须先过人机验证**：`captchaId` + `captchaAnswer`[+ `captchaEnv`]，
缺票 / 假票回 `400 captcha_invalid`）、`POST /api/auth/login/email`（`email` + `emailCode` 免密登录；
发码那步已验人机，这一步不重复要求，避免取码超过挑战有效期）、
`POST /api/auth/email/code`（`purpose=register|reset|login` 需人机验证；`bind` 需登录且 `profile:write`）、
`POST /api/auth/password/reset`（`email` + `emailCode` + 新密码，成功后吊销该账号全部令牌）。

本人：`GET /api/auth/me`、`POST /api/auth/logout`、`PUT /api/auth/profile`、
`POST /api/auth/email/bind`（绑定/换绑，验证码确认）、`DELETE /api/auth/email`（解绑，需当前密码）、
`GET|POST /api/auth/tokens`、`PATCH|DELETE /api/auth/tokens/:tid`、`GET /api/points`、
`POST /api/points/redeem`（`profile:write`）、`GET /api/points/redemptions`、
`POST /api/user/checkin`、`POST /api/invites`、`GET /api/invites/mine`。

Key（`keys:read`/`keys:write`）：`GET|POST /api/keys`、`GET|PATCH|DELETE /api/keys/:id`、
`POST /api/keys/:id/{refresh,sync-models,pricing,preview,reveal,reset-usage}`；`POST` 与 `PATCH`
都接受 `modelPolicy`（`PATCH` 只改传入字段）。

Key 查询：`POST /api/keys/lookup`（**登录可选**，按设备限流 30 次/分）。请求体 `{input}` 只放 body
（slug 是凭据，不进 URL）。`input` 可以是完整地址、站内路径 `/u/…`、`用户名/slug`、纯 slug、
红包授权三段式地址或 `/red/:id`。返回：普通/红包 Key 为
`{kind:key|grant, username, protocolFormat, status:active|expired|exhausted, reason?, expiresAt, createdAt,
note, models[], modelCount, limits{keyRpm,keyTpm,ipRpm,ipTpm}, quota{unlimited,max*,used*,remaining*,blocked},
usage{tokens,in,out,cache,cost,costKnown,requests}, grant?{packet, share}}`，领取链接为
`{kind:'packet', packet}`（红包公开视图）。错误：`invalid_input` 400、`grant_path_incomplete` 400
（授权 slug 拼成两段式）、`key_not_found` 404、`red_packet_not_found` 404、未登录 401、
非属主 403。**普通 Key 先要登录再解析**（不拿存不存在当区分）；红包授权地址仅在持有 slug 时可查。

统计（`stats:read`）：`GET /api/stats/{me,overview,platform}`、`GET /api/stats/keys/:id`（`window=24h|3d|7d|all`）。

公开 Key 目录：`GET /api/public/keys`（**公开**，匿名可读；带有效令牌时额外返回 `mine`，含已过期条目）、
`POST /api/public/keys`（`keys:write`，`{slug, note?, showQuota?}`，凭 slugHash 只认自己的 Key，重复提交即更新）、
`PATCH|DELETE /api/public/keys/:id`（`keys:write`，改 `note`/`showQuota` 或取消公开）。
条目视图：`{id, username, slug, relayPath, protocolFormat, note, showQuota, publishedAt, expiresAt,
modelCount, models[], quota|null, visible, hiddenReason|null, mine?}`；`quota` 为 `null` 表示属主关闭了额度公开，
否则是 `{unlimited, max*, remaining*, blocked}`（只有设了上限的维度才有 `remaining*`）。
错误：`invalid_slug` 400、`key_expired` 400、`key_not_found` 404、`publication_not_found` 404、
非属主 403、条目过多 429 `too_many_publications`。

红包：`GET /api/red-packets`（属主列表，含 `claims` 明细与 `{cost, free, balance, maxHours, minHours,
maxCount, maxActive}`）、`POST /api/red-packets`（`keys:write`，`{slug, type:lucky|normal,
unit:tokens|requests|cost, count, total|perAmount, claimHours?, grantHours?, note?}`；20 积分，admin/root 免费，
先建后扣、扣分失败即撤销）、`GET /api/red-packets/:id`（**公开**，`packet` 公开视图；属主带令牌再带
`mine/claims`）、`POST /api/red-packets/:id/claim`（**公开**，`{fp, captchaId, captchaAnswer[,
captchaEnv]}`，回 `{amount, unit, slug, path, expiresAt, index, remaining}`）、
`DELETE /api/red-packets/:id`（属主撤销未领部分）、`GET /api/red-packets/:id/status`
（属主；`viewStatus`：`summary{total,used,remaining,progress,counts}` +
`grants[{index,amount,used,remaining,progress,state,expiresAt,usage}]`）。
错误：`red_packet_not_found` 404、`already_claimed` 409、`red_packet_empty` 409、
`red_packet_cancelled|red_packet_expired|red_packet_key_gone` 410、`invalid_hours` 400、
`invalid_red_packet_count` 400、`amount_too_small_for_count` 400、`captcha_invalid` 400、
`invalid_fingerprint` 400。

管理（`admin`）：`GET /api/admin/users|status|invites`、`POST /api/admin/invites`、
`DELETE /api/admin/invites/:code`、`POST /api/admin/maintenance`（`cleanup-expired` / `prune-tokens` /
`prune-invites` / `prune-redeem-codes` / `prune-email-codes` / `prune-public-keys` /
`prune-red-packets` / `cleanup-users` / `flush`）、
`POST|GET /api/admin/redeem-codes`、`DELETE|POST /api/admin/redeem-codes/:code`（撤销）。root：
`POST /api/admin/users/:id/{promote,demote}`、`DELETE /api/admin/users/:id`、
`GET|PUT /api/admin/mail`、`POST /api/admin/mail/test`（发信配置只对 root 开放，口令只进不出）。

兑换码返回视图：`{code, amount, maxUses, uses, remaining, createdAt, expiresAt, note, revoked, expired, exhausted}`
（`maxUses=0` 时 `remaining=null`）。兑换错误：不存在 404、已撤销/过期/次数用完 400、本人已兑换 409。

中继：`ANY /u/:user/:slug/*`（OPTIONS = CORS 预检 204）。

状态码：400 参数/JSON、401 未认证或 slug 无效、402 积分不足、403 权限/额度/模型策略/地址、
404（接口 JSON；页面路径回 `404.html` 并保持 404）/405、409 冲突或重复兑换、413 body 超限、429 限流、
502 上游异常（`stage` 指明阶段）。

## 5. 常量与策略

- slug：`/^[A-Za-z0-9_-]{5,60}$/`；用户名 `/^[A-Za-z0-9_-]{1,64}$/`；密码 8–1024；
  root 用户名由创建者自选（缺省 `admin`），root 不可改名/降级/删除。
- 模型范围：`mode` ∈ `blacklist`（默认）/ `whitelist`；单个模型名非空且 ≤200 字符；最多 2000 个；
  自动去重；黑名单空 = 全放行，白名单空 = 全拒绝；`models/xxx` 与 `xxx` 两种写法都认。
  转发前按名单拦截具体模型；`GET /v1/models`、`/v1beta/models` 返回前也按名单过滤（黑名单剔除、白名单只留命中项）。
  密钥页的「模型范围」与「价格」弹窗都可以填 slug 后点「拉取模型」，调用 `POST /api/keys/:id/sync-models`
  拉取上游清单：slug 只用于当场解密、不落盘；拉取结果并入当前弹窗（价格页只追加缺失行，不覆盖已填内容）。
- 模型计费：`{in,out,cache,perRequest}`；单次费用 =
  `in×输入价/1e6 + out×输出价/1e6 + cache×缓存价/1e6 + perRequest`；未定价模型 `costKnown=false`。
- 媒体：请求体默认上限 64MB（`VEIL_MAX_BODY_MB`，最小 1MB）；只对 JSON 文本估 TPM，跳过图片/音频
  base64 大字段；非聊天路径不做协议互译；非 JSON 响应直接 pipe，不占 `MAX_RESP_BYTES` 缓冲；
  multipart 里的 `model` 字段会用于黑白名单与按次计费。
- usage 口径：OpenAI `prompt_tokens` 与 Gemini `promptTokenCount` 都包含缓存，归一化时 `in = prompt - cache`；
  Anthropic `in = input_tokens`、`cache = cache_read + cache_creation`；跨协议翻译时按目标协议重建计数。
- Key TTL：1–168h；`ttl='forever'` 仅 admin/root；续期封顶 `now+7d`；降级管理员时永久 Key → ≤168h。
- 总量配额（`totalLimit`，转发前判定，命中直接 403）：`maxTokens` 默认 5M、`maxCost` 默认 $50、
  `maxRequests` 默认 0（不限调用次数；整数，小数向下取整）。次数统计的是**成功计费的调用**
  （`stats` 的 `requests`），`reset-usage` 会把三者一起清零。
- 调用后自动延期（`autoExtend`）：每次成功调用把到期时间**重置为 `now + 该 Key 自身有效期`**
  （有效期 = `expiresAt - lastRefreshedAt`，字段异常时回退 24h），**不是**在当前到期时间上累加；
  10 分钟内不重复写库。1h 的 Key 续到 1 小时后，168h 的 Key 续到 168 小时后；永久 Key 不参与。
- 额度用尽自动销毁（`autoDeleteOnExhaust`，默认 false）：总配额（token / 金额 / 调用次数任一）被打满时，中继照常回 403，随后在后台 `keyManager.destroyKey` 删掉这条 Key（幂等、保留 k:<id> 历史统计、清理限流窗口、推 SSE）。
- 定期重置额度（`resetPolicy`）：`mode` ∈ `none`/`daily`/`interval`；`daily` 用 `atMinute`（0–1439，服务器本地时区）每天到点重置一次；`interval` 用 `hours`（1–168）从上一次重置起算。快周期（60s）扫描到点即清零该 Key 的 lifetime（token/花费/调用次数）与记录内 `totalUsage` 快照，**明细桶保留**；`lastResetAt` 由服务端维护，首次启用记为当时，因此不会一建就清零；手动「重置累计用量」同样推进 `lastResetAt`。
- 过期 Key 由快周期（60s）删除；**只删 Key 记录，历史用量（`k:<id>` scope）保留**，永久 Key 不参与清理。
- 重置累计用量：`resetUsage` 需要该 Key 的 slug（错 slug 403、非本人 403），清零 `stats` 的 lifetime（含调用次数）
  与记录内 `totalUsage` 快照，**保留 5 分钟明细桶**（历史曲线不变）；配额判定因此重新开始。
- 积分：签到 10–30（24h 冷却）、建 Key 10（固定）、发红包 20（admin/root 免费）、发码 100（admin/root 免费）、
  注册赠 100、流水保留 100 条。
- 红包：`claimHours` / `grantHours` 各 1–24（默认 24，**硬上限 24**）；`count` 1–100；
  token 单位总额 1–1e8（整数）、调用次数单位 1–1e5（整数）、金额单位 0.01–1000 美元
  （最小单位是「分」）；三种单位都要求总额 ≥ 份数（保证每份至少 1 个最小单位）；
  单账号同时进行中最多 30 个、整份文档最多 5000 条；
  结束（过期 / 领完 / 撤销）后保留 24 小时再清；领取接口限流 20/min/IP、创建 10/min/IP；
  同一红包同一设备指纹或同一真实 IP 只发一份（聚合入口只按指纹判定）；
  未使用回收窗口 `VEIL_REDPACKET_IDLE_HOURS`：默认 1、`0` = 关闭、上限 24（只回收
  **领取后从未被调用**的地址；调用过的不再回收）；
  管理页保存的值（`site_settings.redPacketIdleHours`）优先于环境变量；单个红包可在创建时用
  `idleHours` 覆盖（`0` = 该红包不回收），覆盖值优先于站点设置。
- 兑换码：16 位 hex（8 字节随机，冲突重试 6 次）；`amount` 为 > 0 的安全整数、**无业务上限**；
  `maxUses` 默认 1、`0` = 不限；`ttlHours` 默认 720、上限 87600、`0` = 永不过期；撤销后立即失效；
  同一用户对同一码只能兑换一次（`redeem_uses` 主键兜底）。
- 令牌：API 访问令牌上限 5（已满再建返回 429 `too_many_tokens`）；TTL 1–720h（默认 168）；
  网页登录会话单独限额（最多 20 个、30 天有效），**不占访问令牌名额、不进入访问令牌列表**；
  令牌接口接受 4–16 位字母数字的 `tid`，也兼容 4 位 hex 的 `tail`。
- 邮箱验证码：6 位数字、10 分钟有效、同邮箱 60 秒冷却、每小时 5 枚、最多试 5 次；
  `register` 要求邮箱全局唯一；`reset`/`login` 对未绑定邮箱**静默返回 `sent:false`**（不发信、不暴露账号存在）；
  `bind` 验证码与 `userId` 绑定，换绑覆盖旧邮箱，解绑需当前密码；重置密码成功后清空该账号全部令牌。
- 登录标识：先按用户名精确匹配，未命中再按邮箱（归一化小写）匹配；`POST /api/auth/login/email`
  走同一套 `issueWebSession`，与密码登录共享网页会话上限与 30 天有效期。
- 登录人机验证：`POST /api/auth/login` 在双档限流之后、校验凭据之前调 `auth.verifyCaptcha`
  （与注册 / 发信同一个函数），失败即 `400 captcha_invalid`；挑战**无状态**（HMAC 签名，不落盘，TTL 5 分钟），
  同一张票据在有效期内可重复使用，所以它抬高的是「每次尝试的解谜成本」，撞库仍由 `login`(10/min) +
  `loginWide`(40/10min) 兜底。`/api/auth/login/email` 不重复要求：发码那步已经验过人机 + 真实收信。
  前端由 `public/js/pow-autowire.js` 自动解题并回填隐藏输入框，`login.js` 提交时带上 `captchaId`/`captchaAnswer`。
- SMTP：`host/port/secure(ssl|starttls|none)/user/password/from/fromName/timeoutMs(3–60s)`；
  只有 `root` 可读写；`from`/`to` **保留填写的大小写**（只校验格式），账号邮箱才是小写归一化；
  失败统一回 502 `smtp_error` + `detail.stage`（connect/tls/greeting/ehlo/auth/mail_from/rcpt_to/data_*/timeout），
  未配置回 503 `mail_not_configured`；邮件为 `multipart/alternative`，HTML 版与站点同色值且零外链。
- 访问令牌 scope：普通用户只能选基础能力；admin/root 还可以显式选择 `admin`（默认自动带上），
  非管理员申请 `admin` 返回 400 `invalid_scopes`。
- 邀请码：一次性（`maxUses` 硬编码 1）、TTL 1–720h；**已用码只保留 10 分钟**（一个中周期，`USED_INVITE_RETENTION_MS`）
  就清掉 —— 码用过即失效，留着只会堆在列表里；`maxUses <= 0` 的码不算「用尽」（`inviteUsed` 早先会把 0 次当已用）。
  过期码 30 天后清理；管理员「撤销」已改为**直接删除**（`deleteInvite`，立即从列表/统计消失，历史 revoked 记录也会隐藏并清理）。
- 维护调度：`maintenance.status()` 除了 `lastRun` / `lastResult` 计数，还给 `lastTask`（最近一次被触发的任务名 +
  时间：`fast` / `medium` / `slow` / `manual:<task>`），后台「上次任务」不再永远显示「—」；手动任务的结果会回填
  `lastResult`；`runOnce('all')` 与自动中周期一致，也清公开目录孤儿条目（`prune-public-keys`）。
- body 上限：API 与中继均 1MB；超限 413 先冲刷后 drain 1s 再 destroy。
- 响应压缩（2.6.0）：静态资源按实体预压（≥1KB）；`/api/*` JSON ≥`VEIL_API_GZIP_MIN_BYTES`（默认 1024）
  且客户端接受 gzip 时压缩（`VEIL_API_GZIP=0` 关闭）；中继**非流式 JSON** 同上
  （`VEIL_RELAY_GZIP` / `VEIL_RELAY_GZIP_MIN_BYTES`）。**SSE 与媒体二进制永不压缩**，上游始终按
  `accept-encoding: identity` 拉取（否则 usage 解析不到）。压缩响应带 `Vary: Accept-Encoding`。
- 上游超时：连接 10s / 响应头 30s / 响应体 5min；响应体上限 64MB；3xx 不跟随；`accept-encoding: identity`。
- 上游地址归一：baseUrl 尾部或完整端点（`/v1/messages`、`/v1/chat/completions`、`/v1/responses`、`/v1beta/models/…`）
  里的版本段先剥掉再拼接；客户端 `/v1` 跟随节点版本（`/v2`、`/v4`、`/v1beta`），显式 `/v2`/`/v4` 覆盖节点版本。
- 上游 DNS 钉地址时双栈优先 IPv4；连接失败回 502 `stage`。
- SSRF 禁用段：127/8、10/8、172.16/12、192.168/16、169.254/16、0/8、100.64/10、::1、::、fc00::/7、
  fe80::/10、`localhost`/`*.localhost`；DNS 失败 fail-closed；结果缓存 60s。`VEIL_ALLOW_PRIVATE=1` 全放行。
- 不活跃（365 天）清理只扫 `role='user'`，判定用 `auth.lastActiveAt(user)` =
  `max(createdAt, lastLoginAt, lastProxyAt, lastCheckInAt)`：**账号年龄与最近活动两个变量都超过门槛才删**。
  只数 `lastProxyAt` 会把「注册后还没调用过中转」的账号当成「从未活跃」立刻误删（2026-11-16 就是这样删掉了一个
  注册 30 分钟、登录并签到过的账号 `0324`，后从 `veil.db-wal` 旧页镜像按行还原）。没有任何时间戳的历史记录
  不删（无从判断）。admin/root 永不清理；日志带 `ids`。阈值常量 `INACTIVE_DAYS_DEFAULT = 365`，
  自动维护（慢周期）与 `POST /api/admin/maintenance` 的 `cleanup-users` 共用。
- 公开 Key 目录：全站最多 500 条、单账号最多 50 条（超出 429 `too_many_publications`）；备注折叠空白后截断到
  120 字符；卡片最多带 12 个模型名（其余只给 `modelCount`）；条目 id 为 8B 随机 hex；已过期的 Key 不能再公开
  （400 `key_expired`），但过期条目的属主仍能看到并取消公开。额度只显示「设了上限」的维度，三项都 0 时 `unlimited`。
- 统计明细保留 30 天；`lifetime` 不修剪；`all` 窗口 totals 取 lifetime、series 取保留桶。
- 运行环境：Node ≥ 22.5（`node:sqlite` 下限），本仓库在 Node 24 上验证。
- **性能热路径（改动前先读）**：
  - 静态资源（2.6.0）：缓存条目带 `statExp`（默认 1s，`VEIL_STATIC_STAT_TTL_MS=0` 退回逐请求 stat），
    命中期间不 `fstat`；「identity/gzip × 200/304」四套响应头在 `loadStatic` 里预建，热路径只做分支选择。
    改文件后最多滞后 1s 生效（`server.test.js` 有 3 条断言守着）。
  - `logger` 持有常驻 fd（`writeSync` + `fstatSync` 判轮转），目录只 `mkdir` 一次；不要再改回
    每行 `mkdirSync + statSync + appendFileSync`（实测 33× 差距）。轮转判定**故意**每行 fstat：
    外部把日志顶过 10MB 后下一行必须立即轮转（`store.test.js` 有断言），纯内存计数器做不到。
  - `logger.ipHash` 与 `crypto-util` 的 slug 短摘要各带 4096 条有界缓存（同一 IP / slug 会反复出现）。
  - `auth.authenticate` 用随 users 缓存构建的 `Map<hash,{user,token}>` 做 O(1) 查找，命中后仍做一次
    等长 `timingSafeEqual`；索引先到先得（重复 hash 与旧双层扫描顺序一致），`writeUsers`/签名变化时重建。
    200 用户 × 2 令牌的基准：≈430µs → ≈40µs/次（令牌在列表末尾的最坏情况）。
  - `keyManager.idx` 同时维护 `byUser` 分桶：`listKeysByUser` / `countKeysByUser` 不再过滤整表；
    管理页 `/api/admin/users` 一次取全部计数（原 N+1）。
  - `getQuotaState` 的 `totalLimit` 归一化结果按对象身份缓存（WeakMap）；代理每请求不再重复
    Number 转换 + 正则归一化。`stats.refreshKeyPricing` 按 `store.signature('keys')` 跳过未变化的 30s 重读。
  - `proxy` 限流：TPM 窗口维护 running sum（`tpmUsed`），每请求不再遍历整窗（`w:0` 条目也不会放大判定）；
    rpm/tpm 的桶键每请求只拼一次。
  - 代理对上游 JSON 响应**惰性**解码：只有 `responseTranslate` / `modelList` 需要，或响应字节里出现
    `usage` 字面量时才 `toString('utf8')` + `JSON.parse`；媒体响应仍不做整包解码。同协议 SSE 用下标游标
    逐行消费（不再每行 `slice` 剩余缓冲），只有含 `usage` 的行才解析；单 chunk 的请求/响应体直接复用
    Buffer，不再 `Buffer.concat([one])` 复制。
  - 静态资源：`sendStaticEntry` 按 `accept-encoding` 原文 + 「是否有 gzip 实体」缓存协商结果（上限 64），
    语义（`gzip` / `*` / `q=0` / 大小写）不变；解析在 `lib/accept-encoding.js`，三处共用。
  - `stats.recordUsage`（每请求）：`require('./events')` 的引用已记忆化（原来每请求两次模块解析），
    每请求只取一次 `Date.now()`；`keyManager.getQuotaState` 同样记忆化 `require('./stats')`。
  - 代理 `sendJson` 与 server `sendJson` 都是「一次 `Buffer.from` → 用 buffer 长度写 Content-Length」，
    不再 `Buffer.byteLength(string)` + `end(string)` 编码两遍。
  - TPM 估算惰性化（2.6.0）：`pickLimit(tpm, 默认) === 0`（显式不限）时不算
    `estimateInputTokens`（100KB 体 ≈39µs/次）；`tpm > 0` 时行为与之前完全一致。
  - `bignum.addInt` 对 ≤15 位规范整数、`addDecimal` 对整数 ≤6 位且小数 ≤9 位的规范金额走 Number 定标加法，
    结果与竖式逐字节一致，超范围自动回退；`bignum.test.js` 的随机对照必须保留。
  - 客户端 IP 解析（2.2.5）：常量 CIDR 与可信 CIDR 在模块加载时预解析（IPv4 预计算掩码），
  归一化结果与公网判定各有 4096 条有界缓存（超了整表清空，与 logger.ipHash 同策略），
  同一请求只解析一次（``req.__edgeIp``，鉴权/限流/日志共用）。CF 入口单次解析
  60.7µs → 2.1µs（``isPublicIp`` 54.2µs → 0.8µs），静态资源请求在非严格模式下完全不解析。
- 前端：``ui.esc`` 单遍正则、`fmt.int` 手写千分位、`countUp` 可取消；`app.js` 的顶栏/页脚按生成串
    记忆化（抽屉打开时强制重建），认证路由的 `loadView` 与 `ensureMe` 并行；`pow-autowire` 的
    MutationObserver 在没有待解挑战时直接返回。视图侧：模型池改 Set 去重、切黑白名单不重建复选框、
    dashboard 动作后的多个刷新并行、管理页兑换码计数只算一次。

## 6. 测试

`node test/run-all.js`（每套独立 `VEIL_DATA_DIR`，互不污染），共 31 个套件 / 2161 条断言，全套约 35 秒。

**测试进程的两条硬约束（2026-11-17 事故后加，别删）：**
1. **必须屏掉线上的边缘监听**：这台机器的 shell 环境里带着
   `VEIL_EXTRA_LISTENERS=frp-proxy@127.0.0.1:7391` 与 `VEIL_EDGE_PROFILE=cloudflare`，
   子进程原样继承的话，任何 `startServer()` 都会去绑生产的 7391，线上日志刷
   `edge_listener_failed`。所以 `test/helpers.js` 与 `test/run-all.js` 都把
   `VEIL_EXTRA_LISTENERS` 强制置空；要测多入口的用例（`edge-ip.test.js`）自己传
   `opts.extraListeners` 且端口用 `0`。
2. **必须有超时**：`run-all.js` 给每个文件 180s 上限（`VEIL_TEST_TIMEOUT_MS` 可调），超时用
   `taskkill /T /F` 杀掉整棵子树；同时监听 `child.on('error')` —— 只有 `'close'` 时，
   一次 spawn 失败（管道受限 / EPERM）会让套件永远等下去。事故实况：2026-11-16 起套件挂了
   23 小时，期间那个卡住的测试进程一直占着 7391，之后每次重启服务都报 EADDRINUSE。

| 套件 | 覆盖 |
| --- | --- |
| `adapters.test.js` | 路径探测 / 12 方向互译（含 Responses） / SSE 状态机 / usage 协议隔离与缓存扣除 / 跨协议往返不翻倍 / 结束原因 / shim |
| `api.test.js` | 契约、守卫、402/413/429、令牌 lifecycle、静态路由、安全头、gzip/ETag、模型策略 403、`reset-usage`、兑换码全流程 |
| `auth.test.js` | 初始化（root 用户名自选/缺省）、验证码、邀请码扣费、登录摘要、scope、签到并发、角色级联、365 天清理、已用邀请码清理、令牌迁移 |
| `bignum.test.js` | 归一化、进位、超 2^53 精确、300 组随机与 BigInt 参照对比、比较、金额 9 位小数、200 组随机定点对比 |
| `crypto.test.js` / `crypto-async.test.js` | 同步/异步加解密、篡改、缓存命中、口令与令牌哈希 |
| `flow.test.js` | 端到端：注册→积分→建 Key→中继（同/跨协议/流式）→统计→管理→维护 |
| `frontend-api.test.js` | 30 秒身份缓存、退出/切换账号/跨标签页令牌隔离、旧成功响应与旧 401 不污染新会话、设备指纹与 `X-Veil-FP` 注入 |
| `ratelimit.test.js` | 加权拒绝计数、精确窗口边界、批量过期清理与存活桶保留 |
| `frontend-static.test.js` | 页面存在、脚本语法、id 一致性、零外链、模型范围/价格/兑换码入口、内部用语扫描 |
| `integration-a/b.test.js` | 加密闭环、SSRF、跨协议、落盘、角色闭环、365 天级联、并发记账、前端无内部账号名 |
| `mail.test.js` | 内置假 SMTP：配置权限（仅 root）与校验、口令封装、测试邮件、HTML/纯文本双版本、注册强制邮箱验证码、冷却/试错上限/一次性、绑定·换绑·解绑、邮箱找回密码（令牌全量吊销）、邮箱或验证码登录、静默跳过、502 阶段映射、关闭后回到邀请码注册 |
| `client-ip.test.js` | IP 字面量/CIDR/公网判定、direct 忽略头、CF 只读 CF-Connecting-IP、CF 头缺失/非法/不可信对端、frp 聚合、frp-http 右起取法（含伪造成最左项）、frp-proxy 注入、IPv4-mapped 归一 |
| `edge-ip.test.js` | 三个入口并存、旧 ipLimit 不再拦请求、Key 维度仍生效、日志按真实 IP/聚合身份分别记账 |
| `frp-terminator.test.js` | PROXY v2 IPv4/IPv6、v1、无头（裸 TLS/HTTP）、半包、垃圾输入 |
| `keys.test.js` | SSRF 表、创建校验、落盘形态、解析、限额、配额（token/金额/调用次数）、reveal、续期、同步、模型策略、价格字段（按量/按次）归一化、重置用量、清理、降级 |
| `key-lookup.test.js` | 地址解析各种写法（完整/站内/用户名+slug/纯 slug/领取链接/三段式/引号与查询串/非法与超长）、普通 Key 的登录与属主校验（401/403/404）、过期 Key 仍报「已过期」、红包授权地址匿名可查且带份额、两段式截断提示、红包编号对不上、领取链接视图、返回体不含 slug/上游地址/原始 Key |
| `maintenance.test.js` | 中周期令牌/邀请码清理、状态计数、幂等、手动任务 |
| `proxy.test.js` | 预检、直通、Key 维度限流、IP 维度已停用、TPM、配额（token/金额/调用次数）、双向互译、Responses 互译（JSON/SSE）、非 /v1 版本段转发、完整端点地址、混合 usage 不重复记缓存、媒体（大图/multipart/音频/视频/跨协议透传）、上游 HTML 拦截（正文不透传/带 upstreamStatus）、text-plain 仍透传、故障映射、记账、损坏密文、中继 JSON 按需 gzip（内容不变 / `q=0` 不压 / SSE 不压）、分片切割的同协议 SSE 记账 |
| `redeem.test.js` | 生成（面额/次数/期限校验）、权限、16 hex 形态、每人一次、次数与有效期、不限次/永不过期、撤销、我的记录 |
| `public-keys.test.js` | 公开目录：匿名可读、凭 slug 只公开自己的 Key、幂等更新、备注截断、剩余额度口径（按用量下降 / 关闭后 `quota:null`）、越权 403、过期 Key 隐藏但属主可取消、删除 Key 联动、孤儿清理、落盘不含上游地址与原始 Key |
| `server.test.js` | 起停、404/405/413、守卫契约与 root 令牌 admin scope、静态穿越、gzip 禁用/通配/大小写、分实体 ETag/弱比较、404 不误返回 304、静态 stat 缓存 TTL、API JSON 按需 gzip（解压逐字节相等 / `q=0` 不压） |
| `secret.test.js` | `.secret` 生命周期（2.6.0）：缺失生成与原子落盘、大小写按原文、非法内容抛 `secret_corrupt` 且不覆盖、异常不含内容、crypto-util/logger 同源 fail-closed、`VEIL_SECRET_RECOVER=1` 备份+重建、启动守卫拒绝启动且提示可操作 |
| `smoke.test.js` | Node 版本门槛（≥ 22.5）与 `node:sqlite` 可读写 |
| `events.test.js` | ticket 一次性/过期、订阅与按用户+管理员隔离推送、连接上限、关闭清理、shutdown |
| `stats.test.js` | 三 scope、lifetime、窗口/序列、成本未知、按量（输入/输出/缓存）+ 按次计费、恢复、修剪、purge、计数 |
| `store.test.js` | SQLite 落盘（无 JSON 文件）、TEXT 类型、签名递增、并发写、循环引用拒绝、旧 JSON 导入与归档、日志脱敏/轮转、ipHash |

不要删除「失败即回归」的断言；改动契约时同步改对应套件。

## 7. 已知边界 / 后续可做

- **2026-11-17 23:40 服务无声消失（未解之谜 + 教训）**：node 进程直接没了 —— `data/service.log` 里没有 JS 异常栈，
  Windows「应用程序错误」事件也没有记录，`service.pid` 还留着旧值（说明没走 `stop.bat`）。同一时段火绒
  （Huorong HIPS，`HipsDaemon`）的日志库 `C:\ProgramData\Huorong\Sysdiag\applog.db` 在 23:44:19 有写入，
  推断是 HIPS 直接 TerminateProcess。站点因此趴了约 6 分钟。
  **当时装过一个看门狗**（`tools/veil-watchdog.cmd` + 计划任务「VeilRelay watchdog」，每分钟 `netstat` 查 7301，
  没在监听就用 `start-silent.vbs` 拉起并写 `data/watchdog.log`；实测被杀后 4.7 秒恢复）。**用户随后要求移除，已删干净**
  （任务与两个脚本文件都不在了，别再来找）。若要恢复这条兜底，逻辑就是上面这段。
  建议：把 `L:\VeilRelay\` 与 `node.exe` 加进火绒的信任区，否则同类「无声消失」还会复发；排查时先看
  `data/service.pid` 与端口是否对得上，再看 `data/service.log` 有没有异常栈（没有栈 ≈ 外部终结，不是代码崩）。
- 本轮修复（2.3.8）：竖屏阅读。
  - `.tbl--stack` 的移动端布局：标签固定一列、值左对齐折行（原来两端对齐会把长值挤到右边，从单词中间断）。
    这条规则在 `veil.css`，所有堆叠表格（文档、后台、控制台）共用。
  - 文档目录竖屏改胶囊条 + 换行、不吸顶；代码块 `pre-wrap`；`docs-guide` 的长路径补 `<wbr>`。
  - 线上核对：`/docs/guide` 在 7301 与 frp 7391 两个入口都返回 200 外壳（带浏览器 `
    Accept: text/html` 与 `Sec-Fetch-Mode: navigate` 亦然），服务端不存在该路径的 404；若仍有 404 属缓存/前置代理。
- 本轮修复（2.3.7）：清理链路。
  - **已用邀请码不自动清理**：保留窗口是 24 小时（`USED_INVITE_RETENTION_MS`），而中周期 10 分钟跑一次，
    于是「用过的码」在列表里挂一整天，看起来像没在清理。现改为 10 分钟（一个中周期）内必定消失；
    想回看「谁用了这枚码」看 `users.invite_code`（注册时已记在账号上）。
  - `inviteUsed()` 的 `maxUses` 取 `|| 1`：`maxUses = 0`（不限次）会被算成「已用尽」，逾期即被误删 —— 已修，
    后台「N 枚可用」同口径。
  - 后台维护卡片「上次任务」永远是「—」：`status().lastResult` 里没有 `task` 字段。现在 `status()` 给
    `lastTask`（`fast` / `medium` / `slow` / `manual:<task>` + 时间），手动结果也回填 `lastResult`，
    卡片还多了一行「上次结果」（把计数翻成人话）。
  - `runOnce('all')` 漏了自动中周期里的 `prune-public-keys`（手动「清理全部」不清公开目录孤儿）—— 已补。
  - 回归：`maintenance.test.js` 增「刚用的码再留一轮 / 1 小时的码要删 / 不限次码保留 / 清理全部清孤儿 /
    lastTask 与 running 状态」，共 19 条；`auth.test.js` 邀请码窗口断言同步。
- 本轮修复（2.3.6）：不活跃清理误删。判定从「只看 `lastProxyAt`」改为「账号年龄 + 最近活动」两个变量
  （`auth.lastActiveAt` = `max(createdAt, lastLoginAt, lastProxyAt, lastCheckInAt)`），并补了「只登录过」「刚注册」
  「364 天前调用过」「无时间戳旧记录」四个回归断言。清理日志现在带 `ids`；admin 用户列表多给 `lastLoginAt` /
  `lastActiveAt`，后台列名「最后登录」→「最后活动」。
  - 恢复记录：误删发生在 `2026-11-16T06:27:55Z`（管理员手动 `task=all`），被删账号 `u-e951e5883de3101b`（`0324`）。
    从 `data/veil.db-wal`（4.2 MB，未 checkpoint）里按 WAL 帧 → 表叶子页 → 单元格 → 记录反解出完整行
    （用户名 / scrypt 口令摘要 / 邮箱 / 积分 / 邀请码 / 时间戳 / 网页会话），已原样写回 `users` 表；
    恢复前整库快照留在 `data/backup-20261116-145554/`。
  - 取证脚本是临时的（`%TEMP%\veil-*.js`，不进仓库）；仓库里只留 `scratch/restore-0324.js` 作为这次恢复的凭据。
  - 教训：清理这类不可逆动作，日志必须带可定位的 id；判定必须有「年龄 + 活动」两个变量，不能只看一个字段。
- 本轮新增（2.3.5）：登录人机验证。密码登录 `POST /api/auth/login` 与注册 / 发信共用 `auth.verifyCaptcha`；
  `/login` 密码表单新增 `#login-pw-captcha-*` 复选框块，`pow-autowire.js` 的 `PAIRS` 增加一对自动解题；
  注册成功后自动登录会复用刚过的那道挑战（初始化模式现取一道并就地解 PoW）；
  `.captcha` 组件样式统一放到 `veil.css` 的「6b. 人机验证」段（登录 / 注册 / 找回密码共用）。
  - 脚本调用须知：登录不再能「用户名 + 密码」直接换令牌，必须带 `captchaId` + `captchaAnswer`
    （`test/helpers.js` 的 `loginCaptcha()`、`scratch/*.js` 都有 Node 侧解法）。
  - 有意为之：`/api/auth/login/email` 不重复要求人机验证 —— 发码那步已验，且用户取信可能超过挑战 TTL。
  - 挑战无状态可复用（设计沿袭注册），单张票据在 5 分钟内可多次使用；真正的爆破刹车仍是双档限流。
- 本轮新增（2.3.4）：「公开 Key」页 `/public` 与 `lib/public-keys.js`。
  - 公开是显式动作：只有属主凭 slug 提交过的条目才出现在目录里（slugHash 比对，等价于「知道 slug」），
    重复提交是幂等的更新；`PATCH` 只改 `note` / `showQuota`，换地址要重新公开。
  - 剩余额度按需公开：`showQuota` 关掉后接口直接回 `quota: null`，前端不渲染额度块；只展示设了上限的维度。
  - 失效兜底三层：`DELETE /api/keys/:id` 同步 `removeForKey`；读取时按 `keyId` 回查 Key 记录（记录没了就隐藏）；
    中周期（10min）`pruneOrphans` 清孤儿条目 —— Key 索引损坏（`listKeyIds()` 返回 `null`）时**不删任何东西**。
  - 视觉：卡片两列（≥1100px），baseurl 一行 + 复制按钮，`/v1`、`/v1beta` 收进默认折叠的 details；
    「我公开的」是一条带状态的横条（公开中 / 已过期），不重复渲染卡片。
  - 仍未做：公开目录没有分页与排序选项（上限 500 条，靠搜索过滤）；也没有「按模型 / 按剩余额度」筛选。
- 本轮把执行反馈统一到顶部横幅：`VeilAPI.toast` 现在只有一条渲染路径（见第 8 节），右下角 `.toasts` 容器
  与其样式已删除（`index.html` 的 `#toasts` 一并移除）；弹窗里的 `.msg` 仅保留字段级校验。
- 本轮修复：新增 OpenAI Responses 协议（请求/响应/SSE 三向互译）与非 /v1 版本段自动识别；客户端 `/v1`
  自动跟随节点版本（`/v2`、`/v4`），上游地址可直接填完整端点（如 `/v1/messages`、`/v4/messages`）；
  root 管理守卫同时要求 `admin` scope；认证维护读改写全程持锁，异步密码校验后的提交重新核对凭据；静态 gzip/ETag 协商及资源 404；Gemini 流端点识别和 SSE usage 聚合/目标协议重建；前端用户缓存 30 秒 TTL 与令牌隔离；限流清理批量删除过期前缀。
- 本轮性能优化（要求零行为、零视觉变更）：`auth.authenticate` 改为 O(1) 摘要索引（最坏情况 200 用户
  ≈430µs → ≈40µs/次）；`keyManager` 增加 byUser 分桶，`/api/admin/users` 一次取全部 Key 计数（消 N+1，
  实测 ≈2× 吞吐）；代理侧惰性 JSON 解码、同协议 SSE 游标逐行、TPM running sum、单 chunk Buffer 复用、
  `totalLimit` 归一化缓存；`stats.refreshKeyPricing` 按签名跳过未变化的 30s 重读；`store.write` 去掉
  「校验后 JSON.parse 深拷贝」（400 用户整表写 ≈25% 提速）；静态 `accept-encoding` 协商缓存（≈10% 吞吐）；
  前端 `esc` / `fmt.int` 单遍实现、`countUp` 可取消、顶栏页脚记忆化、认证路由并行取视图、弹窗监听器泄漏修复、
  `pow-autowire` 空挑战短路、视图侧 Set 去重与并行刷新。
  验证方式：21 套件 1364 断言全过；同一份数据库副本上 40 个接口用例响应逐字节一致（只排除
  uptime/memory/启动时间等实时指标）；9 条路由 × 桌面/移动两档宽度的 DOM 归一化后逐字符一致、截图
  0 像素差异（admin 的实时指标截图只比 DOM）；主题切换/抽屉换页/时间窗/弹窗/筛选/未登录深链的交互观测值一致。
  （本轮把文档拆成 6 页后路由总数变为 14 条，上述「逐字节一致」是拆分前的基线。）
- 本轮文档分页导航（2.3.1）：`docs.js` 的 `renderPages` 输出「`p.docs__nav-title`（文档）+ `nav.docs__pages-list`」，
  每页一个 `<a>`，内含 `docs__pages-n`（序号 01–06，桌面端显示）与 `docs__pages-k`（页名）。桌面端（≥980px）
  为常驻纵排：列表 `border-top` + 每行 `border-bottom` 做分隔、每行留 2px 透明左边框、当前页点亮成 `--accent`，
  行间距 0 靠分隔线切块；移动端为 `repeat(2, minmax(0,1fr))` 的两列卡片（边框 + `--r-sm`，当前页整圈强调色 +
  `--accent-soft`）。**禁止退回抽屉或横向滚动胶囊**：抽屉收起时「文档」与当前页会连成一句，展开又是一排没有间隔
  的文字，这正是 2.3.0 的观感问题。同轮把 `app.js` 的 `loadCss` 也拼上 `?v=<VIEW_VERSION>`（原来视图 CSS 没有版本
  串，改样式后浏览器可能还用旧缓存）。
- 本轮文档多页化：`/docs` 只留总览（快速开始、托管地址与 slug、按主题继续），其余正文按主题挪到
  `/docs/guide`、`/docs/pricing`、`/docs/account`、`/docs/api`、`/docs/security`；`docs.js` 用 `PAGES`
  生成分页导航与上一篇/下一篇，本页目录改为按片段里的 `h2[id] / h3[id]` 自动生成（移动端只列 h2），
  `/docs#api`、`/docs#security` 这类旧链接由 `ALIAS` / `sections` 兜底跳到对应页；服务端新增
  `/api`、`/api.html` → 301 `/docs/api`（`redirect()` 统一带安全头 + `no-store`），外壳里新增
  随路由改写的 `<link rel="canonical">`。
- 密钥页「新建 Key」弹窗的字段分组：默认只露出 slug / 协议 / 上游地址 / 上游 Key / 有效期 / 备注；
  「模型范围（黑白名单 + 模型名单）」与「限流与总量额度」各自是一段默认折叠的 `details.kc-advanced`，
  「调用后自动延期」开关固定放在表单最底部（提交按钮上一行）。折叠不影响提交——`#kc-policy-mode`
  与 `#kc-models` 里的勾选在关闭状态下仍会被 `openCreate` 读进 `modelPolicy`。
- 前端无 E2E 框架（保持零依赖），回归靠 `scratch/` 下的 CDP 脚本：`ui-seed.js`（隔离实例造数）、
  `ui-compare.js`（抓 DOM + 截图）、`ui-verify.js` + `png-diff.js`（归一化与像素比对）、`ui-interact.js`
  （真实点击序列）、`ui-login-check.js`（登录页「密码 / 邮箱验证码」同一时刻只显示一套 + 可切换）、
  `docs-nav-shot.js`（文档分页导航的盒模型 + 桌面/平板/窄桌面/移动/深色截图，改导航必看）、
  `backend-seed.js` + `api-probe.js` + `api-compare.js`（接口响应对比）、
  `fake-models-upstream.js` + `seed-fetch-test.js` + `ui-fetch-check.js`（模型范围/价格「拉取模型」端到端）、
  `bench-*.js`（store/auth/http/relay/int 微基准）。这些脚本不进生产路径，也不被 server.js / public 引用。
- 静态资源缓存与版本串：`index.html` 对 `veil.css` 与核心脚本带 `?v=<版本>`，`app.js` 的 `VIEW_VERSION`
  给视图模块**与视图 CSS**（`loadCss` 拼同一个串）用；**改过 `public/**` 的 CSS/核心脚本、`views/*.js` 或
  `css/views/*.css` 时必须同步改对应版本串**，否则浏览器可能拿旧样式/旧模块配新片段。登录页的两套表单由
  「HTML `hidden` + 全局 `[hidden]` 规则 + `login.js` 的 `showForm()`」三重保证只显示一套，不要只在片段里写
  内联 `display:none`（旧模块不会清除它）。
- ~~待处理的密钥文件恢复风险~~（2.6.0 已修）：`.secret` 收敛到 `lib/secret.js` 唯一入口，
  内容非法时**抛错并拒绝启动**（原文件不动），只有 `VEIL_SECRET_RECOVER=1` 才备份成
  `.secret.bak-<时间戳>` 后重建。`test/secret.test.js` 21 条守着这条不变式。

- 单进程假设：WAL 允许读写并发，但进程间无业务锁；多实例共写同一目录仍可能 `busy` 或互相覆盖，
  需外部协调（或换单写队列）。
- ~~`stats.flush` 每次全量替换 `stat_buckets` / `stat_lifetime`（DELETE + 重插），桶多时写放大~~：
  2.5.9 已改为增量 UPSERT（线上规模实测 43ms/flush → p50 1.0ms，全量重写保留为 `flushAllState()`）。
- `stats` 的 `lifetime` 与 `redeem_uses` 都不修剪（随用户/Key/兑换数增长），长期需要归档策略。
  删除与过期清理**故意保留** `k:<id>` 的 lifetime 行（平台/用户累计、账单核对、滥用追溯都要用），
  所以「Key 数量」不再等于「lifetime 行数」；确实要抹掉某条 Key 的历史，直接调 `stats.purgeKey(keyId)`
  （内部函数，不对外暴露接口；`/api/stats/keys/:id` 仍要求 Key 存在才返回，不存在时 403）。
- ~~`crypto.test.js` 用同步 scrypt，单文件 ~45s~~（2.6.0 已修）：该文件在本进程把 `crypto.scryptSync`
  的 N 临时降到 1024（生产的 `lib/crypto-util.js` 不动，断言一条不减），单文件 30s → 1.2s，
  全套 87s → ~35s。`crypto-async.test.js` 覆盖异步路径与真实参数。
- 邀请码/积分仅有 `inviteCode` 记录注册来源，未做「谁邀请了谁」的树状统计。
- 派生密钥缓存明文驻留内存（`VEIL_SCRYPT_CACHE=0` 可关）；无密钥轮换机制。
- 上游 3xx 不跟随（安全取向）；某些区域化端点可能依赖重定向。
- 无 WebSocket 中继；仅 HTTP/SSE。
- 跨协议互译的 SSE 待处理缓冲已有硬上限（2.6.0：`VEIL_SSE_PENDING_MAX`，默认 8MB、最小 64KB）。
  `core.js` 的 translator 必须保留未成行的数据才能生成输出，上游持续不发换行时旧实现会随流无限增长；
  超限现在**主动发一个正常结束帧**（客户端看到「正常结束」而不是半截 JSON），后续字节读出即丢。
  正常上游按行发送、单事件远小于上限，不会误伤（`adapters.test.js` 有「正常长流不被误伤」断言）。
  同协议旁路仍是 1MB 上限（只影响 usage 旁路，不影响响应字节）。
- 前端无 E2E（无浏览器依赖），靠静态约束 + 上面的 `scratch/ui-*.js` CDP 脚本。
- 游乐场只用「用户名 + slug」拼托管地址，不再需要 Key ID；默认用户名是当前账号，也可填别人的用户名。
  「获取列表」直接 `GET /u/:user/:slug/v1/models`（404 时回退 `/v1beta/models`），只填本页 datalist，
  不写 Key、不需要 `keys:write`。
- 日志仅保留 `.1` 一档，无压缩/归档。
- 旧 JSON 归档目录不会自动清理，确认无用后需手工删除。

## 8. 约定

- 中文注释；`'use strict'` 置顶；不引入任何 npm 包。
- 业务失败抛 `Error` 且 `err.code = HTTP 状态码`；守卫先写响应再返回 null。
- 任何写操作走 `store.write`（或 `lib/db` 提供的集合/事务接口）；不要直接 `fs.writeFile` 数据文件。
- 只增计数必须用 `bignum` 的字符串 API 累加；只有「单请求内的小整数乘法」可以用 Number。
- 新增落盘字段必须可缺省（`rowTo*` 容错 + 默认值），旧库仍能跑；新增 `app_keys` 列要写进 `SCHEMA` 并考虑历史行为空。
- 新增接口/字段同步更新 `README.md`、`public/views/docs*.html` 与对应测试；用户可见文案不写死端口、主机、账号名与绝对路径。
  文档加页要同时改三处：`public/js/views/docs.js` 的 `PAGES`（分页导航 + 兜底锚点表）、
  `public/js/app.js` 的 `ROUTES`（`view: 'docs'` + `frag: 'docs-xxx'`）、`server.js` 的 `SPA_ROUTES`，
  并补一条 `test/frontend-static.test.js` 的 `DOCS_PAGES`，否则该页在服务端会被判成 404 外壳。
- **新增普通页面**（非文档）要同时改：`public/js/app.js` 的 `ROUTES`（`nav` 键决定顶栏高亮）与 `NAV`、
  `server.js` 的 `SPA_ROUTES`、`test/frontend-static.test.js` 的 `VIEWS`；视图 CSS 用 `css: '<name>'` 声明，
  `VIEWS` 与 `css/views/*.css` 的数量必须一致（该套件会逐文件核对）。
- **执行反馈只走顶部横幅**：视图里一律 `U.toast(msg, isError, 'ok'|undefined)`，不要自己造浮层或右下角提示；
  弹窗内的 `.msg` 只用于字段级校验（错因紧贴输入框）。改 `public/js/api.js` 的 toast 就等于改全站反馈样式，
  横幅语气由 `.banner--error / --ok / --info` 决定（见 `public/css/veil.css`）。
- **人机验证只走一套**：需要人机验证的表单在片段里写 `.captcha` 结构（`id="<前缀>-captcha-q"` / `-a` / `-refresh`），
  并把这一对 id 加进 `public/js/pow-autowire.js` 的 `PAIRS`（否则挑战不会自动解、答案框永远是空）；
  服务端一律调 `auth.verifyCaptcha(captchaId, captchaAnswer, captchaEnv)`，失败回 `400 captcha_invalid`。
  新增受保护的动作要同时考虑 `test/helpers.js` 的 `captchaBody()` / `loginCaptcha()` 与 `scratch/*.js` 的登录路径。
- 测试新增文件命名 `*.test.js`，用 `test/helpers.js`（自动独立数据目录）。
- **pepper 只能从 `lib/secret.js` 取**：任何新代码都不要自己 `readFileSync(data/.secret)`，
  更不要「读不到就生成并覆盖」；非法内容的唯一正确反应是抛错（fail-closed）。
- **压缩协商只能走 `lib/accept-encoding.js`**：不要在各处另写一份 Accept-Encoding 解析；
  新增可压缩响应时记得带 `Vary: Accept-Encoding`，并且**流式（SSE）与媒体二进制永不压缩**。
- **性能改动必须带同机 A/B 数据**（同一进程/同一参数，或 `scratch/bench-*.js`），
  不接受「看起来更快」。反面例子见 2.6.0 第 ⑨ 条：字节版 SSE 旁路直觉更省分配，实测慢 3–5 倍。
  改热路径前先看第 7 节「性能热路径」。
- 仓库文件统一 **UTF-8（无 BOM）**。Windows 下不要用默认 GBK 的 `Get-Content`/`Set-Content`
  往返修改含中文的 `public/**` 文件（会把 UTF-8 解成乱码、甚至吃掉相邻的 `<`/`>` 导致标签损坏）；
  用编辑器或显式 UTF-8 读写。改完 `public/index.html` 这类外壳务必跑 `frontend-static.test.js`
  （它会检查 title/desc/skip 链接等结构）。