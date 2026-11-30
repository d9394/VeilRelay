/* 站点管理（SPA 视图）—— 概览 / 平台统计 / 用户 / 邀请码 / 兑换码 / 维护 */
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

const ROLE_LABEL = { root: '首位管理员', admin: '管理员', user: '普通用户' };

const WIN_LABEL = { '24h': '最近 24 小时', '3d': '最近 3 天', '7d': '最近 7 天', all: '全部时间' };

const CODE_ERR = {
  invalid_amount: '积分数量不合法，请填写正整数',
  invalid_max_uses: '可使用次数不合法，请填写 0 或正整数',
  invalid_ttl_hours: '有效期不合法，请重新选择',
  forbidden: '没有权限执行该操作',
  rate_limited: '操作过于频繁，请稍后再试'
};

const MAX_SAFE = 9007199254740991;

function errText(err) {
  if (!err) return '操作失败';
  if (err.code && CODE_ERR[err.code]) return CODE_ERR[err.code];
  if (err.status === 429) return '操作太频繁了，稍后再试';
  return err.message || '操作失败';
}

export default {
  title: '管理',
  css: 'admin',

  mount(root, ctx) {
    const q = (s) => root.querySelector(s);
    const me = ctx.me || {};
    const isRoot = me.role === 'root';

    const state = {
      win: '24h', status: null, invites: [], codes: [], mail: null,
      // 邀请码 / 兑换码各自独立分页（列表可能很长，页大小按页面记忆）
      invitePage: 1, inviteSize: U.pageSize('admin-invites', 20),
      codePage: 1, codeSize: U.pageSize('admin-codes', 20)
    };

    function setText(id, value) {
      const n = q('#' + id);
      if (n) n.textContent = value;
    }

    function icons(scope) {
      (scope || root).querySelectorAll('[data-icon]').forEach((n) => {
        n.innerHTML = IC.get(n.getAttribute('data-icon'), 16);
      });
    }

    function cell(cols, text, cls) {
      return '<tr><td colspan="' + cols + '" class="' + (cls || 'dim small') + '">' + U.esc(text) + '</td></tr>';
    }

    function confirmBox(opts) {
      const body = document.createElement('div');
      body.innerHTML =
        '<p class="small dim mb-4">' + U.esc(opts.text || '') + '</p>' +
        '<div class="row row--end">' +
          '<button class="btn btn--ghost" type="button" data-cancel>取消</button>' +
          '<button class="btn btn--danger" type="button" data-ok>' + U.esc(opts.okText || '确认') + '</button>' +
        '</div>';
      const modal = U.modal({ title: opts.title || '确认操作', content: body });
      body.querySelector('[data-cancel]').onclick = () => modal.close();
      body.querySelector('[data-ok]').onclick = () => {
        modal.close();
        if (typeof opts.onOk === 'function') opts.onOk();
      };
      return modal;
    }

    /* ---------------- 概览 ---------------- */
    function usableCodes() {
      const now = Date.now();
      return state.codes.filter((r) => {
        if (!r || r.revoked) return false;
        const exp = r.expiresAt ? Date.parse(r.expiresAt) : NaN;
        if (isFinite(exp) && exp <= now) return false;
        const max = Number(r.maxUses) || 0;
        return !(max > 0 && (Number(r.uses) || 0) >= max);
      }).length;
    }

    function renderStatus() {
      const s = state.status;
      if (!s) return;
      const c = s.counts || {};
      const mem = s.memory || {};
      const life = (s.platform && s.platform.lifetime) || {};
      const last24 = (s.platform && s.platform.last24h) || {};

      setText('admin-count-users', U.fmt.int(c.users || 0));
      setText('admin-count-users-foot',
        (c.roots || 0) + ' 位首位管理员 · ' + (c.admins || 0) + ' 位管理员 · ' + (c.normalUsers || 0) + ' 位普通用户');
      setText('admin-count-keys', U.fmt.int(c.keys || 0));
      setText('admin-count-keys-foot', (c.permanentKeys || 0) + ' 个永久 · ' + (c.expiredKeys || 0) + ' 个已过期');
      setText('admin-count-invites', U.fmt.int(c.invites || 0));
      setText('admin-count-invites-foot', (c.activeInvites || 0) + ' 枚可用');
      setText('admin-count-codes', U.fmt.int(state.codes.length));
      setText('admin-count-codes-foot', usableCodes() + ' 个可用');
      // 用户列表已拆到 /admin/users，这里只留一句口子
      setText('admin-users-sub', (c.users || 0) + ' 个账号 · 查询与调身份在单独的列表页');

      const uptime = q('#admin-uptime');
      if (uptime) uptime.textContent = '运行 ' + U.fmt.duration(s.uptimeSec || 0);
      const maint = q('#admin-maint-badge');
      if (maint) maint.textContent = s.maintenance && s.maintenance.running ? '自动清理运行中' : '自动清理未启动';

      setText('admin-status-sub', 'v' + (s.version || '?') + ' · 存储占用 ' + U.fmt.bytes(s.dataDirSize || 0));

      const rows = [
        ['已运行', U.fmt.duration(s.uptimeSec || 0)],
        ['运行环境', 'Node ' + (s.node || '?') + ' · v' + (s.version || '?')],
        ['内存占用', U.fmt.bytes(mem.rss || s.memoryUsage || 0) + '（堆 ' + U.fmt.bytes(mem.heapUsed || 0) + '）'],
        ['存储占用', U.fmt.bytes(s.dataDirSize || 0)],
        ['24 小时请求', U.fmt.int(last24.requests || 0) + '（累计 ' + U.fmt.int((s.counters && s.counters.requests) || 0) + '）'],
        ['出错的请求', U.fmt.int((s.counters && s.counters.errors) || 0)],
        ['密钥解封缓存', s.cryptoCache ? s.cryptoCache.size + ' 条 / 命中 ' + s.cryptoCache.hits : '—'],
        ['自动清理', s.maintenance && s.maintenance.running ? '运行中' : '未启动'],
        ['首位管理员', '系统内置']
      ];
      const kv = q('#admin-status-kv');
      if (kv) kv.innerHTML = rows.map((r) => (
        '<div><dt>' + U.esc(r[0]) + '</dt><dd>' + U.esc(r[1]) + '</dd></div>'
      )).join('');

      renderMaintenance(s);
    }

    async function loadStatus() {
      try {
        state.status = await A.apiGet('/api/admin/status');
      } catch (err) {
        U.toast('状态读取失败：' + errText(err), true);
        return;
      }
      renderStatus();
    }

    /* ---------------- 平台统计 ---------------- */
    function renderPlatform() {
      const data = state.platform || null;
      const t = (data && data.totals) || {};
      const inputTotal = (Number(t.in) || 0) + (Number(t.cache) || 0);
      setText('admin-total-requests', U.fmt.int(t.requests || 0));
      setText('admin-total-in', U.fmt.int(inputTotal));
      setText('admin-total-out', U.fmt.int(t.out || 0));
      setText('admin-total-cache', U.fmt.int(t.cache || 0));
      setText('admin-total-cost', U.fmt.money(t.cost, t.costKnown !== false));

      const box = q('#admin-chart');
      if (!box) return;
      const series = (data && data.series) || [];
      if (!series.length) {
        box.innerHTML = '<p class="admin__chart-ph">这段时间还没有调用。</p>';
        return;
      }

      const inputOf = (d) => (Number(d && d.in) || 0) + (Number(d && d.cache) || 0);
      let peak = 0;
      series.forEach((d) => { peak = Math.max(peak, inputOf(d), Number(d.out) || 0); });
      if (peak === 0) {
        box.innerHTML = '<p class="admin__chart-ph">这段时间还没有调用。</p>';
        return;
      }

      const W = 600;
      const H = 200;
      const P = 6;
      const n = series.length;
      const x = (i) => (n === 1 ? W / 2 : P + (i * (W - P * 2)) / (n - 1));
      const y = (v) => H - P - ((Number(v) || 0) / peak) * (H - P * 2);
      const path = (getter) => series.map((d, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(getter(d)).toFixed(1)).join(' ');
      const inPath = path(inputOf);
      const area = inPath + ' L ' + x(n - 1).toFixed(1) + ' ' + (H - P) + ' L ' + x(0).toFixed(1) + ' ' + (H - P) + ' Z';
      box.innerHTML =
        '<svg class="admin__svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true" focusable="false">' +
          '<path class="admin__area" d="' + area + '"/>' +
          '<path class="admin__line" d="' + inPath + '" vector-effect="non-scaling-stroke"/>' +
          '<path class="admin__line admin__line--out" d="' + path((d) => Number(d.out) || 0) + '" vector-effect="non-scaling-stroke"/>' +
        '</svg>';
    }

    async function loadPlatform() {
      try {
        state.platform = await A.apiGet('/api/stats/platform?window=' + encodeURIComponent(state.win));
      } catch (err) {
        state.platform = null;
        const box = q('#admin-chart');
        if (box) box.innerHTML = '<p class="admin__chart-ph">' + U.esc(errText(err)) + '</p>';
        return;
      }
      renderPlatform();
    }

    /* ---------------- 邀请码 ---------------- */
    function inviteState(inv) {
      if (inv.usedBy) return { cls: 'badge--muted', label: '已使用' };
      if (inv.revoked) return { cls: 'badge--danger', label: '已撤销' };
      if (inv.expired) return { cls: 'badge--danger', label: '已过期' };
      return { cls: 'badge--accent', label: '可用' };
    }

    // 带参注册链接：/register?aff=<code> 会自动填入邀请码
    function inviteLink(code) {
      return window.location.origin + '/register?aff=' + encodeURIComponent(code);
    }

    function renderInvites() {
      const body = q('#admin-invites-body');
      if (!body) return;
      const pagerEl = q('#admin-invites-pager');
      if (!state.invites.length) {
        if (pagerEl) pagerEl.hidden = true;
        body.innerHTML = cell(5, '还没有邀请码。选好有效期，点「生成」即可。');
        return;
      }
      const size = U.clampPageSize(state.inviteSize);
      state.invitePage = U.clampPage(state.invitePage, state.invites.length, size);
      const start = (state.invitePage - 1) * size;
      body.innerHTML = state.invites.slice(start, start + size).map((inv) => {
        const st = inviteState(inv);
        return '<tr data-soft-id="' + U.esc(inv.code) + '">' +
          '<td data-label="邀请码"><span class="mono small break">' + U.esc(inv.code) + '</span>' +
            '<div class="tiny dim">' + U.esc(inv.createdBy || '—') + ' · ' + U.esc(U.fmt.dateTime(inv.createdAt)) + '</div></td>' +
          '<td data-label="来源" class="small dim">' + U.esc(inv.source === 'admin' ? '管理员' : '积分兑换') + '</td>' +
          '<td data-label="到期" class="small dim">' + U.esc(inv.expiresAt ? U.fmt.dateTime(inv.expiresAt) : '—') + '</td>' +
          '<td data-label="状态">' + '<span class="badge ' + st.cls + '" data-soft="state">' + U.esc(st.label) + '</span>' + '</td>' +
          '<td data-label="操作" class="actions">' +
            (inv.usedBy ? '' : '<button class="btn btn--sm btn--primary" type="button" data-invite-link="' + U.esc(inv.code) + '">复制链接</button>') +
            (inv.usedBy ? '' : '<button class="btn btn--sm btn--ghost" type="button" data-invite-copy="' + U.esc(inv.code) + '">复制码</button>') +
            '<button class="btn btn--sm btn--danger" type="button" data-invite-del="' + U.esc(inv.code) + '">删除</button>' +
          '</td></tr>';
      }).join('');
      if (!pagerEl) return;
      pagerEl.hidden = state.invites.length <= size;
      U.pager(pagerEl, {
        total: state.invites.length,
        page: state.invitePage,
        size: size,
        sizeKey: 'admin-invites',
        onPage: (p) => { state.invitePage = p; renderInvites(); },
        onSize: (s) => { state.inviteSize = s; state.invitePage = 1; renderInvites(); }
      });
    }

    async function loadInvites() {
      try {
        const data = await A.apiGet('/api/admin/invites');
        state.invites = (data && data.invites) || [];
      } catch (err) {
        state.invites = [];
        const body = q('#admin-invites-body');
        if (body) body.innerHTML = cell(5, errText(err), 'small danger');
        return;
      }
      renderInvites();
    }

    // 软刷新：邀请码表只改状态徽章；已使用状态会牵动操作列按钮，交给整页重建
    function softInvites() {
      const body = q('#admin-invites-body');
      if (!body) return false;
      const size = U.clampPageSize(state.inviteSize);
      state.invitePage = U.clampPage(state.invitePage, state.invites.length, size);
      const start = (state.invitePage - 1) * size;
      const pageItems = state.invites.slice(start, start + size);
      const rows = U.softRows(body, 'tr[data-soft-id]', pageItems, (inv) => inv.code);
      if (!rows) return false;
      for (let i = 0; i < rows.length; i += 1) {
        const inv = pageItems[i];
        const badge = rows[i].querySelector('[data-soft="state"]');
        if (!badge) return false;
        if (!!rows[i].querySelector('[data-invite-copy]') !== !inv.usedBy) return false;
        const st = inviteState(inv);
        badge.className = 'badge ' + st.cls;
        badge.textContent = st.label;
      }
      return true;
    }

    async function refreshInvitesSoft() {
      let data;
      try {
        data = await A.apiGet('/api/admin/invites');
      } catch (err) {
        return;
      }
      state.invites = (data && data.invites) || [];
      if (!softInvites()) renderInvites();
    }

    async function createInvite() {
      const btn = q('#admin-invite-create');
      const ttl = q('#admin-invite-ttl');
      if (!btn) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>';
      try {
        const inv = await A.apiPost('/api/admin/invites', { ttlHours: Number(ttl && ttl.value) || 72 });
        if (inv && inv.code) U.copy(inviteLink(inv.code), '邀请链接已复制');
        U.toast('邀请码已生成，链接已复制', false, 'ok');
        await loadInvites();
        loadStatus();
      } catch (err) {
        U.toast(errText(err), true);
      }
      btn.disabled = false;
      btn.textContent = '生成';
    }

    function deleteInvite(code) {
      confirmBox({
        title: '删除邀请码',
        text: '删除后这枚邀请码立即失效，已经用它注册的账号不受影响。',
        okText: '删除',
        onOk: () => {
          A.apiDelete('/api/admin/invites/' + encodeURIComponent(code)).then(() => {
            U.toast('邀请码已删除', false, 'ok');
            loadInvites();
            loadStatus();
          }).catch((err) => U.toast(errText(err), true));
        }
      });
    }

    /* ---------------- 兑换码 ---------------- */
    function codeExpired(row) {
      if (!row || !row.expiresAt) return false;
      const t = Date.parse(row.expiresAt);
      return isFinite(t) && t <= Date.now();
    }

    function codeExhausted(row) {
      const max = Number(row && row.maxUses) || 0;
      return max > 0 && (Number(row.uses) || 0) >= max;
    }

    function codeState(row) {
      if (row.revoked) return { cls: 'badge--danger', label: '已撤销' };
      if (codeExpired(row)) return { cls: 'badge--danger', label: '已过期' };
      if (codeExhausted(row)) return { cls: 'badge--muted', label: '已用完' };
      return { cls: 'badge--accent', label: '可用' };
    }

    function renderCodes() {
      const body = q('#admin-codes-body');
      if (!body) return;
      const list = state.codes || [];
      const usable = usableCodes(); // 一次扫描，两个计数节点复用
      const pagerEl = q('#admin-codes-pager');
      setText('admin-codes-sub', '共 ' + list.length + ' 个兑换码 · 可用 ' + usable + ' 个');
      setText('admin-count-codes', U.fmt.int(list.length));
      setText('admin-count-codes-foot', usable + ' 个可用');
      if (!list.length) {
        if (pagerEl) pagerEl.hidden = true;
        body.innerHTML = cell(6, '还没有兑换码。在上面填好面额和次数，就能生成第一个。');
        return;
      }
      const size = U.clampPageSize(state.codeSize);
      state.codePage = U.clampPage(state.codePage, list.length, size);
      const start = (state.codePage - 1) * size;
      body.innerHTML = list.slice(start, start + size).map((r) => {
        const st = codeState(r);
        const maxUses = Number(r.maxUses) || 0;
        const uses = U.fmt.int(Number(r.uses) || 0) + ' / ' + (maxUses > 0 ? U.fmt.int(maxUses) : '不限');
        return '<tr data-soft-id="' + U.esc(r.code) + '">' +
          '<td data-label="兑换码"><span class="mono small break">' + U.esc(r.code) + '</span>' +
            (r.note ? '<div class="tiny dim break">' + U.esc(r.note) + '</div>' : '') + '</td>' +
          '<td data-label="积分" class="nums">' + U.fmt.int(r.amount || 0) + '</td>' +
          '<td data-label="使用情况" class="nums" data-soft="uses">' + uses + '</td>' +
          '<td data-label="到期" class="small dim">' + U.esc(r.expiresAt ? U.fmt.dateTime(r.expiresAt) : '永不过期') + '</td>' +
          '<td data-label="状态"><span class="badge ' + st.cls + '" data-soft="state">' + U.esc(st.label) + '</span></td>' +
          '<td data-label="操作" class="actions">' +
            '<button class="btn btn--sm btn--ghost" type="button" data-code-copy="' + U.esc(r.code) + '">复制</button>' +
            (r.revoked ? '' : '<button class="btn btn--sm btn--danger" type="button" data-code-del="' + U.esc(r.code) + '">撤销</button>') +
          '</td></tr>';
      }).join('');
      if (!pagerEl) return;
      pagerEl.hidden = list.length <= size;
      U.pager(pagerEl, {
        total: list.length,
        page: state.codePage,
        size: size,
        sizeKey: 'admin-codes',
        onPage: (p) => { state.codePage = p; renderCodes(); },
        onSize: (s) => { state.codeSize = s; state.codePage = 1; renderCodes(); }
      });
    }

    async function loadCodes() {
      try {
        const data = await A.apiGet('/api/admin/redeem-codes');
        state.codes = (data && data.codes) || [];
      } catch (err) {
        state.codes = [];
        const body = q('#admin-codes-body');
        if (body) body.innerHTML = cell(6, errText(err), 'small danger');
        return;
      }
      renderCodes();
      // renderCodes 已自行更新兑换码计数节点，这里不再整块重跑 renderStatus
    }

    // 软刷新：兑换码表只改「使用情况」与状态徽章；撤销会牵动操作列按钮，交给整页重建
    function softCodes() {
      const body = q('#admin-codes-body');
      if (!body) return false;
      const list = state.codes || [];
      const size = U.clampPageSize(state.codeSize);
      state.codePage = U.clampPage(state.codePage, list.length, size);
      const start = (state.codePage - 1) * size;
      const pageItems = list.slice(start, start + size);
      const rows = U.softRows(body, 'tr[data-soft-id]', pageItems, (r) => r.code);
      if (!rows) return false;
      for (let i = 0; i < rows.length; i += 1) {
        const r = pageItems[i];
        const badge = rows[i].querySelector('[data-soft="state"]');
        if (!badge) return false;
        if (!!rows[i].querySelector('[data-code-del]') === !!r.revoked) return false;
        const maxUses = Number(r.maxUses) || 0;
        const uses = U.fmt.int(Number(r.uses) || 0) + ' / ' + (maxUses > 0 ? U.fmt.int(maxUses) : '不限');
        if (!U.softText(rows[i], 'uses', uses)) return false;
        const st = codeState(r);
        badge.className = 'badge ' + st.cls;
        badge.textContent = st.label;
      }
      const usable = usableCodes();
      setText('admin-codes-sub', '共 ' + list.length + ' 个兑换码 · 可用 ' + usable + ' 个');
      setText('admin-count-codes', U.fmt.int(list.length));
      setText('admin-count-codes-foot', usable + ' 个可用');
      return true;
    }

    async function refreshCodesSoft() {
      let data;
      try {
        data = await A.apiGet('/api/admin/redeem-codes');
      } catch (err) {
        return;
      }
      state.codes = (data && data.codes) || [];
      if (!softCodes()) renderCodes();
    }

    function showCodeResult(created) {
      if (!created || !created.code) return;
      const wrap = q('#admin-code-result');
      if (!wrap) return;
      wrap.hidden = false;
      q('#admin-code-out').value = created.code;
      const parts = ['面额 ' + U.fmt.int(created.amount) + ' 积分'];
      const maxUses = Number(created.maxUses) || 0;
      parts.push(maxUses > 0 ? '可使用 ' + U.fmt.int(maxUses) + ' 次' : '不限使用次数');
      parts.push(created.expiresAt ? '有效期至 ' + U.fmt.dateTime(created.expiresAt) : '永不过期');
      if (created.note) parts.push('备注：' + created.note);
      setText('admin-code-meta', parts.join(' · '));
    }

    function submitCode(ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      const amountEl = q('#admin-code-amount');
      const usesEl = q('#admin-code-uses');
      const ttlEl = q('#admin-code-ttl');
      const noteEl = q('#admin-code-note');
      const btn = q('#admin-code-submit');

      const amount = Math.floor(Number(amountEl.value));
      if (!isFinite(amount) || amount < 1 || amount > MAX_SAFE) {
        U.toast('请填写大于 0 的积分数量', true);
        amountEl.focus();
        return;
      }
      const usesRaw = usesEl.value === '' ? 1 : Math.floor(Number(usesEl.value));
      if (!isFinite(usesRaw) || usesRaw < 0 || usesRaw > MAX_SAFE) {
        U.toast('可使用次数请填写 0 或正整数', true);
        usesEl.focus();
        return;
      }
      const ttlHours = Math.max(0, Math.floor(Number(ttlEl.value) || 0));
      const note = String(noteEl.value || '').trim().slice(0, 60);
      const payload = { amount: amount, maxUses: usesRaw, ttlHours: ttlHours };
      if (note) payload.note = note;

      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>生成中';
      A.apiPost('/api/admin/redeem-codes', payload).then((created) => {
        U.toast('兑换码已生成', false, 'ok');
        if (created && created.code) U.copy(created.code, '兑换码已复制');
        showCodeResult(created);
        amountEl.value = '';
        usesEl.value = '1';
        noteEl.value = '';
        loadCodes();
        loadStatus();
      }).catch((err) => {
        U.toast(errText(err), true);
      }).then(() => {
        btn.disabled = false;
        btn.textContent = '生成兑换码';
      });
    }

    function revokeCode(code) {
      confirmBox({
        title: '撤销兑换码',
        text: '撤销后普通用户将无法再兑换这枚码，已兑换的积分不受影响。',
        okText: '撤销',
        onOk: () => {
          A.apiDelete('/api/admin/redeem-codes/' + encodeURIComponent(code)).then(() => {
            U.toast('兑换码已撤销', false, 'ok');
            loadCodes();
          }).catch((err) => U.toast(errText(err), true));
        }
      });
    }

    /* ---------------- 发信（SMTP） ---------------- */
    function renderMail() {
      const m = state.mail || {};
      const badge = q('#admin-mail-badge');
      if (badge) {
        const ready = Boolean(m.ready);
        badge.className = 'badge ' + (ready ? 'badge--accent' : m.enabled ? 'badge--danger' : 'badge--muted');
        badge.textContent = ready ? '已启用' : m.enabled ? '配置不完整' : '未启用';
      }
      const setVal = (id, value) => {
        const node = q('#' + id);
        if (node && document.activeElement !== node) node.value = value === undefined || value === null ? '' : String(value);
      };
      setVal('admin-mail-host', m.host || '');
      setVal('admin-mail-port', m.port || '');
      setVal('admin-mail-user', m.user || '');
      setVal('admin-mail-from', m.from || '');
      setVal('admin-mail-fromname', m.fromName || '');
      setVal('admin-mail-timeout', Math.round((m.timeoutMs || 15000) / 1000));
      const secure = q('#admin-mail-secure');
      if (secure && m.secure) secure.value = m.secure;
      const enabled = q('#admin-mail-enabled');
      if (enabled) enabled.checked = m.enabled === true;
      const passEl = q('#admin-mail-pass');
      if (passEl) passEl.value = '';
      const passHint = q('#admin-mail-pass-hint');
      if (passHint) {
        passHint.textContent = m.hasPassword ? '已保存口令；留空表示不修改。' : '尚未保存口令；服务器需要认证时必须填写。';
      }

      const kv = q('#admin-mail-kv');
      if (kv) {
        kv.innerHTML = [
          ['状态', m.ready ? '可用' : m.enabled ? '已开启但缺少服务器或发件人' : '未启用'],
          ['连接', m.host ? m.host + ':' + m.port + '（' + (m.secure || 'starttls') + '）' : '未配置'],
          ['认证', m.user ? m.user : '不认证'],
          ['发件人', m.from ? (m.fromName ? m.fromName + ' <' + m.from + '>' : m.from) : '未配置'],
          ['最近修改', m.updatedAt ? U.fmt.dateTime(m.updatedAt) : '—']
        ].map((r) => '<div><dt>' + U.esc(r[0]) + '</dt><dd>' + U.esc(r[1]) + '</dd></div>').join('');
      }
    }

    async function loadMail() {
      if (!isRoot) {
        renderMailDenied();
        return;
      }
      try {
        const data = await A.apiGet('/api/admin/mail');
        state.mail = (data && data.mail) || null;
      } catch (err) {
        state.mail = null;
        const msg = q('#admin-mail-msg');
        if (msg) { msg.className = 'msg is-error'; msg.textContent = errText(err); }
        return;
      }
      renderMail();
    }

    // 非首位管理员：只展示说明，表单整体禁用（接口在服务端也会回 403）
    function renderMailDenied() {
      const badge = q('#admin-mail-badge');
      if (badge) {
        badge.className = 'badge badge--muted';
        badge.textContent = '仅首位管理员';
      }
      const deny = q('#admin-mail-deny');
      if (deny) deny.hidden = false;
      const form = q('#admin-mail-form');
      if (form) {
        Array.prototype.forEach.call(form.querySelectorAll('input, select, button'), (node) => {
          node.disabled = true;
        });
      }
      const kv = q('#admin-mail-kv');
      if (kv) {
        kv.innerHTML = '<div><dt>权限</dt><dd>发信配置只允许首位管理员修改</dd></div>';
      }
      const note = q('#admin-mail-note');
      if (note) note.textContent = '发信配置决定整站的注册与找回密码通道，因此只对首位管理员开放。';
    }

    function readMailForm() {
      const val = (id) => {
        const node = q('#' + id);
        return node ? String(node.value === undefined || node.value === null ? '' : node.value).trim() : '';
      };
      const enabled = q('#admin-mail-enabled');
      const timeoutSec = Number(val('admin-mail-timeout'));
      const payload = {
        enabled: Boolean(enabled && enabled.checked),
        host: val('admin-mail-host'),
        port: val('admin-mail-port') === '' ? null : Number(val('admin-mail-port')),
        secure: val('admin-mail-secure') || 'starttls',
        user: val('admin-mail-user'),
        from: val('admin-mail-from'),
        fromName: val('admin-mail-fromname'),
        timeoutMs: Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.round(timeoutSec * 1000) : 15000
      };
      const pass = String((q('#admin-mail-pass') || {}).value || '');
      if (pass !== '') payload.password = pass;
      return payload;
    }

    function submitMail(ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      const btn = q('#admin-mail-save');
      const msg = q('#admin-mail-msg');
      if (!btn || !msg) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>保存中';
      msg.className = 'msg';
      msg.textContent = '';
      A.apiPut('/api/admin/mail', readMailForm()).then((data) => {
        state.mail = (data && data.mail) || null;
        renderMail();
        U.toast(state.mail && state.mail.ready ? '发信配置已保存并启用' : '发信配置已保存', false, 'ok');
        msg.className = 'msg is-ok';
        msg.textContent = state.mail && state.mail.ready
          ? '已保存。建议点「发送测试邮件」确认链路通畅。'
          : '已保存，但还缺服务器或发件人，暂时不能发信。';
      }).catch((err) => {
        msg.className = 'msg is-error';
        msg.textContent = errText(err);
      }).then(() => {
        btn.disabled = false;
        btn.textContent = '保存配置';
      });
    }

    function testMail() {
      const btn = q('#admin-mail-test');
      const msg = q('#admin-mail-msg');
      const toEl = q('#admin-mail-test-to');
      const to = toEl ? String(toEl.value || '').trim() : '';
      if (!to) {
        if (msg) { msg.className = 'msg is-error'; msg.textContent = '请先填写测试收件人'; }
        if (toEl) toEl.focus();
        return;
      }
      if (!btn) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>发送中';
      if (msg) { msg.className = 'msg'; msg.textContent = '正在连接 SMTP 服务器…'; }
      A.apiPost('/api/admin/mail/test', { to: to }).then(() => {
        if (msg) { msg.className = 'msg is-ok'; msg.textContent = '测试邮件已交给 SMTP 服务器（请检查收件箱与垃圾箱）。'; }
        U.toast('测试邮件已发送', false, 'ok');
      }).catch((err) => {
        if (msg) { msg.className = 'msg is-error'; msg.textContent = errText(err); }
      }).then(() => {
        btn.disabled = false;
        btn.textContent = '发送测试邮件';
      });
    }

    /* ---------------- 维护 ---------------- */
    const TASK_LABEL = {
      fast: '自动周期（1 分钟）',
      medium: '自动周期（10 分钟）',
      slow: '自动周期（6 小时）',
      'manual:all': '手动：全部清理',
      'manual:flush': '手动：落盘',
      'manual:cleanup-expired': '手动：清理过期 Key',
      'manual:cleanup-users': '手动：清理不活跃账号',
      'manual:prune-tokens': '手动：清理过期令牌',
      'manual:prune-invites': '手动：清理邀请码',
      'manual:prune-redeem-codes': '手动：清理兑换码',
      'manual:prune-email-codes': '手动：清理验证码',
      'manual:prune-public-keys': '手动：清理公开目录'
    };

    function renderMaintenance(s) {
      const m = (s && s.maintenance) || {};
      const last = m.lastRun || {};
      const stamps = [last.fast, last.medium, last.slow].filter((v) => Number.isFinite(v) && v > 0);
      const latest = stamps.length ? Math.max.apply(null, stamps) : 0;
      const task = m.lastTask || null;
      const taskText = task
        ? (TASK_LABEL[task.task] || task.task) + (task.at ? '（' + U.fmt.ago(task.at) + '）' : '')
        : '还没有运行过';
      const kv = q('#admin-maint-kv');
      if (kv) {
        kv.innerHTML = [
          ['自动清理', m.running ? '运行中' : '未启动'],
          ['最近一次周期', latest ? U.fmt.dateTime(latest) : '还没有运行过'],
          ['上次任务', taskText],
          ['上次结果', resultText(m.lastResult)]
        ].map((r) => '<div><dt>' + U.esc(r[0]) + '</dt><dd>' + U.esc(r[1]) + '</dd></div>').join('');
      }
      setText('admin-maint-last', '上次运行：' + (latest ? U.fmt.ago(latest) : '—'));
    }

    // 把 lastResult 的计数翻成一句人话；全 0 就是「没有需要清理的数据」
    function resultText(r) {
      const x = r || {};
      const parts = [];
      if (x.cleanupExpired) parts.push('过期 Key ' + U.fmt.int(x.cleanupExpired));
      if (x.inactiveUsers) parts.push('不活跃账号 ' + U.fmt.int(x.inactiveUsers));
      if (x.prunedTokens) parts.push('过期令牌 ' + U.fmt.int(x.prunedTokens));
      if (x.prunedInvites) parts.push('邀请码 ' + U.fmt.int(x.prunedInvites));
      if (x.prunedRedeemCodes) parts.push('兑换码 ' + U.fmt.int(x.prunedRedeemCodes));
      if (x.prunedEmailCodes) parts.push('验证码 ' + U.fmt.int(x.prunedEmailCodes));
      if (x.prunedPublicKeys) parts.push('公开目录 ' + U.fmt.int(x.prunedPublicKeys));
      if (x.quotaResets) parts.push('额度重置 ' + U.fmt.int(x.quotaResets));
      return parts.length ? '清理 ' + parts.join(' / ') : '没有需要清理的数据';
    }

    function runTask(task, btn) {
      if (task === 'cleanup-users') {
        confirmBox({
          title: '清理不活跃账号',
          text: '这会删除「注册满 365 天、且最近 365 天没登录、没调用中转、没签到」的普通账号，无法恢复。继续？',
          okText: '继续清理',
          onOk: () => doRunTask(task, btn)
        });
        return;
      }
      doRunTask(task, btn);
    }

    function doRunTask(task, btn) {
      if (!btn) return;
      const original = btn.textContent;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>';
      A.apiPost('/api/admin/maintenance', { task: task }).then((r) => {
        const parts = [];
        if (r.expiredKeysRemoved) parts.push('清理 ' + r.expiredKeysRemoved + ' 个过期 Key');
        if (r.inactiveUsersRemoved) parts.push('清理 ' + r.inactiveUsersRemoved + ' 个不活跃账号');
        if (r.prunedTokens) parts.push('清理 ' + r.prunedTokens + ' 个过期令牌');
        if (r.prunedInvites) parts.push('清理 ' + r.prunedInvites + ' 枚已用或过期邀请码');
        if (r.prunedRedeemCodes) parts.push('清理 ' + r.prunedRedeemCodes + ' 个失效兑换码');
        if (r.prunedEmailCodes) parts.push('清理 ' + r.prunedEmailCodes + ' 条失效验证码');
        if (r.flushed) parts.push('已保存');
        U.toast(parts.length ? parts.join('，') : '执行完成，没有需要处理的数据', false, 'ok');
        loadStatus();
        loadInvites();
        loadCodes();
      }).catch((err) => {
        U.toast(errText(err), true);
      }).then(() => {
        btn.disabled = false;
        btn.textContent = original;
      });
    }

    /* ---------------- 事件 ---------------- */
    const segItems = Array.prototype.slice.call(root.querySelectorAll('#admin-window .seg__item'));
    segItems.forEach((btn) => {
      btn.addEventListener('click', () => {
        const value = btn.getAttribute('data-value');
        if (!WIN_LABEL[value] || value === state.win) return;
        state.win = value;
        segItems.forEach((b) => b.setAttribute('aria-selected', 'false'));
        btn.setAttribute('aria-selected', 'true');
        loadPlatform();
      });
    });

    const invitesBody = q('#admin-invites-body');
    if (invitesBody) {
      invitesBody.addEventListener('click', (ev) => {
        const link = ev.target.closest('[data-invite-link]');
        if (link) { U.copy(inviteLink(link.getAttribute('data-invite-link')), '邀请链接已复制'); return; }
        const cp = ev.target.closest('[data-invite-copy]');
        if (cp) { U.copy(cp.getAttribute('data-invite-copy'), '邀请码已复制'); return; }
        const del = ev.target.closest('[data-invite-del]');
        if (del) deleteInvite(del.getAttribute('data-invite-del'));
      });
    }

    const codesBody = q('#admin-codes-body');
    if (codesBody) {
      codesBody.addEventListener('click', (ev) => {
        const cp = ev.target.closest('[data-code-copy]');
        if (cp) { U.copy(cp.getAttribute('data-code-copy'), '兑换码已复制'); return; }
        const del = ev.target.closest('[data-code-del]');
        if (del) revokeCode(del.getAttribute('data-code-del'));
      });
    }

    /* ---------------- 红包空闲回收（站内设置，保存即生效） ---------------- */
    function paintIdle(setting) {
      const input = q('#admin-rp-idle');
      const badge = q('#admin-rp-idle-badge');
      // 用户正在输入时不要覆盖他的值
      if (input && document.activeElement !== input) {
        input.value = setting && setting.stored !== null && setting.stored !== undefined
          ? String(setting.stored)
          : '';
      }
      if (badge) {
        const cur = setting && typeof setting.idleHours === 'number' ? setting.idleHours : 0;
        badge.textContent = cur === 0 ? '已关闭' : '当前 ' + cur + ' 小时';
        badge.className = 'badge badge--' + (cur === 0 ? 'muted' : 'ok');
      }
    }

    async function loadSettings() {
      try {
        const data = await A.apiGet('/api/admin/settings');
        paintIdle(data && data.redPacket);
      } catch (err) {
        U.toast('设置读取失败：' + ((err && err.message) || '未知错误'), true);
      }
    }

    async function saveIdle(value, btn) {
      if (btn) btn.disabled = true;
      try {
        const data = await A.apiPut('/api/admin/settings', { redPacketIdleHours: value });
        paintIdle(data && data.redPacket);
        U.toast('已保存，立即生效', false, 'ok');
      } catch (err) {
        U.toast((err && err.message) || '保存失败', true);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    const inviteBtn = q('#admin-invite-create');
    if (inviteBtn) inviteBtn.addEventListener('click', createInvite);

    const codeForm = q('#admin-code-form');
    if (codeForm) codeForm.addEventListener('submit', submitCode);

    const codeReload = q('#admin-codes-reload');
    if (codeReload) codeReload.addEventListener('click', loadCodes);

    const codeCopy = q('#admin-code-copy');
    if (codeCopy) {
      codeCopy.addEventListener('click', () => {
        const out = q('#admin-code-out');
        if (out && out.value) U.copy(out.value, '兑换码已复制');
      });
    }

    const mailForm = q('#admin-mail-form');
    if (mailForm) mailForm.addEventListener('submit', submitMail);
    const mailTest = q('#admin-mail-test');
    if (mailTest) mailTest.addEventListener('click', testMail);

    root.querySelectorAll('[data-act="maint"]').forEach((btn) => {
      btn.addEventListener('click', () => runTask(btn.getAttribute('data-task'), btn));
    });

    const idleSave = q('#admin-rp-idle-save');
    if (idleSave) {
      idleSave.addEventListener('click', () => {
        const input = q('#admin-rp-idle');
        const raw = input ? String(input.value || '').trim() : '';
        if (raw === '') {
          saveIdle(null, idleSave);
          return;
        }
        const n = Math.floor(Number(raw));
        if (!isFinite(n) || n < 0 || n > 24) {
          U.toast('小时数需为 0–24 的整数', true);
          if (input) input.focus();
          return;
        }
        saveIdle(n, idleSave);
      });
    }
    const idleReset = q('#admin-rp-idle-reset');
    if (idleReset) idleReset.addEventListener('click', () => saveIdle(null, idleReset));

    const reload = q('#admin-reload');
    if (reload) {
      reload.addEventListener('click', () => {
        loadStatus();
        loadPlatform();
        loadInvites();
        loadCodes();
        loadMail();
        loadSettings();
      });
    }

    /* ---------------- 实时事件（SSE）：平台数据变化时被动刷新 ---------------- */
    let liveTimer = 0;
    const offLive = (window.VeilEvents
      ? window.VeilEvents.on('admin', (data) => {
        const act = (data && data.action) || 'changed';
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          loadStatus();
          loadPlatform();
          // 发码/删码/用户变化只就地更新对应那张表的状态格；结构真变了才整表重建
          if (act === 'invites') refreshInvitesSoft();
          else if (act === 'codes') refreshCodesSoft();
          else if (act === 'users') refreshInvitesSoft();
        }, 1500);
      })
      : () => {});

    /* ---------------- 启动 ---------------- */
    icons(root);
    setText('admin-status-sub', '正在读取站点状态…');
    loadStatus();
    loadPlatform();
    loadInvites();
    loadCodes();
    loadMail();
    loadSettings();

    return function cleanup() {
      window.clearTimeout(liveTimer);
      offLive();
    };
  }
};