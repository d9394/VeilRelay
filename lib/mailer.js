// VeilRelay · lib/mailer.js —— 第三方 SMTP 发信（零 npm 依赖，net/tls 手写协议）。
//
// 职责：
//   1. SMTP 配置的读写（仅管理员可改，见 server.js /api/admin/mail）：
//      host / port / secure(ssl|starttls|none) / user / password / from / fromName / timeoutMs。
//   2. 最小 SMTP 客户端：EHLO → (STARTTLS) → AUTH PLAIN|LOGIN → MAIL FROM → RCPT TO → DATA → QUIT。
//   3. 验证码邮件与测试邮件的正文模板。
//
// 安全契约：
//   * SMTP 口令落盘前用 AES-256-GCM 封装，密钥 = HMAC-SHA256(pepper, 'veil:smtp:secret:v1')，
//     pepper 在 data/.secret（与库文件分离）。库泄露不足以还原口令。
//   * 任何日志、错误消息、错误体都不带口令；错误只回固定码 smtp_error + 阶段名。
//   * 邮件正文一律 base64 传输，避免点填充/行宽/8BITMIME 兼容问题；主题按 RFC 2047 编码。
//   * 用严格 TLS 校验（minVersion 1.2）；仅 VEIL_SMTP_INSECURE=1 时放宽到自签证书（测试/内网自建）。
//
// 配置存放：docs 表的 'mail' 文档（store.read('mail') / store.write('mail', ...)），不需要建表。
'use strict';

const net = require('net');
const tls = require('tls');
const os = require('os');
const crypto = require('crypto');

const store = require('./store');
const logger = require('./logger');
const cryptoUtil = require('./crypto-util');

const DOC_NAME = 'mail';
const SECURE_MODES = ['ssl', 'starttls', 'none'];
const DEFAULT_PORT_BY_MODE = { ssl: 465, starttls: 587, none: 25 };
const TIMEOUT_MS_DEFAULT = 15000;
const TIMEOUT_MS_MIN = 3000;
const TIMEOUT_MS_MAX = 60000;
const HOST_MAX_LEN = 255;
const USER_MAX_LEN = 255;
const PASS_MAX_LEN = 512;
const FROM_NAME_MAX_LEN = 64;
const SUBJECT_MAX_LEN = 120;
const EMAIL_MAX_LEN = 254;
const CRLF_RE = /[\r\n\u0000]/;
const HOST_RE = /^[A-Za-z0-9._:[\]-]+$/;
const EMAIL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const ALLOW_INSECURE_TLS = process.env.VEIL_SMTP_INSECURE === '1';

const PURPOSES = ['register', 'reset', 'bind', 'login', 'test'];

function httpError(status, message, data) {
  const err = new Error(message);
  err.code = status;
  if (data) err.data = data;
  return err;
}

// ---- 校验 / 归一化 ----

// 签名: validateEmail(raw): string | null —— 只校验与去空白，**保留原始大小写**。
//   发件人地址（From）走这条：SMTP 地址的本地部分理论上区分大小写，用户怎么填就怎么发，
//   擅自改成小写会改掉别人信封上的标识。
function validateEmail(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '' || value.length > EMAIL_MAX_LEN) return null;
  if (CRLF_RE.test(value)) return null;
  if (!EMAIL_RE.test(value)) return null;
  return value;
}

// 签名: normalizeEmail(raw): string | null —— 小写 + 去空白 + 格式校验。
//   账号邮箱（users.email）用这条：它同时是「身份」与唯一索引键，必须归一化才能判断重复。
function normalizeEmail(raw) {
  const value = validateEmail(raw);
  return value === null ? null : value.toLowerCase();
}

function isIpLiteral(host) {
  if (net.isIP(host) !== 0) return true;
  return host.startsWith('[') && host.endsWith(']');
}

function classifySocketError(err) {
  const code = err && err.code ? String(err.code) : '';
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'timeout';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'reset';
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return 'unreachable';
  return code === '' ? 'network' : 'network';
}

// ---- 口令封装 ----

function sealKey() {
  return crypto.createHmac('sha256', cryptoUtil.getPepper()).update('veil:smtp:secret:v1', 'utf8').digest();
}

