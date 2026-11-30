// 仅供本地验证使用：对同一份数据库的两个服务实例抓取接口响应，归一化后逐项对比。
// 用法：
//   node scratch/api-probe.js --base http://127.0.0.1:7401 --seed <seed.json> --out <a.json>
//   node scratch/api-probe.js --base http://127.0.0.1:7402 --seed <seed.json> --out <b.json>
//   node scratch/api-compare.js --a <a.json> --b <b.json>
'use strict';

const fs = require('fs');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const BASE = arg('base', 'http://127.0.0.1:7401');
const SEED = JSON.parse(fs.readFileSync(arg('seed', ''), 'utf8'));
const OUT = arg('out', '');

const WANT_HEADERS = [
  'content-type', 'cache-control', 'x-content-type-options', 'referrer-policy',
  'x-frame-options', 'content-security-policy', 'vary', 'content-encoding', 'allow', 'retry-after',
];

// 登录要先过人机验证：现取一道挑战并解出工作量证明（与 public/js/pow.js 同一算法）
function solvePow(challenge, difficulty) {
  const crypto = require('crypto');
  const want = '0'.repeat(Number(difficulty) || 3);
  for (let i = 0; i < 5000000; i += 1) {
    const nonce = String(i);
    const hash = crypto.createHash('sha256').update(challenge + ':' + nonce, 'utf8').digest('hex');
    if (hash.startsWith(want)) return nonce;
  }
  throw new Error('pow_failed');
}

async function freshCaptcha() {
  const res = await fetch(BASE + '/api/auth/captcha');
  const cap = await res.json();
  return { captchaId: cap.captchaId, captchaAnswer: solvePow(cap.challenge, cap.difficulty) };
}

async function call(name, method, path, opts) {
  const o = opts || {};
  const headers = { Accept: o.accept || 'application/json' };
  if (o.token !== null) headers.Authorization = 'Bearer ' + (o.token || SEED.token);
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  if (o.rawAccept) headers.Accept = o.rawAccept;
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
      redirect: 'manual',
    });
  } catch (err) {
    return { name, method, path, error: String(err && err.message) };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const picked = {};
  for (const h of WANT_HEADERS) {
    if (res.headers.has(h)) picked[h] = res.headers.get(h);
  }
  let body = null;
  const ct = String(res.headers.get('content-type') || '');
  if (ct.indexOf('json') !== -1) {
    try { body = JSON.parse(buf.toString('utf8')); } catch { body = buf.toString('utf8'); }
  } else if (ct.indexOf('text') !== -1 || ct.indexOf('javascript') !== -1 || ct.indexOf('css') !== -1) {
    body = buf.toString('utf8');
  } else {
    body = 'bin:' + buf.length;
  }
  return { name, method, path, status: res.status, headers: picked, body };
}

(async () => {
  const cases = [];
  const add = (name, method, path, opts) => cases.push([name, method, path, opts]);
  const keyId = SEED.keyId;

  add('health', 'GET', '/api/health');
  add('public-stats', 'GET', '/api/public/stats');
  add('register-admin', 'GET', '/api/auth/register-admin');
  add('me', 'GET', '/api/auth/me');
  add('points', 'GET', '/api/points');
  add('redemptions', 'GET', '/api/points/redemptions');
  add('keys', 'GET', '/api/keys');
  add('key-one', 'GET', '/api/keys/' + encodeURIComponent(keyId));
  add('stats-me-24h', 'GET', '/api/stats/me?window=24h');
  add('stats-me-7d', 'GET', '/api/stats/me?window=7d');
  add('stats-me-all', 'GET', '/api/stats/me?window=all');
  add('stats-overview', 'GET', '/api/stats/overview');
  add('stats-key', 'GET', '/api/stats/keys/' + encodeURIComponent(keyId) + '?window=3d');
  add('stats-platform', 'GET', '/api/stats/platform?window=24h');
  add('invites-mine', 'GET', '/api/invites/mine');
  add('tokens', 'GET', '/api/auth/tokens');
  add('admin-users', 'GET', '/api/admin/users');
  add('admin-status', 'GET', '/api/admin/status');
  add('admin-invites', 'GET', '/api/admin/invites');
  add('admin-codes', 'GET', '/api/admin/redeem-codes');
  add('admin-mail', 'GET', '/api/admin/mail');
  add('no-auth', 'GET', '/api/keys', { token: null });
  add('bad-token', 'GET', '/api/keys', { token: 'x'.repeat(64) });
  add('unknown-api', 'GET', '/api/nope');
  add('wrong-method', 'PUT', '/api/keys');
  add('bad-login', 'POST', '/api/auth/login', {
    token: null,
    body: Object.assign({ username: 'demo', password: 'wrong-pass' }, await freshCaptcha()),
  });
  add('bad-json', 'POST', '/api/keys', { token: null, body: { slug: 'x' } });
  add('invalid-key', 'POST', '/api/keys', { token: null, body: { slug: 'bad slug', baseUrl: 'ftp://x', originalKey: 'k', protocolFormat: 'openai' } });
  add('path-traversal', 'GET', '/%2e%2e/%2e%2e/index.html');
  add('static-home', 'GET', '/');
  add('static-docs', 'GET', '/docs');
  add('static-css', 'GET', '/css/veil.css');
  add('static-view', 'GET', '/views/home.html');
  add('static-missing', 'GET', '/nope.png');
  add('spa-missing', 'GET', '/no-such-page');
  add('redirect-html', 'GET', '/login.html');
  add('gzip-html', 'GET', '/docs', { rawAccept: 'text/html,application/xhtml+xml,*/*;q=0.8' });
  add('ae-gzip', 'GET', '/css/veil.css', { rawAccept: 'gzip, deflate, br' });
  add('ae-gzip-q0', 'GET', '/css/veil.css', { rawAccept: 'gzip;q=0, identity' });
  add('ae-star', 'GET', '/css/veil.css', { rawAccept: '*;q=1' });

  const results = [];
  for (const [name, method, path, opts] of cases) {
    results.push(await call(name, method, path, opts || {}));
  }
  const text = JSON.stringify(results, null, 2);
  if (OUT) fs.writeFileSync(OUT, text);
  process.stdout.write('captured ' + results.length + ' cases -> ' + (OUT || 'stdout') + '\n');
})().catch((err) => {
  console.error('probe failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});