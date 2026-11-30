# VeilRelay 重构交接文档（前端 SPA + 服务端安全修复）

> 写于本轮会话结束。给接手的新会话：先读 §0–§2，再按 §7 的优先级继续。

---

## 0. 一句话现状

- **服务端安全修复：已完成并实测生效**（越权改 Key、slug 爆破、信息泄露、改密吊销、邀请码撤销等）。
- **前端 SPA 骨架：已完成**（外壳/路由/主题/图标/设计系统）。
- **视图：6/9 完成**（home、login、register、docs、keys、notfound）。
- **缺 3 个视图**：`/dashboard`、`/playground`、`/admin`（admin 只有 html 片段，缺 js/css）。
- **测试套件：717 通过 / 13 失败**，失败项全部是"断言旧行为/旧设计系统"，不是新代码崩溃（明细见 §5）。

---

## 1. 运行、验证、取数

### 启停服务（工作区根目录）
```bat
cmd /c stop.bat                       :: 按 data\service.pid + 端口停
cscript //nologo start-silent.vbs     :: 静默启动，日志 data\service.log，PID 写 data\service.pid
```
健康检查：`GET /api/health` → `{"ok":true,"uptime":n,"ts":...}`（**刻意不含版本号**）。

### 前端自测（截图 + 控制台 + 布局审计）
脚本不在仓库里，在 `%TEMP%\vr\qa.js`（Node + headless Edge + CDP，零依赖）：
```powershell
node %TEMP%\vr\qa.js --path /keys --name keys-light --theme light --width 1440 --height 900 --token <TOKEN>
```
输出 JSON 字段：`errors[] / warns[] / ready / veilError / viewLen / contentHeight / audit{overflow, smallText, tinyTargets, contrast, scrollW, vw}`。
截图写到 `%TEMP%\vr\<name>.png`。合格标准：`errors: []`、`overflow: []`、`contrast >= 7`、`ready: true`、`scrollW <= vw+1`。

> 需要登录的页面（/dashboard /keys /admin）用 `--token` 注入 localStorage 里的 `veil.token`。
> `?theme=light|dark` 可强制主题（index.html 的 boot 脚本支持），用于双主题截图。

### 取 token（PowerShell 下 curl 传 JSON 必须走文件，直接内联会被吃掉引号）
```powershell
'{"username":"pt_tester","password":"Pt!Test2026#x"}' | Set-Content -Encoding ascii body.json
curl.exe -s -X POST http://127.0.0.1:7301/api/auth/login -H "content-type: application/json" --data "@body.json"
```

### 测试套件
```powershell
node test\run-all.js
```

---

## 2. 架构与文件地图

```
public/
  index.html          唯一外壳：主题 boot、#progress、#nav、#view、#footer、#toasts
  js/app.js           SPA 核心：ROUTES 表、软导航（拦截 <a> / History / 悬停预取）、
                      主题（系统/用户/ViewTransition 圆形揭示）、顶栏+抽屉+页脚、视图 mount/cleanup
  js/icons.js         VeilIcons.get(name,size)（线性图标，stroke=currentColor）
  js/api.js           window.VeilAPI（请求封装，未改）
  js/ui.js            window.VeilUI（esc/fmt/modal/toast/copy/qs/randomSlug/emptyState/skeleton…，未改）
  css/veil.css        设计系统：令牌 + 共享组件（**视图不得改它**）
  views/<name>.html   视图片段（只含要放进 <main id="view"> 的内容）
  js/views/<name>.js  export default { title, css?, mount(root, ctx) → cleanup? }
  css/views/<name>.css 该视图专属样式（声明了 css:'<name>' 才会加载）
```

**视图契约**
- 片段里**禁止** `<html>/<head>/<body>/<nav>`、`<script>`、`<style>`、页脚。
- `mount(root, ctx)` 可 async，返回清理函数（定时器/document 监听必须释放）。
- `ctx = { me, isAdmin, path, query, hash, navigate, refreshMe, refreshShell }`。
- 动态字符串一律 `U.esc()`；`/dashboard /keys /admin` 的登录守卫由路由层负责（`ctx.me` 一定有值）。

