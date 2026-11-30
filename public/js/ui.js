/* ============================================================
   VeilRelay · public/js/ui.js —— 通用 UI 工具（零依赖）
   挂载 window.VeilUI：
     $ / $$ / el / esc / clear
     fmt.num / fmt.compact / fmt.money / fmt.date / fmt.dateTime / fmt.ago / fmt.until / fmt.duration
     copy / countUp / revealOnScroll / modal / tabs / debounce / qs / slugify / randomSlug
     skeleton / emptyState / toast(转发到顶部横幅)
   ============================================================ */
(function () {
  'use strict';

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      });
    }
    (Array.isArray(children) ? children : children ? [children] : []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  // 单遍替换：同一张转义表，输出与五次顺序 replace 逐字符一致
  var ESC_TABLE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  var ESC_RE = /[&<>"']/g;

  function escChar(c) { return ESC_TABLE[c]; }

  function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(ESC_RE, escChar);
  }

  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  /* ---------- 格式化 ---------- */
  // 千分位：与 Math.round(v).toLocaleString('en-US') 逐值等价。
  // 只有 -0（toLocaleString 给 '-0'）与 ≥1e21（String 会变成指数写法）需要特判。
  var GROUP_RE = /\B(?=(\d{3})+(?!\d))/g;

  function groupInt(r) {
    if (Object.is(r, -0)) return '-0';
    if (Math.abs(r) >= 1e21) return r.toLocaleString('en-US');
    return String(r).replace(GROUP_RE, ',');
  }

  var fmt = {
    // 千分位整数
    int: function (n) {
      var v = Number(n);
      if (!isFinite(v)) return '—';
      return groupInt(Math.round(v));
    },
    num: function (n) {
      var v = Number(n);
      if (!isFinite(v)) return '—';
      if (Math.abs(v) >= 1000) return fmt.int(v);
      return (Math.round(v * 100) / 100).toString();
    },
    compact: function (n) {
      var v = Number(n);
      if (!isFinite(v)) return '—';
      var abs = Math.abs(v);
      if (abs >= 1e9) return (v / 1e9).toFixed(abs >= 1e10 ? 0 : 1) + 'B';
      if (abs >= 1e6) return (v / 1e6).toFixed(abs >= 1e7 ? 0 : 1) + 'M';
      if (abs >= 1e4) return (v / 1e3).toFixed(0) + 'K';
      if (abs >= 1e3) return (v / 1e3).toFixed(1) + 'K';
      return String(Math.round(v * 100) / 100);
    },
    money: function (n, costKnown) {
      if (costKnown === false) return '—';
      var v = Number(n);
      if (!isFinite(v)) return '—';
      if (v === 0) return '$0';
      if (v < 0.01) return '$' + v.toFixed(4);
      return '$' + v.toFixed(2);
    },
    percent: function (a, b) {
      var x = Number(a);
      var y = Number(b);
      if (!isFinite(x) || !isFinite(y) || y <= 0) return '0%';
      return Math.min(100, Math.max(0, Math.round((x / y) * 100))) + '%';
    },
    date: function (v) {
      if (v === null || v === undefined || v === '') return '—';
      var d = typeof v === 'number' ? new Date(v) : new Date(String(v));
      if (isNaN(d.getTime())) return '—';
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    },
    dateTime: function (v) {
      if (v === null || v === undefined || v === '') return '—';
      var d = typeof v === 'number' ? new Date(v) : new Date(String(v));
      if (isNaN(d.getTime())) return '—';
      return fmt.date(v) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    },
    clock: function (v) {
      var d = typeof v === 'number' ? new Date(v) : new Date();
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    },
    // 相对过去
    ago: function (v) {
      var t = typeof v === 'number' ? v : Date.parse(v);
      if (!isFinite(t)) return '从未';
      var diff = Date.now() - t;
      if (diff < 0) return '刚刚';
      var s = Math.floor(diff / 1000);
      if (s < 60) return s + ' 秒前';
      var m = Math.floor(s / 60);
      if (m < 60) return m + ' 分钟前';
      var h = Math.floor(m / 60);
      if (h < 24) return h + ' 小时前';
      var d = Math.floor(h / 24);
      if (d < 30) return d + ' 天前';
      return Math.floor(d / 30) + ' 个月前';
    },
    // 距离未来的倒计时（返回 {text, ms}）
    until: function (v) {
      var t = typeof v === 'number' ? v : Date.parse(v);
      if (!isFinite(t)) return { text: '—', ms: 0 };
      var diff = t - Date.now();
      if (diff <= 0) return { text: '已到期', ms: 0 };
      var s = Math.floor(diff / 1000);
      var d = Math.floor(s / 86400);
      var h = Math.floor((s % 86400) / 3600);
      var m = Math.floor((s % 3600) / 60);
      var sec = s % 60;
      if (d > 0) return { text: d + ' 天 ' + h + ' 小时', ms: diff };
      if (h > 0) return { text: h + ' 小时 ' + m + ' 分', ms: diff };
      if (m > 0) return { text: m + ' 分 ' + sec + ' 秒', ms: diff };
      return { text: sec + ' 秒', ms: diff };
    },
    duration: function (sec) {
      var n = Math.max(0, Math.floor(Number(sec) || 0));
      var d = Math.floor(n / 86400);
      var h = Math.floor((n % 86400) / 3600);
      var m = Math.floor((n % 3600) / 60);
      if (d > 0) return d + ' 天 ' + h + ' 小时';
      if (h > 0) return h + ' 小时 ' + m + ' 分';
      if (m > 0) return m + ' 分钟';
      return n + ' 秒';
    },
    bytes: function (n) {
      var v = Number(n) || 0;
      if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
      if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
      return v + ' B';
    }
  };

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  /* ---------- 复制 ---------- */
  function copy(text, okMessage) {
    var value = String(text === null || text === undefined ? '' : text);
    function done() {
      if (window.VeilAPI) window.VeilAPI.toast(okMessage || '已复制到剪贴板', false, 'ok');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(value).then(done, fallback);
    }
    return Promise.resolve(fallback());

    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch (e) {
        if (window.VeilAPI) window.VeilAPI.toast('复制失败，请手动选择', true);
      }
      document.body.removeChild(ta);
    }
  }

  /* ---------- 数字滚动 ---------- */
  // 返回 cancel()：停掉后续帧，画面保留当前已显示的值（不清空）。
  // 实时刷新时的两条规矩：
  //   1) 从「这个节点上一次的目标值」接着滚，不再每次都从 0 重新滚一遍；
  //   2) 目标值没变就只写最终值，不重播动画（避免每次收到事件都闪一下）。
  function countUp(node, target, options) {
    if (!node) return function () {};
    var opts = options || {};
    var dur = opts.duration || 700;
    var to = Number(target) || 0;
    var format = opts.format || fmt.compact;

    // 同一节点上还没跑完的上一次动画先停掉，避免两条 rAF 互相覆盖
    if (typeof node.__countCancel === 'function') {
      node.__countCancel();
      node.__countCancel = null;
    }

    var prevTarget = node.__countTo;
    var from;
    if (opts.from !== undefined) from = Number(opts.from) || 0;
    else if (typeof prevTarget === 'number' && isFinite(prevTarget)) from = prevTarget;
    else from = 0;
    node.__countTo = to;

    var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion || from === to) {
      node.textContent = format(to);
      return function () {};
    }
    var cancelled = false;
    var start = performance.now();
    function frame(now) {
      if (cancelled) return;
      var p = Math.min(1, (now - start) / dur);
      var eased = 1 - Math.pow(1 - p, 3);
      var v = from + (to - from) * eased;
      node.textContent = format(v);
      if (p < 1) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    var cancel = function () {
      cancelled = true;
      if (node.__countCancel === cancel) node.__countCancel = null;
    };
    node.__countCancel = cancel;
    return cancel;
  }

  /* ---------- 滚动揭示 ---------- */
  var revealObserver = null;

  function revealOnScroll(root) {
    var scope = root || document;
    // 直接用 NodeList 遍历，省掉一次数组复制
    var nodes = scope.querySelectorAll('.reveal:not(.is-in)');
    var len = nodes.length;
    if (!len) return;
    if (!('IntersectionObserver' in window)) {
      for (var i = 0; i < len; i += 1) nodes[i].classList.add('is-in');
      return;
    }
    if (!revealObserver) {
      revealObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-in');
            revealObserver.unobserve(entry.target);
          }
        });
      }, { rootMargin: '0px 0px -8% 0px', threshold: 0.06 });
    }
    for (var j = 0; j < len; j += 1) revealObserver.observe(nodes[j]);
  }

  /* ---------- 弹层 ---------- */
  var openModal = null;

  function modal(opts) {
    var o = opts && typeof opts === 'object' ? opts : {};
    var overlay = el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
    var panel = el('div', { class: 'modal__panel' + (o.wide ? ' modal__panel--wide' : '') });
    overlay.appendChild(panel);

    function close() {
      if (!overlay.parentNode) return;
      // 三个关闭入口（按钮 / 遮罩 / Esc）共用：在这里无条件摘掉监听器，
      // 否则非 Esc 关闭会把它留在 document 上，反复开弹窗会累积。
      document.removeEventListener('keydown', onKey);
      overlay.classList.add('is-closing');
      window.setTimeout(function () {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (openModal === close) openModal = null;
        if (typeof o.onClose === 'function') o.onClose();
      }, 140);
    }

    function onKey(ev) {
      if (ev.key === 'Escape' && overlay.parentNode) close();
    }

    if (o.head !== false) {
      var head = el('div', { class: 'card__head' }, [
        el('div', {}, [
          el('h3', { class: 'card__title', text: o.title || '' }),
          o.subtitle ? el('p', { class: 'card__sub', text: o.subtitle }) : null
        ]),
        el('button', { class: 'btn btn--sm', type: 'button', text: '关闭', onclick: close })
      ]);
      panel.appendChild(head);
    }
    if (o.content) {
      if (typeof o.content === 'string') panel.insertAdjacentHTML('beforeend', o.content);
      else panel.appendChild(o.content);
    }
    overlay.addEventListener('mousedown', function (ev) {
      if (ev.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    openModal = close;
    var focusable = panel.querySelector('input,select,textarea,button');
    if (focusable) window.setTimeout(function () { focusable.focus(); }, 60);
    return { close: close, panel: panel };
  }

  /* ---------- 分段控件 ---------- */
  function tabs(root, onChange) {
    var items = $$('.seg__item', root);
    items.forEach(function (btn) {
      btn.addEventListener('click', function () {
        items.forEach(function (b) { b.setAttribute('aria-selected', 'false'); });
        btn.setAttribute('aria-selected', 'true');
        if (typeof onChange === 'function') onChange(btn.getAttribute('data-value'), btn);
      });
    });
    return {
      select: function (value) {
        items.forEach(function (b) {
          b.setAttribute('aria-selected', b.getAttribute('data-value') === value ? 'true' : 'false');
        });
      }
    };
  }

  function debounce(fn, ms) {
    var t = 0;
    return function () {
      var args = arguments;
      var self = this;
      clearTimeout(t);
      t = window.setTimeout(function () { fn.apply(self, args); }, ms || 200);
    };
  }

  function qs(name) {
    try {
      return new URLSearchParams(window.location.search).get(name);
    } catch (e) {
      return null;
    }
  }

  var SLUG_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

  function randomSlug(len) {
    var n = len || 24;
    var out = '';
    var bytes = new Uint8Array(n);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
      for (var i = 0; i < n; i++) out += SLUG_CHARS[bytes[i] % SLUG_CHARS.length];
    } else {
      for (var j = 0; j < n; j++) out += SLUG_CHARS[Math.floor(Math.random() * SLUG_CHARS.length)];
    }
    return out;
  }

  function skeleton(lines) {
    var n = lines || 3;
    var wrap = el('div', { class: 'stack' });
    for (var i = 0; i < n; i++) {
      wrap.appendChild(el('div', { class: 'skeleton', style: 'height:14px;width:' + (90 - i * 14) + '%' }));
    }
    return wrap;
  }

  function emptyState(text, actionNode) {
    var box = el('div', { class: 'empty' });
    box.appendChild(el('div', { text: text || '暂无数据' }));
    if (actionNode) box.appendChild(actionNode);
    return box;
  }

  /* ---------- 分页 ---------- */
  // 列表页统一分页：每页条数可由用户输入（1–100），页码/总数实时显示。
  // 约定：视图自己保存 page/size，pager() 只负责画条与回调，不持有列表数据。
  var PAGE_SIZE_DEFAULT = 20;
  var PAGE_SIZE_MAX = 100;

  function clampPageSize(n) {
    var v = Math.floor(Number(n));
    if (!isFinite(v) || v < 1) return PAGE_SIZE_DEFAULT;
    return Math.min(PAGE_SIZE_MAX, v);
  }

  function pageCount(total, size) {
    var t = Math.max(0, Math.floor(Number(total) || 0));
    return Math.max(1, Math.ceil(t / clampPageSize(size)));
  }

  function clampPage(page, total, size) {
    var n = Math.floor(Number(page));
    if (!isFinite(n) || n < 1) n = 1;
    return Math.min(n, pageCount(total, size));
  }

  // 每页条数按页面记忆（localStorage），刷新/换页不会被打回默认值
  function pageSize(key, fallback) {
    var def = clampPageSize(fallback);
    if (!key) return def;
    try {
      var raw = window.localStorage.getItem('veil.pageSize.' + key);
      if (raw) return clampPageSize(raw);
    } catch (e) { /* 隐私模式 */ }
    return def;
  }

  function savePageSize(key, size) {
    if (!key) return;
    try { window.localStorage.setItem('veil.pageSize.' + key, String(clampPageSize(size))); } catch (e) { /* 忽略 */ }
  }

  // 在 container 里画分页条并绑定事件。
  // opts: { total, page, size, sizeKey?, onPage(page), onSize(size) }
  // 事件只绑一次（回调存在 container 上），重绘不会累积监听器。
  function pager(container, opts) {
    if (!container) return;
    var o = opts || {};
    var total = Math.max(0, Math.floor(Number(o.total) || 0));
    var size = clampPageSize(o.size);
    var pages = pageCount(total, size);
    var page = clampPage(o.page, total, size);
    var from = total ? (page - 1) * size + 1 : 0;
    var to = Math.min(total, page * size);

    container.className = 'pager';
    container.dataset.page = String(page);
    container.dataset.pages = String(pages);
    container.dataset.total = String(total);
    container.dataset.size = String(size);
    container.innerHTML =
      '<p class="pager__info">' + (total ? rangeText(from, to, total) : '共 0 条') + '</p>' +
      '<label class="pager__size">每页' +
        '<input class="input pager__input" type="number" min="1" max="' + PAGE_SIZE_MAX + '" step="1" ' +
        'value="' + size + '" data-pg-size aria-label="每页条数（1–' + PAGE_SIZE_MAX + '）">条' +
      '</label>' +
      '<div class="pager__nav">' +
        '<button class="btn btn--sm btn--ghost" type="button" data-pg="first"' + (page <= 1 ? ' disabled' : '') + ' aria-label="第一页">«</button>' +
        '<button class="btn btn--sm btn--ghost" type="button" data-pg="prev"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>' +
        '<span class="pager__pos nums">' + page + ' / ' + pages + '</span>' +
        '<button class="btn btn--sm btn--ghost" type="button" data-pg="next"' + (page >= pages ? ' disabled' : '') + '>下一页</button>' +
        '<button class="btn btn--sm btn--ghost" type="button" data-pg="last"' + (page >= pages ? ' disabled' : '') + ' aria-label="最后一页">»</button>' +
      '</div>';

    container.__pager = { onPage: o.onPage, onSize: o.onSize, sizeKey: o.sizeKey };
    if (container.__pagerWired === true) return;
    container.__pagerWired = true;

    container.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-pg]');
      if (!btn || btn.disabled) return;
      var cb = container.__pager || {};
      var pageNow = Number(container.dataset.page) || 1;
      var pagesNow = Number(container.dataset.pages) || 1;
      var go = btn.getAttribute('data-pg');
      var next = pageNow;
      if (go === 'first') next = 1;
      else if (go === 'prev') next = pageNow - 1;
      else if (go === 'next') next = pageNow + 1;
      else if (go === 'last') next = pagesNow;
      next = Math.min(Math.max(1, next), pagesNow);
      if (next === pageNow) return;
      if (typeof cb.onPage === 'function') cb.onPage(next);
    });

    function onSizeCommit() {
      var input = container.querySelector('[data-pg-size]');
      if (!input) return;
      var sizeNow = clampPageSize(input.value);
      // 输入 0 / 999 / 空：直接夹到 1–100，并把夹后的值显示回去，避免「填了不生效」
      if (String(sizeNow) !== String(input.value)) input.value = String(sizeNow);
      if (sizeNow === (Number(container.dataset.size) || 0)) return;
      var cb = container.__pager || {};
      savePageSize(cb.sizeKey, sizeNow);
      if (typeof cb.onSize === 'function') cb.onSize(sizeNow);
    }

    container.addEventListener('change', function (ev) {
      if (ev.target && ev.target.matches && ev.target.matches('[data-pg-size]')) onSizeCommit();
    });
    container.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && ev.target && ev.target.matches && ev.target.matches('[data-pg-size]')) {
        ev.preventDefault();
        onSizeCommit();
      }
    });
  }

  function rangeText(from, to, total) {
    return from + '–' + to + ' / 共 ' + total + ' 条';
  }

  /* ---------- 软刷新：按 id 对齐后就地更新，不重建条目 ---------- */
  // 条目要带 data-soft-id="<id>"；容器里命中的条目与新数据一一对齐时返回节点数组，
  // 条数或顺序不一致（新增/删除/翻页）返回 null，由调用方整页重建。
  function softRows(container, selector, items, idOf) {
    if (!container) return null;
    var nodes = Array.prototype.slice.call(container.querySelectorAll(selector));
    var list = Array.isArray(items) ? items : [];
    if (!nodes.length || nodes.length !== list.length) return null;
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getAttribute('data-soft-id') !== String(idOf(list[i]))) return null;
    }
    return nodes;
  }

  // 就地写文本；找不到 data-soft="field" 节点时返回 false（模板不匹配，交给整页重建）
  function softText(node, field, value) {
    if (!node) return false;
    var el = node.querySelector('[data-soft="' + field + '"]');
    if (!el) return false;
    el.textContent = value;
    return true;
  }

  // 就地写一段 HTML（徽章这种要改 class 的地方用）
  function softHTML(node, field, html) {
    if (!node) return false;
    var el = node.querySelector('[data-soft="' + field + '"]');
    if (!el) return false;
    el.innerHTML = html;
    return true;
  }

  // 托管地址的接入说明（密钥页 / 公开页 / 红包领取页共用，避免三处各写一套）
  function relayUsage() {
    return '<div class="usage">' +
      '<p class="usage__row"><span class="usage__k">baseurl</span>' +
        '<span>填此地址（OpenAI / Anthropic 末尾加 <code>/v1</code>，Gemini 用 <code>/v1beta</code>）</span></p>' +
      '<p class="usage__row"><span class="usage__k">API Key</span><span>留空或任意填写</span></p>' +
      '<p class="usage__row"><span class="usage__k">协议</span>' +
        '<span>OpenAI、OpenAI Responses、Anthropic、Gemini（按端点自动互译）</span></p>' +
      '</div>';
  }

  window.VeilUI = {
    $: $,
    $$: $$,
    el: el,
    esc: esc,
    clear: clear,
    fmt: fmt,
    copy: copy,
    countUp: countUp,
    softRows: softRows,
    softText: softText,
    softHTML: softHTML,
    relayUsage: relayUsage,
    revealOnScroll: revealOnScroll,
    modal: modal,
    tabs: tabs,
    debounce: debounce,
    qs: qs,
    randomSlug: randomSlug,
    skeleton: skeleton,
    emptyState: emptyState,
    pager: pager,
    pageSize: pageSize,
    savePageSize: savePageSize,
    clampPage: clampPage,
    clampPageSize: clampPageSize,
    pageCount: pageCount,
    PAGE_SIZE_MAX: PAGE_SIZE_MAX,
    PAGE_SIZE_DEFAULT: PAGE_SIZE_DEFAULT,
    toast: function (m, isError, kind) {
      if (window.VeilAPI) window.VeilAPI.toast(m, isError, kind);
    },
    closeModal: function () {
      if (openModal) openModal();
    }
  };
})();
