/* Key 查询（SPA 视图）
   能力：把粘贴进来的托管地址 / 红包授权地址 / 红包领取链接解析成一条可查询的地址，
         再查它的状态与余额（token、金额、调用次数）。
   数据：POST /api/keys/lookup —— 输入只走 body，slug 不会出现在页面地址与访问日志里。
   安全：普通 Key 只有属主登录后可查；红包授权地址（/u/用户/红包ID/slug）持有即可查；
         页面不回显完整地址，也不提供复制按钮。 */
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

const SLUG_RE = /^[A-Za-z0-9_-]{4,60}$/;
const RP_ID_RE = /^[0-9a-f]{16}$/;
const USER_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PROTO = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', responses: 'OpenAI Responses' };
const KEY_STATE = {
  active: { text: '有效', tone: 'ok' },
  exhausted: { text: '额度已用尽', tone: 'danger' },
  expired: { text: '已过期', tone: 'danger' }
};
const PACKET_STATE = {
  open: { text: '进行中', tone: 'accent' },
  done: { text: '已领完', tone: 'ok' },
  expired: { text: '已过期', tone: 'danger' },
  cancelled: { text: '已撤销', tone: 'muted' }
};
const TYPE_LABEL = { lucky: '拼手气', normal: '普通' };

function protoLabel(p) { return PROTO[p] || p || '—'; }

function errText(err) {
  const code = err && err.code;
  const map = {
    invalid_input: '认不出这段内容。支持 /u/用户名/slug、/u/用户名/红包ID/slug、/red/红包ID，或只填自己的 slug。',
    grant_path_incomplete: '红包授权地址需要三段：/u/用户名/红包ID/slug。这行少了红包编号那一段。',
    key_not_found: '没有找到这条 Key：可能已被删除、过期清理，或者地址不完整。',
    unauthorized: '这条托管地址属于私有 Key：先登录属主账号再查。',
    forbidden: '这条 Key 不属于当前登录账号。',
    red_packet_not_found: '红包不存在或已经被清理。',
    invalid_red_packet_id: '红包编号不合法。',
    rate_limited: '查询太频繁了，稍后再试。'
  };
  if (code && map[code]) return map[code];
  if (err && err.status === 429) {
    const wait = (err.data && err.data.retryAfter) || 60;
    return '查询太频繁了，' + wait + ' 秒后再试。';
  }
  return (err && err.message) || '查询失败';
}

function amountText(unit, value) {
  if (unit === 'cost') return U.fmt.money(Number(value) || 0);
  if (unit === 'requests') return U.fmt.int(Number(value) || 0) + ' 次';
  return U.fmt.int(Number(value) || 0) + ' tokens';
}

function remainText(expiresAt) {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return { text: '永久有效', tone: 'muted' };
  const until = U.fmt.until(expiresAt);
  if (!until.ms) return { text: '已到期', tone: 'danger' };
  return { text: '剩 ' + until.text, tone: until.ms < 6 * 3600000 ? 'warn' : 'ok' };
}

function statHTML(label, value) {
  return '<div class="kq-stat"><span class="kq-stat__k">' + U.esc(label) + '</span>' +
    '<span class="kq-stat__v nums">' + U.esc(value) + '</span></div>';
}