**服务端 SPA 路由**（`server.js`）
- `SPA_ROUTES` 集合 + `sendSpaShell()`：无扩展名路径一律回 `index.html`——已知路由 200，未知路由 404（前端渲染 notfound 视图）。
- `/views/*.html` 直出（已豁免 `/x.html → /x` 的 301 规则，只对根级 html 生效）。

**主题**：`localStorage['veil.theme']`；没有则跟随系统；`?theme=` 可临时强制；切换用 View Transition 圆形揭示，不支持时降级为 300ms 颜色过渡。

---

## 3. 视图状态表

| 路由 | 片段 | 模块 | 样式 | 产物来源 | 状态 |
|---|---|---|---|---|---|
| `/` | `views/home.html` | `home.js` | `home.css` | 子代理 A（重发） | ✅ 三条 QA 全绿（19.67/17.7 对比度） |
| `/login` | `views/login.html` | `login.js` | `login.css` | 主会话 | ✅ 已截图验收 |
| `/register` | `views/register.html` | `register.js` | `register.css` | 子代理 C（中断，仅完成注册） | ✅ 实测无报错，交互未逐项验收 |
| `/docs` | `views/docs.html` | `docs.js` | `docs.css` | 子代理 B（中断，产物完整） | ✅ 24.9KB 内容，锚点 `#quickstart/#security/#api` |
| `/keys` | `views/keys.html` | `keys.js` | `keys.css` | 主会话（接手原代理） | ✅ 登录态 QA 通过 |
| 404 | `views/notfound.html` | `notfound.js` | `notfound.css` | 主会话 | ✅ |
| `/dashboard` | ✗ | ✗ | ✗ | 子代理 D ×2 全部失败 | ❌ **未开始** |
| `/playground` | ✗ | ✗ | ✗ | 子代理 C 未轮到 | ❌ **未开始** |
| `/admin` | `views/admin.html`（12.8KB） | ✗ | ✗ | 子代理 E（中断，只写了片段） | ❌ **缺 js/css，片段需复核** |

**实盘验证（最近一次 QA，全部 1440×900 未登录/带 token）**

| 路由 | errors | viewLen | 结论 |
|---|---|---|---|
| `/` | `[]` | 12469 | 正常 |
| `/register` | `[]` | 4768 | 正常 |
| `/docs` | `[]` | 24926 | 正常 |
| `/keys`（登录态） | `[]` | 4169 | 正常 |
| `/playground` | 404 `/views/playground.html` + `/js/views/playground.js` | 187 | 缺视图 |
| `/dashboard` | 404（同上） | 186 | 缺视图 |
| `/admin` | 非管理员被重定向到 `/dashboard`，再 404 | 186 | 缺视图 + 无管理员账号 |

旧页面仍在 `public/*.html`（dashboard/playground/admin/keys/login/register/docs 的旧版混在一起），是**功能事实来源**，迁移完再删。
⚠️ 旧首页源码已随 `index.html` 被覆盖而丢失，只剩截图 `%TEMP%\vr\shot_home.png`。

---

## 4. 服务端改动清单（已生效，勿回退）

| # | 位置 | 改动 | 目的 |
|---|---|---|---|
| 1 | `lib/key-manager.js` `locateBySlug(keyId, slug, callerUser)` | 增加**属主校验**（403 先于解密） | 修「任何登录用户凭别人 slug 就能改别人 Key」（PATCH / refresh / pricing / sync-models） |
| 2 | `lib/proxy.js` | 中继失败限流：`slugGuess` 20 次/60s + 60 次/10min，**只统计失败的 slug** | 阻断口令爆破；正常流量不受影响 |
| 3 | `lib/crypto-util.js` | 新增 `validateNewSlug`（12–60 位），仅用于**新建** | 老 Key（5–11 位）仍可续期/查看/删除 |
| 4 | `server.js` `GET /api/auth/register-admin` | 只返回 `{needsInit}` | 不再泄露 root 用户名 |
| 5 | `server.js` `GET /api/health` | 只返回 `{ok, uptime, ts}` | 不泄露版本/Node 版本 |
| 6 | `lib/auth.js` `USERNAME_RE` | `{3,64}` | 禁止 1–2 字符用户名（中继地址 `/u/<name>/` 易仿冒） |
| 7 | `lib/auth.js` `updateProfile` + `server.js` | 改密时吊销该用户**其它** token，保留 `ctx.tokenId` | 被窃取的会话在改密后失效 |
| 8 | `lib/auth.js` `deleteMyInvite` + `server.js` | 新增 `DELETE /api/invites/:code` | 用户可撤销自己发出去的邀请码 |
| 9 | `server.js` | SPA 兜底路由（见 §2） | 前端 History 路由 |

