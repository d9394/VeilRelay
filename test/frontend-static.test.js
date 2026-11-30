// VeilRelay · test/frontend-static.test.js —— 前端静态校验（零依赖，node 直跑）。
// 纯 fs 读取，不触网、不写盘。SPA 结构：
//   1. 唯一外壳 index.html + 核心脚本/样式存在
//   2. 旧的多页 HTML 与 shell.js 已移除
//   3. 每个视图三件套齐备（views/<name>.html + js/views/<name>.js + css/views/<name>.css）
//   4. 视图片段约束：无 script/style/nav/footer/html 骨架
//   5. 视图模块语法可解析、声明 title 与 mount
//   6. 设计系统令牌与共享组件齐备；视图样式不含阴影/渐变
//   7. 各视图的关键接口与交互标记仍在
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

let pass = 0;
let fail = 0;

function check(name, ok, detail) {
  const suffix = detail ? ' (' + String(detail).slice(0, 200) + ')' : '';
  if (ok) {
    pass += 1;
    console.log('PASS ' + name + suffix);
  } else {
    fail += 1;
    console.log('FAIL ' + name + suffix);
  }
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(PUBLIC, rel), 'utf8');
  } catch {
    return null;
  }
}

function exists(rel) {
  return fs.existsSync(path.join(PUBLIC, rel));
}

// 十条路由 + 404 —— 与 public/js/app.js 的 ROUTES / notfound 保持一致
const VIEWS = ['home', 'docs', 'playground', 'login', 'register', 'reset', 'dashboard', 'keys', 'key-query', 'public', 'redpackets', 'redpacket', 'redpacket-status', 'admin', 'admin-users', 'notfound'];

// 文档拆成多页：这些路由共用 docs 模块，各自一份片段（与 app.js 的 ROUTES[frag] 保持一致）
// /admin/docs 是管理员文档，与用户文档同模块但独立分组（docs.js 的 ADMIN_PAGES），只对管理员开放。
const DOCS_PAGES = [
  ['/docs', 'docs'],
  ['/docs/guide', 'docs-guide'],
  ['/docs/pricing', 'docs-pricing'],
  ['/docs/account', 'docs-account'],
  ['/docs/api', 'docs-api'],
  ['/docs/security', 'docs-security'],
  ['/admin/docs', 'docs-admin'],
];
const DOCS_FRAGS = DOCS_PAGES.map((p) => p[1]);

const LEGACY_PAGES = ['login.html', 'register.html', 'dashboard.html', 'keys.html', 'admin.html',
  'playground.html', 'docs.html', '404.html'];

const CORE = ['index.html', 'js/app.js', 'js/api.js', 'js/ui.js', 'js/icons.js', 'css/veil.css'];

function compileModule(src) {
  // 视图模块是 ESM（export default {...}）；这里只做语法检查，不需要真正执行。
  // import 声明在函数体里不合法，先摘掉——视图可以互相复用模块（例如 register.js 复用 pow.js 的 solvePow）。
  const code = src
    .replace(/^\s*import\s[^;\n]*?from\s+'[^']+';[ \t]*$/gm, '')
    .replace(/^export\s+default\s/m, 'module.exports = ');
  vm.compileFunction(code, ['window', 'document', 'module']);
}