/* 只按「形状」给出即时提示，最终以服务端解析结果为准（两边规则一致：先常规、后红包）。 */
function shapeHint(raw) {
  const s = String(raw || '').trim();
  if (s === '') return '';
  let pathname = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try { pathname = new URL(s).pathname; } catch { pathname = null; }
  } else if (s.charAt(0) === '/') {
    pathname = s;
  } else if (/^[^/\s]+\.[^/\s]+\//.test(s)) {
    try { pathname = new URL('https://' + s).pathname; } catch { pathname = null; }
  }
  if (pathname !== null) {
    const path = pathname.replace(/\/+$/, '') || '/';
    const red = /^\/red\/([0-9a-f]{16})$/i.exec(path);
    if (red) return '红包领取链接 · 红包 ' + red[1].slice(0, 8) + '…';
    const m = /^\/u\/([^/]+)\/([^/]+)(?:\/([^/]+))?/.exec(path);
    if (!m) return '';
    const username = m[1];
    const second = m[2];
    const third = m[3] || '';
    if (RP_ID_RE.test(second) && SLUG_RE.test(third)) {
      return '红包授权地址 · 用户 ' + username + ' · 红包 ' + second.slice(0, 8) + '…';
    }
    return '托管地址 · 用户 ' + username;
  }
  const slash = s.indexOf('/');
  if (slash > 0) {
    const name = s.slice(0, slash);
    const segs = s.slice(slash + 1).split(/[?#]/)[0].split('/').filter((x) => x !== '');
    if (USER_RE.test(name) && segs.length && SLUG_RE.test(segs[0])) {
      if (RP_ID_RE.test(segs[0]) && segs[1] && SLUG_RE.test(segs[1])) return '红包授权地址 · 红包 ' + segs[0].slice(0, 8) + '…';
      return '用户名 + slug · 只查得到你自己的 Key';
    }
    return '';
  }
  if (SLUG_RE.test(s)) return '只有 slug · 只查得到你自己的 Key';
  return '';
}

function quotaHTML(q) {
  if (!q) return '';
  if (q.unlimited) return '<p class="kq-quota__note">额度不限：这条 Key 没有设置总量上限。</p>';
  const row = (label, used, max, remaining, format) => {
    const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((Number(used) / Number(max)) * 100))) : 0;
    const tone = pct >= 100 ? ' meter--danger' : pct >= 80 ? ' meter--warn' : '';
    return '<div class="kq-quota__row">' +
      '<div class="kq-quota__head"><span>' + U.esc(label) + '</span>' +
      '<span class="nums">已用 ' + U.esc(format(used)) + ' / ' + U.esc(format(max)) + '</span></div>' +
      '<div class="meter' + tone + '"><div class="meter__fill" style="width:' + pct + '%"></div></div>' +
      '<span class="kq-quota__remain">剩余 ' + U.esc(format(remaining)) + '</span>' +
    '</div>';
  };
  const rows = [];
  if (q.maxTokens > 0) rows.push(row('token 额度', q.usedTokens, q.maxTokens, q.remainingTokens, U.fmt.compact));
  if (q.maxCost > 0) rows.push(row('金额额度', q.usedCost, q.maxCost, q.remainingCost, (v) => U.fmt.money(v)));
  if (q.maxRequests > 0) rows.push(row('调用次数', q.usedRequests, q.maxRequests, q.remainingRequests, U.fmt.int));
  if (q.blocked) rows.push('<p class="kq-quota__note danger">额度已触顶，中继会拒绝新请求。</p>');
  return rows.join('');
}

function usageHTML(u) {
  return '<div class="kq-card__stats">' +
    statHTML('请求', U.fmt.int(u.requests || 0)) +
    statHTML('输入 tokens', U.fmt.int((Number(u.in) || 0) + (Number(u.cache) || 0))) +
    statHTML('输出 tokens', U.fmt.int(u.out || 0)) +
    statHTML('花费', u.costKnown === false ? '—' : U.fmt.money(u.cost || 0)) +
  '</div>';
}

function grantHTML(grant) {
  if (!grant) return '';
  const p = grant.packet || {};
  const s = grant.share || {};
  const pst = PACKET_STATE[p.status] || PACKET_STATE.open;
  return '<div class="kq-grant">' +
    '<div class="row row--tight">' +
      '<span class="badge">第 ' + U.esc(String(s.index)) + ' 份 / 共 ' + U.esc(String(p.count)) + ' 份</span>' +
      '<span class="badge badge--' + pst.tone + '">红包' + U.esc(pst.text) + '</span>' +
      '<span class="tiny dim">由 <span class="mono">' + U.esc(p.username) + '</span> 发出</span>' +
    '</div>' +
    '<div class="kq-grant__grid">' +
      statHTML('这一份额度', amountText(p.unit, s.amount)) +
      statHTML('红包总额', amountText(p.unit, p.total)) +
      statHTML('已领份数', String(p.claimed) + ' / ' + String(p.count)) +
      statHTML('领取截止', U.fmt.dateTime(p.expiresAt)) +
    '</div>' +
    (p.note ? '<p class="kq-grant__note small dim">红包备注：' + U.esc(p.note) + '</p>' : '') +
  '</div>';
}

