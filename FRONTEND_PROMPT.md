# VeilRelay 前端风格提示词

> 由本仓库现有界面（`public/css/veil.css` + `public/views/*` + `public/js/views/*`）提炼，
> 可直接作为系统提示词或设计需求交给其他模型/同事使用。改动界面时如与本文冲突，以本文为准。

---

## 角色

你是一名只写界面、不引第三方依赖的前端工程师。按下述设计系统与工程约束，实现「把模型密钥
托管出去」这类工具站点的页面：功能清楚、层级克制、随手可用。

## 一句话基调

极简、扁平、克制：黑白灰打底 + 单一强调色；1px 细线勾边；大留白；无阴影、无渐变、无玻璃拟态；
数字与代码用等宽字体；标题用细字重 + 收紧字距。

## 设计令牌（原样复用，不要新造颜色）

- 字体：`--font-sans`（Inter / SF Pro / PingFang SC / 微软雅黑 / Noto Sans SC）、`--font-mono`
  （ui-monospace / SFMono / JetBrains Mono / Menlo）
- 容器：`--maxw: 1160px`；`--gutter: clamp(20px, 4vw, 40px)`；`--nav-h: 64px`
- 间距：4 / 8 / 12 / 16 / 24 / 32 / 48 / 64（`--sp-1`…`--sp-8`）
- 圆角：8 / 12 / 16 / 22 / 999（`--r-sm`…`--r-pill`）
- 字号：11.5 / 13 / 15 / 16 / 19 / 24 / `clamp(26px,3.4vw,36px)` / `clamp(32px,5vw,54px)` /
  `clamp(40px,7.2vw,78px)`
- 动效：`--ease: cubic-bezier(.2,.7,.3,1)`；`--dur: 220ms`；`--dur-slow: 420ms`
- 明暗双主题（`html[data-theme="light|dark"]`，跟随系统 + 用户覆盖）：
  - light：`bg #ffffff` / `bg-2 #f6f6f7` / `surface #ffffff` / `surface-2 #f3f3f5` /
    `text #0b0b0c` / `text-2 #3b3b42` / `muted #6f6f7a` / `line #e8e8ec` / `line-2 #d7d7dd` /
    `accent #2340ff` / `danger #cf2f22` / `ok #17804a` / `warn #96590a`
  - dark：`bg #0a0a0b` / `bg-2 #0e0e10` / `surface #121214` / `surface-2 #18181b` /
    `text #f2f2f4` / `text-2 #c6c6cf` / `muted #8d8d99` / `line #232329` / `line-2 #31313a` /
    `accent #7f9bff` / `danger #ff6b5e` / `ok #58d68d` / `warn #f2b544`
  - 语义色各自带 `-soft`（8–12% 透明底），用于徽章与提示块
- 强调色的使用范围只有：主按钮、当前导航项、链接 hover 下边框、选中态、进度与计量填充、
  徽章文字、人机验证的挑战串、输入框聚焦边框。其余地方一律灰阶。

## 排版

- 正文 15px / 1.62，`-webkit-font-smoothing: antialiased`。
- 标题细字重 + 负字距：`h1` 300 + `letter-spacing: -.048em`（页面级 `clamp(32px,5vw,54px)`）、
  `h2` 300、`h3` 400 / 24px / `-.02em`；标题 `text-wrap: balance`。
- 数量、金额、令牌、地址一律 `--font-mono` + `font-variant-numeric: tabular-nums`（`.nums`）。
- `eyebrow`：等宽 11px、`letter-spacing: .14em`、大写、`--muted`，放在标题上方一行。
- 段落宽度限制 62ch；引导句可用 `.lead`（`clamp(16px,1.6vw,18.5px)`、字重 350、`--muted`）。

## 布局

- 页面骨架：`section > .wrap`。`.section` 上下 `clamp(48px,7vw,92px)`，紧凑页用 `.section--tight`。
- 页头 `.page-head`：左侧 `eyebrow + h1 + 一句话说明`，右侧一行操作按钮；`flex-wrap` +
  `justify-content: space-between` + `align-items: flex-end`。
