/* 红包（SPA 视图）
   能力：凭自己 Key 的 slug 发红包（拼手气 / 普通，额度单位 token 或金额）、
         查看自己发出的红包与领取明细、复制领取链接、撤销还没被领走的部分。
   位置：与密钥页分开，不进主导航，入口在密钥页（/keys → 红包）。
   安全：页面只拿得到站内路径，完整链接用当前 origin 现拼；领取明细只有短摘要，
         既看不到明文 IP 也看不到指纹原文。 */
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

const SLUG_RE = /^[A-Za-z0-9_-]{4,60}$/;
const TYPE_LABEL = { lucky: '拼手气', normal: '普通' };

function errText(err) {
  const code = err && err.code;
  const map = {
    invalid_slug: 'slug 需为 4–60 位字母、数字、- 或 _',
    key_not_found: '未找到该 slug 对应的 Key（区分大小写，且须为本人所有）',
    key_expired: '该 Key 已过期，请先在密钥页续期',
    key_record_corrupted: '该 Key 记录已损坏，请删除后重建',
    invalid_red_packet_type: '红包类型不合法',
    invalid_red_packet_unit: '额度单位不合法',
    invalid_red_packet_count: '份数需为 1–100 的整数',
    invalid_red_packet_amount: '额度需大于 0',
    invalid_hours: '时限需为 1–24 小时',
    amount_too_small_for_count: '总额过小，无法为每份分配最小额度',
    red_packet_too_large: '额度超出上限（token 1 亿、调用次数 10 万、金额 1000 美元）',
    too_many_red_packets: '进行中的红包数量已达上限，请等待结束或撤销',
    insufficient_points: '积分不足 20，请先在控制台签到',
    invalid_red_packet_id: '红包编号不合法',
    red_packet_not_found: '红包不存在',
    red_packet_cancelled: '红包已撤销',
    red_packet_expired: '红包已超过领取时限',
    red_packet_empty: '红包已领完',
    already_claimed: '该红包已领取',
    forbidden: '仅可操作本人发出的红包',
    unauthorized: '请先登录',
    no_keys_store: '密钥库不可用'
  };
  if (code && map[code]) return map[code];
  if (err && err.status === 429) {
    const wait = (err.data && err.data.retryAfter) || 60;
    return '操作过于频繁，请 ' + wait + ' 秒后重试';
  }
  return (err && err.message) || '操作失败';
}

function amountText(unit, value) {
  if (unit === 'cost') return '$' + Number(value || 0).toFixed(2);
  if (unit === 'requests') return U.fmt.int(Number(value || 0)) + ' 次';
  return U.fmt.int(Number(value || 0)) + ' tokens';
}

function unitShort(unit) {
  if (unit === 'cost') return '美元';
  return unit === 'requests' ? '次' : 'token';
}

function statusBadge(packet) {
  if (packet.status === 'cancelled') return { text: '已撤销', tone: 'muted' };
  if (packet.status === 'expired') return { text: '已过期', tone: 'danger' };
  if (packet.status === 'done') return { text: '已领完', tone: 'ok' };
  return { text: '进行中', tone: 'accent' };
}

function claimLink(id) {
  return window.location.origin + '/red/' + id;
}

function statHTML(k, v) {
  return '<div class="rp-stat"><span class="rp-stat__k">' + U.esc(k) + '</span>' +
    '<span class="rp-stat__v">' + U.esc(v) + '</span></div>';
}

// 未使用回收窗口：这个红包自己的设置优先，没设过就是跟站点
function idleText(packet) {
  const own = packet.idleHoursOwn;
  const eff = Number(packet.idleHours) || 0;
  const effText = eff === 0 ? '关闭' : eff + ' 小时';
  if (own === null || own === undefined) return '跟站点（' + effText + '）';
  return own === 0 ? '不回收' : own + ' 小时';
}

// 已回收（领取后一直未使用、超过窗口被系统删除）的份数：只有确实发生过回收才占一格，
// 否则每张卡都挂一个「已回收 0 份」只是噪音。
function revokedCount(packet) {
  const claims = Array.isArray(packet.claims) ? packet.claims : [];
  return claims.filter((c) => Number(c.revokedAt) > 0).length;
}