// 签名: sealSecret(plain): {iv, ct, tag} | null
function sealSecret(plain) {
  if (typeof plain !== 'string' || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv: iv.toString('hex'), ct: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

// 签名: unsealSecret(payload): string —— 任何失败返回 ''（绝不抛）
function unsealSecret(payload) {
  try {
    if (!payload || typeof payload !== 'object') return '';
    const iv = Buffer.from(String(payload.iv || ''), 'hex');
    const tag = Buffer.from(String(payload.tag || ''), 'base64');
    if (iv.length !== 12 || tag.length !== 16) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', sealKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      decipher.update(Buffer.from(String(payload.ct || ''), 'base64')),
      decipher.final(),
    ]).toString('utf8');
    return plain;
  } catch {
    return '';
  }
}

// ---- 配置读写 ----

function normalizeConfig(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const secure = SECURE_MODES.indexOf(String(r.secure)) !== -1 ? String(r.secure) : 'starttls';
  const portNum = Number(r.port);
  const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : DEFAULT_PORT_BY_MODE[secure];
  const timeoutNum = Number(r.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutNum)
    ? Math.min(TIMEOUT_MS_MAX, Math.max(TIMEOUT_MS_MIN, Math.floor(timeoutNum)))
    : TIMEOUT_MS_DEFAULT;
  return {
    enabled: r.enabled === true,
    host: typeof r.host === 'string' ? r.host.trim().slice(0, HOST_MAX_LEN) : '',
    port,
    secure,
    user: typeof r.user === 'string' ? r.user.trim().slice(0, USER_MAX_LEN) : '',
    pass: r.pass && typeof r.pass === 'object' ? r.pass : null,
    from: typeof r.from === 'string' ? r.from.trim().slice(0, EMAIL_MAX_LEN) : '',
    fromName: typeof r.fromName === 'string' && r.fromName.trim() !== '' ? r.fromName.trim().slice(0, FROM_NAME_MAX_LEN) : 'VeilRelay',
    timeoutMs,
    updatedAt: Number.isFinite(Number(r.updatedAt)) ? Number(r.updatedAt) : null,
    updatedBy: r.updatedBy === undefined || r.updatedBy === null ? null : String(r.updatedBy),
  };
}

// 签名: getConfig(): Promise<config> —— 完整配置（含封装后的口令），仅供 lib 内部使用
async function getConfig() {
  return normalizeConfig(await store.read(DOC_NAME));
}

// 配置是否真的能发信：打开开关 + 填了服务器 + 发件人合法
function isReady(cfg) {
  if (!cfg || cfg.enabled !== true) return false;
  if (typeof cfg.host !== 'string' || cfg.host === '') return false;
  return validateEmail(cfg.from) !== null;
}

// 签名: getPublicConfig(): Promise<object> —— 给管理后台的视图，永不含口令
async function getPublicConfig() {
  return toView(await getConfig());
}

function toView(cfg) {
  return {
    enabled: cfg.enabled === true,
    ready: isReady(cfg),
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    user: cfg.user,
    hasPassword: Boolean(cfg.pass && typeof cfg.pass.ct === 'string' && cfg.pass.ct !== ''),
    from: cfg.from,
    fromName: cfg.fromName,
    timeoutMs: cfg.timeoutMs,
    updatedAt: cfg.updatedAt,
    updatedBy: cfg.updatedBy,
  };
}

