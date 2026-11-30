/* 领红包（SPA 视图，匿名可开）
   流程：读红包信息 → 人机验证 → 领取 → 拿到一条临时接入地址（只在这一页显示一次，
        同时写进 localStorage 方便自己再打开时回看）。
   防重复：请求里带设备指纹（服务端只存 HMAC 摘要），同一个红包同一台设备 / 同一个真实 IP 只发一份；
        本地也写一份记录，刷新页面不会再出现「再抢一次」。 */
import { mountCaptcha } from '../pow.js';

const A = window.VeilAPI;
const U = window.VeilUI;

const TYPE_LABEL = { lucky: '拼手气红包', normal: '普通红包' };

function errText(err) {
  const code = err && err.code;
  const map = {
    captcha_invalid: '人机验证未通过，请重新验证',
    invalid_fingerprint: '设备信息读取失败，请更换浏览器后重试',
    invalid_red_packet_id: '链接不完整',
    red_packet_not_found: '红包不存在或已清理',
    red_packet_cancelled: '红包已撤销',
    red_packet_expired: '红包已超过领取时限',
    red_packet_empty: '红包已领完',
    red_packet_key_gone: '发放者的 Key 已失效，红包作废',
    already_claimed: '该红包已领取，每个红包仅可领取一次',
    red_packet_corrupt: '红包数据异常，请联系发放者',
    rate_limited: '操作过于频繁，请稍后重试',
    unauthorized: '请先登录'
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

// 设备指纹：只用来判断「同一台设备是否已经领过」，不上传任何可识别个人的字段。
// 哈希在本地算（FNV-1a 两路拼成 16 位 hex），服务端再对它做一次 HMAC 后落库。
function fingerprint() {
  const nav = navigator || {};
  const scr = window.screen || {};
  const parts = [
    String(nav.userAgent || ''),
    String(nav.language || ''),
    Array.isArray(nav.languages) ? nav.languages.join(',') : '',
    String(scr.width || 0) + 'x' + String(scr.height || 0),
    String(scr.colorDepth || 0),
    String(new Date().getTimezoneOffset()),
    String(nav.hardwareConcurrency || 0),
    String(nav.deviceMemory || 0),
    String(nav.platform || '')
  ];
  try {
    const c = document.createElement('canvas');
    c.width = 200;
    c.height = 40;
    const g = c.getContext('2d');
    if (g) {
      g.textBaseline = 'top';
      g.font = '14px sans-serif';
      g.fillStyle = '#102030';
      g.fillRect(0, 0, 200, 40);
      g.fillStyle = '#ff8800';
      g.fillText('VeilRelay 红包', 4, 4);
      parts.push(c.toDataURL().slice(-160));
    }
  } catch {
    /* canvas 被禁用时只用静态字段，指纹会弱一些，但同一台设备仍然稳定 */
  }
  const s = parts.join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    h1 = ((h1 ^ ch) >>> 0) * 16777619 >>> 0;
    h2 = (h2 + ch * (i + 7)) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export default {
  title: '领取红包',
  css: 'redpacket',

  mount(root, ctx) {
    const id = ctx && ctx.params && ctx.params.id ? String(ctx.params.id) : '';
    const loadingEl = root.querySelector('#rpc-loading');
    const bodyEl = root.querySelector('#rpc-body');
    const errorEl = root.querySelector('#rpc-error');
    const errorTitleEl = root.querySelector('#rpc-error-title');
    const errorTextEl = root.querySelector('#rpc-error-text');
    const titleEl = root.querySelector('#rpc-title');
    const subEl = root.querySelector('#rpc-sub');
    const badgeEl = root.querySelector('#rpc-badge');
    const ownerEl = root.querySelector('#rpc-owner');
    const remainEl = root.querySelector('#rpc-remain');
    const noticeEl = root.querySelector('#rpc-notice');
    const amountBoxEl = root.querySelector('#rpc-amount');
    const amountKEl = root.querySelector('#rpc-amount-k');
    const amountVEl = root.querySelector('#rpc-amount-v');
    const amountSubEl = root.querySelector('#rpc-amount-sub');
    const claimBlockEl = root.querySelector('#rpc-claim-block');
    const claimBtnEl = root.querySelector('#rpc-claim');
    const capEl = root.querySelector('#rpc-cap');
    const capBtnEl = root.querySelector('#rpc-cap-btn');
    const resultEl = root.querySelector('#rpc-result');
    const urlEl = root.querySelector('#rpc-url');
    const usageEl = root.querySelector('#rpc-usage');
    const copyEl = root.querySelector('#rpc-copy');
    const expireEl = root.querySelector('#rpc-expire');
    const noteEl = root.querySelector('#rpc-note');
    const queryEl = root.querySelector('#rpc-query');

    const storeKey = 'veil.redpacket.' + id;
    let packet = null;
    let busy = false;

    function savedClaim() {
      try {
        const raw = localStorage.getItem(storeKey);
        const v = raw ? JSON.parse(raw) : null;
        return v && typeof v.path === 'string' ? v : null;
      } catch {
        return null;
      }
    }

    function saveClaim(value) {
      try {
        localStorage.setItem(storeKey, JSON.stringify(value));
      } catch {
        /* 隐私模式下写不进去：不影响本次领取结果 */
      }
    }

    const captcha = mountCaptcha({
      button: capBtnEl,
      hint: capEl,
      fetchChallenge: () => A.apiGet('/api/auth/captcha', { noAuthRedirect: true })
    });

    function showError(title, text) {
      loadingEl.hidden = true;
      bodyEl.hidden = true;
      errorEl.hidden = false;
      errorTitleEl.textContent = title || '红包打不开';
      errorTextEl.textContent = text || '';
    }

    function badgeOf(p) {
      if (p.status === 'open') return { text: '可以领取', tone: 'accent' };
      if (p.status === 'done') return { text: '已领完', tone: 'ok' };
      if (p.status === 'expired') return { text: '已过期', tone: 'danger' };
      return { text: '已撤销', tone: 'muted' };
    }

    function showResult(value, opts) {
      const o = opts || {};
      const base = window.location.origin + value.path;
      amountBoxEl.hidden = false;
      amountKEl.textContent = o.fromLocal ? '本设备已领取该红包' : '已获得额度';
      amountVEl.textContent = amountText(value.unit, value.amount);
      amountSubEl.textContent = o.fromLocal ? '每个红包仅发放一次。' : '';
      claimBlockEl.hidden = true;
      resultEl.hidden = false;
      urlEl.textContent = base;
      copyEl.setAttribute('data-url', base);
      if (usageEl && !usageEl.innerHTML) usageEl.innerHTML = U.relayUsage();
      const until = U.fmt.until(value.expiresAt);
      expireEl.textContent = until.ms > 0
        ? '有效期 ' + until.text + '，到期自动失效，请自行保存。'
        : '该地址已失效。';
      if (value.index) {
        noteEl.textContent = '第 ' + value.index + ' 位领取' +
          (value.remaining ? '，剩余 ' + value.remaining + ' 份' : '，已无剩余份额');
      }
    }

    function render() {
      loadingEl.hidden = true;
      errorEl.hidden = true;
      bodyEl.hidden = false;
      const badge = badgeOf(packet);
      badgeEl.className = 'badge badge--' + badge.tone;
      badgeEl.textContent = badge.text;
      titleEl.textContent = TYPE_LABEL[packet.type] || '红包';
      subEl.textContent = amountText(packet.unit, packet.total) + '，共 ' + packet.count + ' 份';
      ownerEl.textContent = '来自 @' + packet.username;
      remainEl.textContent = '剩余 ' + packet.remaining + ' 份 · ' +
        (packet.status === 'open' ? U.fmt.until(packet.expiresAt).text + '截止' : '已结束');
      noteEl.textContent = packet.note ? '发放者留言：' + packet.note : '';

      // 删除声明：到期自动删除，领取后一直没用也会在窗口后失效（窗口由服务端配置）
      const idle = Number(packet.idleHours);
      noticeEl.textContent = '领取到的地址到期后自动删除' +
        (idle > 0 ? '，领取后 ' + idle + ' 小时内一直没有使用也将失效' : '') + '。';
      noticeEl.hidden = false;

      const local = savedClaim();
      if (local) {
        showResult(local, { fromLocal: true });
        return;
      }
      if (packet.status !== 'open') {
        // 领完 / 过期 / 撤销：只显示状态，不再提供领取按钮
        claimBlockEl.hidden = true;
        resultEl.hidden = true;
        amountBoxEl.hidden = false;
        amountKEl.textContent = badge.text;
        amountVEl.textContent = packet.status === 'done' ? '已领完' : packet.status === 'expired' ? '已过期' : '已撤销';
        amountSubEl.textContent = packet.status === 'done' ? '全部分额已被领取。' : '该红包已结束。';
        return;
      }
      claimBtnEl.disabled = false;
      claimBtnEl.textContent = '领取';
    }

    async function load() {
      if (!id) {
        showError('链接不完整', '地址缺少红包编号，请向发放者重新获取链接。');
        return;
      }
      try {
        const data = await A.apiGet('/api/red-packets/' + encodeURIComponent(id), { noAuthRedirect: true });
        packet = data && data.packet ? data.packet : null;
      } catch (err) {
        showError('无法打开红包', errText(err));
        return;
      }
      if (!packet) {
        showError('无法打开红包', '红包不存在。');
        return;
      }
      render();
    }

    async function onClaim() {
      if (busy || !packet) return;
      busy = true;
      claimBtnEl.disabled = true;
      claimBtnEl.innerHTML = '<span class="spin"></span>领取中';
      try {
        let cap = captcha.state();
        if (!cap) {
          await captcha.solve();
          cap = captcha.state();
        }
        if (!cap) throw new Error('captcha');
        const res = await A.apiPost('/api/red-packets/' + encodeURIComponent(id) + '/claim', {
          // 全局设备指纹（localStorage 里稳定保存）；算不出来时退回本页的临时指纹
          fp: (A.deviceFingerprint && A.deviceFingerprint()) || fingerprint(),
          captchaId: cap.captchaId,
          captchaAnswer: cap.captchaAnswer,
          captchaEnv: cap.captchaEnv
        });
        const value = {
          amount: res.amount,
          unit: res.unit,
          path: res.path,
          slug: res.slug,
          expiresAt: res.expiresAt,
          index: res.index,
          remaining: res.remaining
        };
        saveClaim(value);
        U.toast('领取成功', false, 'ok');
        showResult(value, {});
      } catch (err) {
        if (err && err.message === 'captcha') {
          U.toast('人机验证未完成，请重新验证', true);
        } else {
          U.toast(errText(err), true);
        }
        claimBtnEl.disabled = false;
        claimBtnEl.textContent = '领取';
      } finally {
        busy = false;
      }
    }

    claimBtnEl.addEventListener('click', onClaim);
    copyEl.addEventListener('click', () => {
      U.copy(copyEl.getAttribute('data-url') || '', '接入地址已复制');
    });
    // 「查询这条地址的余额」：地址走 sessionStorage 交接给 /query，
    // 绝不放进 URL —— slug 是凭据，不能留在历史记录与日志里。
    function onQuery() {
      try {
        sessionStorage.setItem('veil.kq.pending', urlEl.textContent || '');
      } catch {
        /* 隐私模式下写不进去：用户到查询页自己粘贴即可 */
      }
    }
    if (queryEl) queryEl.addEventListener('click', onQuery);

    load();

    return () => {
      claimBtnEl.removeEventListener('click', onClaim);
      if (queryEl) queryEl.removeEventListener('click', onQuery);
    };
  }
};