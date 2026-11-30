/* 公开 Key（SPA 视图）
   能力：凭 slug 公开自己的 Key / 取消公开 / 开关「公开剩余额度」；
         浏览目录、搜索、复制 baseurl（含 /v1 与 /v1beta 两种接入地址）、查看剩余额度。
   安全：页面只拿到站内根路径 relayPath，完整地址用当前 origin 现拼；绝不显示上游 baseUrl。 */
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

const SLUG_RE = /^[A-Za-z0-9_-]{4,60}$/;
const PROTO_SHORT = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', responses: 'OpenAI Responses' };

function protoLabel(p) { return PROTO_SHORT[p] || p || '—'; }

function errText(err) {
  const code = err && err.code;
  const map = {
    invalid_slug: 'slug 需为 4–60 位字母、数字、- 或 _',
    key_not_found: '没有找到这条 slug 对应的 Key（slug 区分大小写，而且必须是你自己的）',
    key_expired: '这条 Key 已经过期，先去密钥页续期再公开',
    too_many_publications: '公开的条目太多了，先取消一些再试',
    publication_not_found: '这个公开条目已经不存在了',
    invalid_publication_id: '公开条目编号不合法',
    forbidden: '只能修改或取消自己公开的条目',
    forbidden_scope: '当前令牌没有 keys:write 权限',
    unauthorized: '请先登录',
    rate_limited: '操作太频繁了，稍后再试'
  };
  if (code && map[code]) return map[code];
  if (err && err.status === 429) {
    const wait = (err.data && err.data.retryAfter) || 60;
    return '太频繁了，' + wait + ' 秒后再试';
  }
  return (err && err.message) || '操作失败';
}

function expiryText(expiresAt) {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return { text: '永久有效', tone: 'muted' };
  const ms = Date.parse(expiresAt) - Date.now();
  if (!isFinite(ms)) return { text: '—', tone: 'muted' };
  if (ms <= 0) return { text: '已过期', tone: 'danger' };
  const hours = ms / 3600000;
  if (hours < 24) return { text: '剩 ' + Math.max(1, Math.round(hours)) + ' 小时', tone: hours < 6 ? 'danger' : 'warn' };
  return { text: '剩 ' + Math.round(hours / 24) + ' 天', tone: 'ok' };
}

/* 剩余额度：只显示「真的设了上限」的维度，未设上限的维度不出现。 */
function meterHTML(label, remaining, max, format) {
  const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((Number(remaining) / Number(max)) * 100))) : 0;
  const tone = pct <= 0 ? ' meter--danger' : pct <= 20 ? ' meter--warn' : '';
  return '<div class="pub-quota__row">' +
    '<div class="pub-quota__head"><span>' + U.esc(label) + '</span>' +
    '<span class="nums">剩 ' + U.esc(format(remaining)) + ' / ' + U.esc(format(max)) + '</span></div>' +
    '<div class="meter' + tone + '"><div class="meter__fill" style="width:' + pct + '%"></div></div></div>';
}

function quotaHTML(quota) {
  if (!quota) return '';
  if (quota.unlimited) {
    return '<div class="pub-quota"><p class="pub-quota__note">额度：不限（这条 Key 没有设置总量上限）</p></div>';
  }
  const rows = [];
  if (quota.maxTokens > 0) rows.push(meterHTML('token 额度', quota.remainingTokens, quota.maxTokens, U.fmt.compact));
  if (quota.maxCost > 0) rows.push(meterHTML('金额额度', quota.remainingCost, quota.maxCost, (v) => U.fmt.money(v)));
  if (quota.maxRequests > 0) rows.push(meterHTML('调用次数', quota.remainingRequests, quota.maxRequests, U.fmt.int));
  if (quota.blocked) rows.push('<p class="pub-quota__note danger">这条 Key 的额度已经用完，现在调用会被拒绝</p>');
  return rows.length ? '<div class="pub-quota">' + rows.join('') + '</div>' : '';
}

function copyRow(label, value) {
  return '<div class="pub-card__url mt-3">' +
    '<p class="field__label">' + U.esc(label) + '</p>' +
    '<div class="code"><span class="mono">' + U.esc(value) + '</span>' +
    '<button class="btn btn--sm btn--ghost code__copy" type="button" data-copy="' + U.esc(value) + '" aria-label="复制地址">' +
    IC.get('copy', 14) + '<span>复制</span></button></div></div>';
}

