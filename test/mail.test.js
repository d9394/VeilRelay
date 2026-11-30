// VeilRelay · test/mail.test.js —— 第三方 SMTP 发信 + 邮箱验证码全流程（零依赖，node 直跑）。
//
// 覆盖：SMTP 配置权限与校验 / 口令加密落盘 / 测试邮件 / 注册强制邮箱验证码 /
//       验证码冷却、次数上限、消费 / 控制台绑定·换绑·解绑 / 邮箱找回密码（含令牌全量吊销）/
//       邮箱唯一性 / 静默跳过（不暴露账号是否存在）/ 关闭发信后回到邀请码注册 / 连通失败映射 / 清理。
'use strict';

const H = require('./helpers');
const net = require('net');

const auth = require('../lib/auth');
const db = require('../lib/db');
const mailer = require('../lib/mailer');

const PW = 'password12345';
const PW2 = 'password67890';

// ---------------- 假 SMTP 服务器 ----------------
function fakeSmtp(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const user = o.user || 'mailer';
  const pass = o.pass || 'mailer-pass';
  const requireAuth = o.requireAuth === true;
  const messages = [];

  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let dataLines = [];
    let loginStage = 0;
    let loginUser = '';
    let authed = !requireAuth;

    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.write('220 fake.smtp ESMTP\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf('\r\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        handle(line);
        idx = buffer.indexOf('\r\n');
      }
    });

    function handle(line) {
      if (inData) {
        if (line === '.') {
          inData = false;
          messages.push(dataLines.join('\r\n'));
          dataLines = [];
          socket.write('250 2.0.0 queued as 1\r\n');
          return;
        }
        dataLines.push(line.indexOf('..') === 0 ? line.slice(1) : line);
        return;
      }

      const upper = line.toUpperCase();

      if (loginStage === 1) {
        loginUser = Buffer.from(line, 'base64').toString('utf8');
        loginStage = 2;
        socket.write('334 UGFzc3dvcmQ6\r\n');
        return;
      }
      if (loginStage === 2) {
        const pw = Buffer.from(line, 'base64').toString('utf8');
        loginStage = 0;
        authed = !requireAuth || (loginUser === user && pw === pass);
        socket.write(authed ? '235 2.7.0 ok\r\n' : '535 5.7.8 bad credentials\r\n');
        return;
      }
      if (upper.indexOf('EHLO') === 0 || upper.indexOf('HELO') === 0) {
        socket.write('250-fake.smtp\r\n250-AUTH PLAIN LOGIN\r\n250-PIPELINING\r\n250 SIZE 10485760\r\n');
        return;
      }
      if (upper.indexOf('AUTH PLAIN') === 0) {
        const token = line.slice('AUTH PLAIN'.length).trim();
        const parts = Buffer.from(token, 'base64').toString('utf8').split('\u0000');
        authed = !requireAuth || (parts.length === 3 && parts[1] === user && parts[2] === pass);
        socket.write(authed ? '235 2.7.0 ok\r\n' : '535 5.7.8 bad credentials\r\n');
        return;
      }
      if (upper === 'AUTH LOGIN') {
        loginStage = 1;
        socket.write('334 VXNlcm5hbWU6\r\n');
        return;
      }
      if (upper.indexOf('MAIL FROM') === 0) {
        socket.write(authed ? '250 2.1.0 ok\r\n' : '530 5.7.0 Authentication required\r\n');
        return;
      }
      if (upper.indexOf('RCPT TO') === 0) {
        if (!authed) {
          socket.write('530 5.7.0 Authentication required\r\n');
          return;
        }
        socket.write(/@/.test(line) ? '250 2.1.5 ok\r\n' : '550 5.1.1 no such user\r\n');
        return;
      }
      if (upper === 'DATA') {
        if (!authed) {
          socket.write('530 5.7.0 Authentication required\r\n');
          return;
        }
        inData = true;
        dataLines = [];
        socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        return;
      }
      if (upper === 'RSET' || upper === 'NOOP') {
        socket.write('250 2.0.0 ok\r\n');
        return;
      }
      if (upper === 'QUIT') {
        socket.write('221 2.0.0 bye\r\n');
        socket.end();
        return;
      }
      socket.write('502 5.5.2 command not recognized\r\n');
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        messages,
        count: () => messages.length,
        last: () => messages[messages.length - 1] || '',
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// ---------------- 报文解析 ----------------
function decodeB64(text) {
  try {
    return Buffer.from(String(text || '').replace(/\s+/g, ''), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

// 支持 multipart/alternative：返回 {headers, text, html, parts}
function parseMail(raw) {
  const src = String(raw || '');
  const idx = src.indexOf('\r\n\r\n');
  const head = idx === -1 ? src : src.slice(0, idx);
  const body = idx === -1 ? '' : src.slice(idx + 4);
  const headers = {};
  for (const line of head.split('\r\n')) {
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (m) headers[m[1].toLowerCase()] = m[2];
  }

  const ctype = headers['content-type'] || '';
  const boundaryMatch = /boundary="?([^";]+)"?/i.exec(ctype);
  if (/multipart\/alternative/i.test(ctype) && boundaryMatch) {
    const boundary = boundaryMatch[1];
    const chunks = body.split('--' + boundary);
    const parts = [];
    for (const chunk of chunks) {
      const trimmed = chunk.replace(/^\r\n/, '');
      if (trimmed === '' || trimmed.indexOf('--') === 0) continue;
      const split = trimmed.indexOf('\r\n\r\n');
      if (split === -1) continue;
      const partHead = trimmed.slice(0, split);
      const partBody = trimmed.slice(split + 4).replace(/\r\n$/, '');
      const typeMatch = /content-type:\s*([^;\r\n]+)/i.exec(partHead);
      parts.push({ type: (typeMatch ? typeMatch[1] : '').trim().toLowerCase(), content: decodeB64(partBody) });
    }
    const textPart = parts.find((p) => p.type === 'text/plain');
    const htmlPart = parts.find((p) => p.type === 'text/html');
    return {
      headers,
      parts,
      text: textPart ? textPart.content : '',
      html: htmlPart ? htmlPart.content : '',
    };
  }

  return { headers, parts: [], text: decodeB64(body), html: '' };
}

function decodeHeader(value) {
  const m = /=\?UTF-8\?B\?([^?]+)\?=/i.exec(String(value || ''));
  if (m) return Buffer.from(m[1], 'base64').toString('utf8');
  return String(value || '');
}

function codeOf(raw) {
  const { text } = parseMail(raw);
  const m = /验证码：(\d{6})/.exec(text);
  return m ? m[1] : '';
}

function captchaAnswer(S) {
  return H.req(S.base, 'GET', '/api/auth/captcha').then((r) => ({
    captchaId: r.json.captchaId,
    captchaAnswer: H.evalQuestion(r.json.question),
  }));
}

async function requestCode(S, body, token) {
  return H.req(S.base, 'POST', '/api/auth/email/code', body, token);
}

async function main() {
  H.reset();
  const smtp = await fakeSmtp({ requireAuth: true });
  const S = await H.start({ reset: false });

  const root = await H.initRoot(S.base);
  const rootSession = await H.login(S.base, root.username, root.password);
  const rootToken = rootSession.token;

  // ---------- 1. 初始状态与权限 ----------
  const probe0 = await H.req(S.base, 'GET', '/api/auth/register-admin');
  H.check('未配置 SMTP 时注册不需要邮箱', probe0.status === 200 && probe0.json.mailEnabled === false);

  const mail0 = await H.req(S.base, 'GET', '/api/admin/mail', null, rootToken);
  H.check('管理员可读发信配置且未就绪', mail0.status === 200 && mail0.json.mail.ready === false && mail0.json.mail.enabled === false);

  const badPort = await H.req(S.base, 'PUT', '/api/admin/mail', { host: '127.0.0.1', port: 70000, from: 'a@b.c' }, rootToken);
  H.check('非法端口 400', badPort.status === 400 && badPort.json.error === 'invalid_smtp_port');
  const badFrom = await H.req(S.base, 'PUT', '/api/admin/mail', { host: '127.0.0.1', port: smtp.port, from: 'not-an-email' }, rootToken);
  H.check('非法发件人 400', badFrom.status === 400 && badFrom.json.error === 'invalid_from');
  const badSecure = await H.req(S.base, 'PUT', '/api/admin/mail', { host: '127.0.0.1', secure: 'plain-text' }, rootToken);
  H.check('非法加密方式 400', badSecure.status === 400 && badSecure.json.error === 'invalid_smtp_secure');

  // ---------- 2. 保存配置（口令加密）----------
  const saved = await H.req(S.base, 'PUT', '/api/admin/mail', {
    enabled: false,
    host: '127.0.0.1',
    port: smtp.port,
    secure: 'none',
    user: 'mailer',
    password: 'mailer-pass',
    from: 'noreply@veil.test',
    fromName: 'VeilRelay',
    timeoutMs: 10000,
  }, rootToken);
  H.check('配置保存 200 且回显不含口令', saved.status === 200 && saved.json.mail.hasPassword === true &&
    saved.text.indexOf('mailer-pass') === -1, saved.text.slice(0, 160));
  H.check('未启用时 ready=false', saved.json.mail.ready === false);

  const stored = H.readData('mail');
  H.check('口令落盘为密文', stored && stored.pass && typeof stored.pass.ct === 'string' &&
    String(stored.pass.ct).indexOf('mailer-pass') === -1);
  H.check('口令可解封', mailer.unsealSecret(stored.pass) === 'mailer-pass');
  H.check('配置文档里没有口令明文', JSON.stringify(stored).indexOf('mailer-pass') === -1);

  const test0 = await H.req(S.base, 'POST', '/api/admin/mail/test', { to: 'ops@veil.test' }, rootToken);
  H.check('未启用时测试邮件 503', test0.status === 503 && test0.json.error === 'mail_not_configured');

  // ---------- 3. 启用并发测试邮件 ----------
  const enabled = await H.req(S.base, 'PUT', '/api/admin/mail', { enabled: true, from: 'NoReply@Veil.TEST' }, rootToken);
  H.check('启用后 ready=true', enabled.status === 200 && enabled.json.mail.ready === true);
  H.check('发件人地址保留原大小写', enabled.json.mail.from === 'NoReply@Veil.TEST', String(enabled.json.mail.from));

  const test1 = await H.req(S.base, 'POST', '/api/admin/mail/test', { to: 'ops@veil.test' }, rootToken);
  H.check('测试邮件发送成功', test1.status === 200 && test1.json.ok === true && smtp.count() === 1, test1.text.slice(0, 160));
  const testMail = parseMail(smtp.last());
  H.check('测试邮件主题与收件人头正确', decodeHeader(testMail.headers.subject) === 'SMTP 配置测试' &&
    testMail.headers.to === '<ops@veil.test>');
  H.check('测试邮件 From 头保留大小写', /NoReply@Veil\.TEST/.test(testMail.headers.from || ''), testMail.headers.from);
  H.check('测试邮件带 Message-ID 与 MIME 头', /^</.test(testMail.headers['message-id'] || '') &&
    String(testMail.headers['mime-version'] || '') === '1.0');
  H.check('邮件是 multipart/alternative（含 HTML 正文）',
    /multipart\/alternative/i.test(testMail.headers['content-type'] || '') &&
    testMail.parts.length === 2 && testMail.html.indexOf('<html') !== -1 && testMail.text.length > 0);
  H.check('HTML 邮件沿用站点视觉（品牌/深色底）',
    testMail.html.indexOf('VeilRelay') !== -1 && testMail.html.indexOf('#0a0a0b') !== -1 &&
    testMail.html.indexOf('帷渡') !== -1);
  H.check('HTML 邮件无外链资源（零 CDN/图片）', !/https?:\/\//i.test(testMail.html) &&
    !/<img[\s>]/i.test(testMail.html));

  const probe1 = await H.req(S.base, 'GET', '/api/auth/register-admin');
  H.check('启用后注册需要邮箱', probe1.json.mailEnabled === true);

  // ---------- 4. 注册：人机验证 → 邮箱验证码 → 注册 ----------
  const capReg = await captchaAnswer(S);
  const noCaptcha = await requestCode(S, { purpose: 'register', email: 'alice@veil.test' });
  H.check('缺人机验证 400 captcha_invalid', noCaptcha.status === 400 && noCaptcha.json.error === 'captcha_invalid');

  const sendReg = await requestCode(S, Object.assign({ purpose: 'register', email: 'Alice@Veil.test' }, capReg));
  H.check('发送注册验证码 200', sendReg.status === 200 && sendReg.json.sent === true &&
    sendReg.json.email === 'alice@veil.test', sendReg.text.slice(0, 160));
  H.check('注册验证码邮件到达', smtp.count() === 2);
  const regMail = parseMail(smtp.last());
  const regCode = codeOf(smtp.last());
  H.check('邮件正文含 6 位验证码', /^\d{6}$/.test(regCode), regCode);
  H.check('验证码在 HTML 与纯文本里都在', regMail.html.indexOf(regCode) !== -1 &&
    regMail.text.indexOf(regCode) !== -1);
  H.check('HTML 验证码用等宽字体高亮', regMail.html.indexOf('ui-monospace') !== -1 &&
    regMail.html.indexOf('#7f9bff') !== -1);
  H.check('HTML 邮件带「不要转发验证码」提示', regMail.html.indexOf('不要转发') !== -1);

  const again = await requestCode(S, Object.assign({ purpose: 'register', email: 'alice@veil.test' }, capReg));
  H.check('60 秒内重发 429 冷却', again.status === 429 && again.json.error === 'email_code_cooldown' &&
    typeof again.json.detail.retryAfter === 'number', again.text.slice(0, 160));

  const invite1 = await H.req(S.base, 'POST', '/api/invites', { ttlHours: 24 }, rootToken);
  const inviteCode1 = invite1.json.invite.code;

  const noEmail = await H.req(S.base, 'POST', '/api/auth/register', {
    inviteCode: inviteCode1, username: 'alice', password: PW, confirmPassword: PW, ...(await captchaAnswer(S)),
  });
  H.check('缺邮箱 400 email_required', noEmail.status === 400 && noEmail.json.error === 'email_required');

  const noCode = await H.req(S.base, 'POST', '/api/auth/register', Object.assign({
    inviteCode: inviteCode1, username: 'alice', password: PW, confirmPassword: PW, email: 'alice@veil.test',
  }, await captchaAnswer(S)));
  H.check('缺邮箱验证码 400 email_code_required', noCode.status === 400 && noCode.json.error === 'email_code_required');

  const wrongCode = await H.req(S.base, 'POST', '/api/auth/register', Object.assign({
    inviteCode: inviteCode1, username: 'alice', password: PW, confirmPassword: PW,
    email: 'alice@veil.test', emailCode: regCode === '000000' ? '111111' : '000000',
  }, await captchaAnswer(S)));
  H.check('验证码错误 400 email_code_invalid', wrongCode.status === 400 && wrongCode.json.error === 'email_code_invalid');

  const regOk = await H.req(S.base, 'POST', '/api/auth/register', Object.assign({
    inviteCode: inviteCode1, username: 'alice', password: PW, confirmPassword: PW,
    email: 'alice@veil.test', emailCode: regCode,
  }, await captchaAnswer(S)));
  H.check('邮箱验证码注册成功', regOk.status === 200 && regOk.json.role === 'user', regOk.text.slice(0, 200));

  const aliceSession = await H.login(S.base, 'alice', PW);
  const aliceToken = aliceSession.token;
  const aliceMe = await H.req(S.base, 'GET', '/api/auth/me', null, aliceToken);
  H.check('注册后邮箱已绑定且归一化为小写', aliceMe.json.email === 'alice@veil.test', JSON.stringify(aliceMe.json.email));
  H.check('落盘用户记录带邮箱', (H.readData('users').find((u) => u.username === 'alice') || {}).email === 'alice@veil.test');

  // ---------- 5. 只有首位管理员（root）能改配置 ----------
  const userSave = await H.req(S.base, 'PUT', '/api/admin/mail', { enabled: true }, aliceToken);
  H.check('普通用户改配置 403', userSave.status === 403);
  const userRead = await H.req(S.base, 'GET', '/api/admin/mail', null, aliceToken);
  H.check('普通用户读配置 403', userRead.status === 403);
  const anonSave = await H.req(S.base, 'PUT', '/api/admin/mail', { enabled: true });
  H.check('未登录改配置 401', anonSave.status === 401);

  // 提成普通管理员也不行：发信配置只对首位管理员开放
  const promoted = await H.req(S.base, 'POST', '/api/admin/users/' + encodeURIComponent(aliceMe.json.id) + '/promote', {}, rootToken);
  H.check('root 可把用户提为管理员', promoted.status === 200 && promoted.json.role === 'admin', promoted.text.slice(0, 160));
  const adminSession = await H.login(S.base, 'alice', PW);
  H.check('新管理员角色为 admin', adminSession.role === 'admin');
  const adminSave = await H.req(S.base, 'PUT', '/api/admin/mail', { enabled: true }, adminSession.token);
  H.check('管理员（非首位）改配置 403', adminSave.status === 403, adminSave.text.slice(0, 160));
  const adminRead = await H.req(S.base, 'GET', '/api/admin/mail', null, adminSession.token);
  H.check('管理员（非首位）读配置 403', adminRead.status === 403);
  const adminTest = await H.req(S.base, 'POST', '/api/admin/mail/test', { to: 'ops@veil.test' }, adminSession.token);
  H.check('管理员（非首位）测发信 403', adminTest.status === 403);
  await H.req(S.base, 'POST', '/api/admin/users/' + encodeURIComponent(aliceMe.json.id) + '/demote', {}, rootToken);
  const demoted = await H.req(S.base, 'GET', '/api/auth/me', null, adminSession.token);
  H.check('降级回普通用户', demoted.json.role === 'user');

  // ---------- 6. 控制台绑定 / 换绑 ----------
  const capBind = await captchaAnswer(S);
  const bindSendNoAuth = await requestCode(S, Object.assign({ purpose: 'bind', email: 'alice2@veil.test' }, capBind));
  H.check('未登录绑定发码 401', bindSendNoAuth.status === 401);

  const bindSend = await requestCode(S, { purpose: 'bind', email: 'alice2@veil.test' }, aliceToken);
  H.check('登录后可给新邮箱发绑定验证码', bindSend.status === 200 && bindSend.json.sent === true, bindSend.text.slice(0, 160));
  const bindCode = codeOf(smtp.last());
  H.check('绑定验证码邮件到达', /^\d{6}$/.test(bindCode));

  const bindBad = await H.req(S.base, 'POST', '/api/auth/email/bind', { email: 'alice2@veil.test', emailCode: 'abc' }, aliceToken);
  H.check('验证码格式非法 400', bindBad.status === 400);

  const bindOk = await H.req(S.base, 'POST', '/api/auth/email/bind', { email: 'alice2@veil.test', emailCode: bindCode }, aliceToken);
  H.check('换绑邮箱成功', bindOk.status === 200 && bindOk.json.email === 'alice2@veil.test', bindOk.text.slice(0, 160));
  const meAfterBind = await H.req(S.base, 'GET', '/api/auth/me', null, aliceToken);
  H.check('me 反映新邮箱', meAfterBind.json.email === 'alice2@veil.test');

  const rebindSameCode = await H.req(S.base, 'POST', '/api/auth/email/bind',
    { email: 'alice2@veil.test', emailCode: bindCode }, aliceToken);
  H.check('验证码只能消费一次', rebindSameCode.status === 400 &&
    rebindSameCode.json.error === 'email_code_invalid', rebindSameCode.text.slice(0, 160));

  // ---------- 7. 邮箱找回密码 ----------
  const capReset = await captchaAnswer(S);
  const resetSend = await requestCode(S, Object.assign({ purpose: 'reset', email: 'alice2@veil.test' }, capReset));
  H.check('找回密码验证码已发送', resetSend.status === 200 && resetSend.json.sent === true, resetSend.text.slice(0, 160));
  const resetCode = codeOf(smtp.last());
  H.check('找回密码邮件含验证码', /^\d{6}$/.test(resetCode));

  const badPw = await H.req(S.base, 'POST', '/api/auth/password/reset', {
    email: 'alice2@veil.test', emailCode: resetCode, newPassword: 'short', confirmPassword: 'short',
  });
  H.check('新密码过短 400', badPw.status === 400 && badPw.json.error === 'password_too_short');

  const resetOk = await H.req(S.base, 'POST', '/api/auth/password/reset', {
    email: 'alice2@veil.test', emailCode: resetCode, newPassword: PW2, confirmPassword: PW2,
  });
  H.check('凭邮箱重置密码成功', resetOk.status === 200 && resetOk.json.username === 'alice', resetOk.text.slice(0, 160));
  const oldSession = await H.req(S.base, 'GET', '/api/auth/me', null, aliceToken);
  H.check('重置后旧会话立即失效', oldSession.status === 401);
  const newLogin = await H.login(S.base, 'alice', PW2);
  H.check('新密码可登录', typeof newLogin.token === 'string' && newLogin.role === 'user');
  const aliceToken2 = newLogin.token;

  // ---------- 8. 不暴露账号是否存在 ----------
  const before = smtp.count();
  const ghostCap = await captchaAnswer(S);
  const ghostSend = await requestCode(S, Object.assign({ purpose: 'reset', email: 'ghost@veil.test' }, ghostCap));
  H.check('未知邮箱静默跳过（不回 404）', ghostSend.status === 200 && ghostSend.json.sent === false);
  H.check('未知邮箱不发信', smtp.count() === before);
  const ghostReset = await H.req(S.base, 'POST', '/api/auth/password/reset', {
    email: 'ghost@veil.test', emailCode: '123456', newPassword: PW2, confirmPassword: PW2,
  });
  H.check('未知邮箱重置 400 通用错误', ghostReset.status === 400 && ghostReset.json.error === 'email_code_invalid');

  // ---------- 9. 尝试次数上限 ----------
  const capBind2 = await captchaAnswer(S);
  const bindSend2 = await requestCode(S, { purpose: 'bind', email: 'alice3@veil.test' }, aliceToken2);
  H.check('再发一枚绑定码', bindSend2.status === 200 && bindSend2.json.sent === true, bindSend2.text.slice(0, 160));
  const realCode = codeOf(smtp.last());
  const guess = realCode === '111111' ? '222222' : '111111';
  let lastWrong = null;
  for (let i = 0; i < 5; i++) {
    lastWrong = await H.req(S.base, 'POST', '/api/auth/email/bind', { email: 'alice3@veil.test', emailCode: guess }, aliceToken2);
  }
  H.check('连续试错仍回 400', lastWrong.status === 400 && lastWrong.json.error === 'email_code_invalid');
  const exhausted = await H.req(S.base, 'POST', '/api/auth/email/bind', { email: 'alice3@veil.test', emailCode: realCode }, aliceToken2);
  H.check('试错超限后正确码也拒绝', exhausted.status === 400 && exhausted.json.error === 'email_code_invalid');

  // ---------- 10. 邮箱唯一 ----------
  const invite2 = await H.req(S.base, 'POST', '/api/invites', { ttlHours: 24 }, rootToken);
  const capBob = await captchaAnswer(S);
  const bobSend = await requestCode(S, Object.assign({ purpose: 'register', email: 'bob@veil.test' }, capBob));
  H.check('bob 注册验证码已发送', bobSend.status === 200 && bobSend.json.sent === true, bobSend.text.slice(0, 160));
  const bobCode = codeOf(smtp.last());
  const bobReg = await H.req(S.base, 'POST', '/api/auth/register', Object.assign({
    inviteCode: invite2.json.invite.code, username: 'bob', password: PW, confirmPassword: PW,
    email: 'bob@veil.test', emailCode: bobCode,
  }, await captchaAnswer(S)));
  H.check('第二个账号注册成功', bobReg.status === 200, bobReg.text.slice(0, 160));

  const dupBindSend = await requestCode(S, { purpose: 'bind', email: 'bob@veil.test' }, aliceToken2);
  H.check('绑定已占用邮箱 409 email_taken', dupBindSend.status === 409 && dupBindSend.json.error === 'email_taken');

  const dupRegSend = await requestCode(S, Object.assign({ purpose: 'register', email: 'bob@veil.test' }, await captchaAnswer(S)));
  H.check('注册到已占用邮箱时不发信', dupRegSend.status === 200 && dupRegSend.json.sent === false);

  // ---------- 10b. 登录：邮箱作为账号 / 邮箱 + 验证码 ----------
  const byEmailLogin = await H.req(S.base, 'POST', '/api/auth/login',
    Object.assign({ username: 'ALICE2@Veil.TEST', password: PW2 }, await captchaAnswer(S)));
  H.check('可用邮箱 + 密码登录（大小写不敏感）', byEmailLogin.status === 200 &&
    byEmailLogin.json.username === 'alice' && byEmailLogin.json.email === 'alice2@veil.test', byEmailLogin.text.slice(0, 160));
  const byNameLogin = await H.req(S.base, 'POST', '/api/auth/login',
    Object.assign({ username: 'alice', password: PW2 }, await captchaAnswer(S)));
  H.check('用户名 + 密码仍然可登录', byNameLogin.status === 200 && byNameLogin.json.username === 'alice');
  const noSuchId = await H.req(S.base, 'POST', '/api/auth/login',
    Object.assign({ username: 'ghost@veil.test', password: PW2 }, await captchaAnswer(S)));
  H.check('不存在的邮箱登录 401', noSuchId.status === 401 && noSuchId.json.error === 'invalid_credentials');

  const capLogin = await captchaAnswer(S);
  const loginSend = await requestCode(S, Object.assign({ purpose: 'login', email: 'alice2@veil.test' }, capLogin));
  H.check('登录验证码已发送', loginSend.status === 200 && loginSend.json.sent === true, loginSend.text.slice(0, 160));
  const loginMail = parseMail(smtp.last());
  H.check('登录验证码邮件为 HTML 且含验证码', loginMail.html.indexOf('登录验证码') !== -1 &&
    /^\d{6}$/.test(codeOf(smtp.last())));
  const loginCode = codeOf(smtp.last());

  const codeLogin = await H.req(S.base, 'POST', '/api/auth/login/email', { email: 'Alice2@Veil.TEST', emailCode: loginCode });
  H.check('邮箱 + 验证码可登录', codeLogin.status === 200 && typeof codeLogin.json.token === 'string' &&
    codeLogin.json.role === 'user', codeLogin.text.slice(0, 160));
  const codeLoginMe = await H.req(S.base, 'GET', '/api/auth/me', null, codeLogin.json.token);
  H.check('验证码登录建立独立网页会话', codeLoginMe.status === 200 && codeLoginMe.json.username === 'alice' &&
    codeLoginMe.json.tokens.length === 0);

  const reuseLoginCode = await H.req(S.base, 'POST', '/api/auth/login/email', { email: 'alice2@veil.test', emailCode: loginCode });
  H.check('登录验证码只能用一次', reuseLoginCode.status === 400 && reuseLoginCode.json.error === 'email_code_invalid');

  const anonLoginSend = await requestCode(S, Object.assign({ purpose: 'login', email: 'ghost@veil.test' }, await captchaAnswer(S)));
  H.check('未绑定邮箱的登录码静默跳过', anonLoginSend.status === 200 && anonLoginSend.json.sent === false);
  const anonLogin = await H.req(S.base, 'POST', '/api/auth/login/email', { email: 'ghost@veil.test', emailCode: '123456' });
  H.check('未绑定邮箱验证码登录 401', anonLogin.status === 401 && anonLogin.json.error === 'invalid_credentials');

  // ---------- 11. 解绑需要密码 ----------
  const unbindNoPw = await H.req(S.base, 'DELETE', '/api/auth/email', {}, aliceToken2);
  H.check('缺密码解绑 400', unbindNoPw.status === 400 && unbindNoPw.json.error === 'current_password_required');
  const unbindBadPw = await H.req(S.base, 'DELETE', '/api/auth/email', { password: 'nope-nope-nope' }, aliceToken2);
  H.check('密码错误解绑 403', unbindBadPw.status === 403 && unbindBadPw.json.error === 'invalid_current_password');
  const unbindOk = await H.req(S.base, 'DELETE', '/api/auth/email', { password: PW2 }, aliceToken2);
  H.check('解绑成功且邮箱清空', unbindOk.status === 200 && unbindOk.json.email === null);
  const meUnbound = await H.req(S.base, 'GET', '/api/auth/me', null, aliceToken2);
  H.check('解绑后 me.email 为空', meUnbound.json.email === null);

  // ---------- 12. 连通失败映射 502 ----------
  const closed = net.createServer();
  const closedPort = await new Promise((resolve) => {
    closed.listen(0, '127.0.0.1', () => {
      const p = closed.address().port;
      closed.close(() => resolve(p));
    });
  });
  await H.req(S.base, 'PUT', '/api/admin/mail', { port: closedPort, timeoutMs: 3000 }, rootToken);
  const deadTest = await H.req(S.base, 'POST', '/api/admin/mail/test', { to: 'ops@veil.test' }, rootToken);
  H.check('连不上 SMTP 回 502 smtp_error', deadTest.status === 502 && deadTest.json.error === 'smtp_error' &&
    deadTest.json.detail && deadTest.json.detail.stage === 'connect', deadTest.text.slice(0, 160));

  const wrongAuth = await H.req(S.base, 'PUT', '/api/admin/mail', {
    port: smtp.port, user: 'mailer', password: 'wrong-pass', timeoutMs: 10000,
  }, rootToken);
  H.check('改回可用端口并设置错误口令', wrongAuth.status === 200);
  const authFail = await H.req(S.base, 'POST', '/api/admin/mail/test', { to: 'ops@veil.test' }, rootToken);
  H.check('认证失败回 502（stage=auth）', authFail.status === 502 && authFail.json.detail &&
    authFail.json.detail.stage === 'auth', authFail.text.slice(0, 160));

  const restore = await H.req(S.base, 'PUT', '/api/admin/mail', { password: 'mailer-pass' }, rootToken);
  H.check('恢复正确口令', restore.status === 200 && restore.json.mail.ready === true);

  // ---------- 13. 关闭发信后回到邀请码注册 ----------
  const off = await H.req(S.base, 'PUT', '/api/admin/mail', { enabled: false }, rootToken);
  H.check('关闭发信', off.status === 200 && off.json.mail.ready === false);
  const probeOff = await H.req(S.base, 'GET', '/api/auth/register-admin');
  H.check('关闭后注册不再要求邮箱', probeOff.json.mailEnabled === false);

  const invite3 = await H.req(S.base, 'POST', '/api/invites', { ttlHours: 24 }, rootToken);
  const carolReg = await H.req(S.base, 'POST', '/api/auth/register', Object.assign({
    inviteCode: invite3.json.invite.code, username: 'carol', password: PW, confirmPassword: PW,
  }, await captchaAnswer(S)));
  H.check('关闭后仅凭邀请码即可注册', carolReg.status === 200 && carolReg.json.role === 'user', carolReg.text.slice(0, 160));
  H.check('关闭时注册不带邮箱', (H.readData('users').find((u) => u.username === 'carol') || {}).email === undefined);

  // ---------- 14. 验证码清理 ----------
  const staleId = 'ec-stale-test';
  db.insertEmailCode({
    id: staleId,
    purpose: 'register',
    email: 'stale@veil.test',
    codeHash: 'deadbeef',
    createdAt: Date.now() - 3 * 24 * 3600e3,
    expiresAt: Date.now() - 2 * 24 * 3600e3,
  });
  H.check('过期验证码被清理', (await auth.pruneEmailCodes()) >= 1);
  H.check('清理后查不到该记录', db.getEmailCodeById(staleId) === null);

  // ---------- 15. 协议层细节 ----------
  const parsed = mailer.parseResponse('250-A\r\n250-B\r\n250 C\r\nleftover');
  H.check('多行响应解析正确', parsed && parsed.code === 250 && /A\nB\nC/.test(parsed.text) && parsed.rest === 'leftover');
  H.check('不完整响应返回 null', mailer.parseResponse('250-A\r\n') === null);
  H.check('邮箱归一化拒绝非法输入', mailer.normalizeEmail('a b@c.d') === null && mailer.normalizeEmail('x@y.z') === 'x@y.z');

  // ---------- 16. 所有邮件（含测试邮件）都是 HTML + 纯文本双版本 ----------
  const allMails = smtp.messages.map((raw) => parseMail(raw));
  const parsedAll = allMails.map((m) => ({
    multipart: /multipart\/alternative/i.test(m.headers['content-type'] || ''),
    brand: m.html.indexOf('VeilRelay') !== -1 && m.html.indexOf('帷渡') !== -1,
    styled: m.html.indexOf('#0a0a0b') !== -1 && m.html.indexOf('border-radius:16px') !== -1,
    text: m.text.length > 0,
    external: /https?:\/\//i.test(m.html) || /<img[\s>]/i.test(m.html),
  }));
  H.check('邮件总数足够覆盖各类用途', allMails.length >= 6, 'mails=' + allMails.length);
  H.check('每一封都是 multipart/alternative', parsedAll.every((m) => m.multipart));
  H.check('每一封 HTML 都带站点品牌与样式', parsedAll.every((m) => m.brand && m.styled));
  H.check('每一封都保留纯文本兜底', parsedAll.every((m) => m.text));
  H.check('每一封都零外链（无 CDN/图片）', parsedAll.every((m) => !m.external));

  await S.stop();
  await smtp.close();

  H.summary('mail');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
