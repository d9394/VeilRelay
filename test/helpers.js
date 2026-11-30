// VeilRelay · test/helpers.js —— 测试公共工具（零依赖，node 直跑）。
//
// 用法：
//   const H = require('./helpers');            // 自动把 VEIL_DATA_DIR 指向临时目录
//   H.reset();                                  // 清空临时数据目录（在 require lib/* 之前调用亦可）
//   await H.start();                            // PORT=0 起服务，返回 {base, server, stop()}
//
// 注意：本文件被 require 时【立即】设置 process.env.VEIL_DATA_DIR（若尚未设置），
// 因此必须在 require 任何 lib/* 之前引入它（测试文件第一行）。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// 人机验证的「浏览器环境指纹」测试里统一放行；正常部署不设这个变量。
process.env.VEIL_CAPTCHA_ENV_OPTIONAL = process.env.VEIL_CAPTCHA_ENV_OPTIONAL || '1';

// 测试进程一律不绑「线上边缘监听」。这台机器的 shell 环境里带着
// VEIL_EXTRA_LISTENERS=frp-proxy@127.0.0.1:7391（生产 frp 入口），子进程若继承它，
// 任何 startServer() 都会去抢生产的 7391，线上日志会刷 edge_listener_failed。
// 需要测多入口的用例自己传 opts.extraListeners（用 port 0），例如 edge-ip.test.js。
process.env.VEIL_EXTRA_LISTENERS = '';

if (!process.env.VEIL_DATA_DIR) {
  process.env.VEIL_DATA_DIR = path.join(os.tmpdir(), 'veilrelay-test-' + process.pid + '-' + Date.now());
}
const DATA_DIR = process.env.VEIL_DATA_DIR;
const store = require('../lib/store');

// ---- 断言 ----
let passCount = 0;
let failCount = 0;
const failures = [];

function check(name, ok, detail) {
  const suffix = detail === undefined ? '' : ' (' + String(detail).slice(0, 240) + ')';
  if (ok) {
    passCount += 1;
    console.log('PASS ' + name + suffix);
  } else {
    failCount += 1;
    failures.push(name);
    console.log('FAIL ' + name + suffix);
  }
}

function summary(label) {
  const line = 'SUMMARY' + (label ? ' ' + label : '') + ' pass=' + passCount + ' fail=' + failCount;
  console.log(line);
  if (failCount > 0) console.log('FAILED: ' + failures.join(' | '));
  process.exitCode = failCount > 0 ? 1 : 0;
  return failCount === 0;
}

// ---- 数据目录 ----
function reset() {
  // SQLite 连接要先关掉，否则 Windows 上无法删除仍被占用的 veil.db。
  try {
    store.close();
  } catch {
    /* 从未打开过数据库 */
  }
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // pepper 也一起重置：数据目录整个删掉了，进程内还留着旧 pepper 的话，
  // .secret 会「文件不存在但缓存命中」，后续断言（文件存在 / 摘要稳定）会互相打架。
  try {
    require('../lib/secret').clearCache();
  } catch {
    /* secret 尚未加载 */
  }
}

function clearFiles(names) {
  const list = Array.isArray(names) ? names : [names];
  for (const n of list) {
    try {
      store.removeSync(n);
    } catch {
      /* ignore */
    }
  }
}

// 直接从当前数据库读取（同步），保持旧测试的调用方式。
function readData(name) {
  try {
    return store.readSync(name);
  } catch {
    return null;
  }
}

// ---- 服务 ----
async function start(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.reset !== false) reset();
  const server = require('../server');
  const srv = await server.startServer({ port: 0, maintenance: opts.maintenance === true });
  if (typeof srv.unref === 'function') srv.unref(); // 兜底：测试忘记 stop 也能自然退出
  const addr = srv.address();
  const base = 'http://127.0.0.1:' + addr.port;
  return {
    base,
    port: addr.port,
    server: srv,
    stop: () =>
      new Promise((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections && srv.closeAllConnections();
      }),
  };
}

