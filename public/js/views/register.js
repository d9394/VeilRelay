/* 注册页（SPA 视图）
   两种模式：站点未初始化 → 创建第一位管理员；否则 → 邀请码 + 人机验证 + 邮箱验证码注册。
   管理员开启 SMTP 后，注册必须提交「邮箱 + 邮箱验证码」；未开启则维持邀请码注册。
   注册成功后立刻用同一份凭据登录（登录接口也要人机验证，见 captchaForLogin），失败则退回 /login。 */

import { solvePow } from '../pow.js';

const A = window.VeilAPI;
const U = window.VeilUI;

const USERNAME_RE = /^[A-Za-z0-9_-]{3,64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 8;

/* 后端 error 码 → 中文；未登记的码用接口自带的 message 透传（例如邀请码无效时返回的「注册失败」） */
const ERR = {
  invalid_json: '请求格式错误，请刷新页面后重试',
  captcha_invalid: '验证码答案不正确，请重新计算',
  invalid_captcha: '验证码答案不正确，请重新计算',
  invalid_username: '用户名只能包含字母、数字、- 和 _，长度 3–64',
  password_too_short: '密码至少 8 位',
  password_too_long: '密码过长，请换一个短一些的',
  password_mismatch: '两次输入的密码不一致',
  username_taken: '用户名已被占用，请更换',
  already_initialized: '站点已完成初始化，请改用邀请码注册',
  invalid_credentials: '自动登录失败，请手动登录',
  invalid_email: '邮箱格式不正确',
  email_required: '请填写邮箱并完成邮箱验证',
  email_code_required: '请填写邮箱验证码',
  email_code_invalid: '邮箱验证码不正确或已过期，请重新发送',
  email_code_cooldown: '验证码已发送，请稍后再点发送',
  too_many_email_codes: '该邮箱今日发送次数过多，请稍后再试',
  mail_not_configured: '站点尚未配置发信服务，请联系管理员',
  email_taken: '该邮箱已绑定其它账号',
  email_code_send_failed: '验证码发送失败，请核对邮箱或稍后再试',
  smtp_error: '发信服务暂时不可用，请联系管理员',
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
  const raw = d.retryAfter !== undefined ? d.retryAfter : d.retryafter;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.ceil(n);
  return 60;
}

export default {
  title: '注册',
  css: 'register',

  async mount(root, ctx) {
    root.querySelectorAll('[data-icon]').forEach((n) => {
      n.innerHTML = window.VeilIcons.get(n.getAttribute('data-icon'), 15);
    });

    // 已登录：注册页不再展示，直接进控制台
    if (ctx.me || A.getToken()) {
      ctx.navigate('/dashboard', { replace: true });
      return () => {};
    }

    const q = (sel) => root.querySelector(sel);
    const loading = q('#reg-loading');
    const formInit = q('#form-init');
    const formReg = q('#form-register');
    const pitchTitle = q('#reg-pitch-title');
    const pitchDesc = q('#reg-pitch-desc');
    const stepsInvite = q('#reg-steps-invite');
    const stepsInit = q('#reg-steps-init');
    const foot = q('#reg-foot');
    const regMsg = q('#reg-msg');
    const initMsg = q('#init-msg');
    const regBtn = q('#reg-submit');
    const initBtn = q('#init-submit');
    const captchaQ = q('#captcha-q');
    const captchaA = q('#captcha-a');
    const captchaBtn = q('#captcha-refresh');

    const inviteEl = q('#invite-code');
    const inviteHint = q('#invite-hint');
    const userEl = q('#reg-username');
    const passEl = q('#reg-password');
    const confirmEl = q('#reg-confirm');
    const initUserEl = q('#init-username');
    const initPassEl = q('#init-password');
    const initConfirmEl = q('#init-confirm');

    const mailBlock = q('#reg-mail-block');
    const emailEl = q('#reg-email');
    const emailCodeEl = q('#reg-email-code');
    const emailSendBtn = q('#reg-email-send');
    const emailHint = q('#reg-email-hint');

    let captchaState = null;
    let captchaSeq = 0;
    let mailEnabled = false;
    let busy = false;
    let dead = false;
    let codeTimer = 0;
    const timers = [];

    // 邀请链接 /register?aff=<code>：把邀请码直接填好
    const aff = String((ctx.query && (ctx.query.get('aff') || ctx.query.get('invite'))) || '').trim().slice(0, 64);
    if (aff && inviteEl) inviteEl.value = aff;

    function setMsg(node, text, kind) {
      if (!node) return;
      node.textContent = text || '';
      node.className = 'msg' + (kind ? ' is-' + kind : '');
    }

    function setHint(node, text, kind) {
      if (!node) return;
      node.textContent = text || '';
      node.className = 'field__hint' + (kind ? ' is-' + kind : '');
      if (kind === 'error') node.classList.add('danger');
      else node.classList.remove('danger');
    }

    function bad(node, text, focusEl) {
      setMsg(node, text, 'error');
      if (focusEl && typeof focusEl.focus === 'function') focusEl.focus();
    }

    function busyOn(btn, label) {
      if (!btn) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>' + label;
    }

    function idleOn(btn, label) {
      if (!btn) return;
      btn.disabled = false;
      btn.textContent = label;
    }

    /* 429 之后按住按钮倒数，避免连点继续加长限流 */
    function holdButton(btn, label, secs) {
      if (!btn) return;
      let left = Math.max(1, Number(secs) || 1);
      btn.disabled = true;
      btn.textContent = label + '（' + left + 's）';
      const t = setInterval(() => {
        left -= 1;
        if (dead || left <= 0) {
          clearInterval(t);
          if (!dead && btn.isConnected) idleOn(btn, label);
          return;
        }
        btn.textContent = label + '（' + left + 's）';
      }, 1000);
      timers.push(t);
    }

    /* 验证码发送后的 60 秒冷却 */
    function startCodeCooldown(secs) {
      if (!emailSendBtn) return;
      let left = Math.max(1, Number(secs) || 60);
      if (codeTimer) clearInterval(codeTimer);
      emailSendBtn.disabled = true;
      emailSendBtn.textContent = '重发（' + left + 's）';
      codeTimer = setInterval(() => {
        left -= 1;
        if (dead || left <= 0) {
          clearInterval(codeTimer);
          codeTimer = 0;
          if (!dead && emailSendBtn.isConnected) {
            emailSendBtn.disabled = false;
            emailSendBtn.textContent = '发送验证码';
          }
          return;
        }
        emailSendBtn.textContent = '重发（' + left + 's）';
      }, 1000);
      timers.push(codeTimer);
    }

    function show(form) {
      loading.hidden = true;
      formInit.hidden = form !== formInit;
      formReg.hidden = form !== formReg;
    }

    function modeInit() {
      show(formInit);
      pitchTitle.innerHTML = '创建<br>站点主账号';
      pitchDesc.textContent = '站点还没有账号。创建之后你就能发放邀请码，邀请其他人加入。';
      stepsInvite.hidden = true;
      stepsInit.hidden = false;
      foot.hidden = true;
      if (initPassEl) initPassEl.focus();
    }

    function modeInvite(needEmail) {
      mailEnabled = !!needEmail;
      show(formReg);
      pitchTitle.innerHTML = '用邀请码<br>走进帷幕';
      pitchDesc.textContent = mailEnabled
        ? '用一枚邀请码创建账号，并通过邮箱验证码确认邮箱。邀请码可以找站点维护者要，也可以让朋友用积分帮你换。'
        : '用一枚邀请码创建账号。邀请码可以找站点维护者要，也可以让朋友用积分帮你换。';
      stepsInvite.hidden = false;
      stepsInit.hidden = true;
      foot.hidden = false;
      if (mailBlock) mailBlock.hidden = !mailEnabled;
      if (aff && inviteEl) {
        inviteEl.value = aff;
        if (inviteHint) inviteHint.textContent = '邀请码已从链接自动填入，确认后继续。';
        if (userEl) userEl.focus();
      } else if (inviteEl) {
        inviteEl.focus();
      }
    }

    /* ---------- 人机验证 ---------- */
    function loadCaptcha() {
      const seq = ++captchaSeq;
      captchaState = null;
      if (captchaQ) {
        captchaQ.textContent = '加载中…';
        captchaQ.classList.add('is-busy');
      }
      if (captchaBtn) captchaBtn.disabled = true;
      return A.apiGet('/api/auth/captcha', { noAuthRedirect: true })
        .then((data) => {
          if (dead || seq !== captchaSeq) return;
          captchaState = data && data.captchaId ? data : null;
          if (captchaQ) captchaQ.textContent = (data && data.question) || '—';
          if (captchaA) captchaA.value = '';
        })
        .catch(() => {
          if (dead || seq !== captchaSeq) return;
          if (captchaQ) captchaQ.textContent = '验证码加载失败';
        })
        .then(() => {
          if (captchaQ) captchaQ.classList.remove('is-busy');
          if (captchaBtn && !dead) captchaBtn.disabled = false;
        });
    }

    /* ---------- 发送邮箱验证码（先人机验证）---------- */
    async function sendEmailCode() {
      if (busy || dead || !emailSendBtn || emailSendBtn.disabled) return;
      const email = String((emailEl && emailEl.value) || '').trim();
      const answer = String((captchaA && captchaA.value) || '').trim();

      if (!EMAIL_RE.test(email)) {
        setHint(emailHint, '请先填写一个有效的邮箱地址', 'error');
        if (emailEl) emailEl.focus();
        return;
      }
      if (!captchaState) {
        setHint(emailHint, '人机验证还没加载好，请点「换一题」重试', 'error');
        return;
      }
      if (!/^\d+$/.test(answer)) {
        setHint(emailHint, '请先完成上方的人机验证', 'error');
        if (captchaA) captchaA.focus();
        return;
      }

      busy = true;
      busyOn(emailSendBtn, '发送中');
      setHint(emailHint, '正在发送…');
      try {
        const r = await A.apiPost('/api/auth/email/code', {
          purpose: 'register',
          email,
          captchaId: captchaState.captchaId,
          captchaAnswer: Number(answer)
        }, { noAuthRedirect: true });
        busy = false;
        emailSendBtn.disabled = false;
        emailSendBtn.textContent = '发送验证码';
        if (r && r.sent === false) {
          // 服务端按安全约定静默跳过（例如邮箱已被占用），提示改成注册时的错误即可
          setHint(emailHint, '如果这个邮箱可用，验证码已经发出；收不到就换一个邮箱试试。', 'error');
        } else {
          setHint(emailHint, '验证码已发到 ' + email + '，10 分钟内有效。');
          startCodeCooldown((r && r.resendAfter) || 60);
          if (emailCodeEl) emailCodeEl.focus();
        }
      } catch (err) {
        busy = false;
        emailSendBtn.disabled = false;
        emailSendBtn.textContent = '发送验证码';
        setHint(emailHint, describe(err), 'error');
        if (err && err.status === 429) {
          startCodeCooldown(retryAfterOf(err));
        }
        loadCaptcha(); // 失败即换一题，避免答案被复用
      }
    }

    /* ---------- 注册成功后自动登录 ---------- */
    // 登录接口同样要人机验证。邀请码模式直接复用刚注册用过的那道挑战（同一挑战 5 分钟内可重复使用）；
    // 初始化建管理员模式没有验证码块，现取一道就地解出工作量证明。
    async function freshCaptcha() {
      const cap = await A.apiGet('/api/auth/captcha', { noAuthRedirect: true });
      if (!cap || !cap.challenge) throw new Error('captcha_unavailable');
      return { captchaId: cap.captchaId, captchaAnswer: await solvePow(cap.challenge, cap.difficulty) };
    }

    async function captchaForLogin() {
      const filled = captchaA ? String(captchaA.value || '').trim() : '';
      if (captchaState && filled) return { captchaId: captchaState.captchaId, captchaAnswer: filled };
      return freshCaptcha();
    }

    async function loginAfter(username, password, msgNode) {
      try {
        const post = (cap) => A.apiPost('/api/auth/login', {
          username,
          password,
          captchaId: cap.captchaId,
          captchaAnswer: cap.captchaAnswer
        }, { noAuthRedirect: true });
        let data;
        try {
          data = await post(await captchaForLogin());
        } catch (err) {
          // 挑战过期 / 已被换掉：换一道新的重试一次，别让「账号建好了却进不去」
          const code = (err && (err.code || (err.data && err.data.error))) || '';
          if (code !== 'captcha_invalid') throw err;
          data = await post(await freshCaptcha());
        }
        A.setAuth(data.token, data.role);
        if (window.VeilApp && typeof window.VeilApp.refreshShell === 'function') window.VeilApp.refreshShell();
        setMsg(msgNode, '登录成功，正在进入控制台…', 'ok');
        ctx.navigate('/dashboard');
      } catch (err) {
        setMsg(msgNode, '账号已创建，但自动登录失败：' + describe(err) + '，请手动登录。', 'error');
        ctx.navigate('/login');
      }
    }

    /* ---------- 创建首位管理员 ---------- */
    async function submitInit(ev) {
      ev.preventDefault();
      if (busy || dead) return;

      const username = (initUserEl.value || '').trim() || 'admin';
      const password = initPassEl.value;
      const confirm = initConfirmEl.value;

      if (!USERNAME_RE.test(username)) return bad(initMsg, ERR.invalid_username, initUserEl);
      if (password.length < PASSWORD_MIN) return bad(initMsg, '密码至少 8 位', initPassEl);
      if (password !== confirm) return bad(initMsg, '两次输入的密码不一致', initConfirmEl);

      busy = true;
      busyOn(initBtn, '创建中');
      setMsg(initMsg, '');

      try {
        await A.apiPost('/api/auth/register', { username, password, confirmPassword: confirm }, { noAuthRedirect: true });
        setMsg(initMsg, '账号已创建，正在登录…', 'ok');
        await loginAfter(username, password, initMsg);
      } catch (err) {
        busy = false;
        setMsg(initMsg, describe(err), 'error');
        if (err && err.status === 429) {
          const secs = retryAfterOf(err);
          setMsg(initMsg, '尝试过于频繁，请 ' + secs + ' 秒后再试', 'error');
          holdButton(initBtn, '创建并登录', secs);
        } else {
          idleOn(initBtn, '创建并登录');
        }
      }
    }

    /* ---------- 邀请码 + 邮箱验证码注册 ---------- */
    async function submitRegister(ev) {
      ev.preventDefault();
      if (busy || dead) return;

      const inviteCode = inviteEl.value.trim();
      const username = userEl.value.trim();
      const password = passEl.value;
      const confirm = confirmEl.value;
      const answer = captchaA.value.trim();
      const email = String((emailEl && emailEl.value) || '').trim();
      const emailCode = String((emailCodeEl && emailCodeEl.value) || '').trim();

      if (!inviteCode) return bad(regMsg, '请填写邀请码', inviteEl);
      if (!USERNAME_RE.test(username)) return bad(regMsg, ERR.invalid_username, userEl);
      if (password.length < PASSWORD_MIN) return bad(regMsg, '密码至少 8 位', passEl);
      if (password !== confirm) return bad(regMsg, '两次输入的密码不一致', confirmEl);
      if (!captchaState) return bad(regMsg, '验证码还没加载好，请点「换一题」重试', captchaA);
      if (!/^\d+$/.test(answer)) return bad(regMsg, '人机验证答案请填写数字', captchaA);
      if (mailEnabled) {
        if (!EMAIL_RE.test(email)) return bad(regMsg, '请填写有效的邮箱地址', emailEl);
        if (!/^\d{6}$/.test(emailCode)) return bad(regMsg, '请填写 6 位邮箱验证码', emailCodeEl);
      }

      busy = true;
      busyOn(regBtn, '注册中');
      setMsg(regMsg, '');

      const payload = {
        inviteCode,
        username,
        password,
        confirmPassword: confirm,
        captchaId: captchaState.captchaId,
        captchaAnswer: Number(answer)
      };
      if (mailEnabled) {
        payload.email = email;
        payload.emailCode = emailCode;
      }

      try {
        await A.apiPost('/api/auth/register', payload, { noAuthRedirect: true });
        setMsg(regMsg, '注册成功，正在登录…', 'ok');
        await loginAfter(username, password, regMsg);
      } catch (err) {
        busy = false;
        if (err && err.status === 429) {
          const secs = retryAfterOf(err);
          setMsg(regMsg, '尝试过于频繁，请 ' + secs + ' 秒后再试', 'error');
          holdButton(regBtn, '注册', secs);
        } else {
          idleOn(regBtn, '注册');
          setMsg(regMsg, describe(err), 'error');
        }
        loadCaptcha(); // 失败即作废，换一题
      }
    }

    function onRefresh(ev) {
      if (ev) ev.preventDefault();
      loadCaptcha();
    }

    formInit.addEventListener('submit', submitInit);
    formReg.addEventListener('submit', submitRegister);
    if (captchaBtn) captchaBtn.addEventListener('click', onRefresh);
    if (emailSendBtn) emailSendBtn.addEventListener('click', sendEmailCode);

    /* ---------- 探测是否需要初始化 / 是否需要邮箱验证 ---------- */
    try {
      const probe = await A.apiGet('/api/auth/register-admin', { noAuthRedirect: true });
      if (!dead) {
        if (probe && probe.needsInit) {
          modeInit();
        } else {
          modeInvite(Boolean(probe && probe.mailEnabled));
          loadCaptcha();
        }
      }
    } catch (err) {
      if (!dead) {
        loading.hidden = false;
        formInit.hidden = true;
        formReg.hidden = true;
        loading.replaceChildren(U.emptyState('无法连接服务：' + describe(err)));
      }
    }

    return () => {
      dead = true;
      timers.forEach((t) => clearInterval(t));
      timers.length = 0;
      formInit.removeEventListener('submit', submitInit);
      formReg.removeEventListener('submit', submitRegister);
      if (captchaBtn) captchaBtn.removeEventListener('click', onRefresh);
      if (emailSendBtn) emailSendBtn.removeEventListener('click', sendEmailCode);
    };
  }
};
