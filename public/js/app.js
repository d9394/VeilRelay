/* ============================================================
   VeilRelay · public/js/app.js —— SPA 外壳（零依赖）
   职责：主题（跟随系统 / 用户覆盖 / 切换动画）、顶栏与页脚、
         History 路由（软导航、预取、返回）、视图挂载与清理。
   视图契约（public/js/views/<name>.js）：
     export default {
       title: '文档标题',
       css: 'docs',                 // 可选：加载 /css/views/docs.css
       mount(root, ctx) {},         // 可 async；可返回 cleanup 函数
     }
   视图模板：public/views/<name>.html（只含 <main> 内部片段）
   路由可用 frag 指定别的片段：文档拆成多页时共用 docs 模块、各页各一份片段。
   ============================================================ */

const html = document.documentElement;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

// 路由契约：view = js/views/<view>.js 模块；frag = views/<frag>.html 片段（缺省同 view）。
// 文档拆成多页后共用同一个视图模块，片段各不相同，所以两者要能分开指定。
const ROUTES = [
  { path: '/', view: 'home', title: '首页', nav: 'home' },
  { path: '/docs', view: 'docs', title: '文档', nav: 'docs' },
  { path: '/docs/guide', view: 'docs', frag: 'docs-guide', title: '协议与调用', nav: 'docs' },
  { path: '/docs/pricing', view: 'docs', frag: 'docs-pricing', title: '模型与计费', nav: 'docs' },
  { path: '/docs/account', view: 'docs', frag: 'docs-account', title: '账号与积分', nav: 'docs' },
  { path: '/docs/api', view: 'docs', frag: 'docs-api', title: 'API 参考', nav: 'docs' },
  { path: '/docs/security', view: 'docs', frag: 'docs-security', title: '安全与答疑', nav: 'docs' },
  { path: '/playground', view: 'playground', title: '游乐场', nav: 'playground' },
  { path: '/login', view: 'login', title: '登录' },
  { path: '/register', view: 'register', title: '注册' },
  { path: '/reset', view: 'reset', title: '找回密码' },
  { path: '/dashboard', view: 'dashboard', title: '控制台', nav: 'dashboard', auth: true },
  { path: '/keys', view: 'keys', title: '密钥', nav: 'keys', auth: true },
  // Key 查询：普通 Key 需登录属主，红包授权地址匿名可查（领取者本来不注册），所以不加 auth
  { path: '/query', view: 'key-query', title: 'Key 查询', nav: 'query' },
  { path: '/public', view: 'public', title: '公开 Key', nav: 'public' },
  // 红包：与密钥页分开、不进主导航（入口在密钥页）；领取页 /red/<红包ID> 匿名可开
  { path: '/redpackets', view: 'redpackets', title: '红包', auth: true },
  // 单个红包的使用状态（每一份用掉多少），仅属主可看
  { path: '/redpackets/:id', view: 'redpacket-status', title: '红包状态', auth: true },
  { path: '/red/:id', view: 'redpacket', title: '领取红包' },
  { path: '/admin', view: 'admin', title: '管理', nav: 'admin', auth: true, admin: true },
  { path: '/admin/users', view: 'admin-users', title: '用户列表', nav: 'admin', auth: true, admin: true },
  // 管理员文档：与用户文档共用 docs 模块，独立片段与独立分页导航；仅管理员可进入
  { path: '/admin/docs', view: 'docs', frag: 'docs-admin', title: '管理员文档', nav: 'admin', auth: true, admin: true }
];

const NAV = [
  { key: 'home', href: '/', label: '首页' },
  { key: 'dashboard', href: '/dashboard', label: '控制台' },
  { key: 'keys', href: '/keys', label: '密钥' },
  { key: 'query', href: '/query', label: '查询' },
  { key: 'public', href: '/public', label: '公开' },
  { key: 'playground', href: '/playground', label: '游乐场' },
  { key: 'docs', href: '/docs', label: '文档' }
];

const state = { me: null, route: null, cleanup: null, navToken: 0, ready: false };
const viewCache = new Map();

