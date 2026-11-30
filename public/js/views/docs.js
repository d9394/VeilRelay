/* 文档页（SPA 视图，多页）：分页导航、本页目录、上一页/下一页、
   示例地址填充、代码复制、带 hash 的首屏定位。

   多页共用这一个模块：app.js 的路由用 frag 指定片段，ctx.path 决定当前是哪一页。
   页面片段里只放正文与两个空容器（#docs-pages / #docs-toc-list / #docs-pager），
   导航一律由下面的 PAGES 生成，加页只改这一处。 */
const U = window.VeilUI;

// sections 只用于「旧链接 /docs#xxx 跳到对应页」的兜底，页内目录按片段里的标题自动生成
// PAGES 面向普通用户；管理员文档单独成组（ADMIN_PAGES），两组各自一套分页导航，互不混排。
const PAGES = [
  {
    path: '/docs',
    label: '总览',
    desc: '四步上手：创建账号、建 Key、拿地址、发请求',
    sections: ['quickstart', 'endpoints', 'next']
  },
  {
    path: '/docs/guide',
    label: '协议与调用',
    desc: '四协议路径、自动互译、媒体端点、限流与总额度',
    sections: ['protocols', 'translate', 'media', 'limits', 'reset-usage']
  },
  {
    path: '/docs/pricing',
    label: '模型与计费',
    desc: '模型黑白名单，按量 / 按次计价与用量口径',
    sections: ['models', 'pricing']
  },
  {
    path: '/docs/account',
    label: '账号与积分',
    desc: '积分规则、邮箱验证、邀请码与兑换码、令牌权限',
    sections: ['points', 'email', 'redeem', 'lookup', 'roles', 'scopes']
  },
  {
    path: '/docs/api',
    label: 'API 参考',
    desc: '接口一览、调用示例与错误码（/api 也会跳到这里）',
    sections: ['api', 'endpoints', 'errors']
  },
  {
    path: '/docs/security',
    label: '安全与答疑',
    desc: '密钥怎么存、日志留什么，以及常见问题',
    sections: ['security', 'faq']
  }
];

// 管理员文档：本站点只有一页，初始化、发信、权限、管理员接口与运行参数都收在这里。
// 入口在管理后台（/admin）与用户列表页；路由本身带 admin 守卫（见 app.js 的 ROUTES）。
const ADMIN_PAGES = [
  {
    path: '/admin/docs',
    label: '管理员文档',
    desc: '站点初始化、发信配置、身份与权限、管理员接口、运行参数',
    admin: true,
    sections: ['init', 'mail', 'codes', 'users', 'api', 'runtime']
  }
];

const ALL_PAGES = PAGES.concat(ADMIN_PAGES);
const groupOf = (page) => (page && page.admin ? ADMIN_PAGES : PAGES);

// 老链接的锚点在别的页上：直接按主题转发过去，避免「点了没反应」
const ALIAS = {
  api: '/docs/api',
  endpoints: '/docs/guide',
  security: '/docs/security',
  faq: '/docs/security'
};

function normalize(pathname) {
  const p = String(pathname || '').replace(/\/+$/, '');
  return p === '' ? '/' : p;
}

function pageOf(pathname) {
  const p = normalize(pathname);
  return ALL_PAGES.find((it) => it.path === p) || PAGES[0];
}

export default {
  title: '文档',
  css: 'docs',

  mount(root, ctx) {
    const page = pageOf(ctx && ctx.path);
    const hash = String((ctx && ctx.hash) || '');

    // 路由 title 统一是「文档」，真正带页名的标题在这里补上（管理员文档不重复「文档」后缀）
    document.title = page.admin ? page.label + ' · VeilRelay' : page.label + ' · 文档 · VeilRelay';

    fillOrigin(root);
    bindCopy(root);
    renderPages(root, page);
    renderToc(root);
    renderCards(root, page);
    renderPager(root, page);

    const cleanup = mountToc(root, ctx);

    // 老链接（/docs#api、/docs#security 等）落在本页没有的锚点上：转到它所在的那一页
    const id = hash.replace(/^#/, '').split('?')[0];
    if (id && !document.getElementById(id)) {
      const target = ALL_PAGES.find((it) => it.sections.indexOf(id) !== -1);
      const to = target && target.path !== page.path ? target.path : ALIAS[id];
      if (to) {
        // 下一帧再跳：当前这次渲染的收尾（动画类、进度条）还没跑完，直接 navigate 会和新渲染交错
        window.setTimeout(() => {
          if (ctx && typeof ctx.navigate === 'function') ctx.navigate(to + '#' + id, { replace: true });
          else window.location.replace(to + '#' + id);
        }, 0);
        return cleanup;
      }
    }

    // 带 hash 直接进入时先定位一次；app.js 之后也会处理同一 hash，重复调用无副作用。
    if (id) {
      const target = root.querySelector('#' + cssEscape(id));
      if (target) {
        requestAnimationFrame(() => {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          markActive(root, id);
        });
      }
    }

    return cleanup;
  }
};

/* 示例地址按当前访问节点生成：主机与端口取自地址栏，换入口访问会自动跟随 */
function fillOrigin(root) {
  const origin = window.location.origin;
  const sample = root.querySelector('#relay-sample');
  if (sample) sample.textContent = origin + '/u/用户名/slug';

  root.querySelectorAll('pre code').forEach((code) => {
    const text = code.textContent || '';
    if (text.indexOf('https://你的站点地址') === -1 && text.indexOf('$SITE') === -1) return;
    code.textContent = text
      .replace(/https:\/\/你的站点地址/g, origin)
      .replace(/\$SITE/g, origin);
  });
}

function bindCopy(root) {
  root.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = root.querySelector('#' + cssEscape(btn.getAttribute('data-copy')));
      if (!code) return;
      U.copy(code.textContent, '已复制');
      btn.textContent = '已复制';
      window.setTimeout(() => { btn.textContent = '复制'; }, 1400);
    });
  });
}