function main() {
  console.log('--- 1. 外壳与核心资产 ---');
  for (const rel of CORE) check('存在 ' + rel, exists(rel));
  check('favicon.svg 存在', exists('favicon.svg'));
  check('favicon.ico 存在', exists('favicon.ico'));
  check('robots.txt 存在', exists('robots.txt'));

  const shell = read('index.html') || '';
  check('外壳声明 zh-CN', /<html lang="zh-CN"/.test(shell));
  check('外壳声明 charset', /<meta charset="utf-8">/i.test(shell));
  check('外壳声明 viewport', /name="viewport"[\s\S]{0,80}width=device-width/i.test(shell));
  check('外壳有 title', /<title>[^<]+<\/title>/.test(shell));
  check('外壳引入设计系统', shell.indexOf('/css/veil.css') !== -1);
  check('外壳引入视图挂载点 #view', shell.indexOf('id="view"') !== -1);
  check('外壳引入 app.js 模块', /type="module"[\s\S]{0,40}\/js\/app\.js/.test(shell));
  check('外壳有跳转链接 skip link', /class="skip"/.test(shell));
  check('外壳无内联样式块', !/<style[\s>]/.test(shell));
  const shellRefs = (shell.match(/(?:src|href)="(https?:\/\/[^"]+)"/g) || [])
    .map((x) => x.replace(/^(?:src|href)="/, ''))
    .filter((u) => u.indexOf('localhost') === -1 && u.indexOf('127.0.0.1') === -1);
  check('外壳无外链资源', shellRefs.length === 0, shellRefs.slice(0, 3).join(','));

  console.log('--- 2. 旧多页结构已移除 ---');
  for (const p of LEGACY_PAGES) check('已删除 public/' + p, !exists(p));
  check('已删除 js/shell.js', !exists('js/shell.js'));
  check('已删除 js/charts.js', !exists('js/charts.js'));
  check('旧设计系统 veil-design.css 不存在', !exists('css/veil-design.css'));

  console.log('--- 3. 视图三件套 ---');
  for (const v of VIEWS) {
    check('片段 views/' + v + '.html', exists('views/' + v + '.html'));
    check('模块 js/views/' + v + '.js', exists('js/views/' + v + '.js'));
  }
  for (const f of fs.readdirSync(path.join(PUBLIC, 'js', 'views'))) {
    check('视图模块命名合法 ' + f, /^[a-z0-9-]+\.js$/.test(f) && VIEWS.some((v) => v + '.js' === f));
  }

  console.log('--- 4. 视图片段约束 ---');
  for (const v of VIEWS.concat(DOCS_FRAGS.filter((f) => f !== 'docs'))) {
    const frag = read('views/' + v + '.html');
    if (frag === null) continue;
    check(v + ' 片段无 <script>', !/<script[\s>]/i.test(frag));
    check(v + ' 片段无 <style>', !/<style[\s>]/i.test(frag));
    check(v + ' 片段无 <nav>', !/<nav[\s>]/i.test(frag));
    check(v + ' 片段无 <footer>', !/<footer[\s>]/i.test(frag));
    check(v + ' 片段无 <html>/<head>/<body> 骨架', !/<(html|head|body)[\s>]/i.test(frag));
    check(v + ' 片段以 <section> 开头', /^\s*<section[\s>]/.test(frag));
    check(v + ' 片段有实质内容', frag.replace(/\s+/g, '').length > 120);
    const ext = (frag.match(/(?:src|href)="(https?:\/\/[^"]+)"/g) || []);
    check(v + ' 片段无外链资源', ext.length === 0, ext.slice(0, 2).join(','));
  }

  console.log('--- 5. 视图模块语法与契约 ---');
  for (const v of VIEWS) {
    const src = read('js/views/' + v + '.js');
    if (src === null) continue;
    let ok = true;
    let detail = '';
    try {
      compileModule(src);
    } catch (err) {
      ok = false;
      detail = err.message;
    }
    check(v + '.js 语法正确', ok, detail);
    check(v + '.js 声明 title', /title:\s*'[^']+'/.test(src));
    check(v + '.js 暴露 mount(root, ctx)', /mount\s*\(/.test(src));
    // 视图之间互相 import 时，目标文件必须真的存在（静态资源路径写错在浏览器里只会静默 404）
    for (const m of src.matchAll(/^\s*import\s[^;\n]*?from\s+'([^']+)';/gm)) {
      const target = path.resolve(path.join(PUBLIC, 'js', 'views'), m[1]);
      check(v + '.js 的 import 目标存在 ' + m[1], fs.existsSync(target));
    }
    if (/css:\s*'([a-z0-9-]+)'/.test(src)) {
      const name = /css:\s*'([a-z0-9-]+)'/.exec(src)[1];
      check(v + ' 声明的样式存在', exists('css/views/' + name + '.css'), name);
    }
  }

  console.log('--- 6. 路由与外壳接线 ---');
  const app = read('js/app.js') || '';
  const routes = [
    ["/", 'home'], ['/docs', 'docs'], ['/playground', 'playground'], ['/login', 'login'],
    ['/register', 'register'], ['/reset', 'reset'], ['/dashboard', 'dashboard'], ['/keys', 'keys'],
    ['/query', 'key-query'],
    ['/public', 'public'], ['/admin', 'admin'], ['/admin/users', 'admin-users'],
    ['/redpackets', 'redpackets'], ['/redpackets/:id', 'redpacket-status'],
  ];
  for (const [p, view] of routes) {
    check('路由 ' + p + ' → ' + view, app.indexOf("path: '" + p + "'") !== -1 && app.indexOf("view: '" + view + "'") !== -1);
  }
  for (const [p, frag] of DOCS_PAGES) {
    // 首屏文案沿用 docs 模块本身的片段（frag 省略），其余页用 frag 指定自己的片段
    const fragOk = frag === 'docs'
      ? app.indexOf("path: '" + p + "'") !== -1 && app.indexOf("view: 'docs'") !== -1
      : app.indexOf("path: '" + p + "'") !== -1 && app.indexOf("frag: '" + frag + "'") !== -1;
    check('文档路由 ' + p + ' → ' + frag, fragOk);
  }
  check('未知路径回落 notfound 视图', app.indexOf("view: 'notfound'") !== -1);
  check('登录守卫由路由层处理', /auth:\s*true/.test(app) && /route\.auth/.test(app));
  check('管理员守卫由路由层处理', /admin:\s*true/.test(app) && /route\.admin/.test(app));
  // 管理员文档：路由必须同时带 auth 与 admin，避免普通用户直接打开
  const adminDocsRoute = /path:\s*'\/admin\/docs'[^}]*auth:\s*true[^}]*admin:\s*true/.test(app);
  check('管理员文档路由带 auth + admin 守卫', adminDocsRoute);
  check('软导航拦截站内链接', app.indexOf("document.addEventListener('click', intercept)") !== -1);
  check('视图切换会执行 cleanup', app.indexOf('state.cleanup') !== -1);
  check('主题支持系统偏好与用户覆盖', shell.indexOf('prefers-color-scheme') !== -1 && app.indexOf('veil.theme') !== -1);
  check('ctx 提供 navigate/refreshMe/refreshShell', app.indexOf('navigate,') !== -1 &&
    app.indexOf('refreshMe:') !== -1 && app.indexOf('refreshShell:') !== -1);

  console.log('--- 7. 设计系统 ---');
  const css = read('css/veil.css') || '';
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  check('CSS 无外链', !/https?:\/\//.test(cssNoComments));
  check('CSS 无 url() 外链', !/url\(\s*['"]?https?:/.test(cssNoComments));
  for (const token of ['--bg:', '--bg-2:', '--surface:', '--text:', '--text-2:', '--muted:', '--line:',
    '--accent:', '--accent-soft:', '--danger:', '--ok:', '--warn:']) {
    check('令牌定义 ' + token, cssNoComments.indexOf(token) !== -1);
  }
  for (const token of ['--ease:', '--dur:', '--sp-1', '--r-md', '--fs-base', '--maxw']) {
    check('尺度/动效令牌 ' + token, cssNoComments.indexOf(token) !== -1);
  }
  check('标题字重 300', /h1[^{]*\{[^}]*font-weight:\s*300/.test(cssNoComments));
  check('明暗双主题', /html\[data-theme="light"\]/.test(css) && /html\[data-theme="dark"\]/.test(css));
  check('响应式断点存在', /@media \(min-width:/.test(css) && /@media \(max-width:/.test(css));
  check('减动效偏好处理', /prefers-reduced-motion/.test(css));
  check('窄屏表格堆叠', /\.tbl--stack/.test(css));
  check('焦点可见样式', /:focus-visible/.test(css));
  check('滚动揭示动画', /\.reveal/.test(css));
  check('骨架屏动画', /\.skeleton[\s\S]{0,120}animation:/.test(css));
  check('共享组件：按钮 / 卡片 / 分段 / 提示', ['.btn', '.card', '.seg__item', '.callout', '.badge', '.field']
    .every((c) => cssNoComments.indexOf(c) !== -1));
  // 执行反馈统一在顶部横幅：api.js 不再有右下角 toast 容器，三种语气各有样式
  const apiJs = read('js/api.js') || '';
  check('执行反馈全部渲染到顶部横幅', apiJs.indexOf("'banner banner--'") !== -1 &&
    apiJs.indexOf('toasts') === -1 && apiJs.indexOf('toast--ok') === -1);
  check('顶部横幅有三种语气的样式', ['.banners', '.banner--error', '.banner--ok', '.banner--info']
    .every((c) => cssNoComments.indexOf(c) !== -1));
  check('外壳不再有右下角 toast 容器', shell.indexOf('class="toasts"') === -1);
  check('花括号配平', (css.match(/{/g) || []).length === (css.match(/}/g) || []).length);
  check('注释块配平', (css.match(/\/\*/g) || []).length === (css.match(/\*\//g) || []).length);

  const viewCssFiles = fs.readdirSync(path.join(PUBLIC, 'css', 'views')).filter((f) => f.endsWith('.css'));
  check('每个视图样式都被声明', viewCssFiles.length === VIEWS.filter((v) => read('js/views/' + v + '.js') &&
    /css:\s*'/.test(read('js/views/' + v + '.js') || '')).length);
  for (const f of viewCssFiles) {
    const body = fs.readFileSync(path.join(PUBLIC, 'css', 'views', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    check('视图样式不含阴影 ' + f, !/box-shadow/.test(body));
    check('视图样式不含渐变 ' + f, !/gradient/.test(body));
    check('视图样式只用令牌/组件 ' + f, /var\(--/.test(body));
    check('视图样式无外链 ' + f, !/https?:\/\//.test(body) && !/url\(\s*['"]?https?:/.test(body));
  }

  console.log('--- 8. 视图能力标记 ---');
  const dashFrag = read('views/dashboard.html') || '';
  const dashJs = read('js/views/dashboard.js') || '';
  check('控制台含四张数字卡与时间窗', dashFrag.indexOf('dash-kpis') !== -1 &&
    dashFrag.indexOf('dash-window') !== -1 && dashFrag.indexOf('kpi-cost') !== -1);
  check('控制台含趋势图容器', dashFrag.indexOf('dash-chart') !== -1 && dashJs.indexOf('<svg') !== -1);
  check('控制台含签到与倒计时', dashFrag.indexOf('dash-checkin') !== -1 && dashJs.indexOf('startCountdown') !== -1);
  check('控制台含兑换码入口', dashFrag.indexOf('dash-redeem') !== -1 && dashJs.indexOf('/api/points/redeem') !== -1);
  check('控制台接口齐全', ['/api/stats/overview', '/api/stats/me', '/api/points', '/api/user/checkin',
    '/api/invites', '/api/auth/tokens', '/api/auth/profile', '/api/auth/logout']
    .every((p) => dashJs.indexOf(p) !== -1));
  check('控制台令牌明文只显示一次', dashJs.indexOf('令牌已创建') !== -1 && dashJs.indexOf('再也看不到明文') !== -1);
  check('控制台邀请码可撤销', dashFrag.indexOf('dash-invites') !== -1 && dashJs.indexOf("'/api/invites/' + encodeURIComponent(code)") !== -1);
  check('控制台改密后提示其它设备下线', dashJs.indexOf('其它设备的登录已下线') !== -1);

  const pgFrag = read('views/playground.html') || '';
  const pgJs = read('js/views/playground.js') || '';
  check('游乐场含用户 / slug / 模型 / system 输入', ['pg-user', 'pg-slug', 'pg-model', 'pg-system']
    .every((id) => pgFrag.indexOf(id) !== -1));
  check('游乐场有流式开关', pgFrag.indexOf('id="pg-stream"') !== -1);
  check('游乐场按用户 + slug 拼托管地址', pgJs.indexOf('encodeURIComponent(user)') !== -1 &&
    pgJs.indexOf("'/v1/chat/completions'") !== -1);
  check('游乐场解析 SSE 流', pgJs.indexOf('text/event-stream') !== -1 && pgJs.indexOf("clean.indexOf('data:')") !== -1);
  check('游乐场处理 401/429/502 错误态', pgJs.indexOf('401:') !== -1 && pgJs.indexOf('429:') !== -1 &&
    pgJs.indexOf('502:') !== -1 && pgJs.indexOf('retry-after') !== -1);
  check('游乐场提供 curl 片段复制', pgJs.indexOf('curl "') !== -1 && pgFrag.indexOf('pg-copy-curl') !== -1);
  // 粘贴托管地址就能自动填用户名 + slug（认 /u/<user>/<slug>，带不带 origin、带不带 /v1 尾巴都行）
  check('游乐场可从托管链接解析用户名与 slug',
    pgFrag.indexOf('pg-link') !== -1 && pgJs.indexOf('parseRelayLink') !== -1 &&
    pgJs.indexOf('LINK_RE') !== -1 && pgJs.indexOf('applyLink(') !== -1);
  check('游乐场气泡对话容器', pgFrag.indexOf('pg-log') !== -1 && pgJs.indexOf('pg__bubble') !== -1);

  const adminFrag = read('views/admin.html') || '';
  const adminJs = read('js/views/admin.js') || '';
  check('管理页含概览/统计/用户/邀请码/兑换码/维护', ['admin-overview', 'admin-platform', 'admin-users',
    'admin-invites', 'admin-codes', 'admin-maintenance'].every((id) => adminFrag.indexOf(id) !== -1));
  check('管理页含维护任务入口', adminFrag.indexOf('data-task') !== -1 && adminJs.indexOf('data-task') !== -1);
  // 用户列表已拆成独立页面：查询 + 分页 + 调身份/删账号都在 admin-users
  const auFrag = read('views/admin-users.html') || '';
  const auJs = read('js/views/admin-users.js') || '';
  check('用户列表是独立页面', app.indexOf("path: '/admin/users'") !== -1 &&
    adminFrag.indexOf('href="/admin/users"') !== -1 && auFrag.indexOf('au-search') !== -1);
  check('用户列表可按用户名/邮箱查询', auJs.indexOf('u.email') !== -1 && auJs.indexOf('u.username') !== -1 &&
    auJs.indexOf('data-user-act="promote"') !== -1 && auJs.indexOf('data-user-act="delete"') !== -1);
  check('用户列表带分页组件', auFrag.indexOf('au-pager') !== -1 && auJs.indexOf('U.pager(') !== -1);
  check('管理页含兑换码管理', adminFrag.indexOf('admin-code-form') !== -1 && adminJs.indexOf('/api/admin/redeem-codes') !== -1);
  check('管理页接口齐全', ['/api/admin/status', '/api/stats/platform',
    '/api/admin/invites', '/api/admin/redeem-codes', '/api/admin/maintenance']
    .every((p) => adminJs.indexOf(p) !== -1));
  check('用户列表页走用户接口', auJs.indexOf('/api/admin/users') !== -1);
  check('管理页二次确认危险操作', adminJs.indexOf('confirmBox(') !== -1 && adminJs.indexOf('delete') !== -1);

  const keysFrag = read('views/keys.html') || '';
  const keysJs = read('js/views/keys.js') || '';
  check('密钥页含列表与新建入口', keysFrag.indexOf('keys-list') !== -1 && keysFrag.indexOf('keys-create') !== -1);
  check('密钥页支持模型范围/计价/限额/续期/删除',
    keysJs.indexOf('modelPolicy') !== -1 && keysJs.indexOf('pricing') !== -1 &&
    keysJs.indexOf('ipLimit') !== -1 && keysJs.indexOf('refresh') !== -1 && keysJs.indexOf('delete') !== -1);
  check('密钥页展示 curl 用法', keysJs.indexOf('curl "') !== -1);
  // 列表页统一分页：每页条数可输入、上限 100（ui.js 里的共用 pager）
  const uiJs = read('js/ui.js') || '';
  check('分页组件在共用设计系统里', uiJs.indexOf('PAGE_SIZE_MAX = 100') !== -1 && uiJs.indexOf('function pager(') !== -1);
  check('密钥页列表分页', keysFrag.indexOf('keys-pager') !== -1 && keysJs.indexOf('U.pager(') !== -1);
  check('密钥页自动刷新走软刷新（不重载卡片）',
    keysJs.indexOf('refreshSoft') !== -1 && keysJs.indexOf('function patchCard(') !== -1 &&
    /on\('keys'[\s\S]{0,500}refreshSoft\(/.test(keysJs) && /on\('stats'[\s\S]{0,500}refreshSoft\(/.test(keysJs));
  check('密钥页手动刷新仍走整页渲染', keysJs.indexOf('load({ manual: true })') !== -1);
  // 模型价格弹窗：以前没定价时只显示前 8 个模型（slice(0,8)），现在按页渲染全部
  check('模型价格弹窗分页且不再截断',
    keysJs.indexOf('pr-pager') !== -1 && keysJs.indexOf('slice(0, 8)') === -1 &&
    keysJs.indexOf('key-pricing') !== -1);
  // 执行反馈统一到顶部横幅：弹窗里不再留红字 <p class="msg">，读取失败也有可重试的空态
  check('密钥页执行反馈走顶部横幅',
    keysJs.indexOf('U.toast(') !== -1 && keysJs.indexOf('class="msg"') === -1 &&
    keysJs.indexOf('is-error') === -1 && keysJs.indexOf('没能读到密钥列表') !== -1);

  // Key 查询页：粘贴地址 → 解析 → 状态与余额；输入只走 POST body（slug 不进 URL）
  const kqFrag = read('views/key-query.html') || '';
  const kqJs = read('js/views/key-query.js') || '';
  check('查询页含输入、解析提示与结果容器', ['kq-form', 'kq-input', 'kq-submit', 'kq-parsed', 'kq-result']
    .every((id) => kqFrag.indexOf(id) !== -1));
  check('查询页走查询接口并只提交 body',
    kqJs.indexOf('/api/keys/lookup') !== -1 && kqJs.indexOf('input: value') !== -1 &&
    kqJs.indexOf('?input=') === -1);
  check('查询页区分三种来源', kqJs.indexOf("'packet'") !== -1 && kqJs.indexOf("'grant'") !== -1 &&
    kqJs.indexOf('红包授权地址') !== -1 && kqJs.indexOf('普通 Key') !== -1);
  check('查询页展示剩余额度与到期', kqJs.indexOf('remainingTokens') !== -1 &&
    kqJs.indexOf('remainingCost') !== -1 && kqJs.indexOf('remainingRequests') !== -1 &&
    kqJs.indexOf('remainText(') !== -1 && kqJs.indexOf('meter') !== -1);
  check('查询页可查红包领取链接', kqJs.indexOf('/red/') !== -1 && kqJs.indexOf('领取链接') !== -1);
  check('查询页匿名可进、普通 Key 引导登录',
    /path:\s*'\/query'[^}]*view:\s*'key-query'/.test(app) &&
    !/path:\s*'\/query'[^}]*auth:\s*true/.test(app) && kqJs.indexOf('/login?next=') !== -1);
  check('查询页可从领取页跳转并交接地址',
    (read('views/redpacket.html') || '').indexOf('id="rpc-query"') !== -1 &&
    (read('js/views/redpacket.js') || '').indexOf("'veil.kq.pending'") !== -1 &&
    kqJs.indexOf("'veil.kq.pending'") !== -1);
  check('查询页不写死站点地址',
    !/localhost|127\.0\.0\.1|:7301/.test(kqFrag + kqJs));
  check('查询页订阅用量事件做静默刷新',
    kqJs.indexOf("VeilEvents.on('stats'") !== -1 && kqJs.indexOf('silent: true') !== -1);
  check('密钥页提供查询入口', keysFrag.indexOf('href="/query"') !== -1);
  check('外壳导航含查询入口', app.indexOf("href: '/query'") !== -1);

  const pubFrag = read('views/public.html') || '';
  const pubJs = read('js/views/public.js') || '';
  check('公开页含公开表单 / 搜索 / 列表 / 我的条目', ['pub-form', 'pub-slug', 'pub-note', 'pub-show-quota',
    'pub-search', 'pub-list', 'pub-mine'].every((id) => pubFrag.indexOf(id) !== -1));
  check('公开页凭 slug 公开并走公开接口', pubJs.indexOf('/api/public/keys') !== -1 &&
    pubJs.indexOf('showQuota') !== -1 && pubJs.indexOf('slug') !== -1);
  check('公开页可复制 baseurl（含 /v1 与 /v1beta）', pubJs.indexOf('data-copy') !== -1 &&
    pubJs.indexOf("'/v1'") !== -1 && pubJs.indexOf("'/v1beta'") !== -1);
  check('公开页展示剩余额度与到期时间', pubJs.indexOf('remainingTokens') !== -1 &&
    pubJs.indexOf('remainingCost') !== -1 && pubJs.indexOf('remainingRequests') !== -1 &&
    pubJs.indexOf('meter') !== -1 && pubJs.indexOf('expiryText') !== -1);
  check('公开页只拼当前 origin、不写死站点地址', pubJs.indexOf('window.location.origin') !== -1 &&
    !/localhost|127\.0\.0\.1/.test(pubFrag + pubJs));
  check('公开页提示公开的后果', pubFrag.indexOf('取消公开') !== -1 && pubFrag.indexOf('你的额度') !== -1);
  check('公开页列表分页', pubFrag.indexOf('pub-pager') !== -1 && pubJs.indexOf('U.pager(') !== -1);
  check('公开页自动刷新走软刷新（不重载卡片）',
    pubJs.indexOf('refreshSoft') !== -1 && pubJs.indexOf('function patchCard(') !== -1 &&
    /\? window\.VeilEvents\.openPublic\([\s\S]{0,500}refreshSoft\(/.test(pubJs));
  check('公开页手动刷新仍走整页渲染', pubJs.indexOf("load();\n      }).catch") !== -1 || pubJs.indexOf('onReload') !== -1);
  check('管理页邀请码/兑换码分页', adminFrag.indexOf('admin-invites-pager') !== -1 &&
    adminFrag.indexOf('admin-codes-pager') !== -1 && adminJs.indexOf('U.pager(') !== -1);

  const docsFrag = DOCS_FRAGS.map((f) => read('views/' + f + '.html') || '').join('\n');
  check('文档含快速开始/安全承诺/API 参考', ['quickstart', 'security', 'api'].every((a) =>
    docsFrag.indexOf('id="' + a + '"') !== -1));
  check('文档示例使用 SITE 占位符', docsFrag.indexOf('$SITE/u/') !== -1 && docsFrag.indexOf('localhost') === -1);
  for (const f of DOCS_FRAGS) {
    check('文档页 ' + f + ' 有分页导航容器', (read('views/' + f + '.html') || '').indexOf('id="docs-pages"') !== -1);
  }
  check('文档分页由 docs.js 统一生成',
    (read('js/views/docs.js') || '').indexOf("'/docs/api'") !== -1 &&
    (read('js/views/docs.js') || '').indexOf('renderPages(') !== -1);

  // 受众分离：用户文档只写普通用户能看到、能操作的内容；部署 / 发信 / 初始管理员信息归入管理员文档
  const docsJsSrc = read('js/views/docs.js') || '';
  const userDocsFrag = DOCS_FRAGS.filter((f) => f !== 'docs-admin')
    .map((f) => read('views/' + f + '.html') || '').join('\n');
  check('用户文档不含发信配置与部署信息',
    !/SMTP|VEIL_MAX_BODY_MB|环境变量|首位管理员|根管理员|node server\.js/.test(userDocsFrag));
  check('用户文档以「管理员统一管理」交代管理员控制的功能',
    userDocsFrag.indexOf('由管理员统一管理') !== -1);
  const adminDocsFrag = read('views/docs-admin.html') || '';
  check('管理员文档含初始化/发信/兑换码/权限/接口/运行参数章节',
    ['init', 'mail', 'codes', 'users', 'api', 'runtime'].every((id) => adminDocsFrag.indexOf('id="' + id + '"') !== -1));
  check('管理员文档承接被剥离的部署信息',
    /SMTP/.test(adminDocsFrag) && /VEIL_MAX_BODY_MB/.test(adminDocsFrag) && /首位管理员/.test(adminDocsFrag));
  check('管理员文档独立成组、不混入用户文档导航',
    docsJsSrc.indexOf('ADMIN_PAGES') !== -1 && docsJsSrc.indexOf('groupOf(') !== -1);

  const loginFrag = read('views/login.html') || '';
  const loginJs = read('js/views/login.js') || '';
  check('登录页含表单与错误提示', loginFrag.indexOf('form-login') !== -1 && loginFrag.indexOf('id="msg"') !== -1);
  check('登录页支持用户名或邮箱', loginFrag.indexOf('用户名或邮箱') !== -1);
  check('登录页支持邮箱验证码登录', ['login-mode', 'login-email', 'login-code', 'login-send', 'form-login-code']
    .every((id) => loginFrag.indexOf(id) !== -1));
  check('登录视图走两种接口', loginJs.indexOf('/api/auth/login') !== -1 &&
    loginJs.indexOf('/api/auth/login/email') !== -1 && loginJs.indexOf("purpose: 'login'") !== -1);
  // 密码登录也要人机验证：页面有挑战块、提交前卡一道、提交时带上票据
  check('登录页密码表单也带人机验证', ['login-pw-captcha-q', 'login-pw-captcha-a', 'login-pw-captcha-refresh']
    .every((id) => loginFrag.indexOf('id="' + id + '"') !== -1) &&
    loginFrag.indexOf('id="login-pw-captcha-q"') < loginFrag.indexOf('id="submit"'));
  check('密码登录提交并校验人机验证', loginJs.indexOf('captchaId: pwCaptcha.captchaId') !== -1 &&
    loginJs.indexOf('请先完成上方的人机验证') !== -1 && loginJs.indexOf('loadPwCaptcha') !== -1);
  check('人机验证样式在共用设计系统里', (read('css/veil.css') || '').indexOf('.captcha__bar') !== -1);
  check('自动接线覆盖密码登录的验证码', (read('js/pow-autowire.js') || '').indexOf("'#login-pw-captcha-q'") !== -1);

  const regFrag = read('views/register.html') || '';
  check('注册页含邀请码与初始化两条路径', regFrag.indexOf('form-init') !== -1 &&
    regFrag.indexOf('init-username') !== -1);
  check('注册页含邮箱与验证码输入', ['reg-email', 'reg-email-code', 'reg-email-send'].every((id) =>
    regFrag.indexOf('id="' + id + '"') !== -1));
  check('注册页先人机验证再发邮箱验证码', regFrag.indexOf('captcha') !== -1 &&
    regFrag.indexOf('captcha') < regFrag.indexOf('reg-mail-block'));
  const regJs = read('js/views/register.js') || '';
  check('注册视图提交邮箱验证码', regJs.indexOf('emailCode') !== -1 &&
    regJs.indexOf("purpose: 'register'") !== -1 && regJs.indexOf('/api/auth/email/code') !== -1);

  const resetFrag = read('views/reset.html') || '';
  const resetJs = read('js/views/reset.js') || '';
  check('找回密码页含邮箱/验证码/新密码', ['reset-email', 'reset-code', 'reset-password'].every((id) =>
    resetFrag.indexOf('id="' + id + '"') !== -1));
  check('找回密码走邮箱验证码接口', resetJs.indexOf("purpose: 'reset'") !== -1 &&
    resetJs.indexOf('/api/auth/password/reset') !== -1);
  check('登录页提供找回密码入口', (read('views/login.html') || '').indexOf('href="/reset"') !== -1);

  const dashEmailJs = read('js/views/dashboard.js') || '';
  check('控制台可绑定/换绑/解绑邮箱', dashFrag.indexOf('dash-email-manage') !== -1 &&
    dashFrag.indexOf('dash-email') !== -1 && dashEmailJs.indexOf('/api/auth/email/bind') !== -1 &&
    dashEmailJs.indexOf("'/api/auth/email'") !== -1);
  check('管理页可配置 SMTP 发信', adminFrag.indexOf('admin-mail-form') !== -1 &&
    adminFrag.indexOf('admin-mail-secure') !== -1 && adminJs.indexOf('/api/admin/mail') !== -1 &&
    adminJs.indexOf('/api/admin/mail/test') !== -1);
  check('不活跃账号门槛为 365 天', adminFrag.indexOf('365 天') !== -1 && adminJs.indexOf('365 天') !== -1);

  const nfFrag = read('views/notfound.html') || '';
  check('404 视图含回首页与次级入口', nfFrag.indexOf('href="/"') !== -1 && nfFrag.indexOf('/docs') !== -1);

  const homeJs = read('js/views/home.js') || '';
  const homeFrag = read('views/home.html') || '';
  check('首页读取平台公开统计', homeJs.indexOf('/api/public/stats') !== -1 && homeFrag.indexOf('home-stats') !== -1);
  check('首页 24h 用量用精确值（千分位）',
    /'last24h\.tokens':\s*\{\s*v:[^}]+format:\s*U\.fmt\.int/.test(homeJs) &&
    /'last24h\.requests':\s*\{\s*v:[^}]+format:\s*U\.fmt\.int/.test(homeJs) &&
    /'lifetime\.tokens':\s*\{\s*v:[^}]+format:\s*U\.fmt\.int/.test(homeJs));
  check('超长数字有缩字号样式', (read('css/views/home.css') || '').indexOf('.stats__v.is-long') !== -1);
  check('首页导航到注册与文档', homeFrag.indexOf('/register') !== -1 && homeFrag.indexOf('/docs') !== -1);
  check('外壳导航覆盖控制台/密钥/游乐场', ['/dashboard', '/keys', '/playground'].every((h) => app.indexOf("href: '" + h + "'") !== -1));

  console.log('--- 8a. 红包 ---');
  const rpFrag = read('views/redpackets.html') || '';
  const rpJs = read('js/views/redpackets.js') || '';
  const rpcFrag = read('views/redpacket.html') || '';
  const rpcJs = read('js/views/redpacket.js') || '';
  check('红包管理页含发红包表单与列表', ['rp-create', 'rp-slug', 'rp-type', 'rp-unit', 'rp-amount',
    'rp-count', 'rp-claim-hours', 'rp-grant-hours', 'rp-list'].every((id) => rpFrag.indexOf(id) !== -1));
  check('红包管理页写明 24 小时上限', rpFrag.indexOf('最多 24 小时') !== -1);
  check('红包管理页走红包接口', rpJs.indexOf('/api/red-packets') !== -1 &&
    rpJs.indexOf('perAmount') !== -1 && rpJs.indexOf("'lucky'") !== -1 && rpJs.indexOf("'normal'") !== -1);
  check('红包管理页可复制领取链接与撤销', rpJs.indexOf('claimLink(') !== -1 &&
    rpJs.indexOf('data-act="cancel"') !== -1 && rpJs.indexOf('apiDelete(') !== -1);
  check('红包管理页订阅账号事件', /VeilEvents\.on\('account'/.test(rpJs));
  check('领红包页含人机验证与结果块', ['rpc-cap-btn', 'rpc-claim', 'rpc-result', 'rpc-url', 'rpc-copy']
    .every((id) => rpcFrag.indexOf(id) !== -1));
  check('领红包页复用共用的人机验证组件', rpcJs.indexOf('mountCaptcha') !== -1 &&
    rpcJs.indexOf('/api/auth/captcha') !== -1 && rpcJs.indexOf('/claim') !== -1);
  check('领红包页带设备指纹与本地记录', rpcJs.indexOf('function fingerprint(') !== -1 &&
    rpcJs.indexOf('localStorage') !== -1 && rpcJs.indexOf('canvas') !== -1);
  check('领红包页不写死站点地址', !/localhost|127\.0\.0\.1|:7301/.test(rpcFrag + rpcJs) &&
    rpcJs.indexOf('window.location.origin') !== -1);
  // 红包不进主导航：只有密钥页里的入口，导航表里没有它
  const navBlock = /const NAV = \[([\s\S]*?)\];/.exec(app);
  check('红包不出现在主导航', !!navBlock && navBlock[1].indexOf('/redpackets') === -1);
  check('红包路由带登录守卫（管理页）', /path:\s*'\/redpackets'[^}]*auth:\s*true/.test(app));
  check('领红包路由带路径参数', app.indexOf("path: '/red/:id'") !== -1 &&
    app.indexOf("view: 'redpacket'") !== -1 && app.indexOf('route.params') !== -1);
  check('密钥页提供红包入口', keysFrag.indexOf('href="/redpackets"') !== -1);
  // 单个红包的状态页：每一份的使用量
  const rpsFrag = read('views/redpacket-status.html') || '';
  const rpsJs = read('js/views/redpacket-status.js') || '';
  check('红包状态页含用量容器', ['rps-summary', 'rps-meta', 'rps-list', 'rps-copy']
    .every((id) => rpsFrag.indexOf(id) !== -1));
  check('红包状态页走状态接口', rpsJs.indexOf("'/status'") !== -1 || rpsJs.indexOf('/status') !== -1);
  check('红包状态页区分使用状态', ['未使用', '使用中', '已用尽'].every((t) => rpsJs.indexOf(t) !== -1));
  check('红包列表可进入状态页', rpJs.indexOf("'/redpackets/'") !== -1 || rpJs.indexOf('/redpackets/') !== -1);
  check('状态页路由带登录守卫', /path:\s*'\/redpackets\/:id'[^}]*auth:\s*true/.test(app));

  // 接入说明三处共用：托管地址作 baseurl、API Key 留空或任意填写、可用四协议
  const uiSrc = read('js/ui.js') || '';
  check('接入说明收在共用层', uiSrc.indexOf('function relayUsage(') !== -1 &&
    uiSrc.indexOf('relayUsage: relayUsage') !== -1 &&
    uiSrc.indexOf('留空或任意填写') !== -1 &&
    uiSrc.indexOf('Anthropic') !== -1 && uiSrc.indexOf('Gemini') !== -1);
  check('接入说明样式在共用设计系统里', (read('css/veil.css') || '').indexOf('.usage__row') !== -1 &&
    (read('css/veil.css') || '').indexOf('.usage__k') !== -1);
  check('密钥页展示接入说明', keysJs.indexOf('U.relayUsage()') !== -1 &&
    keysFrag.indexOf('留空或任意填写') !== -1);
  check('公开页展示接入说明', pubJs.indexOf('U.relayUsage()') !== -1);
  check('领取页展示接入说明', rpcFrag.indexOf('rpc-usage') !== -1 && rpcJs.indexOf('U.relayUsage()') !== -1);
  // 删除声明：到期删除、领取后 N 小时内一直没用也会失效（不再写「仅显示一次」）
  check('领取页有删除声明', rpcFrag.indexOf('rp-claim__notice') !== -1 &&
    rpcJs.indexOf('到期后自动删除') !== -1 && rpcJs.indexOf('一直没有使用也将失效') !== -1 &&
    rpcJs.indexOf('idleHours') !== -1);
  check('领取页不再声称地址仅显示一次', rpcJs.indexOf('仅显示一次') === -1 &&
    rpcJs.indexOf('只显示一次') === -1);
  check('删除声明有样式', (read('css/views/redpacket.css') || '').indexOf('.rp-claim__notice') !== -1);
  check('状态页含已回收状态', rpsJs.indexOf('已回收') !== -1 && rpsJs.indexOf('revoked') !== -1);
  // 列表卡片上也要能看到「已回收」份数（数据来自 claims[].revokedAt，纯前端拼装即可）
  check('列表卡片显示已回收份数', rpJs.indexOf('已回收') !== -1 && rpJs.indexOf('revokedAt') !== -1 &&
    rpJs.indexOf('function revokedCount(') !== -1);
  // 管理页可改「红包地址空闲回收」：保存即生效，不需要重启
  check('管理页有空闲回收配置', adminFrag.indexOf('admin-rp-idle') !== -1 &&
    adminFrag.indexOf('admin-rp-idle-save') !== -1 && adminFrag.indexOf('admin-rp-idle-reset') !== -1 &&
    adminJs.indexOf('/api/admin/settings') !== -1 && adminJs.indexOf('redPacketIdleHours') !== -1);
  // 每个红包可单独配置空闲窗口：留空跟站点，0 = 关闭
  check('发红包可单独设置空闲回收', rpFrag.indexOf('rp-idle') !== -1 &&
    rpJs.indexOf('body.idleHours') !== -1 && rpJs.indexOf('idleHoursOwn') !== -1 &&
    rpsJs.indexOf('idleHoursOwn') !== -1);
  check('红包路由在服务端外壳白名单里', (read('../server.js') || '').indexOf("'/redpackets'") !== -1 &&
    (read('../server.js') || '').indexOf('SPA_DYNAMIC_ROUTES') !== -1);
  // 回收规则是「领了不用」才回收：三处文案都要说清楚
  check('红包页文案为未使用回收', rpFrag.indexOf('未使用自动回收') !== -1 &&
    rpJs.indexOf('未使用回收') !== -1 && rpsJs.indexOf('未使用回收') !== -1 &&
    adminFrag.indexOf('未使用地址回收') !== -1);

  console.log('--- 8b. 实时刷新（SSE） ---');
  const evJs = read('js/events.js') || '';
  check('实时层提供登录流与匿名公开流',
    evJs.indexOf("'/api/events?ticket='") !== -1 && evJs.indexOf('openPublic') !== -1 &&
    evJs.indexOf("'/api/public/events'") !== -1);
  check('匿名流连不上时退化为可见时轮询', evJs.indexOf('startPoll') !== -1 && evJs.indexOf('document.hidden') !== -1);
  check('账号事件类型已接线', evJs.indexOf("'account'") !== -1);
  check('首页订阅公开统计', homeJs.indexOf('openPublic') !== -1);
  check('公开页订阅公开目录', (read('js/views/public.js') || '').indexOf('openPublic') !== -1);
  check('用户列表订阅管理员事件', (read('js/views/admin-users.js') || '').indexOf("VeilEvents.on('admin'") !== -1);
  check('密钥页订阅用量事件', keysJs.indexOf("VeilEvents.on('stats'") !== -1);
  check('控制台订阅 keys 与 account 事件',
    dashEmailJs.indexOf("VeilEvents.on('keys'") !== -1 && dashEmailJs.indexOf("VeilEvents.on('account'") !== -1);
  check('控制台自动刷新走软刷新',
    dashEmailJs.indexOf('function softKeys(') !== -1 && dashEmailJs.indexOf('function softTokens(') !== -1 &&
    dashEmailJs.indexOf('function softInvites(') !== -1 &&
    /on\('keys'[\s\S]{0,500}refreshKeysSoft\(/.test(dashEmailJs) &&
    /on\('account'[\s\S]{0,500}refreshTokensSoft\(/.test(dashEmailJs));
  check('管理页按 action 刷新对应表', adminJs.indexOf("act === 'invites'") !== -1 && adminJs.indexOf("act === 'codes'") !== -1);
  check('管理页自动刷新走软刷新',
    adminJs.indexOf('function softInvites(') !== -1 && adminJs.indexOf('function softCodes(') !== -1 &&
    adminJs.indexOf('refreshInvitesSoft()') !== -1 && adminJs.indexOf('refreshCodesSoft()') !== -1);
  check('用户列表自动刷新走软刷新',
    (read('js/views/admin-users.js') || '').indexOf('function softRefresh(') !== -1 &&
    (read('js/views/admin-users.js') || '').indexOf('refreshSoft();') !== -1);
  const uiSource = read('js/ui.js') || '';
  check('数字滚动从上次的值接着滚（实时刷新不闪回 0）',
    uiSource.indexOf('__countTo') !== -1 && uiSource.indexOf('from === to') !== -1);

  console.log('--- 9. 安全与文案约束 ---');
  for (const v of VIEWS) {
    const src = read('js/views/' + v + '.js') || '';
    check(v + ' 不使用 eval / new Function / document.write',
      !/\beval\s*\(/.test(src) && !/new\s+Function\s*\(/.test(src) && !/document\.write\s*\(/.test(src));
  }
  for (const v of ['dashboard', 'admin', 'keys']) {
    const src = read('js/views/' + v + '.js') || '';
    check(v + ' 渲染动态数据时使用 U.esc', src.indexOf('U.esc(') !== -1);
  }
  const allFragments = VIEWS.map((v) => read('views/' + v + '.html') || '').join('\n');
  check('视图不出现内部账号名', !/RootAdmin|rootadmin/.test(allFragments));
  check('视图不写死本机地址或端口', !/localhost|127\.0\.0\.1|:7301/.test(allFragments));
  check('界面文案不含 emoji', !/[\u{1F300}-\u{1FAFF}]/u.test(allFragments));

  console.log('SUMMARY pass=' + pass + ' fail=' + fail);
  process.exitCode = fail > 0 ? 1 : 0;
}

try {
  main();
} catch (err) {
  console.error('FATAL', err && (err.stack || err.message));
  process.exitCode = 1;
}