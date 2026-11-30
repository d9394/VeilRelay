// 一次性修复脚本：把 rev-app.js（乱码回滚结果）按行回填为正确文本。
// 以 1 起始的行号定位 rev-app.js 里的损坏行，替换内容为原 app.js 的对应文本。
import fs from 'node:fs';

const SRC = 'scratch/rev-app.js';
const OUT = 'public/js/app.js';

const MAP = {
  2: [
    '   VeilRelay · public/js/app.js —— SPA 外壳（零依赖）',
    '   职责：主题（跟随系统 / 用户覆盖 / 切换动画）、顶栏与页脚、',
    '         History 路由（软导航、预取、返回）、视图挂载与清理。',
    '   视图契约（public/js/views/<name>.js）：'
  ].join('\n'),
  6: '       mount(root, ctx) {},         // 可 async；可返回 cleanup 函数',
  8: [
    '   视图模板：public/views/<name>.html（只含 <main> 内部片段）',
    '   路由可用 frag 指定别的片段：文档拆成多页时共用 docs 模块、各页各一份片段。',
    '   ============================================================ */'
  ].join('\n'),
  17: [
    '// 路由契约：view = js/views/<view>.js 模块；frag = views/<frag>.html 片段（缺省同 view）。',
    '// 文档拆成多页后共用同一个视图模块，片段各不相同，所以两者要能分开指定。',
    'const ROUTES = ['
  ].join('\n'),
  20: "  { path: '/docs/guide', view: 'docs', frag: 'docs-guide', title: '协议与调用', nav: 'docs' },",
  21: "  { path: '/docs/pricing', view: 'docs', frag: 'docs-pricing', title: '模型与计费', nav: 'docs' },",
  22: "  { path: '/docs/account', view: 'docs', frag: 'docs-account', title: '账号与积分', nav: 'docs' },",
  23: "  { path: '/docs/api', view: 'docs', frag: 'docs-api', title: 'API 参考', nav: 'docs' },",
  24: "  { path: '/docs/security', view: 'docs', frag: 'docs-security', title: '安全与答疑', nav: 'docs' },",
  25: "  { path: '/playground', view: 'playground', title: '游乐场', nav: 'playground' },",
  29: "  { path: '/dashboard', view: 'dashboard', title: '控制台', nav: 'dashboard', auth: true },",
  34: '  // 管理员文档：与用户文档共用 docs 模块，独立片段与独立分页导航；仅管理员可进入',
  35: "  { path: '/admin/docs', view: 'docs', frag: 'docs-admin', title: '管理员文档', nav: 'admin', auth: true, admin: true }",
  40: "  { key: 'dashboard', href: '/dashboard', label: '控制台' },",
  43: "  { key: 'playground', href: '/playground', label: '游乐场' },",
  58: [
    '// 上一次画过的主题 + 画在哪个按钮节点上：两者都没变时图标/无障碍文案必然是当前值。',
    '// nav 重建会换掉按钮节点，节点身份不同即自动失效；另外重建时显式清空（见 renderNav）。',
    'let paintedTheme = null;'
  ].join('\n'),
  69: "  btn.setAttribute('aria-label', t === 'dark' ? '切换到浅色模式' : '切换到深色模式');",
  107: [
    '// 上一次成功渲染的 HTML（自己生成的字符串，不回读 innerHTML 做序列化比较）。',
    '// 初值 null：模板串永不为 null，保证首次渲染一定发生。',
    'let navHtml = null;'
  ].join('\n'),
  126: '         ${me.points !== undefined ? `<span class="badge">${U.fmt.int(me.points)} 分</span>` : \'\'}',
  128: '       <button class="iconbtn" type="button" id="nav-logout" aria-label="退出登录" title="退出登录">${IC.get(\'logout\', 18)}</button>`',
  130: '       <a class="btn btn--sm btn--primary" href="/register">开始使用</a>`;',
  138: '      <nav class="nav__links" aria-label="主导航">${links}</nav>',
  150: '          ? `<a href="/dashboard">${U.esc(me.username)}</a><button class="btn btn--sm" type="button" id="drawer-logout">退出登录</button>`',
  151: '          : `<a class="btn btn--sm btn--block" href="/login">登录</a><a class="btn btn--sm btn--primary btn--block" href="/register">开始使用</a>`}',
  155: [
    '  // 与上次完全相同：旧节点和它上面的监听器仍然有效，跳过 innerHTML 与 bindNav。',
    '  // 例外：抽屉被打开时（DOM 与模板不同）强制重建，沿用原实现「换页即收起」的行为。',
    "  const drawer = $('#nav-drawer');"
  ].join('\n'),
  160: [
    '    // 主题按钮是新建的节点：清掉「已画」标记，保证 paintTheme 重新写图标。',
    '    paintedTheme = null;'
  ].join('\n'),
  173: [
    '      // 阻止冒泡：下面的图标会被 innerHTML 替换，旧 target 脱离 DOM。',
    '      // 全局「点击外部关闭」会误判成外部点击，导致抽屉开了又立刻关。',
    '      ev.stopPropagation();'
  ].join('\n'),
  206: '        <p class="small dim">把模型密钥安全地借给别人用。一条专属地址就是开门口令，密钥全程加密保存，不记录对话内容。</p>',
  210: '        <a class="link" href="/dashboard">控制台</a>',
  213: '        <a class="link" href="/playground">接口游乐场</a>',
  219: '        <a class="link" href="/docs/api">API 参考</a>',
  224: "      <span class=\"mono dim\">${state.me ? '已登录：' + U.esc(state.me.username) : '安全 · 轻量 · 无依赖'}</span>",
  226: '  // 页脚是纯静态 + 账号名/年份，字符串相同就没有必要重写 DOM',
  252: '// 视图模块版本串：静态资源带 max-age=300，改过 views/*.js 之后必须改这里，',
  253: [
    '// 否则浏览器可能拿旧模块配新片段（页面看着像坏了）。片段本身是 no-cache，不受影响。',
    "const VIEW_VERSION = '2026-11-27-admin-docs';"
  ].join('\n'),
  255: [
    '// 片段名：路由可用 frag 覆盖（文档多页共用 docs 模块，各页片段不同）；省略时与视图同名。',
    '// 注意不要「按 view 反查 frag」——同一个模块有多条路由，反查会拿错页。',
    'function fragOf(name, frag) {'
  ].join('\n'),
  259: [
    '// 缓存键是片段名：同一模块 + 同一片段才算同一次加载，模块本身按 URL 由浏览器缓存。',
    'async function loadView(name, fragName) {'
  ].join('\n'),
  287: [
    '  // 视图 CSS 与视图模块共用版本串：改过样式后不会被浏览器缓存里的旧样式压住。',
    "  l.href = '/css/views/' + name + '.css?v=' + encodeURIComponent(VIEW_VERSION);"
  ].join('\n'),
  313: [
    '  // 视图片段/模块是公开静态资源，与权限判定没有依赖：先发出去，和 ensureMe 并行。',
    '  const viewPromise = loadView(route.view, route.frag);'
  ].join('\n'),
  314: '  // 守卫分支可能提前 return，那时没人 await 这个 Promise：挂一个空 catch 防未处理拒绝',
  315: [
    '  // （loadView 内部仍会在失败时清除 viewCache，下面的 await 照常拿到 reject）。',
    '  viewPromise.catch(() => {});'
  ].join('\n'),
  352: '  // 外壳服务所有页面：规范化地址随路由改写（/api 会被服务端 301 到 /docs/api，这里不会出现别名）',
  399: "  await renderRoute(route || { path: url.pathname, view: 'notfound', title: '页面不存在' }, url);",
  411: [
    '  // /api 与 /api.html 由服务端 301 到 API 文档页：走硬跳转，别让前端路由吃掉。',
    "  if (url.pathname === '/api' || url.pathname === '/api.html') return;"
  ].join('\n'),
  422: '// 悬停意图：指针在同一个链接上停留满 120ms 才预取。鼠标快速扫过顶栏时',
  423: [
    '// 每次 pointerover 都会重置计时器，只有最后停留的那个视图被预取（原来会预取全部）。',
    'let prefetchTimer = 0;'
  ].join('\n'),
  481: "    renderRoute(route || { path: location.pathname, view: 'notfound', title: '页面不存在' }, new URL(location.href));",
  487: '    // 未知路径：先渲染 404 视图（服务端仍返回 404 状态）',
  489: "  await renderRoute(route || { path: url.pathname, view: 'notfound', title: '页面不存在' }, url);"
};

const raw = fs.readFileSync(SRC, 'utf8');
const lines = raw.split(/\r?\n/);
const missing = [];
const out = lines.map((line, i) => {
  const n = i + 1;
  if (Object.prototype.hasOwnProperty.call(MAP, n)) return MAP[n];
  if (line.includes('\uFFFD')) missing.push(n);
  return line;
});

if (missing.length) {
  console.error('unmapped damaged lines: ' + missing.join(','));
  process.exit(1);
}

const text = out.join('\n');
if (text.includes('\uFFFD')) {
  console.error('replacement char left in output');
  process.exit(1);
}
if (text.includes('\uFFFD') === false && text.includes('?')) {
  // 仅提示：合法的三元运算符也含 '?'，这里只确保没有「问号紧贴引号」的残留损坏
  const suspects = text.split('\n').filter((l) => /'\?|"\?|\?,|!?\s\?[^\s'":]/.test(l));
  if (suspects.length) console.log('suspect lines:\n' + suspects.slice(0, 20).join('\n'));
}

fs.writeFileSync(OUT, text, 'utf8');
console.log('written ' + OUT + ' lines=' + out.length);