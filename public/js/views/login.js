/* 登录页（SPA 视图）
   两种方式：
     1. 密码登录 —— 账号标识可以是用户名，也可以是已绑定的邮箱；提交前必须先过人机验证
        （与注册、找回密码同一套：点复选框 → 浏览器解工作量证明 → 答案自动填进隐藏输入框）；
     2. 邮箱验证码登录 —— 先过人机验证，再发 6 位验证码，免密码登录。
   两条路径都回 /api/auth/login（或 /api/auth/login/email），拿到的是同一个网页会话。 */

const A = window.VeilAPI;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ERR = {
  invalid_credentials: '用户名/邮箱或密码错误',
  invalid_email: '邮箱格式不正确',
  email_code_invalid: '验证码不正确或已过期，请重新发送',
  email_code_cooldown: '刚发过一封，请稍后再点发送',
  too_many_email_codes: '这个邮箱发送次数过多，请稍后再试',
  mail_not_configured: '站点没有开启邮箱登录，请用密码登录',
  smtp_error: '发信服务暂时不可用，请用密码登录',
  captcha_invalid: '人机验证答案不正确，请重新计算',
  rate_limited: '操作过于频繁，请稍后再试'
};

function describe(err) {
  if (!err) return '操作失败';
  const code = err.code || (err.data && err.data.error) || '';
  if (code && ERR[code]) return ERR[code];
  if (err.status === 401) return ERR.invalid_credentials;
  return err.message || '登录失败';
}

function retryAfterOf(err) {
  const d = (err && err.data) || {};
  const n = Number(d.retryAfter);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 60;
}

export default {
  title: '登录',
  css: 'login',

  mount(root, ctx) {
    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = window.VeilIcons.get(n.getAttribute('data-icon'), 17);
    });

    const q = (sel) => root.querySelector(sel);
    const modeWrap = q('#login-mode');
    const formPass = q('#form-login');
    const formCode = q('#form-login-code');
    const msgPass = q('#msg');
    const msgCode = q('#login-code-msg');
    const submitPass = q('#submit');
    const submitCode = q('#login-code-submit');
    const userEl = q('#username');
    const passEl = q('#password');
    const emailEl = q('#login-email');
    const codeEl = q('#login-code');
    const sendBtn = q('#login-send');
    const emailHint = q('#login-email-hint');
    const capQ = q('#login-captcha-q');
    const capA = q('#login-captcha-a');
    const capBtn = q('#login-captcha-refresh');
    const pwCapQ = q('#login-pw-captcha-q');
    const pwCapA = q('#login-pw-captcha-a');
    const pwCapBtn = q('#login-pw-captcha-refresh');

    let mode = 'password';
    let captchaState = null;
    let captchaSeq = 0;
    let pwCaptcha = null;
    let pwCaptchaSeq = 0;
    let codeTimer = 0;
    let busy = false;
    let dead = false;

    // 已登录：不再展示登录页，直接去目标页
    if (ctx.me || A.getToken()) {
      ctx.navigate(nextUrl(ctx), { replace: true });
      return () => {};
    }

    function nextUrl(c) {
      const raw = (c && c.query && c.query.get('next')) || '';
      if (!raw) return '/dashboard';
      try {
        const u = new URL(raw, window.location.origin);
        if (u.origin !== window.location.origin) return '/dashboard';
        return u.pathname + u.search + u.hash;
      } catch (e) {
        return '/dashboard';
      }
    }

    function setMsg(node, text, kind) {
      if (!node) return;
      node.textContent = text || '';
      node.className = 'msg' + (kind ? ' is-' + kind : '');
    }

    function setHint(text, isError) {
      if (!emailHint) return;
      emailHint.textContent = text || '';
      emailHint.className = 'field__hint' + (isError ? ' danger' : '');
    }

    // 登录方式切换：同一时刻只允许一套表单可见。