/* ---------------- 主题 ---------------- */
const THEME_COLOR = { dark: '#0a0a0b', light: '#ffffff' };

function themeNow() {
  const t = html.getAttribute('data-theme');
  return t === 'light' ? 'light' : 'dark';
}

// 上一次画过的主题 + 画在哪个按钮节点上：两者都没变时图标/无障碍文案必然是当前值。
// nav 重建会换掉按钮节点，节点身份不同即自动失效；另外重建时显式清空（见 renderNav）。
let paintedTheme = null;
let paintedBtn = null;

function paintTheme(t) {
  html.setAttribute('data-theme', t);
  const meta = $('#meta-theme');
  if (meta) meta.setAttribute('content', THEME_COLOR[t] || THEME_COLOR.dark);
  const btn = $('#theme-toggle');
  if (!btn) return;
  if (t === paintedTheme && btn === paintedBtn) return;
  btn.innerHTML = IC.get(t === 'dark' ? 'sun' : 'moon', 18);
  btn.setAttribute('aria-label', t === 'dark' ? '切换到浅色模式' : '切换到深色模式');
  btn.setAttribute('title', t === 'dark' ? '浅色模式' : '深色模式');
  paintedTheme = t;
  paintedBtn = btn;
}

function applyTheme(t, persist) {
  html.setAttribute('data-theme', t);
  if (persist) { try { localStorage.setItem('veil.theme', t); } catch (e) {} }
  paintTheme(t);
}

function toggleTheme(ev) {
  const next = themeNow() === 'dark' ? 'light' : 'dark';
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!document.startViewTransition || reduce) {
    html.classList.add('theme-anim');
    applyTheme(next, true);
    window.setTimeout(() => html.classList.remove('theme-anim'), 320);
    return;
  }
  const x = ev && ev.clientX ? ev.clientX : window.innerWidth - 48;
  const y = ev && ev.clientY ? ev.clientY : 24;
  const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  const vt = document.startViewTransition(() => applyTheme(next, true));
  vt.ready.then(() => {
    document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
      { duration: 420, easing: 'cubic-bezier(.2,.7,.3,1)', pseudoElement: '::view-transition-new(root)' }
    );
  }).catch(() => {});
}

/* ---------------- 顶栏 ---------------- */
function isAdminRole(me) {
  return !!me && (me.role === 'admin' || me.role === 'root');
}

// 上一次成功渲染的 HTML（自己生成的字符串，不回读 innerHTML 做序列化比较）。
// 初值 null：模板串永不为 null，保证首次渲染一定发生。
let navHtml = null;
let footerHtml = null;