**验证结论**：16/17 项通过（唯一 FAIL 是测试脚本误判——用当前会话改密后它必然仍有效），双会话复测确认「当前会话保留、另一会话 401」。

---

## 5. 测试套件现状（717 pass / 13 fail）

```
FAIL api.test.js            (25/3)  health 200 且含版本 / needsInit 且给出 root 名 / 合法创建 200 且管理员免积分
FAIL auth.test.js           (75/0)  FATAL Error: invalid_slug
FAIL frontend-static.test.js(158/9) 9 条断言旧设计系统与旧首页
FAIL keys.test.js           (29/1)  user 建永久 403 + FATAL invalid_slug
FAIL proxy.test.js          (10/0)  FATAL invalid_slug
```

**修法**
1. `api.test.js` 三条是**断言了已按要求移除的行为**（版本号、rootUsername）——直接改断言为新行为；「合法创建」那条 FAIL 是夹具用了短 slug。
2. `auth/keys/proxy` 的 `FATAL invalid_slug`：测试夹具普遍用 5–8 位 slug，新建要求 ≥12。把夹具改成 12 位以上（或用 `U.randomSlug(24)` 同款长随机串）即可。
3. `frontend-static.test.js` 9 条分两类：
   - **旧设计系统令牌**：`--dim`（新系统叫 `--muted`）、动效令牌、横向溢出兜底、触控目标令牌、骨架屏动画。
   - **旧首页断言**：`index.html` 的 `lang`、首页导航链接、首页实时统计——`index.html` 现在是外壳，应改为断言 `views/home.html` + `js/views/home.js`。
   - 最省事的兼容做法（不削弱新设计）：`veil.css` 里补 `--dim: var(--muted)` 别名、`body { overflow-x: clip }`、给 `.skeleton` 保留一个名为 `skeleton` 的 keyframes 别名、加一个 `--tap: 32px` 令牌；其余断言改指向新文件。

---

## 6. 已知问题 / 踩过的坑

- ✅ **已修**：`.drawer { display:grid }` 覆盖了 UA 的 `[hidden]{display:none}` → 抽屉默认展开且关不掉。补 `.drawer[hidden]{display:none !important}`。
- ✅ **已修**：点汉堡时用 `innerHTML` 换图标 → 事件冒泡到 document 时旧 target 已脱离 DOM，`toggle.contains(target)` 变 false，被「点外部关闭」误杀 → 按钮 `stopPropagation()` + 全局关闭改用 `composedPath()`（且全局只绑一次）。
- ⚠️ `/api/public/stats` 的 `last24h` 没有 `tokens` 字段（只有 `in/out/cache`），`home.js` 用 `tokens ?? in+out+cache` 兜底；建议后端补 `tokens`。
- ⚠️ 子代理在本轮多次因上游不稳定中断（dashboard/register+playground/admin 各失败过 1–2 次）；接手的会话建议**自己写或小步委托**。
- ⚠️ PowerShell 传 JSON/复杂 JS 给 curl/node 会被吃引号：一律走临时文件（`--data "@file"` / `--actionfile`）。
- ⚠️ 中继 `/v1/*` 白名单过宽、定价无上界（`1e308`）、`0.0.0.0` 绑定——这三项是当初判定为 **P2**、用户明确表示不改，别顺手改。

---

## 7. 下一步（按优先级）

**P0 — 补 `/dashboard`**（旧页 `public/dashboard.html` 为事实来源）
- `GET /api/stats/overview` → `me.{24h,3d,7d,all}` 四张数字卡 + `U.countUp` + 时间窗 `.seg`
- `GET /api/stats/me?window=` → `series[]` 用纯 CSS/内联 SVG 画趋势（不引库）
- `GET /api/points`（余额/流水）+ `POST /api/user/checkin`（冷却倒计时，定时器要清理）
- `GET /api/invites/mine` / `POST /api/invites` / `DELETE /api/invites/:code`
- `GET/POST/DELETE /api/auth/tokens`（scopes 勾选、明文只显示一次）
- `PUT /api/auth/profile`（提示"其它设备已下线"）、`POST /api/auth/logout`

