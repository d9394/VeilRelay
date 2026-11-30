/* 找回密码（SPA 视图）—— 邮箱验证码 → 设置新密码
   前置条件：管理员已在后台配置 SMTP 且账号绑定过邮箱。
   安全约定：站点未开启发信时直接给出提示，不发请求；错误一律显示通用文案，不区分账号是否存在。 */

const A = window.VeilAPI;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 8;

const ERR = {
  invalid_email: '邮箱格式不正确',
  email_code_invalid: '验证码不正确或已过期，请重新发送',
  email_code_required: '请填写邮箱验证码',
  email_code_cooldown: '验证码已发送，请稍后再点发送',
  too_many_email_codes: '该邮箱今日发送次数过多，请稍后再试',
  mail_not_configured: '站点尚未配置发信服务，请联系管理员',
  smtp_error: '发信服务暂时不可用，请联系管理员',
  password_too_short: '新密码至少 8 位',
  password_too_long: '新密码太长',
  password_mismatch: '两次输入的新密码不一致',
  captcha_invalid: '人机验证答案不正确，请重新计算',
  rate_limited: '操作过于频繁，请稍后再试'
};

function describe(err) {
  if (!err) return '操作失败，请稍后再试';
  const code = err.code || (err.data && err.data.error) || '';
  if (code && ERR[code]) return ERR[code];
  return err.message || '操作失败，请稍后再试';
}

function retryAfterOf(err) {
  const d = (err && err.data) || {};
  const n = Number(d.retryAfter);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 60;
}

