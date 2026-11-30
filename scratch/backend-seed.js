// 仅供本地验证使用：给隔离实例灌入可复现数据，输出后续对比所需的固定标识。
// 不参与生产逻辑。
'use strict';

const crypto = require('crypto');
const fs = require('fs');

const base = process.env.VEIL_BASE || 'http://127.0.0.1:7401';
const OUT = process.env.VEIL_SEED_OUT || '';

const CAPTCHA_ENV = {
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  webdriver: false,
  headless: false,
  languages: ['zh-CN', 'zh'],
  hardwareConcurrency: 8,
  platform: 'Win32',
};

function solvePow(challenge, difficulty) {
  const want = '0'.repeat(Number(difficulty) || 3);
  for (let i = 0; i < 5000000; i += 1) {
    const nonce = String(i);
    if (crypto.createHash('sha256').update(challenge + ':' + nonce, 'utf8').digest('hex').startsWith(want)) return nonce;
  }
  throw new Error('pow_failed');
}

async function api(method, path, body, token) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(method + ' ' + path + ' -> ' + res.status + ' ' + text);
  return data;
}

async function captcha() {
  const cap = await api('GET', '/api/auth/captcha');
  return { captchaId: cap.captchaId, captchaAnswer: solvePow(cap.challenge, cap.difficulty), captchaEnv: CAPTCHA_ENV };
}

(async () => {
  const probe = await api('GET', '/api/auth/register-admin');
  if (!probe.needsInit) throw new Error('数据目录不是空的');
  await api('POST', '/api/auth/register', Object.assign({
    username: 'demo', password: 'demo-pass-123', confirmPassword: 'demo-pass-123',
  }, await captcha()));
  const login = await api('POST', '/api/auth/login',
    Object.assign({ username: 'demo', password: 'demo-pass-123' }, await captcha()));
  const token = login.token;

  const k1 = await api('POST', '/api/keys', {
    slug: 'diffkey-alpha-001',
    baseUrl: 'http://127.0.0.1:9/v1',
    originalKey: 'sk-diff-alpha',
    protocolFormat: 'openai',
    ttlHours: 168,
    note: 'diff A',
    ipLimit: { rpm: 60, tpm: 200000 },
    keyLimit: { rpm: 600, tpm: 2000000 },
    totalLimit: { maxTokens: 5000000, maxCost: 50 },
    modelPolicy: { mode: 'blacklist', models: ['gpt-4o-mini'] },
  }, token);
  const keyId = k1.key.id;
  const k2 = await api('POST', '/api/keys', {
    slug: 'diffkey-beta-002',
    baseUrl: 'http://127.0.0.1:9/v1',
    originalKey: 'sk-diff-beta',
    protocolFormat: 'anthropic',
    ttlHours: 24,
    modelPolicy: { mode: 'whitelist', models: ['claude-3-5-sonnet'] },
  }, token);
  const keyId2 = k2.key.id;

  await api('POST', '/api/keys/' + encodeURIComponent(keyId) + '/pricing', {
    pricing: { 'gpt-4o-mini': { in: 0.15, out: 0.6, cache: 0.075 }, 'gpt-4o': { in: 2.5, out: 10 } },
  }, token);
  await api('PATCH', '/api/keys/' + encodeURIComponent(keyId2), {
    note: 'diff B note', autoExtend: true,
  }, token);

  const inv = await api('POST', '/api/invites', { ttlHours: 72 }, token);
  const inviteCode = inv.invite.code;
  await api('POST', '/api/auth/register', Object.assign({
    username: 'demo2', password: 'demo-pass-456', confirmPassword: 'demo-pass-456', inviteCode,
  }, await captcha()));

  const rc = await api('POST', '/api/admin/redeem-codes', { amount: 500, maxUses: 3, ttlHours: 720, note: 'diff code' }, token);
  const redeemCode = rc.code;

  const apiToken = await api('POST', '/api/auth/tokens', { label: 'diff script', ttlHours: 168 }, token);
  await api('POST', '/api/user/checkin', {}, token);

  const info = {
    token,
    apiToken: apiToken.token,
    keyId,
    keyId2,
    inviteCode,
    redeemCode,
    userId: login.user ? login.user.id : null,
  };
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(info, null, 2));
  process.stdout.write(JSON.stringify(info) + '\n');
})().catch((err) => {
  console.error('seed failed: ' + (err && err.message));
  process.exit(1);
});