// 签名: saveConfig(patch, actorId): Promise<view> —— 校验后整份写回；password 留空表示不改
async function saveConfig(patch, actorId) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const current = await getConfig();
  const next = Object.assign({}, current);

  if (p.enabled !== undefined) next.enabled = p.enabled === true || p.enabled === 'true' || p.enabled === 1;
  if (p.secure !== undefined) {
    const mode = String(p.secure);
    if (SECURE_MODES.indexOf(mode) === -1) throw httpError(400, 'invalid_smtp_secure');
    next.secure = mode;
  }
  if (p.host !== undefined) {
    const host = String(p.host === null ? '' : p.host).trim();
    if (host.length > HOST_MAX_LEN || (host !== '' && !HOST_RE.test(host))) throw httpError(400, 'invalid_smtp_host');
    next.host = host;
  }
  if (p.port !== undefined && p.port !== null && p.port !== '') {
    const port = Number(p.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'invalid_smtp_port');
    next.port = port;
  } else if (p.port === null || p.port === '') {
    next.port = DEFAULT_PORT_BY_MODE[next.secure];
  }
  if (p.user !== undefined) {
    const user = String(p.user === null ? '' : p.user).trim();
    if (user.length > USER_MAX_LEN || CRLF_RE.test(user)) throw httpError(400, 'invalid_smtp_user');
    next.user = user;
  }
  if (p.from !== undefined) {
    // 发件人保留用户填写的大小写（只校验格式），不做小写归一化
    const from = validateEmail(String(p.from === null ? '' : p.from));
    if (from === null) throw httpError(400, 'invalid_from');
    next.from = from;
  }
  if (p.fromName !== undefined) {
    const name = String(p.fromName === null ? '' : p.fromName).trim();
    if (name.length > FROM_NAME_MAX_LEN || CRLF_RE.test(name)) throw httpError(400, 'invalid_from_name');
    next.fromName = name === '' ? 'VeilRelay' : name;
  }
  if (p.timeoutMs !== undefined && p.timeoutMs !== null && p.timeoutMs !== '') {
    const ms = Number(p.timeoutMs);
    if (!Number.isInteger(ms) || ms < TIMEOUT_MS_MIN || ms > TIMEOUT_MS_MAX) throw httpError(400, 'invalid_smtp_timeout');
    next.timeoutMs = ms;
  }

  // 口令：password 非空即覆盖；clearPassword=true 时清空
  if (p.clearPassword === true) {
    next.pass = null;
  } else if (p.password !== undefined && p.password !== null && p.password !== '') {
    const plain = String(p.password);
    if (plain.length > PASS_MAX_LEN || CRLF_RE.test(plain)) throw httpError(400, 'invalid_smtp_password');
    next.pass = sealSecret(plain);
  }

  if (next.enabled) {
    if (next.host === '') throw httpError(400, 'invalid_smtp_host');
    if (validateEmail(next.from) === null) throw httpError(400, 'invalid_from');
    if (next.user !== '' && !(next.pass && next.pass.ct)) throw httpError(400, 'invalid_smtp_password');
  }

  next.updatedAt = Date.now();
  next.updatedBy = actorId === undefined || actorId === null ? null : String(actorId);

  await store.write(DOC_NAME, {
    enabled: next.enabled,
    host: next.host,
    port: next.port,
    secure: next.secure,
    user: next.user,
    pass: next.pass,
    from: next.from,
    fromName: next.fromName,
    timeoutMs: next.timeoutMs,
    updatedAt: next.updatedAt,
    updatedBy: next.updatedBy,
  });
  logger.info('mail_config_saved', {
    enabled: next.enabled,
    secure: next.secure,
    port: next.port,
    auth: next.user !== '',
    by: next.updatedBy,
  });
  return toView(next);
}

// ---- SMTP 协议 ----

// 解析一条（可能多行）SMTP 响应；不完整返回 null
function parseResponse(buf) {
  const lines = buf.split('\r\n');
  let offset = 0;
  let code = 0;
  const texts = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isLast = i === lines.length - 1;
    if (isLast) {
      if (line !== '') return null; // 末行没有以 CRLF 结束：继续等
      break;
    }
    const m = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!m) return null; // 协议异常：等超时兜底
    code = Number(m[1]);
    texts.push(m[3]);
    offset += Buffer.byteLength(line, 'utf8') + 2;
    if (m[2] === ' ') return { code, text: texts.join('\n'), rest: buf.slice(offset) };
  }
  return null;
}