function claimsHTML(packet) {
  const claims = Array.isArray(packet.claims) ? packet.claims : [];
  if (!claims.length) {
    return '<details class="rp-card__claims"><summary>领取记录（0）</summary>' +
      '<p class="small dim m-0">暂无领取记录</p></details>';
  }
  const rows = claims.map((c) => (
    '<tr><td class="nums">#' + U.esc(String(c.index)) + '</td>' +
    '<td class="nums">' + U.esc(amountText(packet.unit, c.amount)) + '</td>' +
    '<td class="tiny dim">' + U.esc(U.fmt.dateTime(c.at)) + '</td>' +
    '<td class="tiny dim mono">' + U.esc(c.fpHash || '—') + ' / ' + U.esc(c.ipHash || '聚合入口') + '</td></tr>'
  )).join('');
  return '<details class="rp-card__claims"><summary>领取记录（' + claims.length + '）</summary>' +
    '<div class="rp-card__claims-wrap"><table class="tbl">' +
    '<thead><tr><th>份</th><th>额度</th><th>时间</th><th>设备 / IP 摘要</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table></div></details>';
}

function cardHTML(packet) {
  const badge = statusBadge(packet);
  const revokedNow = revokedCount(packet);
  const pct = packet.count > 0 ? Math.min(100, Math.round((packet.claimed / packet.count) * 100)) : 0;
  const until = U.fmt.until(packet.expiresAt);
  const open = packet.status === 'open';
  return '<article class="rp-card" data-id="' + U.esc(packet.id) + '">' +
    '<header class="rp-card__top">' +
      '<div class="row row--tight">' +
        '<span class="badge badge--accent">' + U.esc(TYPE_LABEL[packet.type] || packet.type) + '</span>' +
        '<span class="badge badge--' + badge.tone + '">' + U.esc(badge.text) + '</span>' +
        '<span class="tiny dim">' + U.esc(amountText(packet.unit, packet.total)) + ' · ' +
          U.esc(String(packet.count)) + ' 份</span>' +
      '</div>' +
      '<span class="tiny dim">' + U.esc(U.fmt.ago(packet.createdAt)) + '发出</span>' +
    '</header>' +
    (packet.note ? '<p class="rp-card__note">' + U.esc(packet.note) + '</p>' : '') +
    '<div class="rp-card__stats">' +
      statHTML('已领', packet.claimed + ' / ' + packet.count + ' 份') +
      (revokedNow > 0 ? statHTML('已回收', revokedNow + ' 份') : '') +
      statHTML('剩余额度', amountText(packet.unit, packet.remainingAmount)) +
      statHTML('领取截止', until.text) +
      statHTML('地址有效期', packet.grantHours + ' 小时') +
      statHTML('未使用回收', idleText(packet)) +
      statHTML('每份额度', packet.type === 'normal' ? amountText(packet.unit, packet.total / packet.count) : '随机') +
    '</div>' +
    '<div class="meter meter--thin' + (pct >= 100 ? ' meter--warn' : '') + '">' +
      '<div class="meter__fill" style="width:' + pct + '%"></div></div>' +
    '<div class="rp-card__actions">' +
      '<a class="btn btn--sm" href="/redpackets/' + encodeURIComponent(packet.id) + '">查看状态</a>' +
      '<button class="btn btn--sm btn--ghost" type="button" data-act="copy" data-id="' + U.esc(packet.id) + '">' +
        IC.get('copy', 14) + '<span>复制领取链接</span></button>' +
      '<a class="btn btn--sm btn--ghost" href="/red/' + encodeURIComponent(packet.id) + '" target="_blank" rel="noopener">打开领取页</a>' +
      (open
        ? '<button class="btn btn--sm btn--danger" type="button" data-act="cancel" data-id="' + U.esc(packet.id) + '">撤销未领取的部分</button>'
        : '') +
    '</div>' +
    '<p class="tiny dim rp-card__link mono break">' + U.esc(claimLink(packet.id)) + '</p>' +
    claimsHTML(packet) +
    '</article>';
}