**P0 — 补 `/playground`**（旧页 `public/playground.html`）
- 用户名 / slug / 模型 / system prompt 输入；流式调用 `/u/<user>/<slug>/v1/chat/completions`
- 气泡对话（1px 边框+浅底）、401/429(retryAfter)/502 错误态、curl 片段复制

**P1 — 补 `/admin` 的 js/css 并复核片段**（旧页 `public/admin.html`）
- `GET /api/admin/status`、`GET /api/stats/platform?window=`
- `GET /api/admin/users` + `promote/demote/delete`
- `GET/POST/DELETE /api/admin/invites`、`/api/admin/redeem-codes`
- `GET/POST /api/admin/maintenance`
- 注：本地没有管理员账号，只能验证「未登录 → /login?next=%2Fadmin」「普通用户 → /dashboard」两条路径

**P1 — 更新测试断言**（见 §5），让 `node test\run-all.js` 回到全绿

**P2 — 收尾**
- 删除 `public/*.html` 旧页面与 `public/js/shell.js`（新外壳已取代）
- 后端补 `last24h.tokens`
- 把 `%TEMP%\vr\qa.js` 收进 `test/`（前端回归长期化）

---

## 8. 设计规范速查（新会话必须遵守）

- **极简 / 扁平**：禁止 `box-shadow`、禁止任何渐变、禁止玻璃拟态；1px 边框 + 留白。
- **颜色令牌**（只允许这些）：`--bg --bg-2 --surface --surface-2 --text --text-2 --muted --line --line-2 --accent --accent-ink --accent-soft --danger --danger-soft --ok --ok-soft --warn --warn-soft`
- **间距/圆角/动效**：`--sp-1..8`、`--r-sm/md/lg/xl/pill`、`--ease`、`--dur`
- **字重**：标题 300、正文 400、标签 500；**不要 600+**
- **主色**：只在链接、主按钮、图标、选中态使用，不大面积铺色
- **共享组件**：`.wrap .section .page-head .grid--2/3 .row .stack .card(.card__head/__title/__sub) .btn(.btn--primary/ghost/sm/block/danger) .iconbtn .field .input .select .textarea .field-row .badge(--accent/danger/muted/ok/warn/admin/user) .dot .tbl(--stack) .table-scroll .seg .seg__item .empty .skeleton .callout(--accent/danger/warn) .code .pre .meter .eyebrow .small .tiny .dim .mono .nums .break .lead`
- **图标**：`VeilIcons.get('shield|key|chart|user|book|play|lock|sun|moon|menu|x|copy|check|trash|plus|refresh|chevronDown|external|alert|loader|search|zap|globe|terminal|clock|coins|ticket|users|sliders|code|arrowRight|arrowUpRight|logout|spark', size)`
- **响应式**：320px 起；表格 `.tbl--stack` + `td[data-label]`；**不允许横向溢出**（QA 会检查）
- **文案**：中文、克制、不用 emoji。

---

## 9. 测试账号与残留（交接后建议清理）

| 账号 | 密码 | 状态 |
|---|---|---|
| `pt_tester` | `Pt!Test2026#x` | 0 分，1 个 Key（`key-0ff8da3e135583d5`，明日到期） |
| `pt_tester2` | `NewPass!2026` | 1 分，0 个 Key（原 Key 已过期被清理） |
| `pt_tester3` | `NewPass!2026w` | 60 分，0 个 Key |
| `LinlinMou` | 未知（首位管理员） | 真实账号，勿动 |

- 这些账号是安全测试期创建的，验证完可以从管理后台删掉。
- 本地 QA 产物都在 `%TEMP%\vr`（脚本、截图、token、日志），不属于仓库。

---

## 10. 子代理执行记录（**已全部停止，当前无任何代理在跑**）

本轮共派出 10 个代理（6 个职责，其中 4 个因失败重发过一次）。真实交付率：**完整 2 个、半交付 2 个、零产物 6 个**。
失败原因不是任务本身，而是模型上游不稳定（大量 `failed before it finished / left no closing message`）+ 读 50KB 级旧页面耗时过长。