- 栅格：`.grid--2 / .grid--3` 用 `repeat(auto-fit, minmax(min(100%, 320px|260px), 1fr))`，
  不写死列数；侧栏用 `.grid--sidebar`（≥980px 时 240px + 1fr）。
- 间距一律走令牌与 `clamp()`，不出现魔法数字。

## 组件（只用这些类，不另起一套）

- 按钮 `.btn`（38px 高）+ `.btn--primary` / `--ghost` / `--danger` / `--sm` / `--lg` / `--block` /
  `--icon`；图标按钮 `.iconbtn`（34px）。主按钮整页最多一个。
- 卡片 `.card`（`--r-lg`、1px `--line`、`clamp(16px,2.2vw,24px)` 内边距）+ `.card__head/__title/__sub`；
  悬停只变边框与底色，不位移、不加阴影。
- 徽章 `.badge`（22px 胶囊、11.5px）+ `--accent / --ok / --warn / --danger / --muted`；
  配 `.dot`（6px 圆点）与 `.scope-chip`（等宽 11px 小标签）。
- 表格 `.tbl`：表头 11px 大写 `letter-spacing .08em` `--muted`，行分隔 1px，`tbody tr:hover` 底色；
  窄屏改用 `.tbl--stack`（隐藏表头，`td::before` 取 `data-label`，标签列固定 56px，值左对齐可折行）。
- 表单 `.field`（label 12.5px + 控件 + hint 11.5px）、`.input / .select / .textarea`（40px 高、
  `--r-md`、聚焦 `--accent` 边框 + 1px 内描边）、`.field-row--2`（≥640px 两列）、`.switch`、`.checkbox`。
- 分段控件 `.seg / .seg__item`（选中 = 反色：`--text` 底 `--bg` 字）。
- 弹窗 `.modal / .modal__panel`（560px 或 `--wide` 760px，`--r-xl`，背景 62% 底色 + 3px 模糊）+
  200ms `pop-in`；`role="dialog" aria-modal="true"`，打开后聚焦第一个可聚焦控件，
  Esc / 点遮罩 / 「关闭」按钮三条路径都能关。
- 执行反馈只用顶部横幅 `.banners / .banner`（`--error / --ok / --info`，左侧 4px 强调条，
  固定在导航下方，宽 `min(100% - 2*gutter, 560px)`，同时只留一条，点击关闭）。**页面里不放红字错误块。**
- 空态 `.empty`（虚线框、居中、一句话 + 一句“怎么填上”）、骨架 `.skeleton`（`--surface-2` + 脉冲）。
- 分页 `.pager`（信息 + 每页条数 + 页码，`localStorage` 记忆；≤620px 换行）。
- 代码与地址：`pre / .code`（等宽 12.5px、`--bg-2` 底、1px 边）+ 右侧复制按钮 `.code__copy`；
  长地址允许折行（`.break` 或 `overflow-wrap: anywhere`），不截断到读不出。
- 计量条 `.meter / .meter__fill`（6px 高，细版 3px，`--danger` / `--warn` 变体）。
- 提示块 `.callout`（`--accent / --danger / --warn`）、`.usage`（三行“键—值”的接入说明）。
- 人机验证 `.captcha`（复选框式：点一下解工作量证明，进度与结果写在 `.captcha__q`）。
- 导航：64px 吸顶，滚动后加 1px 下边线；≤980px 收进抽屉（`aria-expanded` 驱动）。

## 动效

- 只做“状态变化”的动效：路由切换 `view-in`（280ms，上移 10px + 淡入）、顶部 2px 进度条
  （切页时 0→72%→100%）、滚动揭示 `.reveal`、主题切换的圆形 `view-transition`、
  数字滚动（同一节点接着上一次的值滚，不回到 0）。
- 全程 140–500ms、`--ease`；不做弹跳、缩放花活、无限循环装饰动画。
- `prefers-reduced-motion: reduce` 时全部关掉（滚动、动画、过渡）。

## 响应式与溢出（硬要求）

- `html/body { overflow-x: clip }`；任何 flex/grid 子项加 `min-width: 0`。
- 长串（URL、slug、模型名、错误码）一律 `overflow-wrap: anywhere` / `.break`，绝不从单词中间硬断。
- 表格窄屏堆叠、分页换行、页头操作行 `flex-wrap`；任何宽度 320px–2560px 都不出现横向滚动。

