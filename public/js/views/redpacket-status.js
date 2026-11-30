/* 红包状态（SPA 视图，仅属主）：一个红包的总体用量 + 每一份的使用情况。
   数据来源 GET /api/red-packets/:id/status；用量口径与中继一致（token / 调用次数 / 金额）。
   授权地址里的 slug 只在领取时显示过一次，服务端只有哈希，所以这里不提供地址复制。 */
const A = window.VeilAPI;
const U = window.VeilUI;
const IC = window.VeilIcons;

const TYPE_LABEL = { lucky: '拼手气', normal: '普通' };
const STATE_LABEL = {
  idle: { text: '未使用', tone: 'muted' },
  active: { text: '使用中', tone: 'accent' },
  exhausted: { text: '已用尽', tone: 'warn' },
  expired: { text: '已过期', tone: 'danger' },
  revoked: { text: '已回收', tone: 'muted' },
  gone: { text: '已失效', tone: 'muted' }
};
const PACKET_STATE = {
  open: { text: '进行中', tone: 'accent' },
  done: { text: '已领完', tone: 'ok' },
  expired: { text: '已过期', tone: 'danger' },
  cancelled: { text: '已撤销', tone: 'muted' }
};

function errText(err) {
  const code = err && err.code;
  const map = {
    forbidden: '仅可查看本人发出的红包',
    red_packet_not_found: '红包不存在或已清理',
    invalid_red_packet_id: '红包编号不合法',
    unauthorized: '请先登录'
  };
  if (code && map[code]) return map[code];
  return (err && err.message) || '读取失败';
}

function amountText(unit, value) {
  if (unit === 'cost') return '$' + Number(value || 0).toFixed(2);
  if (unit === 'requests') return U.fmt.int(Number(value || 0)) + ' 次';
  return U.fmt.int(Number(value || 0)) + ' tokens';
}

function unitLabel(unit) {
  if (unit === 'cost') return '金额';
  return unit === 'requests' ? '调用次数' : 'token';
}

// 空闲回收窗口：这个红包自己的设置优先，没设过就是跟站点
function idleText(packet) {
  const own = packet.idleHoursOwn;
  const eff = Number(packet.idleHours) || 0;
  const effText = eff === 0 ? '关闭' : eff + ' 小时';
  if (own === null || own === undefined) return '跟站点（' + effText + '）';
  return own === 0 ? '不回收' : own + ' 小时';
}

function statHTML(k, v) {
  return '<div class="rps-stat"><span class="rps-stat__k">' + U.esc(k) + '</span>' +
    '<span class="rps-stat__v">' + U.esc(v) + '</span></div>';
}

function grantCard(packet, grant) {
  const st = STATE_LABEL[grant.state] || STATE_LABEL.idle;
  const pct = Math.min(100, Math.max(0, Number(grant.progress) || 0));
  const tone = grant.state === 'exhausted' ? ' meter--danger' : grant.state === 'expired' || grant.state === 'gone' ? ' meter--warn' : '';
  const until = grant.expiresAt ? U.fmt.until(grant.expiresAt) : null;
  const usage = grant.usage || {};
  const extra = [
    'token ' + U.fmt.int(usage.tokens || 0),
    U.fmt.int(usage.requests || 0) + ' 次调用',
    U.fmt.money(usage.cost || 0)
  ].join(' · ');
  return '<article class="rps-card" data-index="' + U.esc(String(grant.index)) + '">' +
    '<header class="rps-card__top">' +
      '<div class="row row--tight">' +
        '<span class="rps-card__idx">第 ' + U.esc(String(grant.index)) + ' 份</span>' +
        '<span class="badge badge--' + st.tone + '">' + U.esc(st.text) + '</span>' +
        '<span class="tiny dim">' + U.esc(U.fmt.dateTime(grant.at)) + '领取</span>' +
      '</div>' +
      '<span class="tiny dim mono">' + U.esc(grant.fpHash || '—') + ' / ' + U.esc(grant.ipHash || '聚合入口') + '</span>' +
    '</header>' +
    '<div class="rps-card__usage">' +
      '<div class="rps-card__line">' +
        '<span class="nums">已用 ' + U.esc(amountText(packet.unit, grant.used)) + ' / ' +
        U.esc(amountText(packet.unit, grant.max)) + '</span>' +
        '<span class="tiny dim">剩余 ' + U.esc(amountText(packet.unit, grant.remaining)) + '</span>' +
      '</div>' +
      '<div class="meter meter--thin' + tone + '"><div class="meter__fill" style="width:' + pct + '%"></div></div>' +
      '<p class="rps-card__extra">' + U.esc(extra) + '</p>' +
      '<p class="rps-card__addr">' +
        (grant.revokedAt
          ? '地址已回收（领取后一直未使用），不再可用'
          : grant.expiresAt
            ? '授权地址' + (until && until.ms > 0 ? '可用 ' + U.esc(until.text) : '已到期')
            : '授权记录已清理') +
      '</p>' +
    '</div>' +
    '</article>';
}