| # | 代理 ID（前 8 位） | 职责 | 结局 | 产物 |
|---|---|---|---|---|
| 1 | `cb3ef69e` | 首页（首次） | 主会话中断 | 无 |
| 2 | `ca32703b` | 首页（重发） | ✅ **完成** | `views/home.html` 10.8KB + `home.js` 3.1KB + `home.css` 8.5KB；三条 QA 全绿 |
| 3 | `0a187971` | 文档 | 主会话中断（产物已落盘） | `views/docs.html` 35.1KB + `docs.js` 3.8KB + `docs.css` 7.6KB；`/docs` 实测无报错 |
| 4 | `b0863d11` | 注册 + 游乐场（首次） | ❌ 上游失败 | 无 |
| 5 | `40767071` | 注册 + 游乐场（重发） | 主会话中断 | **只完成注册**：`register.html` 5.1KB + `register.js` 11KB + `register.css` 2.8KB；playground 未开始 |
| 6 | `ea174bb7` | 控制台（首次） | ❌ 上游失败 | 无 |
| 7 | `e2e337e3` | 控制台（重发） | ❌ 上游失败 | 无 |
| 8 | `bc5d0f5d` | 密钥（首次） | 主会话中断后**由主会话接手重写** | 代理无产物；最终 `keys.html/js/css` 由主会话完成 |
| 9 | `51d97a45` | 管理后台（首次） | ❌ 上游失败 | 无 |
| 10 | `0ad2013d` | 管理后台（重发） | 主会话中断 | **只有片段**：`views/admin.html` 12.8KB；缺 `admin.js` / `admin.css`，功能未接线 |

**给新会话的建议**
1. **不要再一次性把 50KB 旧页面塞给代理**。若要委托，先由主会话把旧页拆成"接口清单 + 交互清单"，代理只写单一视图。
2. 代理写完后必须跑 `qa.js` 三连（light/dark/mobile）并在回报里贴 JSON 关键值——本轮两个"完成"的代理都做到了，半途而废的都没有。
3. 剩余 3 个视图（dashboard / playground / admin）体量都在 400–700 行，**建议主会话直接写**，比反复重发更稳。
4. 代理产出的 `admin.html` 片段未经验收，接手的会话应先跑一次 QA 看结构再补 js/css。

---

## 11. 本轮会话的最终交付边界

已完成并可直接使用：服务端 9 项安全修复、SPA 外壳/路由/主题/图标/设计系统、6 个视图（home/login/register/docs/keys/404）。
未完成：dashboard、playground、admin 三个视图；测试断言更新；旧页面清理。
所有验证证据：`%TEMP%\vr\*.png`（截图）、`%TEMP%\vr\qa.js`（自测器）、`%TEMP%\vr\r6_verify.py`（服务端安全回归脚本）。

---

## 12. 收尾结果（下一轮会话追加）

### 完成情况：9/9 视图
- 新增 `/dashboard`：`views/dashboard.html` + `js/views/dashboard.js` + `css/views/dashboard.css`
  （overview 四卡 + 时间窗、`/api/stats/me` 的 series 手绘 SVG 趋势、积分/签到倒计时/兑换码、
  账号改密（提示其它设备下线）、Key 概览、访问令牌（scopes 勾选、明文只显示一次、可改权限/撤销）、邀请码（生成/复制/撤销））。
- 新增 `/playground`：`views/playground.html` + `js/views/playground.js` + `css/views/playground.css`
  （用户名/slug/模型/system prompt/流式开关、按 `/u/<user>/<slug>/v1/chat/completions` 调用、
  SSE 流式气泡、401/429(Retry-After)/502 错误态、usage 徽标、curl 片段复制）。
- 补齐 `/admin`：`js/views/admin.js` + `css/views/admin.css`；`views/admin.html` 复核后去掉了
  `.reveal`（IntersectionObserver 未触发时整块不可见，全页截图会留白），其余结构保留。
  覆盖 status/平台统计/用户（promote·demote·delete，仅 root 可见）/邀请码/兑换码/维护。