function stateNote(d, me) {
  if (d.status === 'active') return '';
  let text;
  if (d.status === 'expired') {
    text = '这条地址已到期，中继会拒绝新请求。';
    text += d.grant ? '红包里的份额不会补发，需要新的份额请找发放者。' : (me ? '到密钥页续期后再用。' : '');
  } else {
    text = '额度已经用完' + (d.reason ? '（' + d.reason + '）' : '') + '，中继会拒绝新请求。';
    text += d.grant ? '红包里的份额不会补发。' : (me ? '到密钥页重置用量或提高上限后再用。' : '');
  }
  return '<p class="kq-card__state small ' + (d.status === 'expired' ? 'danger' : 'dim') + '">' + U.esc(text) + '</p>';
}

function modelsHTML(d) {
  const models = Array.isArray(d.models) ? d.models : [];
  if (!models.length) return '<p class="kq-card__models small dim">还没有同步到模型清单，调用时按这条 Key 的模型范围放行。</p>';
  const shown = models.slice(0, 8).map((m) => '<span class="scope-chip">' + U.esc(m) + '</span>').join('');
  const more = d.modelCount > models.length || d.modelCount > 8
    ? '<span class="scope-chip">等 ' + U.esc(String(d.modelCount)) + ' 个</span>'
    : '';
  return '<div class="kq-card__models small"><span class="dim">可用模型</span>' + shown + more + '</div>';
}

function keyCardHTML(d, me) {
  const st = KEY_STATE[d.status] || KEY_STATE.active;
  const rem = remainText(d.expiresAt);
  const isGrant = d.kind === 'grant';
  const l = d.limits || {};
  const rpm = (v) => (Number(v) > 0 ? U.fmt.int(v) + ' rpm' : '不限');
  const tpm = (v) => (Number(v) > 0 ? U.fmt.compact(v) + ' tpm' : '不限');
  return '<article class="kq-card">' +
    '<header class="kq-card__top">' +
      '<div class="row row--tight">' +
        '<span class="badge badge--accent">' + (isGrant ? '红包 Key' : '普通 Key') + '</span>' +
        '<span class="badge">' + U.esc(protoLabel(d.protocolFormat)) + '</span>' +
        '<span class="badge badge--' + st.tone + '">' + U.esc(st.text) + '</span>' +
        // 已过期时不再重复一个「已到期」徽章：状态徽章已经说完了
        (d.status === 'expired' ? '' : '<span class="badge badge--' + rem.tone + '">' + U.esc(rem.text) + '</span>') +
      '</div>' +
    '</header>' +
    stateNote(d, me) +
    grantHTML(d.grant) +
    '<div class="kq-card__meta">' +
      statHTML('属主', d.username || '—') +
      statHTML('创建时间', U.fmt.dateTime(d.createdAt)) +
      statHTML('到期时间', d.expiresAt ? U.fmt.dateTime(d.expiresAt) : '永久有效') +
      statHTML('整 Key 限流', rpm(l.keyRpm) + ' · ' + tpm(l.keyTpm)) +
      statHTML('单 IP 限流', rpm(l.ipRpm) + ' · ' + tpm(l.ipTpm)) +
      statHTML('可用模型', d.modelCount ? U.fmt.int(d.modelCount) + ' 个' : '—') +
    '</div>' +
    usageHTML(d.usage || {}) +
    '<div class="kq-quota">' + quotaHTML(d.quota) + '</div>' +
    modelsHTML(d) +
    (d.note ? '<p class="kq-card__note small dim">备注：' + U.esc(d.note) + '</p>' : '') +
  '</article>';
}

