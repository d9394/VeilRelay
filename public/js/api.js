/* ============================================================
   VeilRelay · public/js/api.js —— 前端 API 封装（零依赖）
   - 令牌存 localStorage('veil.token')，角色缓存 sessionStorage
   - 统一错误分支：401 → 清凭证并跳 /login（login 页自身不跳）
                   402 → 积分不足（带 detail.balance/required）
                   403 → 权限不足（顶部横幅）
                   429 → 限流提示（带 retryAfter，顶部横幅）
   - 执行反馈：toast() 全部渲染到顶部横幅（成功 / 失败 / 普通提示同一处）
   - 挂载 window.VeilAPI
   ============================================================ */
(function () {
  'use strict';

  var TOKEN_KEY = 'veil.token';
  var ROLE_KEY = 'veil.role';
  var FP_KEY = 'veil.fp';
  var FP_RE = /^[A-Za-z0-9._-]{8,128}$/;

  function safeGet(store, key) {
    try { return store.getItem(key); } catch (e) { return null; }
  }
  function safeSet(store, key, v) {
    try { store.setItem(key, v); } catch (e) { /* 忽略 */ }
  }
  function safeRemove(store, key) {
    try { store.removeItem(key); } catch (e) { /* 忽略 */ }
  }

  var NO_REDIRECT = (function () {
    var self = document.currentScript;
    if (self && self.hasAttribute('data-no-redirect')) return true;
    return /(^|\/)login(\.html)?$/.test(window.location.pathname);
  })();

  function getToken() { return safeGet(localStorage, TOKEN_KEY) || ''; }
  function getRole() { return safeGet(localStorage, ROLE_KEY) || ''; }

  function setAuth(token, role) {
    meCache = null;
    meCachedAt = 0;
    safeSet(localStorage, TOKEN_KEY, token || '');
    if (role) safeSet(localStorage, ROLE_KEY, role);
    else safeRemove(localStorage, ROLE_KEY);
  }

  function clearAuth() {
    meCache = null;
    meCachedAt = 0;
    safeRemove(localStorage, TOKEN_KEY);
    safeRemove(localStorage, ROLE_KEY);
    safeRemove(sessionStorage, ROLE_KEY);
  }

  /* ---------- 设备指纹 ----------
     服务端的限流按「设备」分桶（不再按 IP），所以每个请求都带 X-Veil-FP。
     指纹由浏览器侧信号算出（UA / 语言 / 屏幕 / 时区 / 并发数 + 一段 canvas 绘制），
     首次算完写在 localStorage 里保持稳定；没有任何个人信息，服务端还会再取一次摘要。
     算不出来（隐私模式、canvas 被禁用）时返回空串，服务端会退回 IP 桶。 */
  var fpCache = null;

  function computeFingerprint() {
    // 任何一环不可用（沙箱、隐私模式、canvas 被禁）都只降级为「没有指纹」，
    // 绝不能因此让整个 api 层抛错。
    try {
      var nav = window.navigator || {};
      var scr = window.screen || {};
      var parts = [
        String(nav.userAgent || ''),
        String(nav.language || ''),
        Array.isArray(nav.languages) ? nav.languages.join(',') : '',
        String(scr.width || 0) + 'x' + String(scr.height || 0),
        String(scr.colorDepth || 0),
        String(typeof Date === 'function' ? new Date().getTimezoneOffset() : ''),
        String(nav.hardwareConcurrency || 0),
        String(nav.deviceMemory || 0),
        String(nav.platform || '')
      ];
      try {
        var c = document.createElement('canvas');
        c.width = 200;
        c.height = 40;
        var g = c.getContext('2d');
        if (g) {
          g.textBaseline = 'top';
          g.font = '14px sans-serif';
          g.fillStyle = '#102030';
          g.fillRect(0, 0, 200, 40);
          g.fillStyle = '#ff8800';
          g.fillText('VeilRelay', 4, 4);
          parts.push(c.toDataURL().slice(-160));
        }
      } catch (e) {
        /* canvas 被禁用：只用静态字段，够区分设备 */
      }
      var s = parts.join('|');
      var h1 = 0x811c9dc5;
      var h2 = 0x01000193;
      for (var i = 0; i < s.length; i += 1) {
        var ch = s.charCodeAt(i);
        h1 = ((h1 ^ ch) >>> 0) * 16777619 >>> 0;
        h2 = (h2 + ch * (i + 7)) >>> 0;
      }
      return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
    } catch (e) {
      return '';
    }
  }

  function deviceFingerprint() {
    if (fpCache) return fpCache;
    var cached = safeGet(localStorage, FP_KEY);
    if (cached && FP_RE.test(cached)) {
      fpCache = cached;
      return fpCache;
    }
    var fp = computeFingerprint();
    if (fp && FP_RE.test(fp)) {
      safeSet(localStorage, FP_KEY, fp);
      fpCache = fp;
      return fpCache;
    }
    return '';
  }

  /* ---------- 请求 ---------- */
  function request(method, path, body, options) {
    var opts = options || {};
    var headers = { Accept: 'application/json' };
    var token = opts.token || getToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    // 限流按设备分桶：每个请求都带上指纹（服务端只存摘要）
    var fp = deviceFingerprint();
    if (fp) headers['X-Veil-FP'] = fp;

    var init = { method: method, headers: headers, credentials: 'same-origin' };
    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    return fetch(path, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = null; }
        }
        if (res.ok) return data;

        var err = new Error(pickMessage(res.status, data));
        err.status = res.status;
        err.data = data;
        err.code = data && data.error;

        if (res.status === 401 && !opts.noAuthRedirect && token === getToken()) {
          clearAuth();
          if (!NO_REDIRECT) {
            var next = encodeURIComponent(window.location.pathname + window.location.search);
            window.location.replace('/login?next=' + next);
          }
        } else if (res.status === 402) {
          toast('积分不足，去签到攒积分吧', true);
        } else if (res.status === 403) {
          toast(pickMessage(res.status, data), true);
        } else if (res.status === 429) {
          toast(pickMessage(res.status, data), true);
        }
        throw err;
      });
    });
  }

  var MESSAGES = {
    unauthorized: '请先登录',
    forbidden: '没有权限执行该操作',
    forbidden_scope: '当前令牌权限不足',
    invalid_credentials: '用户名或密码错误',
    cannot_rename_root: '站点内置的管理员账号不能改名',
    too_many_tokens: '令牌数量已达上限（5 个）',
    insufficient_points: '积分不足',
    invalid_slug: 'slug 格式不合法（4–60 位字母数字或 - _）',
    slug_already_exists: '该 slug 已被使用，请换一个',
    invalid_ttl_hours: '有效期不合法',
    forbidden_permanent_key: '永久有效只对管理员开放',
    unsafe_base_url: '这个上游地址不被允许（不能是内网或保留地址）',
    key_not_found: 'Key 不存在',
    token_not_found: '令牌不存在',
    rate_limited: '操作过于频繁，请稍后再试',
    cooldown: '今天已经签到过了',
    invalid_captcha: '人机验证码错误',
    captcha_invalid: '人机验证答案不正确',
    invalid_email: '邮箱格式不正确',
    email_required: '请填写邮箱并完成邮箱验证',
    email_code_required: '请填写邮箱验证码',
    email_code_invalid: '邮箱验证码不正确或已过期',
    email_code_cooldown: '验证码刚发过，请稍后再试',
    too_many_email_codes: '该邮箱发送验证码过于频繁',
    email_taken: '这个邮箱已经绑定过其它账号',
    mail_not_configured: '站点还没有配置发信服务',
    smtp_error: '发信服务暂时不可用',
    invalid_purpose: '验证码用途不合法',
    invalid_smtp_host: 'SMTP 服务器地址不合法',
    invalid_smtp_port: 'SMTP 端口不合法',
    invalid_smtp_secure: 'SMTP 加密方式不合法',
    invalid_smtp_user: 'SMTP 账号不合法',
    invalid_smtp_password: 'SMTP 口令不合法',
    invalid_smtp_timeout: '超时时间需在 3–60 秒之间',
    invalid_from: '发件人邮箱格式不正确',
    invalid_from_name: '发件人名称不合法',
    username_taken: '用户名已被占用',
    already_initialized: '站点已经创建过第一位管理员',
    invalid_json: '请求格式错误',
    upstream_error: '上游服务暂时不可用',
    total_token_limit_exceeded: '该 Key 已用完总 token 额度',
    total_cost_limit_exceeded: '该 Key 已用完总金额额度',
    model_blocked: '这个模型已被该 Key 拉黑',
    model_not_allowed: '这个模型不在该 Key 的白名单里',
    invalid_model_policy: '模型范围设置不合法',
    invalid_amount: '积分数不合法',
    invalid_max_uses: '可使用次数不合法',
    redeem_code_not_found: '兑换码不存在',
    redeem_code_used: '这个兑换码已经被用完',
    redeem_code_expired: '这个兑换码已过期',
    redeem_code_revoked: '这个兑换码已被收回',
    redeem_already_used: '这个兑换码你已经兑换过了',
    invalid_code: '兑换码格式不正确',
    rate_limited_rpm: '触发每分钟请求数限制',
    rate_limited_tpm: '触发每分钟 token 限制',
    '注册失败': '邀请码无效或已被使用'
  };

  function pickMessage(status, data) {
    var code = data && (data.error || data.message);
    if (code && MESSAGES[code]) return MESSAGES[code] + (status ? '（' + status + '）' : '');
    if (code) return String(code);
    return '请求失败（' + status + '）';
  }

  /* ---------- 执行反馈：顶部横幅 ---------- */
  // 所有执行反馈（成功 / 失败 / 普通提示）统一走顶部横幅：固定在顶栏下方，
  // 不会被弹窗或页面底部元素遮挡；同一时刻只留最新一条，避免叠一屏。
  // 错误用 role=alert 立即播报，其余 role=status 礼貌播报；点一下也能关。
  var bannerHost = null;

  function dropBanner(item) {
    if (!item || !item.parentNode) return;
    item.classList.add('is-out');
    window.setTimeout(function () {
      if (item.parentNode) item.parentNode.removeChild(item);
    }, 200);
  }

  function bannerTone(isError, kind) {
    if (isError) return 'error';
    if (kind === 'ok') return 'ok';
    if (kind === 'error' || kind === 'warn') return 'error';
    return 'info';
  }

  function toast(message, isError, kind) {
    if (!document.body) return;
    var tone = bannerTone(isError, kind);
    if (!bannerHost || !bannerHost.isConnected) {
      bannerHost = document.createElement('div');
      bannerHost.className = 'banners';
      bannerHost.setAttribute('aria-live', 'polite');
      document.body.appendChild(bannerHost);
    }
    // 新消息直接替换旧消息（立即摘掉旧节点，不做叠层）
    while (bannerHost.firstChild) bannerHost.removeChild(bannerHost.firstChild);
    var item = document.createElement('div');
    item.className = 'banner banner--' + tone;
    item.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    item.title = '点击关闭';
    item.textContent = String(message || '');
    item.addEventListener('click', function () { dropBanner(item); });
    bannerHost.appendChild(item);
    window.setTimeout(function () { dropBanner(item); }, tone === 'error' ? 5200 : 3400);
  }

  /* ---------- 便捷方法 ---------- */
  function apiGet(p, o) { return request('GET', p, null, o); }
  function apiPost(p, b, o) { return request('POST', p, b === undefined ? {} : b, o); }
  function apiPut(p, b, o) { return request('PUT', p, b === undefined ? {} : b, o); }
  function apiPatch(p, b, o) { return request('PATCH', p, b === undefined ? {} : b, o); }
  function apiDelete(p, o) { return request('DELETE', p, null, o); }

  var meCache = null;
  var meCachedAt = 0;
  var meCacheToken = '';

  /* GET /api/auth/me —— 带 30s 内存缓存；force=true 强制刷新，opts 透传给请求层 */
  function getMe(force, opts) {
    var token = (opts && opts.token) || getToken();
    if (meCache && !force && token === meCacheToken && Date.now() - meCachedAt < 30000) return Promise.resolve(meCache);
    return apiGet('/api/auth/me', opts).then(function (data) {
      // 在请求返回前可能已经退出或切换账号；旧响应不能污染新身份的缓存。
      if (token === getToken()) {
        meCache = data;
        meCacheToken = token;
        meCachedAt = Date.now();
        if (data && data.role) safeSet(sessionStorage, ROLE_KEY, data.role);
      }
      return data;
    });
  }

  window.VeilAPI = {
    apiGet: apiGet,
    apiPost: apiPost,
    apiPut: apiPut,
    apiPatch: apiPatch,
    apiDelete: apiDelete,
    getMe: getMe,
    getToken: getToken,
    getRole: getRole,
    deviceFingerprint: deviceFingerprint,
    setAuth: setAuth,
    clearAuth: clearAuth,
    toast: toast,
    request: request
  };
})();
