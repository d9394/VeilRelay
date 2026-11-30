/* 控制台（SPA 视图）—— 用量 / 趋势 / 积分签到 / 账号 / Key 概览 / 令牌 / 邀请码 */
const A = window.VeilAPI;
const U = window.VeilUI;

const WIN_LABEL = {
  '24h': '最近 24 小时',
  '3d': '最近 3 天',
  '7d': '最近 7 天',
  all: '全部时间'
};

const SCOPES = [
  { id: 'keys:read', label: '读密钥' },
  { id: 'keys:write', label: '写密钥' },
  { id: 'stats:read', label: '读统计' },
  { id: 'playground', label: '用游乐场' },
  { id: 'profile:write', label: '改资料' },
  { id: 'tokens:manage', label: '管令牌' }
];

const ROLE_LABEL = { root: '首位管理员', admin: '管理员', user: '普通用户' };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const LOG_REASON = {
  welcome: '注册赠送',
  checkin: '每日签到',
  key_create: '创建 Key',
  key_create_refund: '建 Key 失败退回',
  invite_create: '生成邀请码',
  invite_create_refund: '邀请码失败退回',
  redeem: '兑换码',
  promo: '活动赠送'
};

const PB = {
  insufficient_points: '积分不足，签到攒一些再来',
  too_many_tokens: '令牌数量已达上限（5 个）',
  invalid_current_password: '当前密码不正确',
  invalid_username: '用户名不合法（3–64 位字母、数字、- _）',
  username_taken: '这个用户名已被占用',
  password_too_short: '新密码至少 8 位',
  password_too_long: '新密码太长',
  password_mismatch: '两次输入的新密码不一致',
  current_password_required: '请输入当前密码',
  nothing_to_update: '没有需要保存的改动',
  invalid_ttl_hours: '有效期不合法',
  invalid_scopes: '权限选择不合法',
  token_not_found: '令牌不存在',
  invite_not_found: '邀请码不存在或已删除',
  forbidden: '没有权限执行该操作',
  redeem_code_not_found: '兑换码不存在',
  redeem_code_used: '这个兑换码已经被用完',
  redeem_code_expired: '这个兑换码已过期',
  redeem_code_revoked: '这个兑换码已被收回',
  redeem_already_used: '这个兑换码你已经兑换过',
  invalid_code: '兑换码格式不正确',
  cooldown: '今天已经签到过了',
  cannot_rename_root: '站点内置的管理员账号不能改名',
  invalid_email: '邮箱格式不正确',
  email_required: '请填写邮箱',
  email_code_required: '请填写邮箱验证码',
  email_code_invalid: '邮箱验证码不正确或已过期，请重新发送',
  email_code_cooldown: '刚发过一封，请稍后再点发送',
  too_many_email_codes: '这个邮箱发送次数过多，请稍后再试',
  email_taken: '这个邮箱已经绑定过其它账号',
  mail_not_configured: '站点还没有配置发信服务，请联系管理员',
  smtp_error: '发信服务暂时不可用，请联系管理员',
  captcha_invalid: '人机验证答案不正确'
};

function errText(err) {
  if (!err) return '操作失败';
  if (err.code && PB[err.code]) return PB[err.code];
  if (err.status === 429) {
    const wait = (err.data && (err.data.retryAfter || err.data.nextAt)) || 60;
    return typeof wait === 'number' ? '太频繁了，' + wait + ' 秒后再试' : '太频繁了，请稍后再试';
  }
  return (err.message || '操作失败');
}

function pad(n) { return (n < 10 ? '0' : '') + n; }

function timeLabel(ts, win) {
  const d = new Date(Number(ts) || 0);
  if (!isFinite(d.getTime())) return '—';
  if (win === '24h') return pad(d.getHours()) + ':' + pad(d.getMinutes());
  if (win === '3d') return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':00';
  return (d.getMonth() + 1) + '/' + d.getDate();
}

function bucketLabel(ms) {
  const v = Number(ms) || 0;
  if (v >= 86400000) return '按天聚合';
  if (v >= 3600000) {
    const hours = Math.round(v / 3600000);
    return hours <= 1 ? '按小时聚合' : '按 ' + hours + ' 小时聚合';
  }
  if (v <= 0) return '按时间聚合';
  return '按 ' + Math.max(1, Math.round(v / 60000)) + ' 分钟聚合';
}

