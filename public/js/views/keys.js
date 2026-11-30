/* 密钥管理（SPA 视图）—— 列表 / 新建 / 模型范围 / 价格 / 限额 / 续期 / 查看地址 / 删除 */
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

const PROTOCOLS = [
  { value: 'openai', label: 'OpenAI 兼容（chat/completions）' },
  { value: 'anthropic', label: 'Anthropic（messages）' },
  { value: 'gemini', label: 'Gemini（generateContent）' },
  { value: 'responses', label: 'OpenAI Responses（/v1/responses）' }
];
const PROTO_SHORT = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', responses: 'OpenAI Responses' };
const SLUG_RE = /^[A-Za-z0-9_-]{4,60}$/;
const TTL_OPTIONS = [
  { value: 1, label: '1 小时' },
  { value: 6, label: '6 小时' },
  { value: 24, label: '1 天' },
  { value: 72, label: '3 天' },
  { value: 168, label: '7 天（普通用户上限）' }
];
const FOREVER_OPTION = { value: 'forever', label: '永久（仅管理员）' };

function ttlOptionsHTML(withForever) {
  const list = TTL_OPTIONS.concat(withForever ? [FOREVER_OPTION] : []);
  return list.map((t) => '<option value="' + t.value + '"' + (t.value === 168 ? ' selected' : '') + '>' + t.label + '</option>').join('');
}

// ---- 定期重置额度 ----
// resetPolicy = { mode:'none'|'daily'|'interval', atMinute:0..1439, hours:1..168 }
function resetBadge(k) {
  const p = k && k.resetPolicy;
  if (!p || p.mode === 'none') return '';
  if (p.mode === 'daily') {
    const at = Number(p.atMinute) || 0;
    return '<span class="badge badge--muted">每日 ' + pad2(Math.floor(at / 60)) + ':' + pad2(at % 60) + ' 重置</span>';
  }
  if (p.mode === 'interval') return '<span class="badge badge--muted">每 ' + (Number(p.hours) || 24) + ' 小时重置</span>';
  return '';
}

function autoDeleteBadge(k) {
  return k && k.autoDeleteOnExhaust === true ? '<span class="badge badge--danger">用完自动销毁</span>' : '';
}

function pad2(n) { return (Number(n) < 10 ? '0' : '') + String(Number(n) || 0); }

function atMinuteToTime(at) {
  const v = Number(at);
  const m = Number.isInteger(v) && v >= 0 && v <= 1439 ? v : 240; // 默认 04:00
  return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
}

function timeToAtMinute(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return 240;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (!(h >= 0 && h <= 23 && mm >= 0 && mm <= 59)) return 240;
  return h * 60 + mm;
}

function resetFieldsHTML(prefix, policy) {
  const p = policy && typeof policy === 'object' ? policy : {};
  const mode = p.mode === 'daily' || p.mode === 'interval' ? p.mode : 'none';
  const hours = Number.isInteger(p.hours) ? p.hours : 24;
  const opt = (v, label) => '<option value="' + v + '"' + (mode === v ? ' selected' : '') + '>' + label + '</option>';
  return '<div class="field-row field-row--2">' +
      '<label class="field"><span class="field__label">重置方式</span>' +
        '<select class="select" id="' + prefix + '-mode">' +
          opt('none', '不重置') + opt('daily', '每天定时') + opt('interval', '每隔 N 小时') +
        '</select></label>' +
      '<label class="field" data-reset-for="daily"><span class="field__label">每天几点重置</span>' +
        '<input class="input" id="' + prefix + '-time" type="time" value="' + atMinuteToTime(p.atMinute) + '"' +
        (mode === 'daily' ? '' : ' disabled') + '></label>' +
      '<label class="field" data-reset-for="interval"><span class="field__label">每几小时重置（1–168）</span>' +
        '<input class="input" id="' + prefix + '-hours" type="number" min="1" max="168" step="1" value="' + hours + '"' +
        (mode === 'interval' ? '' : ' disabled') + '></label>' +
    '</div>' +
    '<span class="field__hint">到点后把这条 Key 的累计 token / 花费 / 调用次数清零（明细曲线保留），总量额度重新开始计算；留空或选「不重置」表示不自动清零。</span>';
}

function wireResetFields(prefix, scope) {
  const mode = scope.querySelector('#' + prefix + '-mode');
  if (!mode) return;
  // 两个输入框始终可见：只把「当前方式用不到」的那个置灰禁用，
  // 这样永远不会出现「只有下拉框、看不到输入框」的观感。
  const sync = () => {
    scope.querySelectorAll('[data-reset-for]').forEach((el) => {
      const on = el.getAttribute('data-reset-for') === mode.value;
      el.classList.toggle('is-off', !on);
      const input = el.querySelector('input');
      if (input) input.disabled = !on;
    });
  };
  mode.addEventListener('change', sync);
  sync();
}

function readResetPolicy(prefix, scope) {
  const mode = scope.querySelector('#' + prefix + '-mode');
  const modeValue = mode ? mode.value : 'none';
  if (modeValue === 'daily') {
    const t = scope.querySelector('#' + prefix + '-time');
    return { mode: 'daily', atMinute: timeToAtMinute(t ? t.value : '04:00') };
  }
  if (modeValue === 'interval') {
    const h = scope.querySelector('#' + prefix + '-hours');
    const n = Number(h ? h.value : 24);
    return { mode: 'interval', hours: Number.isFinite(n) ? Math.min(168, Math.max(1, Math.floor(n))) : 24 };
  }
  return { mode: 'none' };
}
function errText(err) {
  const code = err && err.code;
  const map = {
    insufficient_points: '积分不足，去控制台签到攒积分吧',
    invalid_slug: 'slug 需为 4–60 位字母、数字、- 或 _',
    unsafe_base_url: '这个上游地址不被允许（不能是内网或保留地址）',
    invalid_base_url: '上游地址格式不正确',
    invalid_original_key: '请填写上游原始 Key',
    invalid_protocol_format: '协议类型不正确',
    invalid_ttl_hours: '有效期不合法',
    invalid_rate_limit: '限流参数不合法（需为非负整数）',
    invalid_total_limit: '总量限额不合法（需为非负数字）',
    invalid_pricing: '价格设置不合法',
    invalid_model_policy: '模型范围设置不合法',
    forbidden: 'slug 不匹配，或没有权限',
    forbidden_permanent_key: '永久有效只对管理员开放',
    key_not_found: 'Key 不存在',
    sync_models_timeout: '上游超时（拉取模型列表失败）',
    sync_models_network_error: '连不上上游',
    rate_limited: '操作过于频繁，请稍后再试',
    nothing_to_update: '没有需要保存的改动'
  };
  if (code && map[code]) return map[code];
  if (err && err.status === 402) return '积分不足';
  if (err && err.status === 429) {
    const wait = (err.data && err.data.retryAfter) || 60;
    return '太频繁了，' + wait + ' 秒后再试';
  }
  return (err && err.message) || '操作失败';
}

function protoLabel(p) { return PROTO_SHORT[p] || p || '—'; }

function remainingText(expiresAt) {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return { text: '永久', tone: 'muted' };
  const ms = Date.parse(expiresAt) - Date.now();
  if (!isFinite(ms)) return { text: '—', tone: 'muted' };
  if (ms <= 0) return { text: '已过期', tone: 'danger' };
  const hours = ms / 3600000;
  if (hours < 24) return { text: '剩 ' + Math.max(1, Math.round(hours)) + ' 小时', tone: hours < 6 ? 'danger' : 'warn' };
  return { text: '剩 ' + Math.round(hours / 24) + ' 天', tone: 'ok' };
}