// 除了 hidden 属性（依赖全局 [hidden] CSS），再显式写内联 display，
// 这样即使浏览器缓存了旧样式表，也不会出现两套表单同时显示。
    function showForm(node, on) {
      if (!node) return;
      node.hidden = !on;
      node.style.display = on ? '' : 'none';
    }

    function applyMode() {
      if (modeWrap) {
        Array.prototype.forEach.call(modeWrap.querySelectorAll('.seg__item'), (b) => {
          b.setAttribute('aria-selected', b.getAttribute('data-mode') === mode ? 'true' : 'false');
        });
      }
      showForm(formPass, mode === 'password');
      showForm(formCode, mode === 'code');
    }

    function switchMode(next) {
      if (next !== 'password' && next !== 'code') return;
      mode = next;
      applyMode();
      setMsg(msgPass, '');
      setMsg(msgCode, '');
      if (mode === 'code') {
        if (emailEl && !emailEl.value && userEl && EMAIL_RE.test(String(userEl.value || '').trim())) {
          emailEl.value = String(userEl.value).trim(); // 顺手带走上一个表单里填的邮箱
        }
        if (!captchaState) loadCaptcha();
        if (emailEl) emailEl.focus();
      } else if (userEl) {
        if (!pwCaptcha) loadPwCaptcha();
        userEl.focus();
      }
    }

    function startCooldown(secs) {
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

    /* 密码登录的人机验证：取挑战 → pow-autowire 自动解 PoW 并填隐藏答案框。
       挑战 5 分钟内有效；点「我不是机器人」= 换一道新的。 */
    function loadPwCaptcha() {
      const seq = ++pwCaptchaSeq;
      pwCaptcha = null;
      if (pwCapQ) {
        pwCapQ.textContent = '加载中…';
        pwCapQ.classList.add('is-busy');
      }
      if (pwCapBtn) pwCapBtn.disabled = true;
      return A.apiGet('/api/auth/captcha', { noAuthRedirect: true })
        .then((data) => {
          if (dead || seq !== pwCaptchaSeq) return;
          pwCaptcha = data && data.captchaId ? data : null;
          if (pwCapQ) pwCapQ.textContent = (data && data.question) || '—';
          if (pwCapA) pwCapA.value = '';
        })
        .catch(() => {
          if (dead || seq !== pwCaptchaSeq) return;
          if (pwCapQ) pwCapQ.textContent = '验证码加载失败，点「我不是机器人」重试';
        })
        .then(() => {
          if (pwCapQ) pwCapQ.classList.remove('is-busy');
          if (pwCapBtn && !dead) pwCapBtn.disabled = false;
        });
    }

    function afterLogin(data) {
      A.setAuth(data.token, data.role);
      if (window.VeilApp) window.VeilApp.refreshShell();
      ctx.navigate(nextUrl(ctx));
    }

    /* ---------- 密码登录 ---------- */
    function onSubmitPassword(ev) {
      ev.preventDefault();
      if (busy || dead) return;
      const identifier = String((userEl && userEl.value) || '').trim();
      const password = String((passEl && passEl.value) || '');
      const answer = String((pwCapA && pwCapA.value) || '').trim();

      if (!identifier || !password) {
        setMsg(msgPass, '请填写用户名（或邮箱）与密码', 'error');
        (identifier ? passEl : userEl).focus();
        return;
      }
      if (!pwCaptcha || answer === '') {
        setMsg(msgPass, '请先完成上方的人机验证', 'error');
        if (pwCapA) pwCapA.focus();
        return;
      }

      busy = true;
      submitPass.disabled = true;
      submitPass.innerHTML = '<span class="spin"></span>登录中';
      setMsg(msgPass, '');

      A.apiPost('/api/auth/login', {
        username: identifier,
        password: password,
        captchaId: pwCaptcha.captchaId,
        captchaAnswer: answer
      }, { noAuthRedirect: true })
        .then((data) => {
          busy = false;
          setMsg(msgPass, '登录成功，正在跳转…', 'ok');
          afterLogin(data);
        })
        .catch((err) => {
          busy = false;
          submitPass.disabled = false;
          submitPass.textContent = '登录';
          const code = (err && (err.code || (err.data && err.data.error))) || '';
          if (err.status === 429) {
            const wait = (err.data && err.data.retryAfter) || 60;
            setMsg(msgPass, '尝试过于频繁，请 ' + wait + ' 秒后再试', 'error');
          } else if (code === 'captcha_invalid') {
            // 挑战过期 / 已被换掉：换一道新的，凭据本身还没校验过
            setMsg(msgPass, '人机验证已失效，请重新完成验证', 'error');
            loadPwCaptcha();
          } else {
            setMsg(msgPass, describe(err), 'error');
          }
        });
    }

    /* ---------- 邮箱验证码登录 ---------- */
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
          purpose: 'login',
          email: email,
          captchaId: captchaState.captchaId,
          captchaAnswer: Number(answer)
        }, { noAuthRedirect: true });
        busy = false;
        sendBtn.disabled = false;
        sendBtn.textContent = '发送验证码';
        if (r && r.sent === false) {
          setHint('如果这个邮箱绑定了账号，验证码已经发出；没收到就检查一下是否绑定过。', true);
        } else {
          setHint('验证码已发到 ' + email + '，10 分钟内有效。');
          startCooldown((r && r.resendAfter) || 60);
          if (codeEl) codeEl.focus();
        }
      } catch (err) {
        busy = false;
        sendBtn.disabled = false;
        sendBtn.textContent = '发送验证码';
        setHint(describe(err), true);
        if (err && err.status === 429) startCooldown(retryAfterOf(err));
        loadCaptcha();
      }
    }

    function onSubmitCode(ev) {
      ev.preventDefault();
      if (busy || dead) return;
      const email = String((emailEl && emailEl.value) || '').trim();
      const code = String((codeEl && codeEl.value) || '').trim();
      if (!EMAIL_RE.test(email)) {
        setMsg(msgCode, '请输入邮箱地址', 'error');
        if (emailEl) emailEl.focus();
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        setMsg(msgCode, '请填写 6 位邮箱验证码', 'error');
        if (codeEl) codeEl.focus();
        return;
      }

      busy = true;
      submitCode.disabled = true;
      submitCode.innerHTML = '<span class="spin"></span>登录中';
      setMsg(msgCode, '');

      A.apiPost('/api/auth/login/email', { email: email, emailCode: code }, { noAuthRedirect: true })
        .then((data) => {
          busy = false;
          setMsg(msgCode, '登录成功，正在跳转…', 'ok');
          afterLogin(data);
        })
        .catch((err) => {
          busy = false;
          submitCode.disabled = false;
          submitCode.textContent = '验证码登录';
          if (err.status === 429) {
            const wait = (err.data && err.data.retryAfter) || 60;
            setMsg(msgCode, '尝试过于频繁，请 ' + wait + ' 秒后再试', 'error');
          } else {
            setMsg(msgCode, describe(err), 'error');
          }
        });
    }

    function onModeClick(ev) {
      const btn = ev.target.closest('[data-mode]');
      if (!btn) return;
      switchMode(btn.getAttribute('data-mode'));
    }

    function onRefresh(ev) {
      if (ev) ev.preventDefault();
      loadCaptcha();
    }

    function onPwRefresh(ev) {
      if (ev) ev.preventDefault();
      loadPwCaptcha();
    }

    formPass.addEventListener('submit', onSubmitPassword);
    formCode.addEventListener('submit', onSubmitCode);
    if (modeWrap) modeWrap.addEventListener('click', onModeClick);
    if (sendBtn) sendBtn.addEventListener('click', sendCode);
    if (capBtn) capBtn.addEventListener('click', onRefresh);
    if (pwCapBtn) pwCapBtn.addEventListener('click', onPwRefresh);

    // /login?mode=code 可直接打开验证码方式；其余情况强制回到密码方式（只显示一套表单）
    applyMode();
    const wanted = String((ctx.query && ctx.query.get('mode')) || '');
    if (wanted === 'code') switchMode('code');
    else loadPwCaptcha(); // 默认停在密码表单：一进来就把挑战备好

    return () => {
      dead = true;
      if (codeTimer) clearInterval(codeTimer);
      formPass.removeEventListener('submit', onSubmitPassword);
      formCode.removeEventListener('submit', onSubmitCode);
      if (modeWrap) modeWrap.removeEventListener('click', onModeClick);
      if (sendBtn) sendBtn.removeEventListener('click', sendCode);
      if (capBtn) capBtn.removeEventListener('click', onRefresh);
      if (pwCapBtn) pwCapBtn.removeEventListener('click', onPwRefresh);
    };
  }
};