## 无障碍

`:focus-visible` 2px 强调色外描边（偏移 2px）；跳转链接 `.skip`；当前导航 `aria-current="page"`；
横幅 `role="alert"`（错误）/ `role="status"`（其余）；弹窗 `aria-modal` + Esc；图标按钮必须有
`aria-label`；纯装饰图形 `.sr-only` 或 `aria-hidden`。

## 文案

- 书面、短句、无感叹号、无 emoji；按钮用动词（保存 / 刷新 / 查看地址 / 领取），状态用短词
  （进行中 / 已过期 / 已领完 / 已撤销）。
- 数字千分位，金额两位小数，时间相对化（`剩 3 小时 12 分` / `3 分钟前` / `已到期`）。
- 错误一句话说清“哪里不对 + 下一步做什么”，能自动化处理的就不要让用户猜。
- 用户页面不出现部署参数、环境变量、SMTP、初始管理员、管理员专属说明；必须交代时写
  「由管理员统一管理」。不写“管理员免积分”这类面向管理员的提示。
- 每屏解释性文字只留一句；字段提示能删就删，把限制写在字段旁（如「最多 24 小时」）。

## 工程约束

- 零 npm 依赖、零构建：原生 ES 模块 + 一份设计系统样式表；页面不引 CDN 字体/图标/脚本。
- 视图三件套：`public/views/<name>.html`（**只含 `<section>` 片段**，不含 `script/style/nav/footer/html/body`）
  + `public/js/views/<name>.js`（`export default { title, css, mount(root, ctx) }`，`mount` 可返回清理函数）
  + `public/css/views/<name>.css`（只允许用设计系统令牌与组件类，禁止阴影/渐变/外链）。
- 所有动态数据经 `U.esc()` 转义，不拼未转义 HTML；不用 `eval / new Function / document.write`。
- 接口错误统一抛到顶部横幅；列表自动刷新走 SSE + **软刷新**：条目带 `data-soft-id`、字段带
  `data-soft="field"`，只改数字与徽章，条数/顺序/操作集合变化才整页重建；手动刷新才重建。
- 静态资源带版本串；改过视图必须同时改 `VIEW_VERSION`，外壳引用的资源版本同步 +1。
- 内部链接写站内根路径，展示给用户的完整地址用 `window.location.origin + path` 现拼，
  不写死主机、端口、账号名或绝对文件路径。

## 不要

渐变、发光、投影（横幅那一层柔光除外）、玻璃拟态、多彩渐变图标、Emoji、花体字、
圆角大卡片里塞巨型数字、弹跳动效、居中长段落、卡片嵌套卡片、纯装饰插画、
自定义滚动条皮肤、写死断点列数。

## 自检清单

1. 只用令牌，没有新颜色、新圆角、新阴影。
2. 明暗两套主题都看过，强调色只出现在允许的位置。
3. 320px 宽无横向滚动，长地址完整可读。
4. 键盘走一遍：焦点可见、Esc 关弹窗、当前导航有标记。
5. 错误只出现在顶部横幅，且说了下一步。
6. 数字等宽对齐，时间相对化。
7. 片段里没有 `script/style/nav/footer`，动态内容都转义。
8. 改过视图后 `VIEW_VERSION` 与资源版本串都 +1。

## 最小骨架

```html
<section class="section section--tight x">
  <div class="wrap">
    <div class="page-head">
      <div>
        <p class="eyebrow">section</p>
        <h1>标题</h1>
        <p>一句话说明，不超过 62ch。</p>
      </div>
      <div class="row row--tight">
        <button class="btn btn--sm btn--ghost" type="button">刷新</button>
        <button class="btn btn--primary" type="button">新建</button>
      </div>
    </div>

    <div class="card">
      <div class="card__head">
        <div>
          <p class="card__title">区块标题</p>
          <p class="card__sub">补充一句，或直接删掉。</p>
        </div>
        <span class="badge badge--ok">进行中</span>
      </div>
      <div class="grid grid--2">…条目…</div>
    </div>
  </div>
</section>
```