function cssEscape(v) {
  if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(v);
  return String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

/* ---------- 分页导航（左侧 / 移动端顶部） ----------
   一项一块，绝不连成一串：上层是「文档」小标题，下面每页各自一个可点击的块
   （桌面端纵排 + 序号 + 行间分隔线，移动端两列卡片），当前页单独描边高亮。
   别再退回抽屉或横向滚动的胶囊：抽屉收起时「文档」和当前页会连成一句，
   展开又是一排没有间隔的文字，窄屏/字体异常时尤其明显。 */
function renderPages(root, page) {
  const box = root.querySelector('#docs-pages');
  if (!box) return;
  const group = groupOf(page);
  box.innerHTML =
    `<p class="docs__nav-title">${page.admin ? '管理员文档' : '文档'}</p>` +
    '<nav class="docs__pages-list" aria-label="文档分页">' +
      group.map((it, i) => {
        const on = it.path === page.path;
        return `<a href="${it.path}"${on ? ' aria-current="page" class="is-active"' : ''}>` +
          `<span class="docs__pages-n" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span>` +
          `<span class="docs__pages-k">${U.esc(it.label)}</span>` +
        '</a>';
      }).join('') +
    '</nav>';
}

/* ---------- 本页目录：按片段里的标题自动生成 ---------- */
function renderToc(root) {
  const list = root.querySelector('#docs-toc-list');
  if (!list) return;
  const heads = Array.from(root.querySelectorAll('.doc h2[id], .doc h3[id]'));
  if (!heads.length) {
    const toc = root.querySelector('#docs-toc');
    if (toc) toc.hidden = true;
    return;
  }
  list.innerHTML = heads.map((h) => (
    `<a href="#${h.id}"${h.tagName === 'H3' ? ' class="docs__toc-sub"' : ''}>${U.esc(h.textContent.trim())}</a>`
  )).join('');
}

/* ---------- 总览页的主题卡片 ---------- */
function renderCards(root, page) {
  const box = root.querySelector('#docs-cards');
  if (!box) return;
  const others = groupOf(page).filter((it) => it.path !== page.path);
  // 只有一页的组（管理员文档）没有可推荐的同组页面：整块隐藏，不留空白
  box.hidden = others.length === 0;
  box.innerHTML = others.map((it) => (
    `<a class="docs__card" href="${it.path}">
       <span class="docs__card-k">${U.esc(it.label)}</span>
       <span class="small dim">${U.esc(it.desc)}</span>
     </a>`
  )).join('');
}

/* ---------- 上一页 / 下一页 ---------- */
function renderPager(root, page) {
  const box = root.querySelector('#docs-pager');
  if (!box) return;
  const group = groupOf(page);
  const i = group.indexOf(page);
  const prev = i > 0 ? group[i - 1] : null;
  const next = i >= 0 && i < group.length - 1 ? group[i + 1] : null;
  box.innerHTML =
    (prev ? `<a class="docs__pager-link" href="${prev.path}" rel="prev">
      <span class="tiny dim">上一篇</span><span>${U.esc(prev.label)}</span></a>` : '') +
    (next ? `<a class="docs__pager-link docs__pager-link--next" href="${next.path}" rel="next">
      <span class="tiny dim">下一篇</span><span>${U.esc(next.label)}</span></a>` : '');
}

/* ---------- 目录高亮 ---------- */
function mountToc(root, ctx) {
  const links = Array.from(root.querySelectorAll('.docs__toc-list a[href^="#"]'));
  if (!links.length) return () => {};

  // 只观察一级章节（h2），h3 的高亮跟随所属章节
  const heads = links
    .filter((a) => !a.classList.contains('docs__toc-sub'))
    .map((a) => root.querySelector(a.getAttribute('href')))
    .filter(Boolean);

  const setActive = (id) => {
    links.forEach((a) => {
      const on = a.getAttribute('href') === '#' + id;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
  };

  const initial = (ctx && ctx.hash || '').replace(/^#/, '').split('?')[0];
  if (initial && links.some((a) => a.getAttribute('href') === '#' + initial)) setActive(initial);

  // 点击目录立刻高亮，滚动结束后交给观察者校正
  links.forEach((a) => {
    a.addEventListener('click', () => setActive(a.getAttribute('href').slice(1)));
  });

  if (!('IntersectionObserver' in window) || !heads.length) return () => {};

  const visible = new Set();
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) visible.add(entry.target.id);
      else visible.delete(entry.target.id);
    });
    // 同时命中的取文档顺序中最靠前的一节
    const current = heads.find((h) => visible.has(h.id));
    if (current) setActive(current.id);
  }, { rootMargin: '-78px 0px -64% 0px', threshold: 0 });

  heads.forEach((h) => io.observe(h));

  return () => { io.disconnect(); };
}

function markActive(root, id) {
  root.querySelectorAll('.docs__toc-list a').forEach((a) => {
    const on = a.getAttribute('href') === '#' + id;
    a.classList.toggle('is-active', on);
    if (on) a.setAttribute('aria-current', 'true');
    else a.removeAttribute('aria-current');
  });
}