export default {
  title: '找回密码',
  css: 'reset',

  async mount(root, ctx) {
    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = window.VeilIcons.get(n.getAttribute('data-icon'), 15);
    });

    // 已登录的人不需要找回密码，直接回控制台改密码
    if (ctx.me || A.getToken()) {
      ctx.navigate('/dashboard', { replace: true });
      return () => {};
    }

    const q = (sel) => root.querySelector(sel);
    const loading = q('#reset-loading');
    const form = q('#form-reset');
    const offBox = q('#reset-off');
    const offText = q('#reset-off-text');
    const msg = q('#reset-msg');
    const submitBtn = q('#reset-submit');
    const emailEl = q('#reset-email');
    const emailHint = q('#reset-email-hint');
    const codeEl = q('#reset-code');
    const sendBtn = q('#reset-send');
    const passEl = q('#reset-password');
    const confirmEl = q('#reset-confirm');
    const capQ = q('#reset-captcha-q');
    const capA = q('#reset-captcha-a');
    const capBtn = q('#reset-captcha-refresh');

    let captchaState = null;
    let captchaSeq = 0;
    let busy = false;
    let dead = false;
    let codeTimer = 0;
    const timers = [];

    function setMsg(text, kind) {
      if (!msg) return;
      msg.textContent = text || '';
      msg.className = 'msg' + (kind ? ' is-' + kind : '');
    }

    function setHint(text, isError) {
      if (!emailHint) return;
      emailHint.textContent = text || '';
      emailHint.className = 'field__hint' + (isError ? ' danger' : '');
    }

    function startCodeCooldown(secs) {
      if (!sendBtn) return;
      let left = Math.max(1, Number(secs) || 60);
      if (codeTimer) clearInterval(codeTimer);
      sendBtn.disabled = true;
      sendBtn.textContent = '重发（' + left + 's）';
      codeTimer = setInterval(() => {
        left -= 1;
        if (dead || left <= 0) {
          clearInterval(codeTimer);
          codeTimer = 0;
          if (!dead && sendBtn.isConnected) {
            sendBtn.disabled = false;
            sendBtn.textContent = '发送验证码';
          }
          return;
        }
        sendBtn.textContent = '重发（' + left + 's）';
      }, 1000);
      timers.push(codeTimer);
    }

    function loadCaptcha() {
      const seq = ++captchaSeq;
      captchaState = null;
      if (capQ) {
        capQ.textContent = '加载中…';
        capQ.classList.add('is-busy');
      }
      if (capBtn) capBtn.disabled = true;
      return A.apiGet('/api/auth/captcha', { noAuthRedirect: true })
        .then((data) => {
          if (dead || seq !== captchaSeq) return;
          captchaState = data && data.captchaId ? data : null;
          if (capQ) capQ.textContent = (data && data.question) || '—';
          if (capA) capA.value = '';
        })
        .catch(() => {
          if (dead || seq !== captchaSeq) return;
          if (capQ) capQ.textContent = '验证码加载失败';
        })
        .then(() => {
          if (capQ) capQ.classList.remove('is-busy');
          if (capBtn && !dead) capBtn.disabled = false;
        });
    }

    async function sendCode() {
      if (busy || dead || !sendBtn || sendBtn.disabled) return;
      const email = String((emailEl && emailEl.value) || '').trim();
      const answer = String((capA && capA.value) || '').trim();
      if (!EMAIL_RE.test(email)) {
        setHint('请先填写有效的邮箱地址', true);
        if (emailEl) emailEl.focus();
        return;
      }
      if (!captchaState || !/^\d+$/.test(answer)) {
        setHint('请先完成上方的人机验证', true);
        if (capA) capA.focus();
        return;
      }

      busy = true;
      sendBtn.disabled = true;
      sendBtn.innerHTML = '<span class="spin"></span>发送中';
      setHint('正在发送…');
      try {
        const r = await A.apiPost('/api/auth/email/code', {
          purpose: 'reset',
          email,
          captchaId: captchaState.captchaId,
          captchaAnswer: Number(answer)
        }, { noAuthRedirect: true });
        busy = false;
        sendBtn.disabled = false;
        sendBtn.textContent = '发送验证码';
        if (r && r.sent === false) {
          setHint('如果这个邮箱绑定了账号，验证码已经发出；没收到就检查一下邮箱是否绑定过。', true);
        } else {
          setHint('验证码已发到 ' + email + '，10 分钟内有效。');
          startCodeCooldown((r && r.resendAfter) || 60);
          if (codeEl) codeEl.focus();
        }
      } catch (err) {
        busy = false;
        sendBtn.disabled = false;
        sendBtn.textContent = '发送验证码';
        setHint(describe(err), true);
        if (err && err.status === 429) startCodeCooldown(retryAfterOf(err));
        loadCaptcha();
      }
    }

    async function onSubmit(ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      if (busy || dead) return;

      const email = String((emailEl && emailEl.value) || '').trim();
      const code = String((codeEl && codeEl.value) || '').trim();
      const password = String((passEl && passEl.value) || '');
      const confirm = String((confirmEl && confirmEl.value) || '');

      if (!EMAIL_RE.test(email)) {
        setMsg('请填写有效的邮箱地址', 'error');
        if (emailEl) emailEl.focus();
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        setMsg('请填写 6 位邮箱验证码', 'error');
        if (codeEl) codeEl.focus();
        return;
      }
      if (password.length < PASSWORD_MIN) {
        setMsg('新密码至少 8 位', 'error');
        if (passEl) passEl.focus();
        return;
      }
      if (password !== confirm) {
        setMsg('两次输入的新密码不一致', 'error');
        if (confirmEl) confirmEl.focus();
        return;
      }

      busy = true;
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="spin"></span>提交中';
      setMsg('');
      try {
        const r = await A.apiPost('/api/auth/password/reset', {
          email,
          emailCode: code,
          newPassword: password,
          confirmPassword: confirm
        }, { noAuthRedirect: true });
        busy = false;
        form.hidden = true;
        setMsg('密码已重置' + (r && r.username ? '（账号 ' + r.username + '）' : '') + '，正在跳转到登录页…', 'ok');
        window.setTimeout(() => {
          if (!dead) ctx.navigate('/login');
        }, 1600);
      } catch (err) {
        busy = false;
        submitBtn.disabled = false;
        submitBtn.textContent = '重置密码';
        setMsg(describe(err), 'error');
      }
    }

    function onRefresh(ev) {
      if (ev) ev.preventDefault();
      loadCaptcha();
    }

    form.addEventListener('submit', onSubmit);
    if (sendBtn) sendBtn.addEventListener('click', sendCode);
    if (capBtn) capBtn.addEventListener('click', onRefresh);

    // 站点未开启发信：直接说明原因，不发请求
    try {
      const probe = await A.apiGet('/api/auth/register-admin', { noAuthRedirect: true });
      if (dead) return () => {};
      loading.hidden = true;
      if (!probe || probe.mailEnabled !== true) {
        if (offBox) offBox.hidden = false;
        if (offText && probe && probe.needsInit) {
          offText.textContent = '站点还没有创建管理员账号，请先完成初始化。';
        }
        return cleanup;
      }
      form.hidden = false;
      loadCaptcha();
      if (emailEl) emailEl.focus();
    } catch (err) {
      loading.hidden = true;
      if (offBox) offBox.hidden = false;
      if (offText) offText.textContent = '无法连接服务：' + describe(err);
    }

    function cleanup() {
      dead = true;
      timers.forEach((t) => clearInterval(t));
      timers.length = 0;
      form.removeEventListener('submit', onSubmit);
      if (sendBtn) sendBtn.removeEventListener('click', sendCode);
      if (capBtn) capBtn.removeEventListener('click', onRefresh);
    }

    return cleanup;
  }
};