class SmtpConnection {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.buf = '';
    this.pending = null;
    this.failure = null;
    socket.setEncoding('utf8');
    if (typeof socket.setTimeout === 'function') socket.setTimeout(0);
    socket.setTimeout(timeoutMs, () => this.fail(httpError(502, 'smtp_error', { stage: 'timeout' })));
    socket.on('data', (chunk) => {
      this.buf += chunk;
      this.drain();
    });
    socket.on('error', (err) => this.fail(httpError(502, 'smtp_error', { stage: 'connect', reason: classifySocketError(err) })));
    socket.on('close', () => this.fail(httpError(502, 'smtp_error', { stage: 'closed' })));
  }

  fail(err) {
    if (this.failure) return;
    this.failure = err;
    const pending = this.pending;
    this.pending = null;
    if (pending) pending.reject(err);
    try {
      this.socket.destroy();
    } catch {
      /* 已经断开 */
    }
  }

  drain() {
    if (this.pending === null) return;
    const parsed = parseResponse(this.buf);
    if (parsed === null) return;
    this.buf = parsed.rest;
    const pending = this.pending;
    this.pending = null;
    pending.resolve({ code: parsed.code, text: parsed.text });
  }

  read() {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.drain();
    });
  }

  write(line) {
    if (this.failure) throw this.failure;
    this.socket.write(String(line) + '\r\n', 'utf8');
  }

  async command(line, okCodes, stage) {
    this.write(line);
    const res = await this.read();
    if (okCodes.indexOf(res.code) === -1) {
      throw httpError(502, 'smtp_error', { stage: stage || 'command', reply: String(res.code) });
    }
    return res;
  }

  async expect(okCodes, stage) {
    const res = await this.read();
    if (okCodes.indexOf(res.code) === -1) {
      throw httpError(502, 'smtp_error', { stage: stage || 'command', reply: String(res.code) });
    }
    return res;
  }

  close() {
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
  }

  destroy() {
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

function tlsOptions(cfg, socket) {
  const opts = {
    rejectUnauthorized: ALLOW_INSECURE_TLS ? false : true,
    minVersion: 'TLSv1.2',
  };
  if (socket) opts.socket = socket;
  else {
    opts.host = cfg.host;
    opts.port = cfg.port;
  }
  if (!isIpLiteral(cfg.host)) opts.servername = cfg.host;
  return opts;
}

function openSocket(cfg) {
  return new Promise((resolve, reject) => {
    let socket = null;
    let settled = false;
    const onError = (err) => {
      if (settled) return;
      settled = true;
      try {
        if (socket) socket.destroy();
      } catch {
        /* ignore */
      }
      reject(httpError(502, 'smtp_error', { stage: 'connect', reason: classifySocketError(err) }));
    };
    if (cfg.secure === 'ssl') {
      socket = tls.connect(tlsOptions(cfg), () => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', onError);
        resolve(socket);
      });
    } else {
      socket = net.connect({ host: cfg.host, port: cfg.port }, () => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', onError);
        resolve(socket);
      });
    }
    socket.once('error', onError);
    socket.setTimeout(cfg.timeoutMs, () => {
      onError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    });
  });
}

function upgradeToTls(conn, cfg) {
  return new Promise((resolve, reject) => {
    const raw = conn.socket;
    raw.removeAllListeners('data');
    raw.removeAllListeners('error');
    raw.removeAllListeners('close');
    raw.removeAllListeners('timeout');
    try {
      raw.setTimeout(0);
    } catch {
      /* ignore */
    }
    const secure = tls.connect(tlsOptions(cfg, raw), () => {
      secure.removeListener('error', onError);
      resolve(secure);
    });
    const onError = (err) => reject(httpError(502, 'smtp_error', { stage: 'starttls', reason: classifySocketError(err) }));
    secure.once('error', onError);
  });
}

async function ehlo(conn, hostname) {
  const res = await conn.command('EHLO ' + hostname, [250], 'ehlo');
  const caps = String(res.text || '').toUpperCase();
  return { caps, text: res.text };
}

async function authenticate(conn, cfg, caps) {
  const pass = unsealSecret(cfg.pass);
  if (pass === '') throw httpError(502, 'smtp_error', { stage: 'auth', reason: 'no_credential' });
  const supportsPlain = caps.indexOf('PLAIN') !== -1;
  const supportsLogin = caps.indexOf('LOGIN') !== -1;
  if (!supportsPlain && supportsLogin) {
    await conn.command('AUTH LOGIN', [334], 'auth');
    await conn.command(Buffer.from(cfg.user, 'utf8').toString('base64'), [334], 'auth');
    await conn.command(Buffer.from(pass, 'utf8').toString('base64'), [235], 'auth');
    return;
  }
  const token = Buffer.from('\u0000' + cfg.user + '\u0000' + pass, 'utf8').toString('base64');
  await conn.command('AUTH PLAIN ' + token, [235], 'auth');
}

function encodedHeaderValue(value) {
  const text = String(value === null || value === undefined ? '' : value).replace(/[\r\n]+/g, ' ').trim();
  if (text === '') return '';
  // ASCII 可见字符原样保留；含非 ASCII 时按 RFC 2047 的 base64 编码字
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return '=?UTF-8?B?' + Buffer.from(text, 'utf8').toString('base64') + '?=';
}