export default {
  title: '红包状态',
  css: 'redpacket-status',

  mount(root, ctx) {
    const id = ctx && ctx.params && ctx.params.id ? String(ctx.params.id) : '';
    const titleEl = root.querySelector('#rps-title');
    const subEl = root.querySelector('#rps-sub');
    const summaryEl = root.querySelector('#rps-summary');
    const metaEl = root.querySelector('#rps-meta');
    const listEl = root.querySelector('#rps-list');
    const reloadEl = root.querySelector('#rps-reload');
    const copyEl = root.querySelector('#rps-copy');

    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = IC.get(n.getAttribute('data-icon'), 16);
    });

    let data = null;

    function render() {
      if (!data) return;
      const packet = data.packet;
      const summary = data.summary || {};
      const counts = summary.counts || {};
      const pst = PACKET_STATE[packet.status] || PACKET_STATE.open;

      titleEl.textContent = (TYPE_LABEL[packet.type] || '红包') + ' · ' + amountText(packet.unit, packet.total);
      subEl.textContent = '共 ' + packet.count + ' 份，已领取 ' + packet.claimed + ' 份 · ' +
        U.fmt.until(packet.expiresAt).text + '截止';

      summaryEl.innerHTML =
        '<div class="rps__bar">' +
          '<div class="row row--tight"><span class="badge badge--' + pst.tone + '">' + U.esc(pst.text) + '</span>' +
            '<span class="small dim">已用 ' + U.esc(amountText(packet.unit, summary.used || 0)) + ' / ' +
            U.esc(amountText(packet.unit, summary.total || 0)) + '，剩余 ' +
            U.esc(amountText(packet.unit, summary.remaining || 0)) + '</span></div>' +
          '<span class="small dim nums">' + U.esc(String(summary.progress || 0)) + '%</span>' +
        '</div>' +
        '<div class="meter"><div class="meter__fill" style="width:' + Math.min(100, Number(summary.progress) || 0) + '%"></div></div>';

      metaEl.innerHTML =
        statHTML('额度单位', unitLabel(packet.unit)) +
        statHTML('份数', packet.claimed + ' / ' + packet.count) +
        statHTML('领取截止', U.fmt.dateTime(packet.expiresAt)) +
        statHTML('地址有效期', packet.grantHours + ' 小时') +
        statHTML('未使用回收', idleText(packet)) +
        statHTML('未使用', String(counts.idle || 0)) +
        statHTML('使用中', String(counts.active || 0)) +
        statHTML('已用尽', String(counts.exhausted || 0)) +
        statHTML('已回收', String(counts.revoked || 0)) +
        statHTML('已失效', String((counts.expired || 0) + (counts.gone || 0)));

      const grants = Array.isArray(data.grants) ? data.grants : [];
      if (!grants.length) {
        listEl.innerHTML = '<div class="empty"><p class="strong">暂无领取记录</p>' +
          '<p class="small dim mb-0">把领取链接发出去后，每一份的使用情况会显示在这里。</p></div>';
        return;
      }
      listEl.innerHTML = grants.map((g) => grantCard(packet, g)).join('');
    }

    async function load() {
      if (!id) {
        U.toast('红包编号不合法', true);
        listEl.innerHTML = '<div class="empty"><p class="strong">红包编号不合法</p></div>';
        return;
      }
      try {
        data = await A.apiGet('/api/red-packets/' + encodeURIComponent(id) + '/status');
      } catch (err) {
        U.toast(errText(err), true);
        // 读不到就明确写出来，不留一张空白页
        listEl.innerHTML = '<div class="empty"><p class="strong">无法读取红包状态</p>' +
          '<p class="small dim mb-0">' + U.esc(errText(err)) + '</p></div>';
        return;
      }
      render();
    }

    function onCopy() {
      if (!id) return;
      U.copy(window.location.origin + '/red/' + id, '领取链接已复制');
    }

    let liveTimer = 0;
    const off = (window.VeilEvents && window.VeilEvents.on
      ? window.VeilEvents.on('account', () => {
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          load();
        }, 1000);
      })
      : () => {});

    reloadEl.addEventListener('click', load);
    copyEl.addEventListener('click', onCopy);
    load();

    return () => {
      window.clearTimeout(liveTimer);
      off();
      reloadEl.removeEventListener('click', load);
      copyEl.removeEventListener('click', onCopy);
    };
  }
};