function renderNav() {
  const nav = $('#nav');
  if (!nav) return;
  const me = state.me;
  const active = state.route ? state.route.nav : '';
  const admin = isAdminRole(me);

  const links = NAV.map((it) => (
    `<a class="nav__link" href="${it.href}"${it.key === active ? ' aria-current="page"' : ''}>${it.label}</a>`
  )).join('') + (admin
    ? `<a class="nav__link" href="/admin"${active === 'admin' ? ' aria-current="page"' : ''}>管理</a>`
    : '');

  const right = me
    ? `<a class="nav__account" href="/dashboard" title="当前账号">
         <span class="dot dot--ok"></span><span class="nav__name">${U.esc(me.username)}</span>
         ${me.points !== undefined ? `<span class="badge">${U.fmt.int(me.points)} 分</span>` : ''}
       </a>
       <button class="iconbtn" type="button" id="nav-logout" aria-label="退出登录" title="退出登录">${IC.get('logout', 18)}</button>`
    : `<a class="btn btn--sm btn--ghost" href="/login">登录</a>
       <a class="btn btn--sm btn--primary" href="/register">开始使用</a>`;

  const markup = `
    <div class="nav__inner wrap">
      <a class="brand" href="/" aria-label="VeilRelay 首页">
        <span class="brand__mark">${IC.brand(22)}</span>
        <span class="brand__text">VeilRelay<span class="brand__en">/ 帷渡</span></span>
      </a>
      <nav class="nav__links" aria-label="主导航">${links}</nav>
      <div class="nav__right">
        ${right}
        <button class="iconbtn" type="button" id="theme-toggle" aria-label="切换主题"></button>
        <button class="iconbtn nav__toggle" type="button" id="nav-toggle" aria-label="打开导航" aria-expanded="false">${IC.get('menu', 20)}</button>
      </div>
    </div>
    <div class="drawer" id="nav-drawer" hidden>
      ${NAV.map((it) => `<a href="${it.href}"${it.key === active ? ' aria-current="page"' : ''}>${it.label}</a>`).join('')}
      ${admin ? `<a href="/admin"${active === 'admin' ? ' aria-current="page"' : ''}>管理</a>` : ''}
      <div class="drawer__foot">
        ${me
          ? `<a href="/dashboard">${U.esc(me.username)}</a><button class="btn btn--sm" type="button" id="drawer-logout">退出登录</button>`
          : `<a class="btn btn--sm btn--block" href="/login">登录</a><a class="btn btn--sm btn--primary btn--block" href="/register">开始使用</a>`}
      </div>
    </div>`;

  // 与上次完全相同：旧节点和它上面的监听器仍然有效，跳过 innerHTML 与 bindNav。
  // 例外：抽屉被打开时（DOM 与模板不同）强制重建，沿用原实现「换页即收起」的行为。
  const drawer = $('#nav-drawer');
  const rebuild = markup !== navHtml || !!(drawer && !drawer.hidden);
  if (rebuild) {
    nav.innerHTML = markup;
    navHtml = markup;
    // 主题按钮是新建的节点：清掉「已画」标记，保证 paintTheme 重新写图标。
    paintedTheme = null;
    paintedBtn = null;
  }
  paintTheme(themeNow());
  if (rebuild) bindNav();
}

function bindNav() {
  const nav = $('#nav');
  const toggle = $('#nav-toggle');
  const drawer = $('#nav-drawer');
  if (toggle && drawer) {
    toggle.addEventListener('click', (ev) => {
      // 阻止冒泡：下面的图标会被 innerHTML 替换，旧 target 脱离 DOM。
      // 全局「点击外部关闭」会误判成外部点击，导致抽屉开了又立刻关。
      ev.stopPropagation();
      const open = drawer.hidden;
      drawer.hidden = !open;
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.innerHTML = IC.get(open ? 'x' : 'menu', 20);
      document.body.classList.toggle('is-drawer-open', open);
    });
  }
  const themeBtn = $('#theme-toggle');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

  const doLogout = () => {
    A.apiPost('/api/auth/logout', {}).catch(() => {}).then(() => {
      A.clearAuth();
      state.me = null;
      if (window.VeilEvents) window.VeilEvents.stop();
      renderNav();
      navigate('/login');
    });
  };
  const lo = $('#nav-logout');
  if (lo) lo.addEventListener('click', doLogout);
  const dl = $('#drawer-logout');
  if (dl) dl.addEventListener('click', doLogout);
}

function renderFooter() {
  const f = $('#footer');
  if (!f) return;
  const markup = `
    <div class="wrap footer__grid">
      <div class="footer__brand">
        <span class="brand"><span class="brand__mark">${IC.brand(20)}</span><span class="brand__text">VeilRelay</span></span>
        <p class="small dim">把模型密钥安全地借给别人用。一条专属地址就是开门口令，密钥全程加密保存，不记录对话内容。</p>
      </div>
      <div class="footer__col">
        <p class="eyebrow">产品</p>
        <a class="link" href="/dashboard">控制台</a>
        <a class="link" href="/keys">密钥管理</a>
        <a class="link" href="/query">Key 查询</a>
        <a class="link" href="/public">公开 Key</a>
        <a class="link" href="/playground">接口游乐场</a>
      </div>
      <div class="footer__col">
        <p class="eyebrow">资源</p>
        <a class="link" href="/docs">使用文档</a>
        <a class="link" href="/docs/security">安全承诺</a>
        <a class="link" href="/docs/api">API 参考</a>
      </div>
    </div>
    <div class="wrap footer__base">
      <span>© ${new Date().getFullYear()} VeilRelay · 模型密钥托管</span>
      <span class="mono dim">${state.me ? '已登录：' + U.esc(state.me.username) : '安全 · 轻量 · 无依赖'}</span>
    </div>`;
  // 页脚是纯静态 + 账号名/年份，字符串相同就没有必要重写 DOM
  if (markup === footerHtml) return;
  f.innerHTML = markup;
  footerHtml = markup;
}

