// 仅供本地验证：为「模型范围 / 价格 拉取模型」测试造一个账号 + 一把指向假上游的 Key。
'use strict';

const crypto = require('crypto');

const base = process.env.VEIL_BASE || 'http://127.0.0.1:7398';
const upstream = process.env.FAKE_MODELS_BASE || 'http://127.0.0.1:7450';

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
  if (probe.needsInit) {
    await api('POST', '/api/auth/register', Object.assign({
      username: 'fetchdemo', password: 'fetch-pass-123', confirmPassword: 'fetch-pass-123',
    }, await captcha()));
  }
  const login = await api('POST', '/api/auth/login',
    Object.assign({ username: 'fetchdemo', password: 'fetch-pass-123' }, await captcha()));
  const token = login.token;

  // 重跑时先删掉上次的测试 Key
  const list = await api('GET', '/api/keys', undefined, token);
  for (const k of (list && list.keys) || []) {
    if (k && k.note === 'fetch-test') await api('DELETE', '/api/keys/' + encodeURIComponent(k.id), undefined, token);
  }

  const created = await api('POST', '/api/keys', {
    slug: 'fetchkey0001',
    baseUrl: upstream + '/v1',
    originalKey: 'sk-fake-upstream',
    protocolFormat: 'openai',
    ttlHours: 24,
    note: 'fetch-test',
    modelPolicy: { mode: 'blacklist', models: ['existing-model'] },
  }, token);

  process.stdout.write(JSON.stringify({ token, keyId: created.key.id, slug: 'fetchkey0001' }) + '\n');
})().catch((err) => {
  console.error('seed failed: ' + (err && err.message));
  process.exit(1);
});