function formatAddress(email, name) {
  const addr = '<' + email + '>';
  const label = encodedHeaderValue(name);
  if (label === '') return addr;
  if (/^[\x20-\x7e]*$/.test(String(name))) return '"' + String(name).replace(/["\\]/g, '') + '" ' + addr;
  return label + ' ' + addr;
}

function wrapBase64(text) {
  const b64 = Buffer.from(String(text), 'utf8').toString('base64');
  const out = [];
  for (let i = 0; i < b64.length; i += 76) out.push(b64.slice(i, i + 76));
  return out.join('\r\n');
}

// ---- HTML 版正文（与站点视觉一致：深色底 + 卡片 + 强调色等宽验证码）----
//   纯 table + 内联样式：邮件客户端不吃 <style>、不吃外部字体/图片，所以这里只用颜色、间距与字号。
//   与站点同色值：bg #0a0a0b / surface #121214 / line #232329 / text #f2f2f4 / muted #8d8d99 / accent #7f9bff。
const MAIL_THEME = {
  bg: '#0a0a0b',
  surface: '#121214',
  surface2: '#18181b',
  line: '#232329',
  text: '#f2f2f4',
  text2: '#c6c6cf',
  muted: '#8d8d99',
  accent: '#7f9bff',
  fontSans: "'Inter','SF Pro Text',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,'Microsoft YaHei',sans-serif",
  fontMono: "ui-monospace,'SFMono-Regular','JetBrains Mono',Menlo,Consolas,'Liberation Mono',monospace",
};

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 签名: renderHtmlMail({lead, code, ttlMinutes, label, note}) → html 字符串
function renderHtmlMail(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const t = MAIL_THEME;
  const label = escapeHtml(o.label || '验证码');
  const lead = escapeHtml(o.lead || '');
  const note = escapeHtml(o.note || '').replace(/\n/g, '<br>');
  const code = escapeHtml(o.code || '');
  const ttl = Number.isFinite(Number(o.ttlMinutes)) && Number(o.ttlMinutes) > 0 ? Math.floor(Number(o.ttlMinutes)) : 0;

  const codeBlock = code === ''
    ? ''
    : '<tr><td style="padding:0 28px 8px;">' +
        '<div style="border:1px solid ' + t.line + ';border-radius:12px;background:' + t.surface2 + ';padding:22px 24px;text-align:center;">' +
          '<div style="font:500 11.5px/1.4 ' + t.fontMono + ';letter-spacing:.16em;text-transform:uppercase;color:' + t.muted + ';padding-bottom:12px;">' + label + '</div>' +
          '<div style="font:400 30px/1.2 ' + t.fontMono + ';letter-spacing:.34em;color:' + t.accent + ';white-space:nowrap;">' + code + '</div>' +
          (ttl > 0
            ? '<div style="font:400 12px/1.6 ' + t.fontSans + ';color:' + t.muted + ';padding-top:12px;">' + ttl + ' 分钟内有效，只能使用一次</div>'
            : '') +
        '</div>' +
      '</td></tr>';

  return [
    '<!doctype html>',
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="color-scheme" content="dark light">',
    '<title>VeilRelay</title></head>',
    '<body style="margin:0;padding:0;background:' + t.bg + ';">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:' + t.bg + ';padding:32px 12px;">',
    '<tr><td align="center">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;width:100%;border:1px solid ' + t.line + ';border-radius:16px;background:' + t.surface + ';">',
    // 品牌行
    '<tr><td style="padding:22px 28px 0;">',
    '<div style="font:500 14px/1.4 ' + t.fontSans + ';color:' + t.text + ';">VeilRelay' +
      '<span style="color:' + t.muted + ';font-weight:400;">　/ 帷渡</span></div>',
    '<div style="height:1px;background:' + t.line + ';margin-top:18px;"></div>',
    '</td></tr>',
    // 标题与正文
    '<tr><td style="padding:22px 28px 4px;">',
    '<div style="font:300 22px/1.35 ' + t.fontSans + ';letter-spacing:-.01em;color:' + t.text + ';">' + label + '</div>',
    '<div style="font:400 13.5px/1.7 ' + t.fontSans + ';color:' + t.text2 + ';padding-top:10px;">' + lead + '</div>',
    '</td></tr>',
    '<tr><td style="height:18px;"></td></tr>',
    codeBlock,
    // 提示
    '<tr><td style="padding:18px 28px 0;">',
    '<div style="font:400 12.5px/1.7 ' + t.fontSans + ';color:' + t.muted + ';">' + note + '</div>',
    '</td></tr>',
    '<tr><td style="padding:24px 28px 0;"><div style="height:1px;background:' + t.line + ';"></div></td></tr>',
    // 页脚
    '<tr><td style="padding:16px 28px 24px;">',
    '<div style="font:400 11.5px/1.6 ' + t.fontSans + ';color:' + t.muted + ';">' +
      '这封邮件由 VeilRelay 自动发出，请勿回复。<br>如果不是你本人的操作，忽略即可，账号不会有任何变化。' +
    '</div>',
    '</td></tr>',
    '</table>',
    '</td></tr></table>',
    '</body></html>',
  ].join('\n');
}

// 组装 MIME 报文（不含 DATA 结束点）
function buildMessage(cfg, message) {
  const from = validateEmail(cfg.from) || cfg.from; // 原样保留大小写
  const to = message.to;
  const domain = from.indexOf('@') === -1 ? 'veilrelay.invalid' : from.slice(from.indexOf('@') + 1);
  const headers = [
    'From: ' + formatAddress(from, cfg.fromName),
    'To: <' + to + '>',
    'Subject: ' + encodedHeaderValue(message.subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + crypto.randomBytes(12).toString('hex') + '@' + domain + '>',
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
  ];

  const hasHtml = typeof message.html === 'string' && message.html !== '';
  let body;
  if (hasHtml) {
    // multipart/alternative：先纯文本兜底，再 HTML 正文
    const boundary = '=veil-' + crypto.randomBytes(12).toString('hex');
    headers.push('Content-Type: multipart/alternative; boundary="' + boundary + '"');
    body = [
      '--' + boundary,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(message.text),
      '--' + boundary,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(message.html),
      '--' + boundary + '--',
    ].join('\r\n');
  } else {
    headers.push('Content-Type: text/plain; charset=utf-8');
    headers.push('Content-Transfer-Encoding: base64');
    body = wrapBase64(message.text);
  }
  return headers.join('\r\n') + '\r\n\r\n' + body;
}

// 签名: deliver(cfg, message): Promise<{accepted:boolean}> —— 走完整 SMTP 会话
async function deliver(cfg, message) {
  const hostname = String(os.hostname() || 'localhost').replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
  let conn = null;
  try {
    const socket = await openSocket(cfg);
    conn = new SmtpConnection(socket, cfg.timeoutMs);
    await conn.expect([220], 'greeting');
    let { caps } = await ehlo(conn, hostname);

    if (cfg.secure === 'starttls') {
      if (caps.indexOf('STARTTLS') === -1) throw httpError(502, 'smtp_error', { stage: 'starttls', reason: 'unsupported' });
      await conn.command('STARTTLS', [220], 'starttls');
      const secure = await upgradeToTls(conn, cfg);
      conn = new SmtpConnection(secure, cfg.timeoutMs);
      ({ caps } = await ehlo(conn, hostname));
    }

    if (cfg.user !== '') await authenticate(conn, cfg, caps);

    const from = validateEmail(cfg.from) || cfg.from;
    await conn.command('MAIL FROM:<' + from + '>', [250], 'mail_from');
    await conn.command('RCPT TO:<' + message.to + '>', [250, 251], 'rcpt_to');
    await conn.command('DATA', [354], 'data_start');
    const payload = buildMessage(cfg, message);
    conn.write(payload + '\r\n.');
    await conn.expect([250], 'data_end');
    try {
      await conn.command('QUIT', [221], 'quit');
    } catch {
      /* 已经送达，QUIT 失败不影响结果 */
    }
    return { accepted: true };
  } catch (err) {
    // 只记阶段与原因码，绝不记口令/正文
    const data = err && err.data ? err.data : {};
    logger.warn('mail_delivery_failed', { stage: data.stage || 'unknown', reason: data.reason || data.reply || '' });
    throw err;
  } finally {
    if (conn) conn.destroy();
  }
}

// ---- 对外发信 ----

// 签名: sendMail({to, subject, text, html?}): Promise<{ok:true, to}>
//   配置未就绪抛 503 mail_not_configured；html 存在时发 multipart/alternative。
async function sendMail(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const cfg = await getConfig();
  if (!isReady(cfg)) throw httpError(503, 'mail_not_configured');
  const to = validateEmail(o.to); // 收件人同样保留大小写
  if (to === null) throw httpError(400, 'invalid_email');
  const subject = String(o.subject === undefined ? '' : o.subject).replace(/[\r\n]+/g, ' ').trim().slice(0, SUBJECT_MAX_LEN);
  const text = String(o.text === undefined ? '' : o.text);
  const html = typeof o.html === 'string' && o.html !== '' ? o.html : '';
  await deliver(cfg, { to, subject: subject === '' ? 'VeilRelay 通知' : subject, text, html });
  return { ok: true, to };
}

const SUBJECTS = {
  register: '注册验证码',
  reset: '重置密码验证码',
  bind: '绑定邮箱验证码',
  login: '登录验证码',
  test: 'SMTP 配置测试',
};

const LEADS = {
  register: '你正在注册 VeilRelay 账号，请使用下面的验证码完成邮箱验证。',
  reset: '你正在重置 VeilRelay 账号的密码，请使用下面的验证码继续。',
  bind: '你正在给 VeilRelay 账号绑定这个邮箱，请使用下面的验证码确认。',
  login: '你正在用邮箱验证码登录 VeilRelay，请使用下面的验证码完成登录。',
  test: '这是一封来自 VeilRelay 的测试邮件，收到它说明 SMTP 配置可用。',
};

const LABELS = {
  register: '注册验证码',
  reset: '重置密码',
  bind: '绑定邮箱',
  login: '登录验证码',
  test: '测试邮件',
};

// 签名: sendVerificationCode({to, code, purpose, ttlMinutes}): Promise<{ok, to, purpose}>
//   multipart/alternative：纯文本 + 与站点同风格的 HTML
async function sendVerificationCode(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const purpose = PURPOSES.indexOf(String(o.purpose)) !== -1 ? String(o.purpose) : 'register';
  const ttl = Number.isFinite(Number(o.ttlMinutes)) && Number(o.ttlMinutes) > 0 ? Math.floor(Number(o.ttlMinutes)) : 10;
  const code = String(o.code === undefined ? '' : o.code);
  const lead = LEADS[purpose] || LEADS.register;
  const text = [
    lead,
    '',
    '验证码：' + code,
    '有效期：' + ttl + ' 分钟，只能使用一次。',
    '',
    '如果这不是你本人的操作，请直接忽略这封邮件，账号不会有任何变化。',
    '',
    '—— VeilRelay 自动发出，请勿回复。',
  ].join('\r\n');
  const html = renderHtmlMail({
    label: LABELS[purpose] || LABELS.register,
    lead,
    code,
    ttlMinutes: ttl,
    note: '验证码不要转发给任何人。站点工作人员不会向你索要验证码。',
  });
  const sent = await sendMail({ to: o.to, subject: SUBJECTS[purpose] || SUBJECTS.register, text, html });
  return { ok: true, to: sent.to, purpose };
}

// 签名: sendTestMail(to): Promise<{ok, to}>
async function sendTestMail(to) {
  const cfg = await getConfig();
  if (!isReady(cfg)) throw httpError(503, 'mail_not_configured');
  const target = validateEmail(to);
  if (target === null) throw httpError(400, 'invalid_email');
  const lead = LEADS.test;
  const lines = [
    '服务器：' + cfg.host + ':' + cfg.port + '（' + cfg.secure + '）',
    '发件人：' + cfg.from + (cfg.user === '' ? '（未启用认证）' : '（已启用认证）'),
  ];
  const text = [lead, ''].concat(lines, ['', '—— VeilRelay 自动发出，请勿回复。']).join('\r\n');
  const html = renderHtmlMail({
    label: LABELS.test,
    lead,
    code: '',
    note: lines.join('\n'),
  });
  const sent = await sendMail({ to: target, subject: SUBJECTS.test, text, html });
  return { ok: true, to: sent.to };
}

module.exports = {
  DOC_NAME,
  SECURE_MODES,
  DEFAULT_PORT_BY_MODE,
  TIMEOUT_MS_MIN,
  TIMEOUT_MS_MAX,
  TIMEOUT_MS_DEFAULT,
  validateEmail,
  normalizeEmail,
  getConfig,
  getPublicConfig,
  isReady,
  saveConfig,
  sendMail,
  sendVerificationCode,
  sendTestMail,
  sealSecret,
  unsealSecret,
  // 以下仅供测试：直接驱动协议层/模板，跳过配置读写
  deliver,
  buildMessage,
  parseResponse,
  renderHtmlMail,
  escapeHtml,
};