/* ---------------- 路由 ---------------- */
function normalize(pathname) {
  if (!pathname) return '/';
  let p = pathname.replace(/\/+$/, '');
  if (p === '') p = '/';
  return p;
}

function matchRoute(pathname) {
  const p = normalize(pathname);
  for (const r of ROUTES) {
    if (r.path === p) return r;
    // 带参数的路由（如 /red/:id）：逐段比对，':' 开头的段收集成 params
    if (r.path.indexOf(':') === -1) continue;
    const rSeg = r.path.split('/');
    const pSeg = p.split('/');
    if (rSeg.length !== pSeg.length) continue;
    const params = {};
    let hit = true;
    for (let i = 0; i < rSeg.length; i += 1) {
      if (rSeg[i].charAt(0) === ':') {
        if (pSeg[i] === '') { hit = false; break; }
        params[rSeg[i].slice(1)] = pSeg[i];
        continue;
      }
      if (rSeg[i] !== pSeg[i]) { hit = false; break; }
    }
    if (hit) return Object.assign({}, r, { params });
  }
  return null;
}

function progress(on) {
  const el = $('#progress');
  if (!el) return;
  el.classList.toggle('is-active', !!on);
  el.classList.toggle('is-done', !on);
}

// 视图模块版本串：静态资源带 max-age=300，改过 views/*.js 之后必须改这里，
// 否则浏览器可能拿旧模块配新片段（页面看着像坏了）。片段本身是 no-cache，不受影响。
const VIEW_VERSION = '2026-11-30-key-query';

// 片段名：路由可用 frag 覆盖（文档多页共用 docs 模块，各页片段不同）；省略时与视图同名。
// 注意不要「按 view 反查 frag」——同一个模块有多条路由，反查会拿错页。
function fragOf(name, frag) {
  return frag || name;
}

// 缓存键是片段名：同一模块 + 同一片段才算同一次加载，模块本身按 URL 由浏览器缓存。
async function loadView(name, fragName) {
  const frag = fragOf(name, fragName);
  if (viewCache.has(frag)) return viewCache.get(frag);
  const p = Promise.all([
    fetch('/views/' + frag + '.html', { credentials: 'same-origin' }).then((r) => {
      if (!r.ok) throw new Error('view ' + frag + ' ' + r.status);
      return r.text();
    }),
    import('/js/views/' + name + '.js?v=' + encodeURIComponent(VIEW_VERSION)).then((m) => m.default || m)
  ]).then(([markup, mod]) => {
    if (mod && mod.css) loadCss(mod.css);
    return { frag: markup, mod };
  });
  viewCache.set(frag, p);
  try {
    return await p;
  } catch (err) {
    viewCache.delete(frag);
    throw err;
  }
}

const cssLoaded = new Set();
function loadCss(name) {
  if (cssLoaded.has(name)) return;
  cssLoaded.add(name);
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  // 视图 CSS 与视图模块共用版本串：改过样式后不会被浏览器缓存里的旧样式压住。
  l.href = '/css/views/' + name + '.css?v=' + encodeURIComponent(VIEW_VERSION);
  l.setAttribute('data-view-css', name);
  document.head.appendChild(l);
}

async function ensureMe(force) {
  if (!A.getToken()) { state.me = null; return null; }
  try {
    state.me = await A.getMe(!!force, { noAuthRedirect: true });
  } catch (err) {
    if (err && err.status === 401) { A.clearAuth(); state.me = null; }
  }
  return state.me;
}