- 测试：`node test/run-all.js` → **18 个文件，PASS 1116 / FAIL 0**。
  - 夹具 slug 全部 ≥12 位（新建 Key 的新规则）。
  - `api.test.js` 改为断言 health 不含版本、register-admin 不泄露 root 名、未知路径回 SPA 外壳。
  - `frontend-static.test.js` 重写为 SPA 结构校验（视图三件套、片段禁 script/style、模块语法、
    路由表、设计令牌、视图样式禁阴影/渐变、各视图能力标记）。
  - `integration-b.test.js` 的 register 断言改为读 `views/register.html`。
- 收尾：`public/*.html`（8 个旧页）、`public/js/shell.js`、`public/js/charts.js` 已删除；
  `/api/public/stats` 的 `last24h` 补了 `tokens` 字段（server.js，已重启生效）。

### 验证方式（同 §1）
`node %TEMP%\vr\qa.js --path /dashboard --name dash --theme light --width 1440 --height 900 --token <TOKEN>`
三连均要求 `errors: []`、`overflow: []`、`contrast ≥ 7`；本轮三视图 9 次全绿（19.67 / 17.7 / 19.67）。

### 注意事项
- 测试账号此前被维护任务按“30 天不活跃”清掉，现用 `scratch/qa-seed.js` 重建了 `qa_tester`
  （密码 `Qa!Test2026#x`，1 枚演示 Key + 积分流水）；`LinlinMou` 未改动。
- **不要单独运行 `node test/integration-b.test.js`**：它直接读写 `VEIL_DATA_DIR` 指向的库，
  单独跑会清空真实 `data/` 里的 users/keys/invites。只能通过 `node test/run-all.js`（每个文件独立临时目录）。
- 本地无管理员账号时验收 `/admin`：临时 `auth.promoteToAdmin` → 重启 → 截图 → `demoteAdmin` → 重启；
  常规守卫已验证：未登录 → `/login?next=%2Fadmin`，普通用户 → `/dashboard`。
- 2026-11-13 收尾时 `scratch/` 里的历史一次性脚本（draw-favicon.ps1、shot.js、ui-contract.js、
  live-check.js、e2e-fetch-models.js）被误删；仓库与测试均不依赖它们。

### 12.1 后续追加（同日，按用户要求）

1. **管理员永久 Key 恢复**：`keys.js` 的有效期下拉在管理员登录时追加「永久（仅管理员）」，
   新建与续期都支持（发 `ttl: 'forever'`）；普通用户仍只有 1–168 小时，服务端 `forbidden_permanent_key` 兜底。
   管理员创建按钮文案改为「创建（管理员免积分）」。已用临时管理员账号实测创建 4 位 slug 永久 Key（`expiresAt: null`），随后清理。
2. **slug 长度改为 4–60 位**：`lib/crypto-util.js` 的 `SLUG_RE` 与 `NEW_SLUG_RE` 同步为 `{4,60}`，
   `lib/key-manager.js` 注释、`public/js/api.js` 错误文案、`keys.js` 校验/占位/提示、`docs.html`、
   `test/crypto.test.js` 边界断言一并更新。已实测 4 位 slug 的创建 / reveal / 托管地址解析。
3. **图标重做**：`public/favicon.svg` 重新设计（主色圆角方块 + 白色盾牌 + 负形 V），
   `public/favicon.ico` 由 headless Edge 渲染 16/32/48/256 四帧后打包（零依赖脚本 `%TEMP%\vr\gen-icon.js`），
   `index.html` 引用升到 `?v=4`。
4. **登录态直接重定向**：`/login`、`/register` 在已登录时直接 `navigate('/dashboard', {replace:true})`
   （登录页仍优先尊重 `?next=`）。
5. **邀请链接**：`/register?aff=<code>`（兼容 `?invite=`）打开自动填入邀请码并提示；
   控制台与管理页的邀请码行新增「复制链接」，生成成功后默认复制整条链接。

### 12.2 展示口径：输入 = 未命中 + 缓存命中（同日）

- 前端所有「输入」数字改为 **in + cache**：控制台四卡/趋势图/图例/提示、密钥卡片、管理后台平台总量/曲线/图例、
  游乐场 usage 徽标（Anthropic 的 `input_tokens` 也会补上 `cache_read_input_tokens`）。
- 计费公式与 `/api/stats*` 原始字段不变（`in` 仍不含缓存，`cache` 单列）；文档补了「展示含缓存、计费不含缓存」的说明，
  首页累计 tokens 的注释改为「输入（含缓存）+ 输出」。