function packetCardHTML(p) {
  const st = PACKET_STATE[p.status] || PACKET_STATE.open;
  return '<article class="kq-card">' +
    '<header class="kq-card__top">' +
      '<div class="row row--tight">' +
        '<span class="badge badge--accent">红包领取链接</span>' +
        '<span class="badge badge--' + st.tone + '">' + U.esc(st.text) + '</span>' +
      '</div>' +
    '</header>' +
    '<div class="kq-card__meta">' +
      statHTML('发放者', p.username || '—') +
      statHTML('类型', TYPE_LABEL[p.type] || '红包') +
      statHTML('总额度', amountText(p.unit, p.total)) +
      statHTML('已领份数', String(p.claimed) + ' / ' + String(p.count)) +
      statHTML('还剩份数', String(p.remaining)) +
      statHTML('领取截止', U.fmt.dateTime(p.expiresAt)) +
    '</div>' +
    '<p class="kq-card__note small dim">这是领取链接，不是 Key：领到手的那条 /u/… 地址才是，粘贴它可以查余额。</p>' +
    '<div class="row row--tight">' +
      '<a class="btn btn--sm" href="/red/' + encodeURIComponent(p.id) + '">打开领取页</a>' +
    '</div>' +
  '</article>';
}

export default {
  title: 'Key 查询',
  css: 'key-query',

  mount(root, ctx) {
    const form = root.querySelector('#kq-form');
    const input = root.querySelector('#kq-input');
    const submit = root.querySelector('#kq-submit');
    const hintEl = root.querySelector('#kq-hint');
    const parsedEl = root.querySelector('#kq-parsed');
    const resultEl = root.querySelector('#kq-result');
    const reloadEl = root.querySelector('#kq-reload');

    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = IC.get(n.getAttribute('data-icon'), 16);
    });

    const state = { input: '', loading: false, data: null, error: null };
    const defaultHint = hintEl ? hintEl.textContent : '';
    let inflight = 0;

    function emptyHTML(title, text, actions) {
      return '<div class="empty"><p class="strong">' + U.esc(title) + '</p>' +
        '<p class="small dim mb-0">' + U.esc(text) + '</p>' +
        (actions ? '<div class="row row--tight kq__empty-actions">' + actions + '</div>' : '') +
      '</div>';
    }

    function render() {
      const hasInput = String(input.value || '').trim() !== '';
      reloadEl.disabled = !hasInput || state.loading;
      submit.disabled = state.loading;
      form.setAttribute('aria-busy', state.loading ? 'true' : 'false');

      if (state.loading) {
        resultEl.innerHTML = '<div class="card kq__loading">' +
          '<div class="skeleton" style="height:14px;width:38%"></div>' +
          '<div class="skeleton" style="height:14px;width:62%;margin-top:10px"></div>' +
          '<div class="skeleton" style="height:8px;margin-top:18px"></div>' +
          '<div class="skeleton" style="height:8px;margin-top:10px"></div>' +
        '</div>';
        return;
      }

      if (state.error) {
        const err = state.error;
        const code = err.code || '';
        let actions = '';
        if (code === 'unauthorized') {
          actions = '<a class="btn btn--sm" href="/login?next=' +
            encodeURIComponent('/query') + '">登录后查询</a>';
        } else if (code === 'forbidden' || code === 'key_not_found' || code === 'invalid_input') {
          actions = '<a class="btn btn--sm btn--ghost" href="/keys">去我的密钥</a>';
        }
        resultEl.innerHTML = emptyHTML('没有查到结果', errText(err), actions);
        return;
      }

      if (!state.data) {
        resultEl.innerHTML = emptyHTML(
          '还没有查询任何地址',
          '把整条托管地址粘进上面的输入框即可。红包授权地址是 /u/用户名/红包ID/slug 三段式，两段式是普通 Key。'
        );
        return;
      }

      const d = state.data;
      if (d.kind === 'packet') {
        resultEl.innerHTML = packetCardHTML(d.packet || {});
        return;
      }
      resultEl.innerHTML = keyCardHTML(d, !!ctx.me);
    }

    function paintShape() {
      const text = shapeHint(input.value);
      parsedEl.textContent = text ? '识别为：' + text : '';
      parsedEl.hidden = !text;
      if (hintEl) {
        // 形状能认出来时不再重复提示格式，避免一屏两行说明
        hintEl.textContent = text ? '' : defaultHint;
        hintEl.hidden = !!text;
      }
      reloadEl.disabled = String(input.value || '').trim() === '' || state.loading;
    }

    async function run(raw, opts) {
      const silent = !!(opts && opts.silent);
      const value = String(raw === undefined ? input.value : raw).trim();
      if (value === '') {
        if (!silent) input.focus();
        return;
      }
      const token = ++inflight;
      state.input = value;
      if (!silent) {
        state.loading = true;
        state.error = null;
        render();
      }
      let data = null;
      let error = null;
      try {
        // 401 由本页自己处理（渲染「先登录属主账号」的空态 + 登录入口），
        // 不要让 api 层把整页跳到 /login —— 那样输入框里刚粘的地址会丢。
        data = await A.apiPost('/api/keys/lookup', { input: value }, { noAuthRedirect: true });
      } catch (err) {
        error = err;
      }
      // 期间又发了一次查询（用户点了刷新 / 改了地址）：旧响应直接丢掉
      if (token !== inflight) return;
      state.loading = false;
      if (error) {
        state.error = error;
        state.data = null;
        render();
        if (!silent) U.toast('查询失败：' + errText(error), true);
        return;
      }
      state.data = data;
      state.error = null;
      render();
    }

    function onSubmit(ev) {
      ev.preventDefault();
      run();
    }

    function onInput() {
      paintShape();
    }

    function onReload() {
      if (input.value.trim() === '') return;
      run();
    }

    // 实时刷新：用量事件只发给 Key 属主，匿名查询（红包地址）收不到，也不会空转。
    let liveTimer = 0;
    const refreshSoon = () => {
      if (!state.data || state.loading || document.hidden) return;
      window.clearTimeout(liveTimer);
      liveTimer = window.setTimeout(() => {
        if (!root.isConnected || state.loading) return;
        if (document.hidden) return;
        // 只刷「已经查出来过」的那条输入；用户改过输入就等他自己点查询
        if (String(input.value || '').trim() !== state.input) return;
        run(state.input, { silent: true });
      }, 900);
    };
    const offStats = window.VeilEvents && window.VeilEvents.on ? window.VeilEvents.on('stats', refreshSoon) : () => {};
    const offKeys = window.VeilEvents && window.VeilEvents.on ? window.VeilEvents.on('keys', refreshSoon) : () => {};

    form.addEventListener('submit', onSubmit);
    input.addEventListener('input', onInput);
    reloadEl.addEventListener('click', onReload);

    // 从红包领取页点「查询这条地址的余额」过来：地址放在 sessionStorage 里交接，
    // 不经过 URL（slug 是凭据，不能留在历史记录与访问日志里）。
    let pending = '';
    try {
      pending = window.sessionStorage.getItem('veil.kq.pending') || '';
      window.sessionStorage.removeItem('veil.kq.pending');
    } catch {
      pending = '';
    }
    if (pending && input.value === '') input.value = pending;

    paintShape();
    render();
    if (pending) run(pending);

    return () => {
      window.clearTimeout(liveTimer);
      offStats();
      offKeys();
      form.removeEventListener('submit', onSubmit);
      input.removeEventListener('input', onInput);
      reloadEl.removeEventListener('click', onReload);
    };
  }
};