function errorPanel(err) {
  return `<section class="section"><div class="wrap"><div class="callout callout--danger">
    <p class="strong">页面加载失败</p><p class="small dim mb-0">${U.esc(err && err.message ? err.message : '未知错误')}</p>
  </div></div></section>`;
}

async function renderRoute(route, url) {
  const token = ++state.navToken;
  const view = $('#view');
  progress(true);

  // 视图片段/模块是公开静态资源，与权限判定没有依赖：先发出去，和 ensureMe 并行。
  const viewPromise = loadView(route.view, route.frag);
  // 守卫分支可能提前 return，那时没人 await 这个 Promise：挂一个空 catch 防未处理拒绝
  // （loadView 内部仍会在失败时清除 viewCache，下面的 await 照常拿到 reject）。
  viewPromise.catch(() => {});

  if (route.auth) {
    const me = await ensureMe(true);
    if (!me) {
      progress(false);
      navigate('/login?next=' + encodeURIComponent(url.pathname + url.search + url.hash), { replace: true });
      return;
    }
    if (route.admin && !isAdminRole(me)) {
      progress(false);
      U.toast('没有权限访问管理后台', true);
      navigate('/dashboard', { replace: true });
      return;
    }
  }

  let loaded;
  try {
    loaded = await viewPromise;
  } catch (err) {
    if (token === state.navToken) {
      view.innerHTML = errorPanel(err);
      document.documentElement.setAttribute('data-veil-error', String(err && err.message));
      progress(false);
    }
    return;
  }
  if (token !== state.navToken) return;

  if (typeof state.cleanup === 'function') {
    try { state.cleanup(); } catch (e) {}
  }
  state.cleanup = null;

  view.innerHTML = loaded.frag;
  document.title = (loaded.mod.title || route.title) + ' · VeilRelay';
  // 外壳服务所有页面：规范化地址随路由改写（/api 会被服务端 301 到 /docs/api，这里不会出现别名）
  const canon = document.getElementById('canonical');
  if (canon) canon.setAttribute('href', url.pathname + url.search);
  state.route = route;
  renderNav();

  const ctx = {
    me: state.me,
    isAdmin: isAdminRole(state.me),
    path: url.pathname,
    // 带参数路由（如 /red/:id）的路径参数
    params: route.params || {},
    query: url.searchParams,
    hash: url.hash,
    navigate,
    refreshMe: async () => { const m = await ensureMe(true); state.me = m; renderNav(); return m; },
    refreshShell: () => { renderNav(); renderFooter(); }
  };

  try {
    const ret = await loaded.mod.mount(view, ctx);
    if (typeof ret === 'function') state.cleanup = ret;
    else if (ret && typeof ret.destroy === 'function') state.cleanup = () => ret.destroy();
  } catch (err) {
    document.documentElement.setAttribute('data-veil-error', String(err && err.message));
    U.toast('页面初始化失败：' + (err && err.message ? err.message : '未知错误'), true);
    console.error('[veil] mount failed', err);
  }

  view.classList.remove('is-entering');
  void view.offsetWidth;
  view.classList.add('is-entering');

  if (url.hash) {
    const target = document.getElementById(url.hash.slice(1));
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else window.scrollTo({ top: 0, behavior: 'auto' });
  } else {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
  progress(false);
}

async function navigate(to, opts = {}) {
  const url = new URL(to, location.href);
  if (url.origin !== location.origin) { window.location.href = url.href; return; }
  if (opts.replace) history.replaceState({ veil: true }, '', url);
  else history.pushState({ veil: true }, '', url);
  const route = matchRoute(url.pathname);
  await renderRoute(route || { path: url.pathname, view: 'notfound', title: '页面不存在' }, url);
}

function intercept(ev) {
  if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  const a = ev.target.closest('a[href]');
  if (!a) return;
  if (a.target && a.target !== '_self') return;
  if (a.hasAttribute('download') || a.dataset.hard !== undefined) return;
  const url = new URL(a.getAttribute('href'), location.href);
  if (url.origin !== location.origin) return;
  if (/^\/(api|u)\//.test(url.pathname)) return;
  // /api 与 /api.html 由服务端 301 到 API 文档页：走硬跳转，别让前端路由吃掉。
  if (url.pathname === '/api' || url.pathname === '/api.html') return;
  if (url.pathname === location.pathname && url.hash && url.search === location.search) {
    ev.preventDefault();
    const t = document.getElementById(url.hash.slice(1));
    if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  ev.preventDefault();
  navigate(url.pathname + url.search + url.hash);
}

// 悬停意图：指针在同一个链接上停留满 120ms 才预取。鼠标快速扫过顶栏时
// 每次 pointerover 都会重置计时器，只有最后停留的那个视图被预取（原来会预取全部）。
let prefetchTimer = 0;

function prefetch(ev) {
  const a = ev.target.closest && ev.target.closest('a[href]');
  if (!a) return;
  const url = new URL(a.getAttribute('href'), location.href);
  if (url.origin !== location.origin) return;
  const r = matchRoute(url.pathname);
  const frag = r ? (r.frag || r.view) : null;
  if (!r || !frag || viewCache.has(frag)) return;
  window.clearTimeout(prefetchTimer);
  prefetchTimer = window.setTimeout(() => {
    prefetchTimer = 0;
    if (!viewCache.has(frag)) loadView(r.view, r.frag).catch(() => {});
  }, 120);
}

/* ---------------- 启动 ---------------- */
async function boot() {
  paintTheme(themeNow());
  renderFooter();
  await ensureMe(false);
  renderNav();
  if (state.me && window.VeilEvents) window.VeilEvents.open();

  document.addEventListener('click', intercept);
  document.addEventListener('pointerover', prefetch, { passive: true });

  // 抽屉「点外部关闭」：全局只绑一次（bindNav 会因换页重复执行，不能在那里绑）
  document.addEventListener('click', (ev) => {
    const drawer = document.getElementById('nav-drawer');
    const toggle = document.getElementById('nav-toggle');
    if (!drawer || drawer.hidden) return;
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    if (path.indexOf(drawer) !== -1 || (toggle && path.indexOf(toggle) !== -1)) return;
    drawer.hidden = true;
    document.body.classList.remove('is-drawer-open');
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.innerHTML = IC.get('menu', 20);
    }
  });

  // Esc 关闭抽屉
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const drawer = document.getElementById('nav-drawer');
    const toggle = document.getElementById('nav-toggle');
    if (!drawer || drawer.hidden) return;
    drawer.hidden = true;
    document.body.classList.remove('is-drawer-open');
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.innerHTML = IC.get('menu', 20);
    }
  });
  window.addEventListener('popstate', () => {
    const route = matchRoute(location.pathname);
    renderRoute(route || { path: location.pathname, view: 'notfound', title: '页面不存在' }, new URL(location.href));
  });

  const url = new URL(location.href);
  const route = matchRoute(url.pathname);
  if (!route && url.pathname !== '/') {
    // 未知路径：先渲染 404 视图（服务端仍返回 404 状态）
  }
  await renderRoute(route || { path: url.pathname, view: 'notfound', title: '页面不存在' }, url);
  state.ready = true;
  document.documentElement.setAttribute('data-veil-ready', '1');
}

window.VeilApp = {
  navigate,
  refreshShell: () => { renderNav(); renderFooter(); },
  get me() { return state.me; },
  get isAdmin() { return isAdminRole(state.me); },
  icon: (n, s) => IC.get(n, s),
  theme: {
    get: themeNow,
    set: (t) => applyTheme(t === 'light' ? 'light' : 'dark', true),
    toggle: () => toggleTheme(null)
  }
};

boot().catch((err) => {
  document.documentElement.setAttribute('data-veil-error', String(err && err.message));
  console.error('[veil] boot failed', err);
});