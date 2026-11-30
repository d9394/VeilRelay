/* 用户列表（SPA 视图，管理区子页）—— 查询 / 分页 / 调身份 / 删账号
   从 /admin 里拆出来：管理员用户多的时候，单独一页 + 关键词查询 + 分页更好用。
   数据仍走 /api/admin/users（一次拿全量，前端过滤；站点这个量级没必要做服务端搜索）。 */
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

const ROLE_LABEL = { root: '首位管理员', admin: '管理员', user: '普通用户' };

function errText(err) {
  if (!err) return '操作失败';
  if (err.status === 429) return '操作太频繁了，稍后再试';
  return err.message || '操作失败';
}

export default {
  title: '用户列表',
  css: 'admin-users',

  mount(root, ctx) {
    const q = (s) => root.querySelector(s);
    const me = ctx.me || {};
    const isRoot = me.role === 'root';

    const bodyEl = q('#au-body');
    const searchEl = q('#au-search');
    const pagerEls = [q('#au-pager'), q('#au-pager-foot')].filter(Boolean);

    const state = {
      users: [],
      q: '',
      role: '',
      page: 1,
      size: U.pageSize('admin-users', 20),
      loading: true
    };

    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = IC.get(n.getAttribute('data-icon'), 16);
    });

    function setSub(text) {
      const n = q('#au-sub');
      if (n) n.textContent = text;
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

    /* ---------------- 查询 ---------------- */
    // 匹配用户名、邮箱、ID、身份名（「管理员」也能搜到），忽略大小写
    function matched() {
      const kw = state.q.trim().toLowerCase();
      const role = state.role;
      return state.users.filter((u) => {
        if (role && u.role !== role) return false;
        if (!kw) return true;
        const hay = [
          u.username,
          u.email,
          u.id,
          ROLE_LABEL[u.role] || u.role
        ].join(' ').toLowerCase();
        return hay.indexOf(kw) !== -1;
      });
    }

    function roleBadge(role) {
      const cls = role === 'root' ? 'badge--root' : role === 'admin' ? 'badge--admin' : 'badge--user';
      return '<span class="badge ' + cls + '">' + U.esc(ROLE_LABEL[role] || role) + '</span>';
    }

    function rowHTML(u) {
      const actions = [];
      if (isRoot && u.role === 'user') {
        actions.push('<button class="btn btn--sm btn--ghost" type="button" data-user-act="promote" data-uid="' + U.esc(u.id) + '" data-name="' + U.esc(u.username) + '">设为管理员</button>');
      }
      if (isRoot && u.role === 'admin') {
        actions.push('<button class="btn btn--sm btn--ghost" type="button" data-user-act="demote" data-uid="' + U.esc(u.id) + '" data-name="' + U.esc(u.username) + '">取消管理员</button>');
      }
      if (isRoot && u.role !== 'root') {
        actions.push('<button class="btn btn--sm btn--danger" type="button" data-user-act="delete" data-uid="' + U.esc(u.id) + '" data-name="' + U.esc(u.username) + '">删除</button>');
      }
      const usage = u.usage24h || {};
      const tokens = (Number(usage.in) || 0) + (Number(usage.out) || 0) + (Number(usage.cache) || 0);
      return '<tr data-soft-id="' + U.esc(u.id) + '">' +
        '<td data-label="用户"><span class="strong">' + U.esc(u.username) + '</span>' +
          (u.email ? '<div class="tiny dim break">' + U.esc(u.email) + '</div>' : '<div class="tiny dim">未绑定邮箱</div>') +
          '<div class="tiny dim mono">' + U.esc(u.id) + '</div></td>' +
        '<td data-label="身份" data-soft="role">' + roleBadge(u.role) + '</td>' +
        '<td data-label="积分" class="nums" data-soft="points">' + U.fmt.int(u.points || 0) + '</td>' +
        '<td data-label="Key" class="nums" data-soft="keys">' + U.fmt.int(u.keyCount || 0) +
          '<div class="tiny dim">24h ' + U.fmt.compact(tokens) + '</div></td>' +
        '<td data-label="注册时间" class="small dim">' + U.esc(U.fmt.date(u.createdAt)) + '</td>' +
        '<td data-label="最后活动" class="small dim" data-soft="active">' + U.esc(u.lastActiveAt ? U.fmt.ago(u.lastActiveAt) : '从未') + '</td>' +
        '<td data-label="操作" class="actions">' + (actions.join('') || '<span class="tiny dim">—</span>') + '</td>' +
      '</tr>';
    }

    function render() {
      if (state.loading) {
        pagerEls.forEach((el) => { el.hidden = true; });
        bodyEl.innerHTML = cell(7, '读取中…');
        return;
      }

      const rows = matched();
      const size = U.clampPageSize(state.size);
      state.page = U.clampPage(state.page, rows.length, size);
      const start = (state.page - 1) * size;
      const pageRows = rows.slice(start, start + size);

      const kw = state.q.trim();
      setSub(state.users.length + ' 个账号' +
        (kw || state.role ? ' · 匹配 ' + rows.length + ' 个' : '') +
        (state.role ? ' · 只看' + (ROLE_LABEL[state.role] || state.role) : ''));

      if (!rows.length) {
        pagerEls.forEach((el) => { el.hidden = true; });
        bodyEl.innerHTML = cell(7, state.users.length ? '没有匹配的账号' : '还没有账号');
        return;
      }

      bodyEl.innerHTML = pageRows.map(rowHTML).join('');
      pagerEls.forEach((el) => {
        el.hidden = rows.length <= size;
        U.pager(el, {
          total: rows.length,
          page: state.page,
          size: size,
          sizeKey: 'admin-users',
          onPage: (p) => { state.page = p; render(); },
          onSize: (s) => { state.size = s; state.page = 1; render(); }
        });
      });
    }

    async function load(opts) {
      const manual = !!(opts && opts.manual);
      state.loading = true;
      render();
      try {
        const data = await A.apiGet('/api/admin/users');
        state.users = (data && data.users) || [];
      } catch (err) {
        state.users = [];
        state.loading = false;
        render();
        U.toast('用户列表读取失败：' + errText(err), true);
        return;
      }
      state.loading = false;
      render();
      if (manual) U.toast('用户列表已刷新', false, 'ok');
    }

    /* 软刷新：按 id 对齐后就地改「身份 / 积分 / Key 数 / 最后活动」，行节点与分页都不重建。
       条数、顺序或身份按钮集合变了（搜索、翻页、增删账号、改身份）才退回 render()。 */
    function softRefresh() {
      if (state.loading) return false;
      const rows = matched();
      const size = U.clampPageSize(state.size);
      state.page = U.clampPage(state.page, rows.length, size);
      const start = (state.page - 1) * size;
      const pageRows = rows.slice(start, start + size);
      const nodes = U.softRows(bodyEl, 'tr[data-soft-id]', pageRows, (u) => u.id);
      if (!nodes) return false;
      for (let i = 0; i < nodes.length; i += 1) {
        const u = pageRows[i];
        // 身份变化会牵动操作列按钮（设为管理员 / 取消 / 删除）——逐个比对动作名，
        // 名字集合不一致就整表重建（只比数量会漏掉 promote↔demote 这种同数不同类）
        const expect = [];
        if (isRoot && u.role === 'user') expect.push('promote');
        if (isRoot && u.role === 'admin') expect.push('demote');
        if (isRoot && u.role !== 'root') expect.push('delete');
        const actual = Array.prototype.map.call(
          nodes[i].querySelectorAll('[data-user-act]'),
          (b) => b.getAttribute('data-user-act')
        );
        if (actual.join(',') !== expect.join(',')) return false;
        if (!U.softHTML(nodes[i], 'role', roleBadge(u.role))) return false;
        if (!U.softText(nodes[i], 'points', U.fmt.int(u.points || 0))) return false;
        const usage = u.usage24h || {};
        const tokens = (Number(usage.in) || 0) + (Number(usage.out) || 0) + (Number(usage.cache) || 0);
        if (!U.softHTML(nodes[i], 'keys', U.fmt.int(u.keyCount || 0) +
          '<div class="tiny dim">24h ' + U.fmt.compact(tokens) + '</div>')) return false;
        if (!U.softText(nodes[i], 'active', u.lastActiveAt ? U.fmt.ago(u.lastActiveAt) : '从未')) return false;
      }
      const kw = state.q.trim();
      setSub(state.users.length + ' 个账号' +
        (kw || state.role ? ' · 匹配 ' + rows.length + ' 个' : '') +
        (state.role ? ' · 只看' + (ROLE_LABEL[state.role] || state.role) : ''));
      return true;
    }

    async function refreshSoft() {
      let data;
      try {
        data = await A.apiGet('/api/admin/users');
      } catch (err) {
        return;
      }
      state.users = (data && data.users) || [];
      if (softRefresh()) return;
      state.loading = false;
      render();
    }

    /* ---------------- 操作 ---------------- */
    function userAction(act, uid, name) {
      if (act === 'delete') {
        confirmBox({
          title: '删除账号',
          text: '删除「' + name + '」？其 Key、令牌与用量记录会一并清理，且不可恢复。',
          okText: '删除',
          onOk: () => {
            A.apiDelete('/api/admin/users/' + encodeURIComponent(uid)).then((r) => {
              U.toast('已删除 ' + name + (r && r.keysRemoved ? '，清理 ' + r.keysRemoved + ' 个 Key' : ''), false, 'ok');
              load();
            }).catch((err) => U.toast(errText(err), true));
          }
        });
        return;
      }

      const promote = act === 'promote';
      const run = () => {
        A.apiPost('/api/admin/users/' + encodeURIComponent(uid) + '/' + (promote ? 'promote' : 'demote'), {}).then((r) => {
          const extra = r && r.downgradedKeys ? '，' + r.downgradedKeys + ' 个永久 Key 已改为限时' : '';
          U.toast((promote ? '已设为管理员：' : '已取消管理员：') + name + extra, false, 'ok');
          load();
        }).catch((err) => U.toast(errText(err), true));
      };

      if (!promote) {
        confirmBox({
          title: '取消管理员',
          text: '取消「' + name + '」的管理员身份？其永久 Key 会变回最长 7 天。',
          okText: '取消管理员',
          onOk: run
        });
        return;
      }
      run();
    }

    /* ---------------- 事件 ---------------- */
    function onBodyClick(ev) {
      const btn = ev.target.closest('[data-user-act]');
      if (!btn) return;
      userAction(btn.getAttribute('data-user-act'), btn.getAttribute('data-uid'), btn.getAttribute('data-name'));
    }

    function onSearch() {
      state.q = String(searchEl.value || '');
      state.page = 1; // 换关键词回到第一页
      render();
    }

    function onRoleClick(ev) {
      const btn = ev.target.closest('.seg__item');
      if (!btn) return;
      const value = btn.getAttribute('data-value') || '';
      if (value === state.role) return;
      state.role = value;
      root.querySelectorAll('#au-role .seg__item').forEach((b) => {
        b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
      });
      state.page = 1;
      render();
    }

    function onReload() { load({ manual: true }); }

    const onSearchDebounced = U.debounce(onSearch, 150);
    bodyEl.addEventListener('click', onBodyClick);
    searchEl.addEventListener('input', onSearchDebounced);
    const roleSeg = q('#au-role');
    if (roleSeg) roleSeg.addEventListener('click', onRoleClick);
    const reloadBtn = q('#au-reload');
    if (reloadBtn) reloadBtn.addEventListener('click', onReload);

    load();

    // 实时刷新：账号、身份、Key 数量变化时软更新表格里的几格；纯用量事件按 10s 节流，
    // 避免有流量时每个事件都拉一次全表。
    let liveTimer = 0;
    let lastSoftAt = 0;
    const offLive = (window.VeilEvents
      ? window.VeilEvents.on('admin', (data) => {
        const act = (data && data.action) || 'changed';
        const now = Date.now();
        if (act === 'stats' && now - lastSoftAt < 10000) return;
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          if (document.querySelector('.modal')) return;
          lastSoftAt = Date.now();
          refreshSoft();
        }, 1200);
      })
      : () => {});

    return () => {
      window.clearTimeout(liveTimer);
      offLive();
      bodyEl.removeEventListener('click', onBodyClick);
      searchEl.removeEventListener('input', onSearchDebounced);
      if (roleSeg) roleSeg.removeEventListener('click', onRoleClick);
      if (reloadBtn) reloadBtn.removeEventListener('click', onReload);
    };
  }
};