function cardHTML(item) {
  const base = window.location.origin + item.relayPath;
  const exp = expiryText(item.expiresAt);
  const models = Array.isArray(item.models) ? item.models : [];
  const chips = models.map((m) => '<span class="scope-chip">' + U.esc(m) + '</span>').join('') +
    (item.modelCount > models.length ? '<span class="scope-chip">+' + U.esc(String(item.modelCount - models.length)) + '</span>' : '');
  return '<article class="pub-card" data-id="' + U.esc(item.id) + '">' +
    '<header class="pub-card__top">' +
      '<div class="row row--tight">' +
        '<span class="badge badge--accent">' + U.esc(protoLabel(item.protocolFormat)) + '</span>' +
        '<span class="pub-card__owner mono">@' + U.esc(item.username) + '</span>' +
        '<span class="badge badge--' + exp.tone + '" data-exp>' + U.esc(exp.text) + '</span>' +
        (item.mine ? '<span class="badge badge--ok">我公开的</span>' : '') +
      '</div>' +
      '<span class="tiny dim">' + U.esc(item.publishedAt ? U.fmt.ago(item.publishedAt) + '公开' : '') + '</span>' +
    '</header>' +
    (item.note ? '<p class="pub-card__note">' + U.esc(item.note) + '</p>' : '') +
    '<div class="pub-card__url">' +
      '<p class="field__label">baseurl</p>' +
      '<div class="code"><span class="mono" title="' + U.esc(base) + '">' + U.esc(base) + '</span>' +
        '<button class="btn btn--sm btn--ghost code__copy" type="button" data-copy="' + U.esc(base) + '" aria-label="复制 baseurl">' +
        IC.get('copy', 14) + '<span>复制</span></button></div>' +
    '</div>' +
    '<details class="pub-card__more"><summary>其他接入地址</summary>' +
      copyRow('OpenAI 兼容（末尾 /v1）', base + '/v1') +
      copyRow('Gemini（末尾 /v1beta）', base + '/v1beta') +
    '</details>' +
    U.relayUsage() +
    quotaHTML(item.quota) +
    (chips ? '<div class="pub-card__models">' + chips + '</div>' : '') +
    (item.mine && item.visible
      ? '<div class="pub-card__actions">' +
        '<button class="btn btn--sm" type="button" data-act="toggle-quota" data-id="' + U.esc(item.id) + '">' +
        (item.showQuota ? '隐藏额度' : '公开额度') + '</button>' +
        '<button class="btn btn--sm btn--danger" type="button" data-act="unpublish" data-id="' + U.esc(item.id) + '">取消公开</button>' +
        '</div>'
      : '') +
    '</article>';
}

function mineRowHTML(item) {
  const bad = !item.visible;
  return '<div class="pub-mine" data-id="' + U.esc(item.id) + '">' +
    '<div class="pub-mine__main">' +
      '<span class="badge badge--' + (bad ? 'danger' : 'ok') + '">' + (bad ? '已过期，别人看不到' : '公开中') + '</span>' +
      '<span class="pub-mine__path mono break">' + U.esc(item.relayPath) + '</span>' +
      '<span class="tiny dim">' + (item.showQuota ? '额度已公开' : '额度不公开') + '</span>' +
    '</div>' +
    '<div class="row row--tight">' +
      '<button class="btn btn--sm" type="button" data-act="toggle-quota" data-id="' + U.esc(item.id) + '">' +
        (item.showQuota ? '隐藏额度' : '公开额度') + '</button>' +
      '<button class="btn btn--sm btn--danger" type="button" data-act="unpublish" data-id="' + U.esc(item.id) + '">取消公开</button>' +
    '</div></div>';
}