// ---- HTTP ----
async function req(base, method, pathname, body, token, extraHeaders) {
  const headers = Object.assign({}, extraHeaders || {});
  if (token) headers.authorization = 'Bearer ' + token;
  let payload;
  if (body !== undefined && body !== null) {
    headers['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json, headers: res.headers };
}

// ---- 账号 ----
// 初始化首位管理员：用户名可自选（默认 admin），返回 {username, password}。
async function initRoot(base, password, username) {
  const pw = password || 'rootpassword123';
  const name = username || 'admin';
  const r = await req(base, 'POST', '/api/auth/register', {
    username: name,
    password: pw,
    confirmPassword: pw,
  });
  if (r.status !== 200) throw new Error('registerAdmin failed: ' + r.status + ' ' + r.text);
  return { username: name, password: pw };
}

// 密码登录要先过人机验证：现取一道挑战并解出工作量证明（与浏览器侧 pow.js 同一算法）。
async function loginCaptcha(base) {
  const cap = (await req(base, 'GET', '/api/auth/captcha')).json;
  return { captchaId: cap.captchaId, captchaAnswer: evalQuestion(cap), captchaEnv: captchaEnv() };
}

async function login(base, username, password) {
  const r = await req(base, 'POST', '/api/auth/login', Object.assign({ username, password }, await loginCaptcha(base)));
  if (r.status !== 200) throw new Error('login failed: ' + r.status + ' ' + r.text);
  return r.json;
}

// 注册普通用户：邀请码 + 验证码
async function registerUser(base, username, password, inviteCode) {
  const cap = (await req(base, 'GET', '/api/auth/captcha')).json;
  const answer = evalQuestion(cap.question);
  const r = await req(base, 'POST', '/api/auth/register', {
    username,
    password,
    confirmPassword: password,
    inviteCode,
    captchaId: cap.captchaId,
    captchaAnswer: answer,
  });
  return r;
}

function solvePow(challenge, difficulty) {
  const d = Number.isInteger(difficulty) && difficulty > 0 ? difficulty : 3;
  const prefix = '0'.repeat(d);
  const text = String(challenge);
  for (let i = 0; i < 5000000; i += 1) {
    const nonce = String(i);
    const hash = crypto.createHash('sha256').update(text + ':' + nonce, 'utf8').digest('hex');
    if (hash.startsWith(prefix)) return nonce;
  }
  return null;
}

function evalQuestion(questionOrCap) {
  const challenge = typeof questionOrCap === 'string'
    ? questionOrCap
    : (questionOrCap && (questionOrCap.challenge || questionOrCap.question)) || '';
  const difficulty = typeof questionOrCap === 'object' && questionOrCap ? questionOrCap.difficulty : 3;
  return solvePow(challenge, difficulty);
}

function captchaEnv() {
  return {
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    webdriver: false,
    headless: false,
    languages: ['zh-CN', 'en'],
    hardwareConcurrency: 8,
    platform: 'Win32',
  };
}

function captchaBody(cap) {
  return {
    captchaId: cap.captchaId,
    captchaAnswer: evalQuestion(cap),
    captchaEnv: captchaEnv(),
  };
}

// 管理员发码（免费）→ 建普通用户并返回 {user, token}
async function makeUser(base, rootToken, username, password) {
  const pw = password || 'userpassword123';
  const inv = await req(base, 'POST', '/api/invites', {}, rootToken);
  if (inv.status !== 200) throw new Error('invite failed: ' + inv.status + ' ' + inv.text);
  const code = inv.json.invite.code;
  const reg = await registerUser(base, username, pw, code);
  if (reg.status !== 200) throw new Error('register user failed: ' + reg.status + ' ' + reg.text);
  const session = await login(base, username, pw);
  return { username, password: pw, token: session.token, role: session.role };
}

// ---- 假上游 ----
const http = require('http');
function fakeUpstream(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = null;
        }
        handler(req, res, body, Buffer.concat(chunks));
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        port,
        url: 'http://127.0.0.1:' + port,
        close: () => new Promise((r) => srv.close(() => r())),
        server: srv,
      });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  DATA_DIR,
  check,
  summary,
  reset,
  clearFiles,
  readData,
  start,
  req,
  initRoot,
  login,
  loginCaptcha,
  registerUser,
  evalQuestion,
  solvePow,
  captchaEnv,
  captchaBody,
  makeUser,
  fakeUpstream,
  sleep,
  get passCount() {
    return passCount;
  },
  get failCount() {
    return failCount;
  },
};