function autoExtendLabel(k) {
  const exp = Date.parse(k && k.expiresAt);
  const base = Date.parse(k && k.lastRefreshedAt);
  const ms = exp - base;
  if (!isFinite(ms) || ms <= 0) return '调用后自动延期（按所选有效期续期）';
  const hours = Math.round(ms / 3600000);
  if (hours < 1) return '调用后自动延期（按所选有效期续期）';
  if (hours >= 24 && hours % 24 === 0) {
    return '调用后自动延期（每次调用后延期到 ' + (hours / 24) + ' 天后）';
  }
  return '调用后自动延期（每次调用后延期到 ' + hours + ' 小时后）';
}

export default {
  title: '密钥',
  css: 'keys',

  mount(root, ctx) {
    const listEl = root.querySelector('#keys-list');
    const summaryEl = root.querySelector('#keys-summary');
    const pagerEl = root.querySelector('#keys-pager');
    const icons = () => root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = IC.get(n.getAttribute('data-icon'), 16);
    });

    // size 记在 localStorage 里：换页/刷新不会被打回默认值
    const state = { keys: [], loading: true, error: '', page: 1, size: U.pageSize('keys', 20) };
    icons();

    /* ---------------- 数据 ---------------- */
    // 读取失败不再往列表里塞红块：错误统一走顶部横幅，列表位只留一个可重试的空态。
    async function load(opts) {
      const manual = !!(opts && opts.manual);
      state.loading = true;
      state.error = '';
      render();
      try {
        const data = await A.apiGet('/api/keys');
        state.keys = (data && data.keys) || [];
      } catch (err) {
        state.keys = [];
        state.error = errText(err);
        state.loading = false;
        render();
        U.toast('密钥列表读取失败：' + state.error, true);
        return;
      }
      state.loading = false;
      render();
      if (manual) U.toast('列表已刷新', false, 'ok');
    }

    function renderSummary() {
      if (!state.keys.length) { summaryEl.hidden = true; return; }
      const now = Date.now();
      const active = state.keys.filter((k) => k.expiresAt === null || Date.parse(k.expiresAt) > now).length;
      const soon = state.keys.filter((k) => {
        if (!k.expiresAt) return false;
        const ms = Date.parse(k.expiresAt) - now;
        return ms > 0 && ms < 86400000;
      }).length;
      const requests = state.keys.reduce((s, k) => s + ((k.totalUsage && k.totalUsage.requests) || 0), 0);
      summaryEl.hidden = false;
      summaryEl.innerHTML = [
        ['Key 总数', String(state.keys.length)],
        ['生效中', String(active)],
        ['24 小时内到期', String(soon)],
        ['累计请求', U.fmt.compact(requests)]
      ].map(([label, value]) => (
        '<div class="keys__stat"><span class="keys__stat-label">' + U.esc(label) + '</span>' +
        '<span class="keys__stat-value nums">' + U.esc(value) + '</span></div>'
      )).join('');
    }

    function policyBadge(k) {
      const p = (k && k.modelPolicy) || { mode: 'blacklist', models: [] };
      const n = (p.models || []).length;
      if (p.mode === 'whitelist') {
        return '<span class="badge ' + (n ? 'badge--accent' : 'badge--danger') + '">白名单 ' + n + '</span>';
      }
      return '<span class="badge ' + (n ? '' : 'badge--muted') + '">' + (n ? '黑名单 ' + n : '全部模型') + '</span>';
    }

    function quotaBlock(k) {
      const q = k.quota || {};
      const parts = [];
      if (q.maxTokens > 0) {
        const pct = Math.min(100, Math.round((q.usedTokens / q.maxTokens) * 100));
        parts.push(
          '<div class="quota">' +
          '<div class="quota__head"><span>token 额度</span><span class="nums">' +
          U.fmt.compact(q.usedTokens) + ' / ' + U.fmt.compact(q.maxTokens) + '</span></div>' +
          '<div class="meter' + (pct >= 100 ? ' meter--danger' : pct >= 80 ? ' meter--warn' : '') + '">' +
          '<div class="meter__fill" style="width:' + pct + '%"></div></div></div>'
        );
      }
      if (q.maxCost > 0) {
        const pct = Math.min(100, Math.round((q.usedCost / q.maxCost) * 100));
        parts.push(
          '<div class="quota">' +
          '<div class="quota__head"><span>金额额度</span><span class="nums">' +
          U.fmt.money(q.usedCost) + ' / ' + U.fmt.money(q.maxCost) + '</span></div>' +
          '<div class="meter' + (pct >= 100 ? ' meter--danger' : pct >= 80 ? ' meter--warn' : '') + '">' +
          '<div class="meter__fill" style="width:' + pct + '%"></div></div></div>'
        );
      }
      if (q.maxRequests > 0) {
        const pct = Math.min(100, Math.round((q.usedRequests / q.maxRequests) * 100));
        parts.push(
          '<div class="quota">' +
          '<div class="quota__head"><span>调用次数额度</span><span class="nums">' +
          U.fmt.compact(q.usedRequests || 0) + ' / ' + U.fmt.compact(q.maxRequests) + '</span></div>' +
          '<div class="meter' + (pct >= 100 ? ' meter--danger' : pct >= 80 ? ' meter--warn' : '') + '">' +
          '<div class="meter__fill" style="width:' + pct + '%"></div></div></div>'
        );
      }
      if (q.blocked) {
        parts.push('<p class="small danger mb-0">已触发总量上限，中继会拒绝新请求</p>');
      }
      return parts.length ? '<div class="key-card__quota">' + parts.join('') + '</div>' : '';
    }

    // 卡片拆成几块来拼：整卡渲染与「只换数据」的软刷新共用同一批片段，
    // 保证手动刷新和自动刷新后的 DOM 完全一致（不会因为两套模板慢慢漂移）。
    function cardHeadHTML(k) {
      const rem = remainingText(k.expiresAt);
      const limit = k.keyLimit || {};
      return '<header class="key-card__top">' +
          '<div class="row row--tight">' +
            '<span class="badge badge--accent">' + U.esc(protoLabel(k.protocolFormat)) + '</span>' +
            '<span class="key-card__id mono">' + U.esc(String(k.id).slice(-8)) + '</span>' +
            policyBadge(k) +
            resetBadge(k) +
            autoDeleteBadge(k) +
            '<span class="badge badge--' + rem.tone + '">' + U.esc(rem.text) + '</span>' +
          '</div>' +
          '<span class="key-card__rpm small dim">整 Key ' + ((Number(limit.rpm) || 0) || '不限') + ' rpm</span>' +
        '</header>';
    }

    function noteHTML(k) {
      return k.note ? '<p class="key-card__note small dim">' + U.esc(k.note) + '</p>' : '';
    }

    function statsHTML(k) {
      const u = k.totalUsage || {};
      const stat = (label, value) => (
        '<div class="key-stat"><span class="key-stat__label">' + label + '</span>' +
        '<span class="key-stat__value nums">' + value + '</span></div>'
      );
      return '<div class="key-card__stats">' +
          stat('请求', U.fmt.compact(u.requests || 0)) +
          stat('输入 tokens（含缓存）', U.fmt.compact((Number(u.in) || 0) + (Number(u.cache) || 0))) +
          stat('输出 tokens', U.fmt.compact(u.out || 0)) +
          stat('花费', u.costKnown === false ? '—' : U.fmt.money(u.cost || 0)) +
        '</div>';
    }

    function actionsHTML(k) {
      return '<div class="key-card__actions">' +
          '<button class="btn btn--sm" type="button" data-act="relay" data-id="' + U.esc(k.id) + '">' + IC.get('external', 14) + '查看地址</button>' +
          '<button class="btn btn--sm" type="button" data-act="policy" data-id="' + U.esc(k.id) + '">模型范围</button>' +
          '<button class="btn btn--sm" type="button" data-act="pricing" data-id="' + U.esc(k.id) + '">价格</button>' +
          '<button class="btn btn--sm" type="button" data-act="limits" data-id="' + U.esc(k.id) + '">限额</button>' +
          '<button class="btn btn--sm btn--ghost" type="button" data-act="refresh" data-id="' + U.esc(k.id) + '">续期</button>' +
          '<button class="btn btn--sm btn--danger" type="button" data-act="delete" data-id="' + U.esc(k.id) + '">删除</button>' +
        '</div>';
    }

    function cardHTML(k) {
      return '<article class="key-card" data-key="' + U.esc(k.id) + '">' +
        cardHeadHTML(k) +
        noteHTML(k) +
        statsHTML(k) +
        '<div class="key-card__quota">' + quotaBlock(k) + '</div>' +
        actionsHTML(k) +
      '</article>';
    }

    /* ---------------- 软刷新：只更新卡片里的数据，不动卡片节点 ----------------
       SSE 自动刷新走这条路径：卡片、按钮、展开状态、滚动位置都保持原样，
       只替换头部徽章、四个统计数字与额度条；只有结构变了（新增/删除/换页）
       才退回完整 render()。手动刷新仍走 load({manual:true})，整页重建。 */
    function pageKeysOf() {
      const size = U.clampPageSize(state.size);
      state.page = U.clampPage(state.page, state.keys.length, size);
      const start = (state.page - 1) * size;
      return state.keys.slice(start, start + size);
    }

    function patchCard(card, k) {
      const head = card.querySelector('.key-card__top');
      if (!head) return false;
      head.outerHTML = cardHeadHTML(k);
      const stats = card.querySelector('.key-card__stats');
      if (stats) stats.outerHTML = statsHTML(k);
      const quota = card.querySelector('.key-card__quota');
      if (quota) quota.innerHTML = quotaBlock(k);
      const note = card.querySelector('.key-card__note');
      const nextNote = noteHTML(k);
      if (note && nextNote) note.outerHTML = nextNote;
      else if (Boolean(note) !== Boolean(nextNote)) return false; // 备注有无变化＝结构变化
      return true;
    }

    function softRefresh() {
      if (state.loading || state.error || !state.keys.length) return false;
      const cards = Array.prototype.slice.call(listEl.querySelectorAll('.key-card[data-key]'));
      if (!cards.length) return false;
      const pageKeys = pageKeysOf();
      if (pageKeys.length !== cards.length) return false;
      for (let i = 0; i < cards.length; i += 1) {
        if (cards[i].getAttribute('data-key') !== String(pageKeys[i].id)) return false;
      }
      for (let i = 0; i < cards.length; i += 1) {
        if (!patchCard(cards[i], pageKeys[i])) return false;
      }
      renderSummary();
      return true;
    }

    // 自动刷新取数：能软更新就软更新；结构变了才重建列表
    async function refreshSoft() {
      let data;
      try {
        data = await A.apiGet('/api/keys');
      } catch (err) {
        return; // 自动刷新失败保持现状，不打断阅读
      }
      state.keys = (data && data.keys) || [];
      if (softRefresh()) return;
      state.loading = false;
      render();
    }

    function render() {
      renderSummary();
      if (state.loading) {
        if (pagerEl) pagerEl.hidden = true;
        listEl.innerHTML = '<div class="keys__list-inner">' + new Array(3).fill(
          '<div class="key-card is-skeleton"><div class="skeleton" style="height:18px;width:40%"></div>' +
          '<div class="skeleton" style="height:12px;width:70%;margin-top:12px"></div>' +
          '<div class="skeleton" style="height:44px;margin-top:16px"></div></div>'
        ).join('') + '</div>';
        return;
      }
      if (state.error) {
        if (pagerEl) pagerEl.hidden = true;
        listEl.innerHTML = '<div class="empty"><p class="strong">没能读到密钥列表</p>' +
          '<p class="small dim mb-0">' + U.esc(state.error) + '</p>' +
          '<button class="btn btn--primary mt-4" type="button" data-act="reload">重试</button></div>';
        return;
      }
      if (!state.keys.length) {
        if (pagerEl) pagerEl.hidden = true;
        listEl.innerHTML = '<div class="empty"><p class="strong">还没有 Key</p>' +
          '<p class="small dim mb-0">建一条 Key，就能把上游模型借给别人用；上游密钥全程加密。</p>' +
          '<button class="btn btn--primary mt-4" type="button" data-act="create">新建 Key</button></div>';
        return;
      }
      // 分页：只渲染当前页的卡片，条数与页码交给共用的 pager
      const size = U.clampPageSize(state.size);
      state.page = U.clampPage(state.page, state.keys.length, size);
      const start = (state.page - 1) * size;
      const pageKeys = state.keys.slice(start, start + size);
      listEl.innerHTML = '<div class="keys__list-inner">' + pageKeys.map(cardHTML).join('') + '</div>';
      if (!pagerEl) return;
      pagerEl.hidden = state.keys.length <= size;
      U.pager(pagerEl, {
        total: state.keys.length,
        page: state.page,
        size: size,
        sizeKey: 'keys',
        onPage: (p) => { state.page = p; render(); },
        onSize: (s) => { state.size = s; state.page = 1; render(); }
      });
    }

    /* ---------------- 通用弹窗 ---------------- */
    function slugPrompt(opts) {
      const body = document.createElement('div');
      body.innerHTML =
        '<label class="field"><span class="field__label">slug（这条地址的开门口令）</span>' +
        '<input class="input" id="sp-slug" autocomplete="off" spellcheck="false" placeholder="输入创建 Key 时设置的 slug"></label>' +
        '<p class="tiny dim">slug 不会被保存在任何可读位置，用来确认是你本人并解开上游密钥。</p>' +
        '<div class="row row--end">' +
        '<button class="btn btn--ghost" id="sp-cancel" type="button">取消</button>' +
        '<button class="btn ' + (opts.danger ? 'btn--danger' : 'btn--primary') + '" id="sp-ok" type="button">' +
        U.esc(opts.submitText || '继续') + '</button></div>';
      const modal = U.modal({ title: opts.title, subtitle: opts.subtitle, content: body, wide: !!opts.wide });
      const input = body.querySelector('#sp-slug');
      const ok = body.querySelector('#sp-ok');
      body.querySelector('#sp-cancel').onclick = () => modal.close();
      const go = () => {
        const slug = input.value.trim();
        if (!slug) { U.toast('请先输入 slug', true); input.focus(); return; }
        ok.disabled = true;
        ok.innerHTML = '<span class="spin"></span>处理中';
        Promise.resolve(opts.onSubmit(slug, modal)).catch((err) => {
          ok.disabled = false;
          ok.textContent = opts.submitText || '继续';
          U.toast(errText(err), true);
          input.focus();
        });
      };
      ok.onclick = go;
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
      setTimeout(() => input.focus(), 60);
      return modal;
    }

    function replaceModalContent(modal, html) {
      const panel = modal.panel;
      while (panel.firstChild) panel.removeChild(panel.firstChild);
      panel.insertAdjacentHTML('beforeend', html);
    }

    function copyBlock(text, label) {
      return '<div class="code"><span class="mono">' + U.esc(text) + '</span>' +
        '<button class="btn btn--sm btn--ghost code__copy" type="button" data-copy="' + U.esc(text) + '">复制</button></div>';
    }

    /* ---------------- 新建 ---------------- */
    function openCreate() {
      const body = document.createElement('div');
      const isAdmin = !!ctx.isAdmin;
      const createLabel = isAdmin ? '创建（管理员免积分）' : '创建（扣 10 积分）';
      const protoOptions = PROTOCOLS.map((p) => '<option value="' + p.value + '">' + p.label + '</option>').join('');
      const ttlOptions = ttlOptionsHTML(isAdmin);
      body.innerHTML =
        '<form id="kc-form" class="stack" novalidate>' +
          '<div class="field-row field-row--2">' +
            '<label class="field"><span class="field__label">slug（开门口令，4–60 位）</span>' +
              '<div class="row row--tight"><input class="input" id="kc-slug" autocomplete="off" spellcheck="false" placeholder="4–60 位字母数字或 - _">' +
              '<button class="btn btn--sm" id="kc-gen" type="button">随机</button></div>' +
              '<span class="field__hint">只显示这一次，请立即保存；它是解密上游密钥的唯一凭据。</span></label>' +
            '<label class="field"><span class="field__label">协议</span><select class="select" id="kc-proto">' + protoOptions + '</select></label>' +
          '</div>' +
          '<label class="field"><span class="field__label">上游地址</span>' +
            '<input class="input" id="kc-baseurl" spellcheck="false" placeholder="https://api.openai.com"></label>' +
          '<label class="field"><span class="field__label">上游原始 Key</span>' +
            '<input class="input" id="kc-key" type="password" autocomplete="off" spellcheck="false" placeholder="sk-..."></label>' +
          '<div class="field-row field-row--2">' +
            '<label class="field"><span class="field__label">有效期</span><select class="select" id="kc-ttl">' + ttlOptions + '</select></label>' +
            '<label class="field"><span class="field__label">备注</span><input class="input" id="kc-note" maxlength="120" placeholder="可选，给自己看的"></label>' +
          '</div>' +
          '<details class="kc-advanced" id="kc-scope"><summary>模型范围（黑白名单，可选）· 可拉取上游模型</summary>' +
            '<label class="field mt-3"><span class="field__label">模式</span><select class="select" id="kc-policy-mode">' +
              '<option value="blacklist">黑名单（勾选的模型被禁用）</option><option value="whitelist">白名单（只允许勾选）</option></select></label>' +
            '<div class="field mt-3"><span class="field__label">模型名单（可选）</span>' +
              '<div class="row row--tight">' +
                '<input class="input" id="kc-model-add" style="flex:1;min-width:140px" placeholder="模型 ID，例如 gpt-4o-mini">' +
                '<button class="btn btn--sm" id="kc-model-add-btn" type="button">添加</button>' +
                '<button class="btn btn--sm btn--ghost" id="kc-fetch-models" type="button">拉取模型</button>' +
              '</div>' +
              '<span class="field__hint">展开后点「拉取模型」会用上面的地址与 Key 向上游请求一次列表（不保存明文），再勾选需要的模型。</span>' +
              '<div class="model-grid mt-3" id="kc-models"></div>' +
            '</div>' +
          '</details>' +
          '<details class="kc-advanced"><summary>限流与总量额度（可选）</summary>' +
            '<div class="field-row field-row--2 mt-3">' +
              '<label class="field"><span class="field__label">整 Key rpm（0=不限）</span><input class="input" id="kc-key-rpm" type="number" min="0" placeholder="600"></label>' +
              '<label class="field"><span class="field__label">整 Key tpm（0=不限）</span><input class="input" id="kc-key-tpm" type="number" min="0" placeholder="2000000"></label>' +
            '</div>' +
            '<div class="field-row field-row--2 mt-3">' +
              '<label class="field"><span class="field__label">总 token 上限（0=不限）</span><input class="input" id="kc-max-tokens" type="number" min="0" placeholder="5000000"></label>' +
              '<label class="field"><span class="field__label">总金额上限 $（0=不限）</span><input class="input" id="kc-max-cost" type="number" min="0" step="0.01" placeholder="50"></label>' +
            '</div>' +
            '<div class="field-row field-row--2 mt-3">' +
              '<label class="field"><span class="field__label">总调用次数上限（0=不限）</span><input class="input" id="kc-max-requests" type="number" min="0" placeholder="10000"></label>' +
            '</div>' +
          '</details>' +
          '<details class="kc-advanced"><summary>定期重置额度（可选）</summary>' +
            '<div class="mt-3" id="kc-reset-fields">' + resetFieldsHTML('kc-reset', null) + '</div>' +
          '</details>' +
          '<label class="switch"><input type="checkbox" id="kc-auto"><span class="switch__track"></span>' +
            '<span>调用后自动延期（按所选有效期续期）</span></label>' +
          '<label class="switch"><input type="checkbox" id="kc-auto-delete"><span class="switch__track"></span>' +
            '<span>额度用尽后自动删除这条 Key（统计保留）</span></label>' +
          '<div class="row row--end"><button class="btn btn--ghost" id="kc-cancel" type="button">取消</button>' +
          '<button class="btn btn--primary" id="kc-submit" type="submit">' + createLabel + '</button></div>' +
        '</form>';

      const modal = U.modal({ title: '新建 Key', subtitle: '上游密钥加密保存，不会明文落盘', content: body, wide: true });
      const $ = (s) => body.querySelector(s);
      const submit = $('#kc-submit');

      // 报错一律走顶部横幅：横幅在弹窗之上（z-index 130 > 弹窗 100），不会被面板挡住。
      const setErr = (t) => U.toast(t, true);
      wireResetFields('kc-reset', body);
      $('#kc-cancel').onclick = () => modal.close();
      $('#kc-gen').onclick = () => { $('#kc-slug').value = U.randomSlug(24); };

      // 模型名单：可手动添加，也可按需向上游拉取一次
      const kcPool = [];
      const kcSeen = new Set();
      const kcSelected = new Set();
      const kcGrid = $('#kc-models');
      function kcPaint() {
        kcGrid.innerHTML = kcPool.length
          ? kcPool.map((m) => '<label class="model-item"><input type="checkbox" data-kcm="' + U.esc(m) + '"' +
              (kcSelected.has(m) ? ' checked' : '') + '><span class="mono">' + U.esc(m) + '</span></label>').join('')
          : '<p class="tiny dim">还没有模型；点「拉取模型」或手动添加。</p>';
        kcGrid.querySelectorAll('input[data-kcm]').forEach((cb) => {
          cb.onchange = () => {
            const name = cb.getAttribute('data-kcm');
            if (cb.checked) kcSelected.add(name); else kcSelected.delete(name);
          };
        });
      }
      function kcAdd(name) {
        const m = String(name || '').trim();
        if (!m) return;
        if (!kcSeen.has(m)) { kcSeen.add(m); kcPool.push(m); }
        kcSelected.add(m);
        kcPaint();
      }
      kcPaint();
      $('#kc-model-add-btn').onclick = () => { kcAdd($('#kc-model-add').value); $('#kc-model-add').value = ''; };
      $('#kc-fetch-models').onclick = async () => {
        const baseUrl = $('#kc-baseurl').value.trim();
        const originalKey = $('#kc-key').value;
        if (!/^https?:\/\//i.test(baseUrl)) { setErr('先填写上游地址'); return $('#kc-baseurl').focus(); }
        if (!originalKey) { setErr('先填写上游原始 Key'); return $('#kc-key').focus(); }
        const btn = $('#kc-fetch-models');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>';
        try {
          const res = await A.apiPost('/api/keys/preview-models', {
            baseUrl, originalKey, protocolFormat: $('#kc-proto').value,
          });
          (res.models || []).forEach((m) => {
            const name = String(m || '').trim();
            if (!name || kcSeen.has(name)) return;
            kcSeen.add(name);
            kcPool.push(name);
          });
          kcPaint();
          U.toast('已拉取 ' + (res.models || []).length + ' 个模型，勾选需要的即可', false, 'ok');
        } catch (err) {
          setErr(errText(err));
        } finally {
          btn.disabled = false;
          btn.textContent = '拉取模型';
        }
      };

      $('#kc-form').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const slug = $('#kc-slug').value.trim();
        const baseUrl = $('#kc-baseurl').value.trim();
        const originalKey = $('#kc-key').value;
        if (!SLUG_RE.test(slug)) { setErr('slug 需为 4–60 位字母、数字、- 或 _'); $('#kc-slug').focus(); return; }
        if (!/^https?:\/\//i.test(baseUrl)) { setErr('上游地址必须以 http:// 或 https:// 开头'); $('#kc-baseurl').focus(); return; }
        if (!originalKey) { setErr('请填写上游原始 Key'); $('#kc-key').focus(); return; }

        const ttlValue = $('#kc-ttl').value;
        const num = (id) => { const v = Number($(id).value); return Number.isFinite(v) && v > 0 ? v : 0; };
        const payload = {
          slug: slug,
          baseUrl: baseUrl,
          originalKey: originalKey,
          protocolFormat: $('#kc-proto').value,
          ipLimit: { rpm: 0, tpm: 0 }, // IP 维度已停用，只保留字段兼容旧记录
          keyLimit: { rpm: num('#kc-key-rpm'), tpm: num('#kc-key-tpm') },
          totalLimit: { maxTokens: num('#kc-max-tokens'), maxCost: num('#kc-max-cost'), maxRequests: num('#kc-max-requests') },
          modelPolicy: { mode: $('#kc-policy-mode').value, models: Array.from(kcSelected) },
          autoExtend: $('#kc-auto').checked,
          resetPolicy: readResetPolicy('kc-reset', body),
          autoDeleteOnExhaust: $('#kc-auto-delete').checked,
          note: $('#kc-note').value.trim()
        };
        // 永久有效只对管理员开放；普通用户仍走 1–168 小时
        if (ttlValue === 'forever') payload.ttl = 'forever';
        else payload.ttlHours = Number(ttlValue);

        submit.disabled = true;
        submit.innerHTML = '<span class="spin"></span>创建中';
        A.apiPost('/api/keys', payload).then((data) => {
          U.toast('Key 已创建，slug 只显示这一次', false, 'ok');
          const relay = window.location.origin + '/u/' + encodeURIComponent((ctx.me && ctx.me.username) || '') + '/' + encodeURIComponent(slug);
          const curl = 'curl "' + relay + '/v1/chat/completions" \\\n' +
            '  -H "authorization: Bearer ' + (payload.protocolFormat === 'anthropic' ? '' : 'YOUR_CLIENT_TOKEN') + '" \\\n' +
            '  -H "content-type: application/json" \\\n' +
            '  -d \'{"model":"' + (payload.protocolFormat === 'gemini' ? 'gemini-2.0-flash' : 'gpt-4o-mini') + '","messages":[{"role":"user","content":"hi"}]}\'';
          replaceModalContent(modal,
            '<div class="created">' +
            '<p class="eyebrow">已创建</p>' +
            '<h3 class="created__title">保存好这两样</h3>' +
            '<p class="small dim">slug 只显示这一次，平台无法还原；托管地址可以直接发给使用者。</p>' +
            '<p class="field__label mt-4">slug</p>' + copyBlock(slug) +
            '<p class="field__label mt-4">托管地址</p>' + copyBlock(relay) +
            '<p class="field__label mt-4">curl 示例</p>' +
            '<pre class="pre">' + U.esc(curl) + '</pre>' +
            '<p class="small dim mt-4">本次扣除 ' + U.esc(String(data.charged || 0)) + ' 积分，当前余额 ' + U.esc(String(data.balance || 0)) + '。</p>' +
            '<div class="row row--end mt-4"><button class="btn btn--primary" id="created-done" type="button">完成</button></div>' +
            '</div>');
          modal.panel.querySelector('#created-done').onclick = () => { modal.close(); load(); };
          modal.panel.querySelectorAll('[data-copy]').forEach((b) => {
            b.onclick = () => U.copy(b.getAttribute('data-copy'), '已复制');
          });
          if (ctx.refreshShell) ctx.refreshShell();
        }).catch((err) => {
          submit.disabled = false;
          submit.textContent = createLabel;
          setErr(errText(err));
        });
      });

      setTimeout(() => body.querySelector('#kc-slug').focus(), 60);
    }

    /* ---------------- 查看地址 ---------------- */
    function openRelay(k) {
      slugPrompt({
        title: '查看托管地址',
        subtitle: '需要 slug 确认是你本人',
        submitText: '查看',
        onSubmit: (slug, modal) => A.apiPost('/api/keys/' + encodeURIComponent(k.id) + '/reveal', { slug }).then((res) => {
          const base = window.location.origin + (res.relayPath || '');
          replaceModalContent(modal,
            '<p class="eyebrow">托管地址</p>' +
            '<h3 class="created__title">' + U.esc(protoLabel(res.protocolFormat)) + '</h3>' +
            copyBlock(base) +
            U.relayUsage() +
            '<p class="field__label mt-4">上游地址</p>' + copyBlock(res.baseUrl || '') +
            '<p class="field__label mt-4">可用模型</p>' +
            '<p class="small dim">' + ((res.models || []).length ? U.esc((res.models || []).join('、')) : '上游未返回模型列表') + '</p>' +
            '<div class="row row--end mt-4"><button class="btn" type="button" id="rv-done">关闭</button></div>');
          modal.panel.querySelectorAll('[data-copy]').forEach((b) => {
            b.onclick = () => U.copy(b.getAttribute('data-copy'), '已复制');
          });
          modal.panel.querySelector('#rv-done').onclick = () => modal.close();
        })
      });
    }

    /* ---------------- 模型范围 ---------------- */
    function openPolicy(k) {
      const p = k.modelPolicy || { mode: 'blacklist', models: [] };
      const pool = [];
      const seen = new Set();
      const push = (m) => {
        if (!m || seen.has(m)) return;
        seen.add(m);
        pool.push(m);
      };
      (k.models || []).forEach(push);
      Object.keys(k.modelPricing || {}).forEach(push);
      (p.models || []).forEach(push);
      const selected = new Set(p.models || []);
      let mode = p.mode === 'whitelist' ? 'whitelist' : 'blacklist';

      const body = document.createElement('div');
      body.innerHTML =
        '<div class="row row--between mt-4"><span class="field__label">模型范围</span>' +
        '<div class="seg" id="mp-mode">' +
        '<button class="seg__item" type="button" data-value="blacklist" aria-selected="' + (mode === 'blacklist') + '">黑名单</button>' +
        '<button class="seg__item" type="button" data-value="whitelist" aria-selected="' + (mode === 'whitelist') + '">白名单</button>' +
        '</div></div>' +
        '<p class="tiny dim mt-2" id="mp-hint"></p>' +
        '<div class="row row--tight mt-3">' +
        '<input class="input" id="mp-slug" type="password" autocomplete="off" spellcheck="false" ' +
        'placeholder="输入 slug 后拉取上游模型" style="flex:1">' +
        '<button class="btn btn--sm btn--ghost" id="mp-fetch" type="button">拉取模型</button></div>' +
        '<div class="model-grid" id="mp-models"></div>' +
        '<div class="row row--tight mt-3"><input class="input" id="mp-add" placeholder="手动输入模型 ID，例如 gpt-4o-mini" style="flex:1">' +
        '<button class="btn btn--sm" id="mp-add-btn" type="button">添加</button></div>' +
        '<div class="row row--end"><button class="btn btn--primary" id="mp-save" type="button">保存模型范围</button></div>';

      const modal = U.modal({ title: '模型范围', subtitle: k.id, content: body, wide: true });
      const $ = (s) => body.querySelector(s);
      const grid = $('#mp-models');
      const hint = $('#mp-hint');

      function paintMode() {
        $('#mp-mode').querySelectorAll('.seg__item').forEach((b) => {
          b.setAttribute('aria-selected', b.getAttribute('data-value') === mode ? 'true' : 'false');
        });
        hint.textContent = mode === 'whitelist'
          ? '只有勾选的模型可用；空表 = 全部拒绝。'
          : '勾选的模型会被拒绝；空表 = 全部允许。';
      }
      function paintGrid() {
        grid.innerHTML = pool.length
          ? pool.map((m) => '<label class="model-item"><input type="checkbox" data-model="' + U.esc(m) + '"' +
              (selected.has(m) ? ' checked' : '') + '><span class="mono">' + U.esc(m) + '</span></label>').join('')
          : '<p class="tiny dim">还没有模型清单：在下面手动输入模型 ID 后点「添加」。</p>';
        grid.querySelectorAll('input[data-model]').forEach((cb) => {
          cb.onchange = () => {
            const name = cb.getAttribute('data-model');
            if (cb.checked) selected.add(name); else selected.delete(name);
          };
        });
      }
      function paint() {
        paintMode();
        paintGrid();
      }
      paint();

      $('#mp-mode').addEventListener('click', (ev) => {
        const b = ev.target.closest('.seg__item');
        if (!b) return;
        mode = b.getAttribute('data-value');
        // 切换黑/白名单只影响选中态与提示，模型网格内容不变：不重建 2000 个复选框
        paintMode();
      });

      $('#mp-add-btn').onclick = () => {
        const v = $('#mp-add').value.trim();
        if (!v) return;
        push(v); // 同时写入 seen，避免之后「拉取」重复追加
        selected.add(v);
        $('#mp-add').value = '';
        paintGrid();
      };

      // 拉取上游模型清单：需要 slug 解密该 Key 的上游凭据，不保存 slug
      $('#mp-fetch').onclick = async () => {
        const input = $('#mp-slug');
        const slug = String(input.value || '').trim();
        if (!slug) {
          U.toast('请先输入 slug 再拉取模型', true);
          input.focus();
          return;
        }
        const btn = $('#mp-fetch');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>拉取中';
        try {
          const res = await A.apiPost('/api/keys/' + encodeURIComponent(k.id) + '/sync-models', { slug });
          const list = (res && res.models) || [];
          list.forEach(push); // 去重后追加，已勾选的模型保持不变
          paintGrid();
          if (list.length) U.toast('已拉取 ' + list.length + ' 个模型', false, 'ok');
          else U.toast('上游没有返回模型清单', false);
        } catch (err) {
          U.toast(errText(err), true);
        } finally {
          btn.disabled = false;
          btn.textContent = '拉取模型';
        }
      };

      $('#mp-save').onclick = () => {
        const btn = $('#mp-save');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>保存中';
        A.apiPatch('/api/keys/' + encodeURIComponent(k.id), {
          modelPolicy: { mode: mode, models: Array.from(selected) }
        }).then(() => {
          U.toast('模型范围已保存', false, 'ok');
          modal.close();
          load();
        }).catch((err) => {
          btn.disabled = false;
          btn.textContent = '保存模型范围';
          U.toast(errText(err), true);
        });
      };
      setTimeout(() => $('#mp-add').focus(), 60);
    }

    /* ---------------- 价格 ---------------- */
    // 一条 Key 的上游清单可能有几百上千个模型，价格表必须分页：
    // 以前没定价时只显示前 8 个（slice(0,8)），定价后又是一次性渲染全部行。
    // 现在 entries 是唯一真相，翻页只重画当前页；编辑即时写回 entries，翻页不丢输入。
    function openPricing(k) {
      const pricing = k.modelPricing || {};
      const entries = [];
      const seen = new Set();
      const add = (model, src) => {
        const name = String(model === undefined || model === null ? '' : model).trim();
        if (!name || seen.has(name)) return false;
        seen.add(name);
        const e = src && typeof src === 'object' ? src : {};
        const val = (v) => (v === undefined || v === null ? '' : String(v));
        entries.push({ model: name, in: val(e.in), out: val(e.out), cache: val(e.cache) });
        return true;
      };
      // 先列已保存的价格（用户最关心的），再补上游清单里还没定价的模型
      Object.keys(pricing).forEach((m) => add(m, pricing[m]));
      (Array.isArray(k.models) ? k.models : []).forEach((m) => add(m, null));

      const pricingCount = Object.keys(pricing).length;
      const page = { no: 1, size: U.pageSize('key-pricing', 20) };

      const body = document.createElement('div');
      body.innerHTML =
        '<p class="tiny dim mt-2">单位：美元 / 1M tokens；perRequest 为每次请求固定价。输入/输出/每次价留空按 0 计，缓存价留空按输入价（填 0 才免费）。模型多的时候按每页条数翻页。</p>' +
        '<div class="row row--tight mt-3">' +
        '<input class="input" id="pr-slug" type="password" autocomplete="off" spellcheck="false" ' +
        'placeholder="输入 slug 后拉取上游模型" style="flex:1">' +
        '<button class="btn btn--sm btn--ghost" id="pr-fetch" type="button">拉取模型</button></div>' +
        '<div class="row row--between mt-4 mb-2">' +
          '<span class="field__label">模型价格</span>' +
          '<span class="tiny dim" id="pr-sum">—</span>' +
        '</div>' +
        '<div id="pr-pager" hidden></div>' +
        '<div class="price-head"><span>模型</span><span>输入</span><span>输出</span><span>缓存</span><span></span></div>' +
        '<div id="pr-rows"></div>' +
        '<div class="row row--between mt-3">' +
          '<button class="btn btn--sm btn--ghost" id="pr-add" type="button">+ 添加一行</button>' +
          '<button class="btn btn--primary" id="pr-save" type="button">保存价格</button>' +
        '</div>';

      const modal = U.modal({ title: '模型价格', subtitle: k.id, content: body, wide: true });
      const $ = (s) => body.querySelector(s);
      const rowsEl = $('#pr-rows');
      const pagerEl = $('#pr-pager');
      const sumEl = $('#pr-sum');

      function rowHTML(e, idx) {
        const esc = (v) => U.esc(v === undefined || v === null ? '' : String(v));
        return '<div class="price-row" data-index="' + idx + '">' +
          '<input class="input mono" data-f="model" value="' + esc(e.model) + '" placeholder="模型 ID">' +
          '<input class="input mono" data-f="in" type="number" min="0" step="0.0001" value="' + esc(e.in) + '" placeholder="0">' +
          '<input class="input mono" data-f="out" type="number" min="0" step="0.0001" value="' + esc(e.out) + '" placeholder="0">' +
          '<input class="input mono" data-f="cache" type="number" min="0" step="0.0001" value="' + esc(e.cache) + '" placeholder="同输入">' +
          '<button class="btn btn--sm btn--danger" type="button" data-rm>移除</button>' +
          '</div>';
      }

      function paint() {
        const size = U.clampPageSize(page.size);
        page.no = U.clampPage(page.no, entries.length, size);
        const start = (page.no - 1) * size;
        const slice = entries.slice(start, start + size);
        rowsEl.innerHTML = slice.length
          ? slice.map((e, i) => rowHTML(e, start + i)).join('')
          : '<p class="tiny dim">还没有模型：点「拉取模型」从上游读取，或按「+ 添加一行」手动填。</p>';
        if (sumEl) {
          sumEl.textContent = entries.length
            ? '共 ' + entries.length + ' 个模型 · 其中 ' + Math.min(entries.length, pricingCount) + ' 个已定价'
            : '';
        }
        if (!pagerEl) return;
        pagerEl.hidden = entries.length <= size;
        U.pager(pagerEl, {
          total: entries.length,
          page: page.no,
          size: size,
          sizeKey: 'key-pricing',
          onPage: (p) => { page.no = p; paint(); },
          onSize: (s) => { page.size = s; page.no = 1; paint(); }
        });
      }
      paint();

      // 只有当前页有输入框：编辑即时写回 entries，否则翻页/保存会丢掉没渲染的页
      rowsEl.addEventListener('input', (ev) => {
        const input = ev.target;
        const row = input.closest ? input.closest('.price-row') : null;
        if (!row) return;
        const entry = entries[Number(row.getAttribute('data-index'))];
        if (!entry) return;
        const field = input.getAttribute('data-f');
        if (field === 'model') entry.model = input.value;
        else if (field) entry[field] = input.value;
      });

      rowsEl.addEventListener('click', (ev) => {
        const btn = ev.target.closest ? ev.target.closest('[data-rm]') : null;
        if (!btn) return;
        const row = btn.closest('.price-row');
        if (!row) return;
        const idx = Number(row.getAttribute('data-index'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= entries.length) return;
        const removed = entries.splice(idx, 1)[0];
        if (removed) seen.delete(removed.model);
        paint();
      });

      $('#pr-add').onclick = () => {
        entries.push({ model: '', in: '', out: '', cache: '' });
        const size = U.clampPageSize(page.size);
        page.no = Math.max(1, Math.ceil(entries.length / size)); // 跳到新行所在的最后一页
        paint();
        const inputs = rowsEl.querySelectorAll('[data-f="model"]');
        if (inputs.length) inputs[inputs.length - 1].focus();
      };

      // 拉取上游模型清单：需要 slug 解密该 Key 的上游凭据，不保存 slug。
      $('#pr-fetch').onclick = async () => {
        const input = $('#pr-slug');
        const slug = String(input.value || '').trim();
        if (!slug) {
          U.toast('请先输入 slug 再拉取模型', true);
          input.focus();
          return;
        }
        const btn = $('#pr-fetch');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>拉取中';
        try {
          const res = await A.apiPost('/api/keys/' + encodeURIComponent(k.id) + '/sync-models', { slug });
          const list = (res && res.models) || [];
          const known = new Set(entries.map((e) => String(e.model || '').trim()));
          const size = U.clampPageSize(page.size);
          let added = 0;
          let firstNew = -1;
          list.forEach((m) => {
            const name = String(m || '').trim();
            if (!name || known.has(name)) return;
            if (firstNew < 0) firstNew = entries.length;
            known.add(name);
            entries.push({ model: name, in: '', out: '', cache: '' });
            added += 1;
          });
          // 跳到第一个新增行所在的页，否则用户会以为「拉了半天没变化」
          if (added > 0) page.no = Math.max(1, Math.floor(firstNew / size) + 1);
          paint();
          if (list.length) U.toast('已拉取 ' + list.length + ' 个模型，新增 ' + added + ' 行', false, 'ok');
          else U.toast('上游没有返回模型清单', false);
        } catch (err) {
          U.toast(errText(err), true);
        } finally {
          btn.disabled = false;
          btn.textContent = '拉取模型';
        }
      };

      $('#pr-save').onclick = () => {
        const out = {};
        let bad = false;
        entries.forEach((e) => {
          const model = String(e.model === undefined || e.model === null ? '' : e.model).trim();
          if (!model) return;
          const num = (raw) => {
            const text = String(raw === undefined || raw === null ? '' : raw).trim();
            if (text === '') return undefined;
            const n = Number(text);
            if (!Number.isFinite(n) || n < 0) { bad = true; return 0; }
            return n;
          };
          const vIn = num(e.in);
          const vOut = num(e.out);
          const item = { in: vIn === undefined ? 0 : vIn, out: vOut === undefined ? 0 : vOut };
          const cache = num(e.cache);
          if (cache !== undefined) item.cache = cache;
          out[model] = item;
        });
        if (bad) { U.toast('价格必须是非负数字', true); return; }
        const btn = $('#pr-save');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>保存中';
        A.apiPost('/api/keys/' + encodeURIComponent(k.id) + '/pricing', { pricing: out }).then(() => {
          U.toast('价格已保存', false, 'ok');
          modal.close();
          load();
        }).catch((err) => {
          btn.disabled = false;
          btn.textContent = '保存价格';
          U.toast(errText(err), true);
        });
      };
      setTimeout(() => $('#pr-add').focus(), 60);
    }

    /* ---------------- 限额 ---------------- */
    function openLimits(k) {
      const kk = k.keyLimit || {};
      const tl = k.totalLimit || {};
      const body = document.createElement('div');
      body.innerHTML =
        '<p class="tiny dim mt-3">限流只按整条 Key 计算（rpm / tpm），不再区分访客 IP。</p>' +
        '<div class="field-row field-row--2 mt-3">' +
          '<label class="field"><span class="field__label">整 Key rpm（0=不限）</span><input class="input" id="lm-key-rpm" type="number" min="0" value="' + (Number(kk.rpm) || 0) + '"></label>' +
          '<label class="field"><span class="field__label">整 Key tpm（0=不限）</span><input class="input" id="lm-key-tpm" type="number" min="0" value="' + (Number(kk.tpm) || 0) + '"></label>' +
        '</div>' +
        '<div class="field-row field-row--2 mt-3">' +
          '<label class="field"><span class="field__label">总 token 上限（0=不限）</span><input class="input" id="lm-max-tokens" type="number" min="0" value="' + (Number(tl.maxTokens) || 0) + '"></label>' +
          '<label class="field"><span class="field__label">总金额上限 $（0=不限）</span><input class="input" id="lm-max-cost" type="number" min="0" step="0.01" value="' + (Number(tl.maxCost) || 0) + '"></label>' +
        '</div>' +
        '<div class="field-row field-row--2 mt-3">' +
          '<label class="field"><span class="field__label">总调用次数上限（0=不限）</span><input class="input" id="lm-max-requests" type="number" min="0" value="' + (Number(tl.maxRequests) || 0) + '"></label>' +
        '</div>' +
        '<details class="kc-advanced mt-3"><summary>定期重置额度</summary>' +
          '<div class="mt-3" id="lm-reset-fields">' + resetFieldsHTML('lm-reset', k.resetPolicy) + '</div>' +
        '</details>' +
        '<label class="switch"><input type="checkbox" id="lm-auto-delete"' + (k.autoDeleteOnExhaust === true ? ' checked' : '') + '><span class="switch__track"></span>' +
          '<span>额度用尽后自动删除这条 Key（统计保留）</span></label>' +
        '<label class="field mt-3"><span class="field__label">备注</span><input class="input" id="lm-note" maxlength="120" value="' + U.esc(k.note || '') + '"></label>' +
        '<label class="switch mt-4"><input type="checkbox" id="lm-auto"' + (k.autoExtend ? ' checked' : '') +
          '><span class="switch__track"></span><span>' + U.esc(autoExtendLabel(k)) + '</span></label>' +
        '<div class="row row--between mt-4">' +
          '<button class="btn btn--sm btn--danger" id="lm-reset" type="button">重置累计用量</button>' +
          '<button class="btn btn--primary" id="lm-save" type="button">保存限额</button>' +
        '</div>';

      const modal = U.modal({ title: '限额与备注', subtitle: k.id, content: body, wide: true });
      const $ = (s) => body.querySelector(s);
      wireResetFields('lm-reset', body);
      const num = (id) => { const v = Number($(id).value); return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0; };

      $('#lm-save').onclick = () => {
        const btn = $('#lm-save');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>保存中';
        A.apiPatch('/api/keys/' + encodeURIComponent(k.id), {
          ipLimit: { rpm: 0, tpm: 0 },
          keyLimit: { rpm: num('#lm-key-rpm'), tpm: num('#lm-key-tpm') },
          totalLimit: { maxTokens: num('#lm-max-tokens'), maxCost: Number($('#lm-max-cost').value) || 0, maxRequests: num('#lm-max-requests') },
          resetPolicy: readResetPolicy('lm-reset', body),
          autoDeleteOnExhaust: $('#lm-auto-delete').checked,
          autoExtend: $('#lm-auto').checked,
          note: $('#lm-note').value.trim()
        }).then(() => {
          U.toast('限额已保存', false, 'ok');
          modal.close();
          load();
        }).catch((err) => {
          btn.disabled = false;
          btn.textContent = '保存限额';
          U.toast(errText(err), true);
        });
      };

      $('#lm-reset').onclick = () => {
        if (!window.confirm('把这条 Key 的累计用量清零？历史曲线会保留。')) return;
        A.apiPost('/api/keys/' + encodeURIComponent(k.id) + '/reset-usage', {}).then(() => {
          U.toast('累计用量已清零', false, 'ok');
          modal.close();
          load();
        }).catch((err) => {
          U.toast(errText(err), true);
        });
      };
      setTimeout(() => $('#lm-key-rpm').focus(), 60);
    }

    /* ---------------- 续期 ---------------- */
    function openRefresh(k) {
      const body = document.createElement('div');
      body.innerHTML =
        '<label class="field mt-3"><span class="field__label">从当前时间重新计算有效期</span>' +
        '<select class="select" id="rf-ttl">' + ttlOptionsHTML(ctx.isAdmin) + '</select></label>' +
        '<div class="row row--end mt-4"><button class="btn btn--primary" id="rf-ok" type="button">续期</button></div>';
      const modal = U.modal({ title: '延长有效期', subtitle: k.id, content: body });
      const $ = (s) => body.querySelector(s);
      $('#rf-ok').onclick = () => {
        const btn = $('#rf-ok');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>续期中';
        const ttlValue = $('#rf-ttl').value;
        const payload = ttlValue === 'forever' ? { ttl: 'forever' } : { ttlHours: Number(ttlValue) };
        A.apiPost('/api/keys/' + encodeURIComponent(k.id) + '/refresh', payload)
          .then(() => {
            U.toast(ttlValue === 'forever' ? '已设为永久有效' : '已续期', false, 'ok');
            modal.close();
            load();
          })
          .catch((err) => {
            btn.disabled = false;
            btn.textContent = '续期';
            U.toast(errText(err), true);
          });
      };
      setTimeout(() => $('#rf-ttl').focus(), 60);
    }

    /* ---------------- 删除 ---------------- */
    function openDelete(k) {
      const body = document.createElement('div');
      body.innerHTML =
        '<p class="small mb-0">确定删除这条 Key？删除后托管地址立即失效，且无法恢复。</p>' +
        '<p class="tiny dim mt-1">它已经产生的请求数与 token 用量会保留在统计里。</p>' +
        '<p class="tiny dim mt-3">' + U.esc(k.note || k.id) + '</p>' +
        '<div class="row row--end mt-4"><button class="btn btn--ghost" id="del-cancel" type="button">取消</button>' +
        '<button class="btn btn--danger" id="del-ok" type="button">删除</button></div>';
      const modal = U.modal({ title: '删除 Key', subtitle: '请再次确认', content: body });
      body.querySelector('#del-cancel').onclick = () => modal.close();
      body.querySelector('#del-ok').onclick = () => {
        const btn = body.querySelector('#del-ok');
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span>删除中';
        A.apiDelete('/api/keys/' + encodeURIComponent(k.id), {}).then(() => {
          modal.close();
          U.toast('Key 已删除', false, 'ok');
          load();
        }).catch((err) => {
          btn.disabled = false;
          btn.textContent = '删除';
          U.toast(errText(err), true);
        });
      };
    }

    /* ---------------- 事件 ---------------- */
    function onListClick(ev) {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      if (act === 'create') { openCreate(); return; }
      if (act === 'reload') { load({ manual: true }); return; }
      const id = btn.getAttribute('data-id');
      const k = state.keys.find((x) => x.id === id);
      if (!k) return;
      if (act === 'relay') openRelay(k);
      else if (act === 'policy') openPolicy(k);
      else if (act === 'pricing') openPricing(k);
      else if (act === 'limits') openLimits(k);
      else if (act === 'refresh') openRefresh(k);
      else if (act === 'delete') openDelete(k);
    }

    listEl.addEventListener('click', onListClick);
    root.querySelector('#keys-create').addEventListener('click', openCreate);
    root.querySelector('#keys-reload').addEventListener('click', () => load({ manual: true }));

    // 实时事件（SSE）：别的标签页/客户端改了自己的 Key（新建、改限额、重置额度、删除）时被动刷新。
    // 自动刷新走软刷新（refreshSoft）：只换卡片里的数字与徽章，不重载卡片、不闪骨架；
    // 只有 Key 增删这类结构变化才重建列表。弹窗打开时一律跳过，避免顶掉正在编辑的内容。
    let liveTimer = 0;
    let liveStatsTimer = 0;
    const offLive = (window.VeilEvents
      ? window.VeilEvents.on('keys', () => {
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected || document.querySelector('.modal')) return;
          refreshSoft();
        }, 400);
      })
      : () => {});
    const offLiveStats = (window.VeilEvents
      ? window.VeilEvents.on('stats', () => {
        window.clearTimeout(liveStatsTimer);
        liveStatsTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden || document.querySelector('.modal')) return;
          refreshSoft();
        }, 2500);
      })
      : () => {});

    load();

    return () => {
      window.clearTimeout(liveTimer);
      window.clearTimeout(liveStatsTimer);
      offLive();
      offLiveStats();
      listEl.removeEventListener('click', onListClick);
    };
  }
};