export default {
  title: '公开 Key',
  css: 'public',

  mount(root, ctx) {
    const listEl = root.querySelector('#pub-list');
    const mineEl = root.querySelector('#pub-mine');
    const countEl = root.querySelector('#pub-count');
    const pagerEls = [root.querySelector('#pub-pager'), root.querySelector('#pub-pager-foot')].filter(Boolean);
    const searchEl = root.querySelector('#pub-search');
    const reloadEl = root.querySelector('#pub-reload');
    const formEl = root.querySelector('#pub-form');
    const publishWrap = root.querySelector('#pub-publish');
    const anonEl = root.querySelector('#pub-anon');
    const slugEl = root.querySelector('#pub-slug');
    const noteEl = root.querySelector('#pub-note');
    const quotaEl = root.querySelector('#pub-show-quota');
    const submitEl = root.querySelector('#pub-submit');

    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = IC.get(n.getAttribute('data-icon'), 16);
    });

    // 公开表单只对已登录用户显示；未登录看到的是「登录后可公开」的说明。
    const signedIn = !!ctx.me;
    if (publishWrap) publishWrap.hidden = !signedIn;
    if (anonEl) anonEl.hidden = signedIn;

    const state = { keys: [], mine: [], loading: true, q: '', page: 1, size: U.pageSize('public', 12) };

    function visibleRows() {
      const q = state.q.trim().toLowerCase();
      if (!q) return state.keys;
      return state.keys.filter((item) => {
        const hay = [item.username, item.note, item.slug, protoLabel(item.protocolFormat)]
          .concat(Array.isArray(item.models) ? item.models : [])
          .join(' ')
          .toLowerCase();
        return hay.indexOf(q) !== -1;
      });
    }

    function render() {
      if (state.loading) {
        countEl.textContent = '读取中…';
        pagerEls.forEach((el) => { el.hidden = true; });
        listEl.innerHTML = new Array(2).fill(
          '<div class="pub-card">' +
          '<div class="skeleton" style="height:18px;width:38%"></div>' +
          '<div class="skeleton" style="height:12px;width:66%;margin-top:12px"></div>' +
          '<div class="skeleton" style="height:34px;margin-top:14px"></div>' +
          '</div>'
        ).join('');
        return;
      }

      const rows = visibleRows();
      const size = U.clampPageSize(state.size);
      state.page = U.clampPage(state.page, rows.length, size);
      const start = (state.page - 1) * size;
      const pageRows = rows.slice(start, start + size);

      countEl.textContent = state.keys.length
        ? '共 ' + state.keys.length + ' 条公开地址' + (state.q.trim() ? '，匹配 ' + rows.length + ' 条' : '')
        : '';

      if (!rows.length) {
        pagerEls.forEach((el) => { el.hidden = true; });
        listEl.innerHTML = '<div class="empty">' +
          '<p class="strong">' + (state.keys.length ? '没有匹配的地址' : '还没有人公开 Key') + '</p>' +
          '<p class="small dim mb-0">' + (state.keys.length
            ? '换个关键词试试。'
            : (signedIn ? '在上面填入 slug，就能把自己的 Key 放到这里。' : '登录后填入 slug，就能把自己的 Key 放到这里。')) +
          '</p></div>';
      } else {
        listEl.innerHTML = pageRows.map(cardHTML).join('');
        pagerEls.forEach((el) => {
          el.hidden = rows.length <= size;
          U.pager(el, {
            total: rows.length,
            page: state.page,
            size: size,
            sizeKey: 'public',
            onPage: (p) => { state.page = p; render(); },
            onSize: (s) => { state.size = s; state.page = 1; render(); }
          });
        });
      }

      mineEl.innerHTML = state.mine.length
        ? '<p class="eyebrow">我公开的</p>' + state.mine.map(mineRowHTML).join('')
        : '';
      mineEl.hidden = !state.mine.length;
    }

    async function load() {
      state.loading = true;
      render();
      try {
        const data = await A.apiGet('/api/public/keys');
        state.keys = Array.isArray(data && data.keys) ? data.keys : [];
        state.mine = Array.isArray(data && data.mine) ? data.mine : [];
      } catch (err) {
        state.keys = [];
        state.mine = [];
        U.toast('公开列表读取失败：' + errText(err), true);
      }
      state.loading = false;
      render();
    }

    function findItem(id) {
      return state.mine.find((x) => x.id === id) || state.keys.find((x) => x.id === id) || null;
    }

    /* ---------------- 软刷新：只更新卡片里的数据，不重载卡片 ----------------
       SSE 自动刷新走这条路径：卡片节点、展开的「其他接入地址」、搜索框与滚动位置都保留，
       只替换到期徽章与额度条；只有条目增删/搜索命中变化这类结构变化才退回完整 render()。
       手动刷新（#pub-reload）仍然是 load()，整页重建。 */
    function pageRowsOf() {
      const rows = visibleRows();
      const size = U.clampPageSize(state.size);
      state.page = U.clampPage(state.page, rows.length, size);
      const start = (state.page - 1) * size;
      return { rows: rows, pageRows: rows.slice(start, start + size) };
    }

    function patchCard(card, item) {
      const exp = expiryText(item.expiresAt);
      const badge = card.querySelector('.pub-card__top .badge[data-exp]');
      if (!badge) return false;
      badge.className = 'badge badge--' + exp.tone;
      badge.textContent = exp.text;
      const qbox = card.querySelector('.pub-quota');
      const nextQ = quotaHTML(item.quota);
      if (nextQ) {
        if (qbox) qbox.outerHTML = nextQ;
        else return false; // 原来没有额度块：结构变化，交给完整渲染
      } else if (qbox) {
        qbox.remove();
      }
      return true;
    }

    function softRefresh() {
      if (state.loading) return false;
      const cards = Array.prototype.slice.call(listEl.querySelectorAll('.pub-card[data-id]'));
      const sliced = pageRowsOf();
      if (!sliced.pageRows.length || sliced.pageRows.length !== cards.length) return false;
      for (let i = 0; i < cards.length; i += 1) {
        if (cards[i].getAttribute('data-id') !== String(sliced.pageRows[i].id)) return false;
      }
      for (let i = 0; i < cards.length; i += 1) {
        if (!patchCard(cards[i], sliced.pageRows[i])) return false;
      }
      countEl.textContent = state.keys.length
        ? '共 ' + state.keys.length + ' 条公开地址' + (state.q.trim() ? '，匹配 ' + sliced.rows.length + ' 条' : '')
        : '';
      // 「我公开的」区不牵动主列表：内容真变了才原地重排这块
      const mineNext = state.mine.length
        ? '<p class="eyebrow">我公开的</p>' + state.mine.map(mineRowHTML).join('')
        : '';
      if (mineEl.innerHTML !== mineNext) {
        mineEl.innerHTML = mineNext;
        mineEl.hidden = !state.mine.length;
      }
      return true;
    }

    // 自动刷新取数：能软更新就软更新；结构变了才重建列表
    async function refreshSoft() {
      let data;
      try {
        data = await A.apiGet('/api/public/keys');
      } catch (err) {
        return; // 自动刷新失败保持现状，不打断阅读
      }
      state.keys = Array.isArray(data && data.keys) ? data.keys : [];
      state.mine = Array.isArray(data && data.mine) ? data.mine : [];
      if (softRefresh()) return;
      state.loading = false;
      render();
    }

    function onListClick(ev) {
      const copyBtn = ev.target.closest('[data-copy]');
      if (copyBtn) {
        U.copy(copyBtn.getAttribute('data-copy'), '已复制到剪贴板');
        return;
      }
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      const id = btn.getAttribute('data-id');
      const item = findItem(id);
      if (!item) return;

      if (act === 'unpublish') {
        if (!window.confirm('取消公开后这条地址会从列表消失，别人不能再从这里拿到它。继续？')) return;
        btn.disabled = true;
        A.apiDelete('/api/public/keys/' + encodeURIComponent(id)).then(() => {
          U.toast('已取消公开', false, 'ok');
          load();
        }).catch((err) => {
          btn.disabled = false;
          U.toast(errText(err), true);
        });
        return;
      }

      if (act === 'toggle-quota') {
        btn.disabled = true;
        A.apiPatch('/api/public/keys/' + encodeURIComponent(id), { showQuota: !item.showQuota }).then(() => {
          U.toast(item.showQuota ? '已隐藏剩余额度' : '已公开剩余额度', false, 'ok');
          load();
        }).catch((err) => {
          btn.disabled = false;
          U.toast(errText(err), true);
        });
      }
    }

    function onSearch() {
      state.q = String(searchEl.value || '');
      state.page = 1; // 换关键词回到第一页，避免停在超出范围的页码上
      render();
    }

    function onReload() { load(); }

    function onPublish(ev) {
      ev.preventDefault();
      const slug = String(slugEl.value || '').trim();
      if (!SLUG_RE.test(slug)) {
        U.toast('slug 需为 4–60 位字母、数字、- 或 _', true);
        slugEl.focus();
        return;
      }
      submitEl.disabled = true;
      submitEl.innerHTML = '<span class="spin"></span>公开中';
      A.apiPost('/api/public/keys', {
        slug,
        note: String(noteEl.value || '').trim(),
        showQuota: quotaEl.checked
      }).then(() => {
        U.toast('已公开：' + slug, false, 'ok');
        slugEl.value = '';
        noteEl.value = '';
        load();
      }).catch((err) => {
        U.toast(errText(err), true);
      }).finally(() => {
        submitEl.disabled = false;
        submitEl.textContent = '公开到列表';
      });
    }

    listEl.addEventListener('click', onListClick);
    mineEl.addEventListener('click', onListClick);
    searchEl.addEventListener('input', onSearch);
    if (reloadEl) reloadEl.addEventListener('click', onReload);
    if (formEl) formEl.addEventListener('submit', onPublish);

    // 实时刷新：公开目录被增删改时由服务端推送（匿名流），收到后软更新（不重载卡片）。
    // 弹窗/确认框打开时跳过，避免把正在操作的内容顶掉；输入搜索词期间也保持当前结果。
    let liveTimer = 0;
    const offLive = (window.VeilEvents && window.VeilEvents.openPublic
      ? window.VeilEvents.openPublic(() => {
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          if (document.querySelector('.modal')) return;
          refreshSoft();
        }, 1200);
      })
      : () => {});

    load();

    return () => {
      window.clearTimeout(liveTimer);
      offLive();
      listEl.removeEventListener('click', onListClick);
      mineEl.removeEventListener('click', onListClick);
      searchEl.removeEventListener('input', onSearch);
      if (reloadEl) reloadEl.removeEventListener('click', onReload);
      if (formEl) formEl.removeEventListener('submit', onPublish);
    };
  }
};