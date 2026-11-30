/* 首页（SPA 视图）：平台实时统计 + 静态内容 */
const A = window.VeilAPI;
const U = window.VeilUI;

const ICON_SIZE = 17;

/* 读取 a.b.c 形式的字段，任一层缺失返回 undefined */
function pick(obj, path) {
  return String(path).split('.').reduce((acc, key) => (acc === null || acc === undefined ? undefined : acc[key]), obj);
}

function isNum(v) {
  return v !== null && v !== undefined && v !== '' && isFinite(Number(v));
}

/* 24h 汇总：后端 totals 给的是 in/out/cache，tokens 可能缺省，这里兜底求和 */
function dailyTokens(slice) {
  if (!slice || typeof slice !== 'object') return undefined;
  if (isNum(slice.tokens)) return Number(slice.tokens);
  const parts = ['in', 'out', 'cache'].map((k) => Number(slice[k])).filter((n) => isFinite(n));
  if (!parts.length) return undefined;
  return parts.reduce((a, b) => a + b, 0);
}

export default {
  title: '首页',
  css: 'home',

  mount(root, ctx) {
    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = window.VeilIcons.get(n.getAttribute('data-icon'), ICON_SIZE);
    });

    if (U && U.revealOnScroll) U.revealOnScroll(root);
    else root.querySelectorAll('.reveal').forEach((n) => n.classList.add('is-in'));

    const box = root.querySelector('#home-stats');
    const statEls = Array.prototype.slice.call(root.querySelectorAll('[data-stat]'));
    const noteEls = Array.prototype.slice.call(root.querySelectorAll('[data-note]'));
    const timeEl = root.querySelector('#home-stats-time');

    /* 失败时静默降级：数值退回占位符，不弹提示、不报错 */
    function degrade() {
      statEls.forEach((n) => { n.textContent = '—'; });
      noteEls.forEach((n) => { n.textContent = '—'; });
      if (box) box.classList.add('is-degraded');
    }

    function apply(data) {
      if (!data || typeof data !== 'object') { degrade(); return; }
      const lifetime = data.lifetime || {};
      const last24h = data.last24h || {};
      const counters = data.counters || {};

      const values = {
        // 四格全部用具体数值（千分位），不缩写；位数多时靠 CSS 缩字号
        'lifetime.tokens': { v: lifetime.tokens, format: U.fmt.int },
        'counters.requests': { v: counters.requests, format: U.fmt.int },
        'last24h.tokens': { v: dailyTokens(last24h), format: U.fmt.int },
        'last24h.requests': { v: last24h.requests, format: U.fmt.int }
      };

      statEls.forEach((n) => {
        const target = values[n.getAttribute('data-stat')];
        if (!target || !isNum(target.v)) {
          n.textContent = '—';
          n.classList.remove('is-long');
          return;
        }
        const exact = String(target.format(Number(target.v)));
        n.classList.toggle('is-long', exact.length > 10);
        U.countUp(n, Number(target.v), { format: target.format, duration: 620 });
      });

      noteEls.forEach((n) => {
        const v = pick(data, n.getAttribute('data-note'));
        n.textContent = isNum(v) ? U.fmt.int(v) + ' 次累计' : '—';
      });

      if (timeEl) {
        timeEl.textContent = ' · 更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
      }
    }

    function load(soft) {
      if (!A || typeof A.apiGet !== 'function') { degrade(); return; }
      A.apiGet('/api/public/stats').then(apply).catch(() => { if (!soft) degrade(); });
    }

    load(false);

    // 实时刷新：公开流收到「平台用量有变化」后重拉一次统计；页面隐藏时跳过，回到前台由流补一次。
    let liveTimer = 0;
    const offLive = (window.VeilEvents && window.VeilEvents.openPublic
      ? window.VeilEvents.openPublic(() => {
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          load(true);
        }, 900);
      })
      : () => {});

    return () => {
      window.clearTimeout(liveTimer);
      offLive();
    };
  }
};