export default {
  title: '红包',
  css: 'redpackets',

  mount(root, ctx) {
    const listEl = root.querySelector('#rp-list');
    const summaryEl = root.querySelector('#rp-summary');
    const costEl = root.querySelector('#rp-cost');
    const formEl = root.querySelector('#rp-create');
    const slugEl = root.querySelector('#rp-slug');
    const typeEl = root.querySelector('#rp-type');
    const unitEl = root.querySelector('#rp-unit');
    const amountEl = root.querySelector('#rp-amount');
    const amountLabelEl = root.querySelector('#rp-amount-label');
    const countEl = root.querySelector('#rp-count');
    const claimHoursEl = root.querySelector('#rp-claim-hours');
    const grantHoursEl = root.querySelector('#rp-grant-hours');
    const idleEl = root.querySelector('#rp-idle');
    const noteEl = root.querySelector('#rp-note');
    const submitEl = root.querySelector('#rp-submit');
    const reloadEl = root.querySelector('#rp-reload');

    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = IC.get(n.getAttribute('data-icon'), 16);
    });

    const state = { packets: [], cost: 20, balance: null, loading: true };

    function isLucky() {
      return String(typeEl.value || 'lucky') === 'lucky';
    }

    function isCost() {
      return String(unitEl.value || 'tokens') === 'cost';
    }

    function isRequests() {
      return String(unitEl.value || 'tokens') === 'requests';
    }

    // 类型 / 单位变了：只换标签、占位与步长，不动已填的数值
    function paintForm() {
      const lucky = isLucky();
      amountLabelEl.textContent = lucky ? '总限额' : '单份限额';
      amountEl.step = isCost() ? '0.01' : '1';
      amountEl.min = isCost() ? '0.01' : '1';
      amountEl.placeholder = isCost()
        ? (lucky ? '5.00' : '0.50')
        : isRequests()
          ? (lucky ? '200' : '20')
          : (lucky ? '1000000' : '20000');
    }

    function paintCost() {
      costEl.textContent = '每发一个红包消耗 ' + state.cost + ' 积分' +
        (state.balance === null ? '' : '，当前余额 ' + U.fmt.int(state.balance) + ' 积分');
    }

    function render() {
      if (state.loading) {
        summaryEl.textContent = '读取中…';
        listEl.innerHTML = new Array(2).fill(
          '<div class="rp-card">' +
          '<div class="skeleton" style="height:18px;width:44%"></div>' +
          '<div class="skeleton" style="height:12px;width:70%;margin-top:12px"></div>' +
          '<div class="skeleton" style="height:34px;margin-top:14px"></div>' +
          '</div>'
        ).join('');
        return;
      }
      if (!state.packets.length) {
        summaryEl.textContent = '暂无红包';
        listEl.innerHTML = '<div class="empty"><p class="strong">暂无红包</p>' +
          '<p class="small dim mb-0">发出的红包与领取链接会显示在这里。</p></div>';
        return;
      }
      const open = state.packets.filter((p) => p.status === 'open').length;
      summaryEl.textContent = '共 ' + state.packets.length + ' 个红包，其中 ' + open + ' 个进行中';
      listEl.innerHTML = state.packets.map(cardHTML).join('');
    }

    async function load() {
      state.loading = true;
      render();
      try {
        const data = await A.apiGet('/api/red-packets');
        state.packets = Array.isArray(data && data.packets) ? data.packets : [];
        if (data && typeof data.cost === 'number') state.cost = data.cost;
        if (data && data.balance !== undefined) state.balance = data.balance;
      } catch (err) {
        state.packets = [];
        U.toast('红包列表读取失败：' + errText(err), true);
      }
      state.loading = false;
      paintCost();
      render();
    }

    // 软刷新：SSE 推送时只重画列表，不动表单里正在填的内容
    let liveTimer = 0;
    async function refreshSoft() {
      if (document.querySelector('.modal')) return;
      try {
        const data = await A.apiGet('/api/red-packets');
        state.packets = Array.isArray(data && data.packets) ? data.packets : [];
        if (data && data.balance !== undefined) state.balance = data.balance;
      } catch {
        return; // 自动刷新失败保持现状
      }
      state.loading = false;
      paintCost();
      render();
    }

    function onCreate(ev) {
      ev.preventDefault();
      const slug = String(slugEl.value || '').trim();
      if (!SLUG_RE.test(slug)) {
        U.toast('slug 需为 4–60 位字母、数字、- 或 _', true);
        slugEl.focus();
        return;
      }
      const amount = Number(amountEl.value);
      if (!isFinite(amount) || amount <= 0) {
        U.toast('额度需大于 0', true);
        amountEl.focus();
        return;
      }
      const count = Math.floor(Number(countEl.value));
      if (!isInteger(count) || count < 1 || count > 100) {
        U.toast('份数需为 1–100 的整数', true);
        countEl.focus();
        return;
      }
      const claimHours = Math.floor(Number(claimHoursEl.value));
      const grantHours = Math.floor(Number(grantHoursEl.value));
      if (!isInteger(claimHours) || claimHours < 1 || claimHours > 24) {
        U.toast('领取截止需为 1–24 小时', true);
        claimHoursEl.focus();
        return;
      }
      if (!isInteger(grantHours) || grantHours < 1 || grantHours > 24) {
        U.toast('地址有效期需为 1–24 小时', true);
        grantHoursEl.focus();
        return;
      }
      const idleRaw = idleEl ? String(idleEl.value || '').trim() : '';
      let idleHours = null;
      if (idleRaw !== '') {
        const n = Math.floor(Number(idleRaw));
        if (!isInteger(n) || n < 0 || n > 24) {
          U.toast('自动回收小时数需为 0–24 的整数', true);
          if (idleEl) idleEl.focus();
          return;
        }
        idleHours = n;
      }
      const body = {
        slug: slug,
        type: isLucky() ? 'lucky' : 'normal',
        unit: isCost() ? 'cost' : isRequests() ? 'requests' : 'tokens',
        count: count,
        claimHours: claimHours,
        grantHours: grantHours,
        note: String(noteEl.value || '').trim()
      };
      if (idleHours !== null) body.idleHours = idleHours;
      if (isLucky()) body.total = amount;
      else body.perAmount = amount;

      submitEl.disabled = true;
      submitEl.innerHTML = '<span class="spin"></span>提交中';
      A.apiPost('/api/red-packets', body).then((data) => {
        U.toast('红包已发出', false, 'ok');
        slugEl.value = '';
        amountEl.value = '';
        noteEl.value = '';
        if (data && data.balance !== undefined) state.balance = data.balance;
        paintCost();
        if (ctx.refreshMe) ctx.refreshMe();
        load();
      }).catch((err) => {
        U.toast(errText(err), true);
      }).finally(() => {
        submitEl.disabled = false;
        submitEl.textContent = '发红包';
      });
    }

    function isInteger(n) {
      return typeof n === 'number' && isFinite(n) && Math.floor(n) === n;
    }

    function onListClick(ev) {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      const id = btn.getAttribute('data-id');
      if (!id) return;

      if (act === 'copy') {
        U.copy(claimLink(id), '领取链接已复制');
        return;
      }
      if (act === 'cancel') {
        if (!window.confirm('撤销后该红包不可再领取，已领取的地址仍按各自的到期时间有效。是否继续？')) return;
        btn.disabled = true;
        A.apiDelete('/api/red-packets/' + encodeURIComponent(id)).then(() => {
          U.toast('红包已撤销', false, 'ok');
          load();
        }).catch((err) => {
          btn.disabled = false;
          U.toast(errText(err), true);
        });
        return;
      }
    }

    typeEl.addEventListener('change', paintForm);
    unitEl.addEventListener('change', paintForm);
    formEl.addEventListener('submit', onCreate);
    listEl.addEventListener('click', onListClick);
    if (reloadEl) reloadEl.addEventListener('click', () => { load(); });

    // 实时刷新：红包被领取 / 撤销时服务端会推 account 事件（自己发出的红包才有意义）
    const off = (window.VeilEvents && window.VeilEvents.on
      ? window.VeilEvents.on('account', () => {
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          refreshSoft();
        }, 1000);
      })
      : () => {});

    paintForm();
    paintCost();
    load();

    return () => {
      window.clearTimeout(liveTimer);
      off();
      typeEl.removeEventListener('change', paintForm);
      unitEl.removeEventListener('change', paintForm);
      formEl.removeEventListener('submit', onCreate);
      listEl.removeEventListener('click', onListClick);
    };
  }
};