- 验证：临时库（端口 7311）造一条 prompt=1000（其中 cached=400）、completion=500 的请求，
  控制台显示输入 1,000 / 缓存 400 / 输出 500 / 花费 $0.0028，Key 卡片「输入 tokens（含缓存）1.0K」，
  管理后台总量 1,000/500/400。测试 `1117 pass / 0 fail`。
- 计费探针对账结果（供以后参考）：非流式与「流式+usage」都精确得到 0.0028；按次价、maxCost 限额正常；
  **上游不返回 usage 的请求不会进入统计/计费**；单次金额 < $0.000001 会被 bignum 归零；极端价格（1e308）乘 token 溢出后也归零。

### 12.3 兑换码清理 + 游乐场细节（同日，已重启生效）

- **兑换码清理**：`lib/db.js` 新增 `pruneRedeemCodes(now)`（删除已撤销/已过期/已用尽的码，并清掉孤立的
  `redeem_uses` 行）；`auth.pruneRedeemCodes()` 包一层日志；`maintenance` 把它挂进 **medium（每 10 分钟）**，
  `runOnce` 新增独立任务 `prune-redeem-codes` 且 `all` 会包含它；管理页维护卡片新增「清理失效兑换码」按钮，
  执行结果提示里会显示清理数量。
- **游乐场**：
  - slug 输入改为普通文本框（不再用密码框——地址预览本来就明文显示）。
  - 模型区改为「下拉选择 + 获取列表 + 手动输入」：点「获取列表」按 `GET /u/<user>/<slug>/v1/models` 读取上游模型
    （兼容 `data[].id` / `models[].name`），选中即写入模型输入框；失败/空列表会给出可读提示，仍可手填。
    已用假上游（m-alpha / m-beta / gpt-4o-mini）验证：下拉出现 3 个模型、提示「已从上游读取 3 个模型」。
- 测试：`maintenance` 新增兑换码清理断言（过期/用尽/撤销被删、有效保留、孤儿记录清除、手动任务幂等）。
  整个套件 18 文件 / PASS 1126 / FAIL 0。

### 12.4 token 流水漏记修复（同日，已重启生效）

排查出的漏记点与修法：

1. **OpenAI 流式不返回 usage** → 中继自动在转发体里补 `stream_options.include_usage: true`
   （同协议 `chat/completions`，以及跨协议翻译后落到 OpenAI 上游的流式请求）。这是「流式请求完全不进流水」的主因。
2. **embeddings 被当成媒体端点** → 旧逻辑把所有非聊天 POST 都视作 media，`embeddings` 直接记 0 token。
   现在只把 images / audio / videos / files / batches 当媒体；embeddings 走 JSON usage 解析。
3. **Responses API 不认识** → `/v1/responses` 既不是 chat 也不是 media，之前记 0；现在支持非流式
   `usage.input_tokens/output_tokens/input_tokens_details.cached_tokens`，流式支持 `response.completed` 里的
   `response.usage`（`normalizeUsage` / `hasUsageFields` / `eventUsage` 均加了回退）。
4. **上游确实不给 usage** → 成功请求仍会记一次（token=0、按次价照收、金额标记为不完整），不再整条消失。
5. **单次金额 < $0.000001 被归零** → `bignum.expandExponential` 支持负指数（`6e-8` → `0.00000006`），
   1e-9 精度内的花费不再丢失。

验证（临时库 + 假上游，定价 in=1/out=2/cache=0.5/perRequest=0.001）：
chat 非流式 600/500/400 $0.0028、chat 流式（客户端没传 include_usage）同样 $0.0028、
embeddings 800 输入 $0.0018、Responses 非流式/流式均 $0.0028、无 usage 请求 dReq=1 且收 $0.001、
600 输入 × $0.0001/1M = $0.00000006 正确入账。
测试：套件 18 文件 / PASS 1126 / FAIL 0（新增 Responses/embeddings usage 与负指数金额断言）。

已知残余：Anthropic 的 `cache_creation_input_tokens` 计入 cache 价（若想按 1.25× 输入价需要新增价格字段）；
完全不返回 usage 的第三方网关只能记请求与按次价；NDJSON（Ollama 原生 `/api/chat`）暂不解析 usage。