export default {
  title: '控制台',
  css: 'dashboard',

  mount(root, ctx) {
    const q = (s) => root.querySelector(s);
    const me = ctx.me || {};

    const state = {
      win: '24h',
      overview: null,
      series: [],
      points: null,
      keys: [],
      invites: [],
      tokens: [],
      timer: 0
    };
    // 数字滚动动画的取消句柄（ui.countUp 返回；旧实现返回 undefined 时跳过）
    let kpiCancels = [];

    /* ---------------- 小工具 ---------------- */
    function setText(id, value) {
      const n = q('#' + id);
      if (n) n.textContent = value;
    }

    function setTitle(id, value) {
      const n = q('#' + id);
      if (n) n.setAttribute('title', value);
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

    /* ---------------- 账号 ---------------- */
    function renderAccount() {
      const user = state.me || ctx.me || {};
      setText('dash-welcome', '你好，' + (user.username || '') + '。这里是你自己的用量、积分与凭据。');
      setText('dash-username', user.username || '—');
      setText('dash-email', user.email || '未绑定');
      setText('dash-userid', user.id || '—');
      setText('dash-created', U.fmt.date(user.createdAt));
      setText('dash-lastproxy', user.lastProxyAt ? U.fmt.ago(user.lastProxyAt) : '从未');

      const badge = q('#dash-role');
      if (badge) {
        const role = user.role || 'user';
        badge.className = 'badge ' + (role === 'root' ? 'badge--root' : role === 'admin' ? 'badge--admin' : 'badge--user');
        badge.textContent = ROLE_LABEL[role] || role;
      }
    }

    state.me = me;

    function openProfile() {
      const user = state.me || {};
      const body = document.createElement('div');
      body.innerHTML =
        '<form class="stack" id="pf-form" novalidate>' +
          '<label class="field"><span class="field__label">当前密码</span>' +
            '<input class="input" id="pf-current" type="password" autocomplete="current-password" placeholder="用于确认身份"></label>' +
          '<div class="field-row field-row--2">' +
            '<label class="field"><span class="field__label">新用户名（可选）</span>' +
              '<input class="input" id="pf-username" autocomplete="username" spellcheck="false" placeholder="' + U.esc(user.username || '') + '">' +
              '<span class="field__hint">留空则不修改；3–64 位字母、数字、- 或 _。</span></label>' +
            '<label class="field"><span class="field__label">新密码（可选）</span>' +
              '<input class="input" id="pf-password" type="password" autocomplete="new-password" placeholder="至少 8 位"></label>' +
          '</div>' +
          '<label class="field"><span class="field__label">确认新密码</span>' +
            '<input class="input" id="pf-confirm" type="password" autocomplete="new-password" placeholder="再输入一次"></label>' +
          '<p class="msg" id="pf-msg"></p>' +
          '<div class="row row--end">' +
            '<button class="btn btn--ghost" type="button" id="pf-cancel">取消</button>' +
            '<button class="btn btn--primary" type="submit" id="pf-save">保存</button>' +
          '</div>' +
        '</form>';
      const modal = U.modal({
        title: '修改账号',
        subtitle: '改密后其它设备的登录会立即失效，当前设备保持在线',
        content: body
      });
      const form = body.querySelector('#pf-form');
      const msg = body.querySelector('#pf-msg');
      const save = body.querySelector('#pf-save');
      body.querySelector('#pf-cancel').onclick = () => modal.close();

      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const current = body.querySelector('#pf-current').value;
        const username = body.querySelector('#pf-username').value.trim();
        const password = body.querySelector('#pf-password').value;
        const confirm = body.querySelector('#pf-confirm').value;

        if (!current) { msg.className = 'msg is-error'; msg.textContent = '请输入当前密码'; return; }
        if (!username && !password) { msg.className = 'msg is-error'; msg.textContent = '新用户名和新密码至少填一项'; return; }
        if (password && password !== confirm) { msg.className = 'msg is-error'; msg.textContent = '两次输入的新密码不一致'; return; }

        const payload = { currentPassword: current };
        if (username && username !== user.username) payload.username = username;
        if (password) { payload.newPassword = password; payload.confirmPassword = confirm; }

        save.disabled = true;
        save.innerHTML = '<span class="spin"></span>保存中';
        A.apiPut('/api/auth/profile', payload).then(async () => {
          modal.close();
          U.toast(password ? '已保存，其它设备的登录已下线' : '已保存', false, 'ok');
          const fresh = await ctx.refreshMe().catch(() => null);
          if (fresh) state.me = fresh;
          renderAccount();
          ctx.refreshShell();
          if (password) loadTokens();
        }).catch((err) => {
          save.disabled = false;
          save.textContent = '保存';
          msg.className = 'msg is-error';
          msg.textContent = errText(err);
        });
      });
    }

    /* ---------------- 邮箱绑定 / 换绑 / 解绑 ---------------- */
    function openEmailManage() {
      const user = state.me || {};
      const hasMail = Boolean(user.email);
      const body = document.createElement('div');
      body.innerHTML =
        '<form class="stack" id="em-form" novalidate>' +
          '<div class="field"><span class="field__label">当前邮箱</span>' +
            '<span class="small break">' + U.esc(user.email || '未绑定') + '</span>' +
            '<span class="field__hint">换绑会直接覆盖旧邮箱；验证码只发到新填的地址。</span></div>' +
          '<label class="field"><span class="field__label">新邮箱</span>' +
            '<input class="input" id="em-email" type="email" autocomplete="email" spellcheck="false" placeholder="you@example.com"></label>' +
          '<div class="field"><span class="field__label">邮箱验证码</span>' +
            '<div class="dash__mail-row">' +
              '<input class="input" id="em-code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" ' +
                'spellcheck="false" placeholder="6 位数字">' +
              '<button class="btn btn--sm btn--ghost" type="button" id="em-send">发送验证码</button>' +
            '</div>' +
            '<span class="field__hint" id="em-hint">验证码 10 分钟内有效，60 秒后可重发。</span></div>' +
          '<p class="msg" id="em-msg"></p>' +
          '<div class="row row--end">' +
            '<button class="btn btn--ghost" type="button" id="em-cancel">取消</button>' +
            '<button class="btn btn--primary" type="submit" id="em-save">保存绑定</button>' +
          '</div>' +
        '</form>' +
        (hasMail
          ? '<div class="divider"></div>' +
            '<div class="field"><span class="field__label">解除绑定</span>' +
              '<div class="dash__mail-row">' +
                '<input class="input" id="em-pass" type="password" autocomplete="current-password" placeholder="当前密码">' +
                '<button class="btn btn--sm btn--danger" type="button" id="em-unbind">解除绑定</button>' +
              '</div>' +
              '<span class="field__hint">解绑后这个账号不能再自助找回密码。</span></div>'
          : '');

      const modal = U.modal({
        title: hasMail ? '换绑邮箱' : '绑定邮箱',
        subtitle: '邮箱用于接收验证码与找回密码',
        content: body
      });
      const form = body.querySelector('#em-form');
      const emailEl = body.querySelector('#em-email');
      const codeEl = body.querySelector('#em-code');
      const sendBtn = body.querySelector('#em-send');
      const msg = body.querySelector('#em-msg');
      const save = body.querySelector('#em-save');
      const hint = body.querySelector('#em-hint');
      body.querySelector('#em-cancel').onclick = () => modal.close();

      let timer = 0;
      function stopTimer() {
        if (timer) { window.clearInterval(timer); timer = 0; }
      }
      function cool(secs) {
        stopTimer();
        let left = Math.max(1, Number(secs) || 60);
        sendBtn.disabled = true;
        sendBtn.textContent = '重发（' + left + 's）';
        timer = window.setInterval(() => {
          left -= 1;
          if (!sendBtn.isConnected || left <= 0) {
            stopTimer();
            if (sendBtn.isConnected) {
              sendBtn.disabled = false;
              sendBtn.textContent = '发送验证码';
            }
            return;
          }
          sendBtn.textContent = '重发（' + left + 's）';
        }, 1000);
      }
      function say(text, isError) {
        msg.className = 'msg' + (isError ? ' is-error' : '');
        msg.textContent = text || '';
      }

      sendBtn.onclick = () => {
        const email = String(emailEl.value || '').trim();
        if (!EMAIL_RE.test(email)) {
          say('请填写有效的邮箱地址', true);
          emailEl.focus();
          return;
        }
        sendBtn.disabled = true;
        sendBtn.innerHTML = '<span class="spin"></span>发送中';
        say('');
        A.apiPost('/api/auth/email/code', { purpose: 'bind', email: email }).then((r) => {
          sendBtn.disabled = false;
          sendBtn.textContent = '发送验证码';
          if (r && r.sent === false) {
            hint.textContent = '如果这个邮箱可用，验证码已经发出。';
          } else {
            hint.textContent = '验证码已发到 ' + email + '，10 分钟内有效。';
            cool((r && r.resendAfter) || 60);
            codeEl.focus();
          }
        }).catch((err) => {
          sendBtn.disabled = false;
          sendBtn.textContent = '发送验证码';
          say(errText(err), true);
          if (err && err.status === 429) cool((err.data && err.data.retryAfter) || 60);
        });
      };

      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const email = String(emailEl.value || '').trim();
        const code = String(codeEl.value || '').trim();
        if (!EMAIL_RE.test(email)) { say('请填写有效的邮箱地址', true); emailEl.focus(); return; }
        if (!/^\d{6}$/.test(code)) { say('请填写 6 位邮箱验证码', true); codeEl.focus(); return; }

        save.disabled = true;
        save.innerHTML = '<span class="spin"></span>保存中';
        A.apiPost('/api/auth/email/bind', { email: email, emailCode: code }).then(async () => {
          stopTimer();
          modal.close();
          U.toast('邮箱已保存：' + email, false, 'ok');
          const fresh = await ctx.refreshMe().catch(() => null);
          if (fresh) state.me = fresh;
          renderAccount();
          ctx.refreshShell();
        }).catch((err) => {
          save.disabled = false;
          save.textContent = '保存绑定';
          say(errText(err), true);
        });
      });

      const unbindBtn = body.querySelector('#em-unbind');
      if (unbindBtn) {
        unbindBtn.onclick = () => {
          const passEl = body.querySelector('#em-pass');
          const password = String((passEl && passEl.value) || '');
          if (!password) { say('解绑需要输入当前密码', true); if (passEl) passEl.focus(); return; }
          unbindBtn.disabled = true;
          unbindBtn.innerHTML = '<span class="spin"></span>解绑中';
          A.request('DELETE', '/api/auth/email', { password: password }).then(async () => {
            stopTimer();
            modal.close();
            U.toast('邮箱已解除绑定', false, 'ok');
            const fresh = await ctx.refreshMe().catch(() => null);
            if (fresh) state.me = fresh;
            renderAccount();
            ctx.refreshShell();
          }).catch((err) => {
            unbindBtn.disabled = false;
            unbindBtn.textContent = '解除绑定';
            say(errText(err), true);
          });
        };
      }

      window.setTimeout(() => { if (emailEl) emailEl.focus(); }, 80);
    }

    function logout() {
      A.apiPost('/api/auth/logout', {}).catch(() => {}).then(() => {
        A.clearAuth();
        ctx.refreshShell();
        U.toast('已退出登录', false, 'ok');
        ctx.navigate('/login');
      });
    }

    /* ---------------- 用量概览 ---------------- */
    // 展示口径：输入 = 未命中缓存 + 缓存命中（缓存单列为其中一部分）
    function inputTokens(t) {
      return (Number(t && t.in) || 0) + (Number(t && t.cache) || 0);
    }

    function renderKpis() {
      // 先取消上一轮数字滚动，避免快速切换时间窗时多条 rAF 同时写同一批节点
      (kpiCancels || []).forEach((cancel) => { if (typeof cancel === 'function') cancel(); });
      kpiCancels = [];
      const totals = (state.overview && state.overview.me && state.overview.me[state.win]) || null;
      if (!totals) {
        ['kpi-in', 'kpi-out', 'kpi-cache', 'kpi-cost'].forEach((id) => setText(id, '—'));
        return;
      }
      const tin = inputTokens(totals);
      const tout = Number(totals.out) || 0;
      const tcache = Number(totals.cache) || 0;
      const requests = Number(totals.requests) || 0;
      const total = tin + tout;

      kpiCancels = [
        U.countUp(q('#kpi-in'), tin, { format: U.fmt.compact }),
        U.countUp(q('#kpi-out'), tout, { format: U.fmt.compact }),
        U.countUp(q('#kpi-cache'), tcache, { format: U.fmt.compact }),
        U.countUp(q('#kpi-cost'), Number(totals.cost) || 0, {
          format: (v) => U.fmt.money(v, totals.costKnown !== false)
        })
      ];
      setTitle('kpi-in', U.fmt.int(tin) + ' 输入 tokens（含缓存 ' + U.fmt.int(tcache) + '）');
      setTitle('kpi-out', U.fmt.int(tout) + ' 输出 tokens');
      setTitle('kpi-cache', U.fmt.int(tcache) + ' 缓存 tokens（已计入输入）');
      setTitle('kpi-cost', U.fmt.money(totals.cost, totals.costKnown !== false));

      setText('kpi-in-foot', requests
        ? U.fmt.int(requests) + ' 次请求 · 缓存命中 ' + U.fmt.compact(tcache)
        : '这个时间窗还没有请求');
      setText('kpi-out-foot', tin > 0 ? '输出 / 输入 = ' + (tout / tin).toFixed(2) : '还没有输出');
      setText('kpi-cache-foot', tin > 0 ? '占输入 ' + Math.round((tcache / tin) * 100) + '%' : '还没有缓存命中');
      setText('kpi-cost-foot', totals.costKnown === false ? '含未定价请求，金额不完整' : '按 Key 的价格表折算');
      setText('dash-kpis-note', '输入含缓存命中；缓存是输入的一部分，单列展示。');
    }

    async function loadOverview() {
      try {
        state.overview = await A.apiGet('/api/stats/overview');
      } catch (err) {
        state.overview = null;
        setText('kpi-in-foot', errText(err));
      }
      renderKpis();
      // 概览里的 Key 卡片只更新数字，不整块重建（条数变了才退回 renderKeys）
      if (!softKeys()) renderKeys();
    }

    /* ---------------- 趋势图 ---------------- */
    function renderChart() {
      const box = q('#dash-chart');
      const axis = q('#dash-axis');
      if (!box || !axis) return;
      const data = Array.isArray(state.series) ? state.series : [];
      const winLabel = WIN_LABEL[state.win] || '';
      const gran = data.length > 1 ? Number(data[1].t) - Number(data[0].t) : 0;
      setText('dash-chart-sub', winLabel + (gran ? '，' + bucketLabel(gran) : ''));

      if (!data.length) {
        box.innerHTML = '<p class="tiny dim mb-0">这段时间还没有流量。</p>';
        axis.innerHTML = '';
        return;
      }

      const W = 600;
      const H = 180;
      const P = 6;
      const n = data.length;
      let peak = 0;
      data.forEach((d) => {
        peak = Math.max(peak, inputTokens(d), Number(d.out) || 0);
      });
      if (peak === 0) {
        box.innerHTML = '<p class="tiny dim mb-0">这个时间窗还没有调用，发一次请求后这里会出现曲线。</p>';
        axis.innerHTML = '<span>' + U.esc(timeLabel(data[0].t, state.win)) + '</span>' +
          '<span>' + U.esc(timeLabel(data[n - 1].t, state.win)) + '</span>';
        setText('dash-chart-note', '共 ' + U.fmt.int(n) + ' 个时段，全部为 0');
        return;
      }
      const max = peak;
      const x = (i) => (n === 1 ? W / 2 : P + (i * (W - P * 2)) / (n - 1));
      const y = (v) => H - P - ((Number(v) || 0) / max) * (H - P * 2);
      const path = (getter) => data.map((d, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(getter(d)).toFixed(1)).join(' ');
      const inPath = path(inputTokens);
      const area = inPath + ' L ' + x(n - 1).toFixed(1) + ' ' + (H - P) + ' L ' + x(0).toFixed(1) + ' ' + (H - P) + ' Z';
      const grid = [0.25, 0.5, 0.75].map((f) => (
        '<line x1="0" x2="' + W + '" y1="' + (P + (H - P * 2) * f).toFixed(1) + '" y2="' + (P + (H - P * 2) * f).toFixed(1) + '" class="dash__grid"/>'
      )).join('');

      box.innerHTML =
        '<svg class="dash__svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true" focusable="false">' +
          grid +
          '<path class="dash__area" d="' + area + '"/>' +
          '<path class="dash__line" d="' + inPath + '" vector-effect="non-scaling-stroke"/>' +
          '<path class="dash__line dash__line--out" d="' + path((d) => Number(d.out) || 0) + '" vector-effect="non-scaling-stroke"/>' +
        '</svg>';
      box.setAttribute('aria-label', winLabel + '输入（含缓存）与输出 token 趋势，峰值 ' + U.fmt.int(peak));

      const marks = n === 1 ? [0] : [0, Math.floor((n - 1) / 2), n - 1];
      axis.innerHTML = marks.map((i) => (
        '<span>' + U.esc(timeLabel(data[i].t, state.win)) + '</span>'
      )).join('');
      setText('dash-chart-note', '峰值 ' + U.fmt.int(peak) + ' tokens／时段 · 共 ' + U.fmt.int(data.length) + ' 个时段');
    }

    async function loadSeries() {
      try {
        const data = await A.apiGet('/api/stats/me?window=' + encodeURIComponent(state.win));
        state.series = (data && data.series) || [];
      } catch (err) {
        state.series = [];
        setText('dash-chart-note', errText(err));
      }
      renderChart();
    }

    function switchWindow(win) {
      if (!WIN_LABEL[win] || win === state.win) return;
      state.win = win;
      renderKpis();
      renderKeys();
      loadSeries();
    }

    /* ---------------- 积分 / 签到 ---------------- */
    function stopCountdown() {
      if (state.timer) {
        window.clearInterval(state.timer);
        state.timer = 0;
      }
    }

    function startCountdown(nextAt) {
      stopCountdown();
      const node = q('#dash-countdown');
      if (!node) return;
      if (!nextAt) { node.textContent = ''; return; }
      const tick = () => {
        const left = U.fmt.until(nextAt);
        if (!left.ms) {
          node.textContent = '现在可以签到了';
          stopCountdown();
          return;
        }
        node.textContent = '下次签到还有 ' + left.text;
      };
      tick();
      state.timer = window.setInterval(tick, 1000);
    }

    function renderCheckin(checkin) {
      const badge = q('#dash-checkin-badge');
      const btn = q('#dash-checkin');
      if (!checkin) { setText('dash-checkin-note', '签到信息读取失败'); return; }
      const available = !!checkin.available;
      if (badge) {
        badge.className = 'badge ' + (available ? 'badge--accent' : 'badge--muted');
        badge.textContent = available ? '可签到' : '已签到';
      }
      if (btn) {
        btn.disabled = !available;
        btn.textContent = available
          ? '每日签到 +' + checkin.rewardMin + '~' + checkin.rewardMax
          : '今日已签到';
      }
      setText('dash-checkin-note',
        '签到随机得 ' + checkin.rewardMin + '–' + checkin.rewardMax + ' 分；创建 Key ' +
        ((state.points && state.points.costs && state.points.costs.keyCreate) || 10) + ' 分，生成邀请码 ' +
        ((state.points && state.points.costs && state.points.costs.inviteCreate) || 100) + ' 分。');
      if (available) {
        stopCountdown();
        setText('dash-countdown', '');
      } else {
        startCountdown(checkin.nextCheckInAt);
      }
    }

    function renderPointsLog(log) {
      const host = q('#dash-points-log');
      if (!host) return;
      const rows = Array.isArray(log) ? log : [];
      if (!rows.length) {
        host.innerHTML = '<li class="tiny dim">暂无记录</li>';
        return;
      }
      host.innerHTML = rows.slice(0, 8).map((row) => {
        const delta = Number(row.delta) || 0;
        const label = LOG_REASON[row.reason] || String(row.reason || '变动');
        return '<li class="dash__log-row">' +
          '<span class="dash__log-what">' + U.esc(label) + '</span>' +
          '<span class="tiny dim">' + U.esc(U.fmt.dateTime(row.ts)) + '</span>' +
          '<b class="dash__log-delta nums ' + (delta >= 0 ? 'dash__log-delta--up' : 'dash__log-delta--down') + '">' +
            (delta >= 0 ? '+' : '−') + U.fmt.int(Math.abs(delta)) +
          '</b></li>';
      }).join('');
    }

    function renderPoints() {
      const p = state.points;
      setText('dash-points', p ? U.fmt.int(p.balance) : '—');
      renderCheckin(p && p.checkin);
      renderPointsLog(p && p.log);
    }

    async function loadPoints() {
      try {
        state.points = await A.apiGet('/api/points');
      } catch (err) {
        state.points = null;
        setText('dash-points', '—');
        renderCheckin(null);
      }
      renderPoints();
    }

    async function doCheckin() {
      const btn = q('#dash-checkin');
      if (!btn || btn.disabled) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>签到中';
      try {
        const r = await A.apiPost('/api/user/checkin', {});
        const gained = Number(r && r.points) || 0;
        U.toast('签到成功 +' + gained + ' 分', false, 'ok');
        if (r && r.nextCheckInAt) startCountdown(r.nextCheckInAt);
        // 积分、账号信息互不依赖：并行取回后再统一渲染，省掉 1 个 RTT
        const [, fresh] = await Promise.all([loadPoints(), ctx.refreshMe().catch(() => null)]);
        if (fresh) state.me = fresh;
        renderAccount();
        ctx.refreshShell();
      } catch (err) {
        if (err && (err.status === 429 || (err.data && err.data.error === 'cooldown'))) {
          U.toast('今天已经签到过了，明天再来', true);
          const nextAt = err.data && (err.data.nextCheckInAt || err.data.nextAt);
          if (nextAt) startCountdown(nextAt);
        } else {
          U.toast(errText(err), true);
        }
        loadPoints();
      }
    }

    async function redeem() {
      const input = q('#dash-redeem');
      const hint = q('#dash-redeem-hint');
      const btn = q('#dash-redeem-btn');
      const code = String((input && input.value) || '').trim();
      if (!code) {
        if (input) input.focus();
        U.toast('请输入兑换码', true);
        return;
      }
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>';
      try {
        const r = await A.apiPost('/api/points/redeem', { code: code });
        if (hint) { hint.className = 'tiny mt-2 mb-0 accent'; hint.textContent = '兑换成功 +' + U.fmt.int(r.amount) + ' 分，当前余额 ' + U.fmt.int(r.balance); }
        input.value = '';
        U.toast('兑换成功 +' + U.fmt.int(r.amount) + ' 分', false, 'ok');
        const [, fresh] = await Promise.all([loadPoints(), ctx.refreshMe().catch(() => null)]);
        if (fresh) state.me = fresh;
        ctx.refreshShell();
      } catch (err) {
        if (hint) { hint.className = 'tiny mt-2 mb-0 danger'; hint.textContent = errText(err); }
        U.toast(errText(err), true);
      }
      btn.disabled = false;
      btn.textContent = '兑换';
    }

    /* ---------------- Key 概览 ---------------- */
    function renderKeys() {
      const host = q('#dash-keys');
      if (!host) return;
      if (!state.keys.length) {
        host.innerHTML =
          '<div class="empty"><p class="mb-0">还没有 Key。建一条 Key，就能把上游模型借给别人用。</p>' +
          '<a class="btn btn--sm btn--primary" href="/keys#create">新建 Key</a></div>';
        return;
      }
      const topic = state.overview && state.overview.keys ? state.overview.keys : {};
      host.innerHTML = state.keys.slice(0, 6).map((k) => {
        const stat = (topic[k.id] && topic[k.id][state.win]) || null;
        const tokens = stat ? (Number(stat.in) || 0) + (Number(stat.out) || 0) + (Number(stat.cache) || 0) : 0;
        const left = k.expiresAt ? U.fmt.until(k.expiresAt) : { text: '永久', ms: 1 };
        const expired = k.expiresAt && !left.ms;
        return '<a class="dash__key" href="/keys" data-soft-id="' + U.esc(k.id) + '">' +
          '<span class="dash__key-head">' +
            '<span class="strong">' + U.esc(k.note || k.id) + '</span>' +
            '<span class="badge badge--muted">' + U.esc(String(k.protocolFormat || 'openai').toUpperCase()) + '</span>' +
          '</span>' +
          '<span class="dash__key-tokens nums" data-soft="tokens">' + U.fmt.compact(tokens) + '<em> tokens</em></span>' +
          '<span class="tiny ' + (expired ? 'danger' : 'dim') + '" data-soft="exp">' +
            U.esc(expired ? '已过期' : (k.expiresAt ? '剩 ' + left.text : '永久有效')) +
          '</span></a>';
      }).join('');
    }

    async function loadKeys() {
      try {
        const data = await A.apiGet('/api/keys');
        state.keys = (data && data.keys) || [];
      } catch (err) {
        state.keys = [];
        const host = q('#dash-keys');
        if (host) host.innerHTML = '<p class="small danger mb-0">' + U.esc(errText(err)) + '</p>';
        return;
      }
      renderKeys();
    }

    /* 软刷新：只改 Key 卡片里的 tokens 数字与剩余时间，卡片节点与顺序都不动；
       条数/顺序变了（新建、删除）返回 false，交给 renderKeys() 整块重建。 */
    function softKeys() {
      const host = q('#dash-keys');
      if (!host) return false;
      const list = state.keys.slice(0, 6);
      const nodes = U.softRows(host, '.dash__key[data-soft-id]', list, (k) => k.id);
      if (!nodes) return false;
      const topic = state.overview && state.overview.keys ? state.overview.keys : {};
      for (let i = 0; i < nodes.length; i += 1) {
        const k = list[i];
        const stat = (topic[k.id] && topic[k.id][state.win]) || null;
        const tokens = stat ? (Number(stat.in) || 0) + (Number(stat.out) || 0) + (Number(stat.cache) || 0) : 0;
        const left = k.expiresAt ? U.fmt.until(k.expiresAt) : { text: '永久', ms: 1 };
        const expired = k.expiresAt && !left.ms;
        if (!U.softHTML(nodes[i], 'tokens', U.fmt.compact(tokens) + '<em> tokens</em>')) return false;
        const expEl = nodes[i].querySelector('[data-soft="exp"]');
        if (!expEl) return false;
        expEl.className = 'tiny ' + (expired ? 'danger' : 'dim');
        expEl.textContent = expired ? '已过期' : (k.expiresAt ? '剩 ' + left.text : '永久有效');
      }
      return true;
    }

    async function refreshKeysSoft() {
      let data;
      try {
        data = await A.apiGet('/api/keys');
      } catch (err) {
        return;
      }
      state.keys = (data && data.keys) || [];
      if (!softKeys()) renderKeys();
    }

    /* ---------------- 访问令牌 ---------------- */
    function scopeChips(scopes) {
      const list = Array.isArray(scopes) ? scopes : [];
      if (!list.length) return '<span class="tiny dim">—</span>';
      return list.map((s) => '<span class="scope-chip">' + U.esc(s) + '</span>').join(' ');
    }

    function renderTokens() {
      const body = q('#dash-tokens');
      if (!body) return;
      if (!state.tokens.length) {
        body.innerHTML = cell(5, '还没有访问令牌。需要给脚本调用接口时，再建一枚。');
        return;
      }
      body.innerHTML = state.tokens.map((t) => {
        const state2 = t.expired
          ? '<span class="badge badge--danger">已过期</span>'
          : '<span class="badge badge--accent">有效</span>';
        return '<tr data-soft-id="' + U.esc(t.tid) + '">' +
          '<td data-label="标识"><span class="mono small">…' + U.esc(t.tail) + '</span>' +
            (t.label ? '<div class="tiny dim">' + U.esc(t.label) + '</div>' : '') +
            (t.current ? '<div class="tiny accent">当前会话</div>' : '') +
            '<div class="tiny dim mono">' + U.esc(t.tid) + '</div></td>' +
          '<td data-label="权限"><div class="pill-row">' + scopeChips(t.scopes) + '</div></td>' +
          '<td data-label="创建" class="small dim">' + U.esc(U.fmt.date(t.createdAt)) + '</td>' +
          '<td data-label="到期"><span data-soft="state">' + state2 + '</span>' +
            '<div class="tiny dim" data-soft="exp">' + U.esc(t.expiresAt ? U.fmt.dateTime(t.expiresAt) : '—') + '</div></td>' +
          '<td data-label="操作" class="actions">' +
            '<button class="btn btn--sm btn--ghost" type="button" data-token-scopes="' + U.esc(t.tid) + '">权限</button>' +
            '<button class="btn btn--sm btn--danger" type="button" data-token-del="' + U.esc(t.tid) + '">撤销</button>' +
          '</td></tr>';
      }).join('');
    }

    // 软刷新：令牌表只改到期状态与时间，行节点不动
    function softTokens() {
      const body = q('#dash-tokens');
      if (!body) return false;
      const list = state.tokens || [];
      const nodes = U.softRows(body, 'tr[data-soft-id]', list, (t) => t.tid);
      if (!nodes) return false;
      for (let i = 0; i < nodes.length; i += 1) {
        const t = list[i];
        const badge = '<span class="badge badge--' + (t.expired ? 'danger' : 'accent') + '">' +
          (t.expired ? '已过期' : '有效') + '</span>';
        if (!U.softHTML(nodes[i], 'state', badge)) return false;
        if (!U.softText(nodes[i], 'exp', t.expiresAt ? U.fmt.dateTime(t.expiresAt) : '—')) return false;
      }
      return true;
    }

    async function refreshTokensSoft() {
      let data;
      try {
        data = await A.apiGet('/api/auth/tokens');
      } catch (err) {
        return;
      }
      state.tokens = (data && data.tokens) || [];
      if (!softTokens()) renderTokens();
    }

    async function loadTokens() {
      try {
        const data = await A.apiGet('/api/auth/tokens');
        state.tokens = (data && data.tokens) || [];
      } catch (err) {
        state.tokens = [];
        const body = q('#dash-tokens');
        if (body) body.innerHTML = cell(5, errText(err), 'small danger');
        return;
      }
      renderTokens();
    }

    function scopeChecks(selected) {
      const on = Array.isArray(selected) ? selected : SCOPES.map((s) => s.id);
      return SCOPES.map((s) => (
        '<label class="checkbox"><input type="checkbox" value="' + s.id + '"' +
        (on.indexOf(s.id) !== -1 ? ' checked' : '') + '><span>' + s.label +
        ' <span class="tiny dim mono">' + s.id + '</span></span></label>'
      )).join('');
    }

    function readScopes(scope) {
      return Array.prototype.slice.call((scope || document).querySelectorAll('input[type="checkbox"]:checked'))
        .map((n) => n.value);
    }

    function openTokenCreate() {
      const body = document.createElement('div');
      body.innerHTML =
        '<form class="stack" id="tk-form" novalidate>' +
          '<label class="field"><span class="field__label">备注</span>' +
            '<input class="input" id="tk-label" autocomplete="off" maxlength="40" placeholder="例如：手机端只读"></label>' +
          '<label class="field"><span class="field__label">有效期</span>' +
            '<select class="select" id="tk-ttl">' +
              '<option value="24">1 天</option><option value="168" selected>7 天</option>' +
              '<option value="720">30 天</option></select></label>' +
          '<div class="field"><span class="field__label">权限</span>' +
            '<div class="dash__scopes">' + scopeChecks(null) + '</div>' +
            '<span class="field__hint">只勾选这个程序真正需要的权限。</span></div>' +
          '<p class="msg" id="tk-msg"></p>' +
          '<div class="row row--end">' +
            '<button class="btn btn--ghost" type="button" id="tk-cancel">取消</button>' +
            '<button class="btn btn--primary" type="submit" id="tk-create">创建令牌</button>' +
          '</div>' +
        '</form>';
      const modal = U.modal({ title: '创建访问令牌', subtitle: '明文只显示这一次', content: body, wide: true });
      const form = body.querySelector('#tk-form');
      const msg = body.querySelector('#tk-msg');
      const submit = body.querySelector('#tk-create');
      body.querySelector('#tk-cancel').onclick = () => modal.close();

      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const scopes = readScopes(body);
        if (!scopes.length) { msg.className = 'msg is-error'; msg.textContent = '至少勾选一项权限'; return; }
        submit.disabled = true;
        submit.innerHTML = '<span class="spin"></span>创建中';
        A.apiPost('/api/auth/tokens', {
          label: body.querySelector('#tk-label').value.trim(),
          ttlHours: Number(body.querySelector('#tk-ttl').value) || 168,
          scopes: scopes
        }).then((data) => {
          const panel = modal.panel;
          while (panel.firstChild) panel.removeChild(panel.firstChild);
          panel.insertAdjacentHTML('beforeend',
            '<div class="card__head"><div><h3 class="card__title">令牌已创建</h3>' +
            '<p class="card__sub">关掉这个窗口后就再也看不到明文了，请现在复制。</p></div>' +
            '<button class="btn btn--sm" type="button" data-close>关闭</button></div>' +
            '<div class="code"><span class="mono">' + U.esc(data.token) + '</span>' +
            '<button class="btn btn--sm btn--primary code__copy" type="button" data-copy>复制</button></div>' +
            '<p class="tiny dim mt-3 mb-0">到期：' + U.esc(data.expiresAt ? U.fmt.dateTime(data.expiresAt) : '—') +
            ' · 权限：' + U.esc((data.scopes || []).join('、')) + '</p>');
          panel.querySelector('[data-close]').onclick = () => modal.close();
          panel.querySelector('[data-copy]').onclick = () => U.copy(data.token, '令牌已复制');
          loadTokens();
        }).catch((err) => {
          submit.disabled = false;
          submit.textContent = '创建令牌';
          msg.className = 'msg is-error';
          msg.textContent = errText(err);
        });
      });
    }

    function openTokenScopes(tid) {
      const token = state.tokens.filter((t) => t.tid === tid)[0];
      if (!token) return;
      const body = document.createElement('div');
      body.innerHTML =
        '<p class="small dim mb-4">令牌 …' + U.esc(token.tail) + ' · 修改后对该令牌立即生效。</p>' +
        '<div class="dash__scopes">' + scopeChecks(token.scopes) + '</div>' +
        '<p class="msg" id="ts-msg"></p>' +
        '<div class="row row--end">' +
          '<button class="btn btn--ghost" type="button" data-cancel>取消</button>' +
          '<button class="btn btn--primary" type="button" data-save>保存权限</button>' +
        '</div>';
      const modal = U.modal({ title: '管理令牌权限', content: body });
      const msg = body.querySelector('#ts-msg');
      body.querySelector('[data-cancel]').onclick = () => modal.close();
      const save = body.querySelector('[data-save]');
      save.onclick = () => {
        const scopes = readScopes(body);
        if (!scopes.length) { msg.className = 'msg is-error'; msg.textContent = '至少勾选一项权限'; return; }
        save.disabled = true;
        save.innerHTML = '<span class="spin"></span>保存中';
        A.apiPatch('/api/auth/tokens/' + encodeURIComponent(tid), { scopes: scopes }).then(() => {
          modal.close();
          U.toast('权限已更新', false, 'ok');
          loadTokens();
        }).catch((err) => {
          save.disabled = false;
          save.textContent = '保存权限';
          msg.className = 'msg is-error';
          msg.textContent = errText(err);
        });
      };
    }

    function revokeToken(tid) {
      confirmBox({
        title: '撤销令牌',
        text: '撤销后这枚令牌立即失效，正在使用它的程序会收到 401。此操作不可恢复。',
        okText: '撤销',
        onOk: () => {
          A.apiDelete('/api/auth/tokens/' + encodeURIComponent(tid)).then(() => {
            U.toast('令牌已撤销', false, 'ok');
            loadTokens();
          }).catch((err) => U.toast(errText(err), true));
        }
      });
    }

    /* ---------------- 邀请码 ---------------- */
    function inviteState(inv) {
      if (inv.used) return { cls: 'badge--muted', label: '已使用' };
      if (inv.expired) return { cls: 'badge--danger', label: '已过期' };
      return { cls: 'badge--accent', label: '可用' };
    }

    // 带参注册链接：打开后 /register 会自动填入邀请码
    function inviteLink(code) {
      return window.location.origin + '/register?aff=' + encodeURIComponent(code);
    }

    function renderInvites() {
      const body = q('#dash-invites');
      if (!body) return;
      if (!state.invites.length) {
        body.innerHTML = cell(5, '还没有邀请码。生成一枚，把它和注册链接一起发给对方。');
        return;
      }
      body.innerHTML = state.invites.map((inv) => {
        const st = inviteState(inv);
        const usable = !inv.used && !inv.expired;
        return '<tr data-soft-id="' + U.esc(inv.code) + '">' +
          '<td data-label="邀请码"><span class="mono small break">' + U.esc(inv.code) + '</span>' +
            '<div class="tiny dim">' + U.esc(U.fmt.dateTime(inv.createdAt)) + '</div></td>' +
          '<td data-label="来源" class="small dim">' + U.esc(inv.source === 'admin' ? '管理员' : '积分兑换') + '</td>' +
          '<td data-label="状态"><span class="badge ' + st.cls + '" data-soft="state">' + U.esc(st.label) + '</span>' +
            (inv.used && inv.usedAt ? '<div class="tiny dim" data-soft="used">' + U.esc(U.fmt.dateTime(inv.usedAt)) + '</div>' : '') + '</td>' +
          '<td data-label="到期" class="small dim">' + U.esc(inv.expiresAt ? U.fmt.dateTime(inv.expiresAt) : '—') + '</td>' +
          '<td data-label="操作" class="actions">' +
            (usable ? '<button class="btn btn--sm btn--primary" type="button" data-invite-link="' + U.esc(inv.code) + '">复制链接</button>' : '') +
            (usable ? '<button class="btn btn--sm btn--ghost" type="button" data-invite-copy="' + U.esc(inv.code) + '">复制码</button>' : '') +
            '<button class="btn btn--sm btn--danger" type="button" data-invite-del="' + U.esc(inv.code) + '">撤销</button>' +
          '</td></tr>';
      }).join('');
    }

    // 软刷新：邀请码表只改状态徽章；已使用/可用状态变化会牵动操作列，交给整页重建
    function softInvites() {
      const body = q('#dash-invites');
      if (!body) return false;
      const list = state.invites || [];
      const nodes = U.softRows(body, 'tr[data-soft-id]', list, (inv) => inv.code);
      if (!nodes) return false;
      for (let i = 0; i < nodes.length; i += 1) {
        const inv = list[i];
        const st = inviteState(inv);
        const badge = nodes[i].querySelector('[data-soft="state"]');
        if (!badge) return false;
        const usedNow = !!(inv.used && inv.usedAt);
        if (!!nodes[i].querySelector('[data-soft="used"]') !== usedNow) return false;
        const usable = !inv.used && !inv.expired;
        if (!!nodes[i].querySelector('[data-invite-copy]') !== usable) return false;
        badge.className = 'badge ' + st.cls;
        badge.textContent = st.label;
      }
      return true;
    }

    async function refreshInvitesSoft() {
      let data;
      try {
        data = await A.apiGet('/api/invites/mine');
      } catch (err) {
        return;
      }
      state.invites = (data && data.invites) || [];
      if (!softInvites()) renderInvites();
    }

    async function loadInvites() {
      try {
        const data = await A.apiGet('/api/invites/mine');
        state.invites = (data && data.invites) || [];
      } catch (err) {
        state.invites = [];
        const body = q('#dash-invites');
        if (body) body.innerHTML = cell(5, errText(err), 'small danger');
        return;
      }
      renderInvites();
    }

    async function createInvite() {
      const btn = q('#dash-invite-new');
      const ttl = q('#dash-invite-ttl');
      if (!btn) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>生成中';
      try {
        const data = await A.apiPost('/api/invites', { ttlHours: Number(ttl && ttl.value) || 72 });
        const code = data && data.invite ? data.invite.code : '';
        if (code) U.copy(inviteLink(code), '邀请链接已复制');
        U.toast('邀请码已生成，链接已复制', false, 'ok');
        // 三个刷新互不依赖：并行完成后再统一刷新外壳
        const [, , fresh] = await Promise.all([
          loadInvites(),
          loadPoints(),
          ctx.refreshMe().catch(() => null),
        ]);
        if (fresh) state.me = fresh;
        ctx.refreshShell();
      } catch (err) {
        U.toast(errText(err), true);
      }
      btn.disabled = false;
      btn.textContent = '生成邀请码';
    }

    function revokeInvite(code) {
      confirmBox({
        title: '撤销邀请码',
        text: '撤销后这枚邀请码立即作废，已经用它注册的账号不受影响。',
        okText: '撤销',
        onOk: () => {
          A.apiDelete('/api/invites/' + encodeURIComponent(code)).then(() => {
            U.toast('邀请码已撤销', false, 'ok');
            loadInvites();
          }).catch((err) => U.toast(errText(err), true));
        }
      });
    }

    /* ---------------- 事件绑定 ---------------- */
    const segItems = Array.prototype.slice.call(root.querySelectorAll('#dash-window .seg__item'));
    segItems.forEach((btn) => {
      btn.addEventListener('click', () => {
        segItems.forEach((b) => b.setAttribute('aria-selected', 'false'));
        btn.setAttribute('aria-selected', 'true');
        switchWindow(btn.getAttribute('data-value'));
      });
    });

    const checkinBtn = q('#dash-checkin');
    if (checkinBtn) checkinBtn.addEventListener('click', doCheckin);

    const redeemBtn = q('#dash-redeem-btn');
    if (redeemBtn) redeemBtn.addEventListener('click', redeem);
    const redeemInput = q('#dash-redeem');
    if (redeemInput) {
      redeemInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); redeem(); }
      });
    }

    const profileBtn = q('#dash-profile');
    if (profileBtn) profileBtn.addEventListener('click', openProfile);
    const emailBtn = q('#dash-email-manage');
    if (emailBtn) emailBtn.addEventListener('click', openEmailManage);
    const logoutBtn = q('#dash-logout');
    if (logoutBtn) logoutBtn.addEventListener('click', logout);

    const tokenNew = q('#dash-token-new');
    if (tokenNew) tokenNew.addEventListener('click', openTokenCreate);
    const tokenBody = q('#dash-tokens');
    if (tokenBody) {
      tokenBody.addEventListener('click', (ev) => {
        const edit = ev.target.closest('[data-token-scopes]');
        if (edit) { openTokenScopes(edit.getAttribute('data-token-scopes')); return; }
        const del = ev.target.closest('[data-token-del]');
        if (del) revokeToken(del.getAttribute('data-token-del'));
      });
    }

    const inviteNew = q('#dash-invite-new');
    if (inviteNew) inviteNew.addEventListener('click', createInvite);
    const inviteBody = q('#dash-invites');
    if (inviteBody) {
      inviteBody.addEventListener('click', (ev) => {
        const link = ev.target.closest('[data-invite-link]');
        if (link) {
          U.copy(inviteLink(link.getAttribute('data-invite-link')), '邀请链接已复制');
          return;
        }
        const cp = ev.target.closest('[data-invite-copy]');
        if (cp) {
          U.copy(cp.getAttribute('data-invite-copy'), '邀请码已复制');
          return;
        }
        const del = ev.target.closest('[data-invite-del]');
        if (del) revokeInvite(del.getAttribute('data-invite-del'));
      });
    }

    /* ---------------- 实时事件（SSE）：用量变化被动刷新，不靠轮询 ---------------- */
    let liveTimer = 0;
    const offLive = (window.VeilEvents
      ? window.VeilEvents.on('stats', () => {
        window.clearTimeout(liveTimer);
        liveTimer = window.setTimeout(() => {
          if (!root.isConnected) return;
          loadOverview();
          loadSeries();
        }, 1200);
      })
      : () => {});

    // Key / 积分 / 邀请码有变化（新建 Key 扣积分、别的标签页签到兑换）时，就地更新数字与状态，
    // 不重建卡片与表格行（结构真变了才由各 refresh*Soft 退回整页渲染）。
    let liveDataTimer = 0;
    const offLiveData = (window.VeilEvents
      ? window.VeilEvents.on('keys', () => {
        window.clearTimeout(liveDataTimer);
        liveDataTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          refreshKeysSoft();
          loadPoints();
          refreshInvitesSoft();
        }, 600);
      })
      : () => {});
    let liveAccountTimer = 0;
    const offLiveAccount = (window.VeilEvents
      ? window.VeilEvents.on('account', () => {
        window.clearTimeout(liveAccountTimer);
        liveAccountTimer = window.setTimeout(() => {
          if (!root.isConnected || document.hidden) return;
          loadPoints();
          refreshInvitesSoft();
          refreshTokensSoft();
        }, 600);
      })
      : () => {});

    /* ---------------- 启动 ---------------- */
    renderAccount();
    renderKpis();
    loadOverview();
    loadSeries();
    loadPoints();
    loadKeys();
    loadTokens();
    loadInvites();

    return function cleanup() {
      window.clearTimeout(liveTimer);
      window.clearTimeout(liveDataTimer);
      window.clearTimeout(liveAccountTimer);
      offLive();
      offLiveData();
      offLiveAccount();
      stopCountdown();
      (kpiCancels || []).forEach((cancel) => { if (typeof cancel === 'function') cancel(); });
      kpiCancels = [];
    };
  }
};