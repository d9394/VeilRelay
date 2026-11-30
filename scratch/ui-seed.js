// 仅供本地验证使用：给隔离实例灌入可复现的演示数据，并输出访问令牌。
// 不参与生产逻辑，也不被 server.js / public 引用。
'use strict';

const crypto = require('crypto');

const base = process.env.VEIL_BASE || 'http://127.0.0.1:7399';

const CAPTCHA_ENV = {
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  webdriver: false,
  headless: false,
  languages: ['zh-CN', 'zh'],
  hardwareConcurrency: 8,
  platform: 'Win32',
};

// 与 public/js/pow.js 相同的挑战求解（sha256(challenge + ':' + nonce) 前导 0）
function solvePow(challenge, difficulty) {
  const want = '0'.repeat(Number(difficulty) || 3);
  for (let i = 0; i < 5000000; i += 1) {
    const nonce = String(i);
    if (crypto.createHash('sha256').update(challenge + ':' + nonce, 'utf8').digest('hex').startsWith(want)) return nonce;
  }
  throw new Error('pow_failed');
}

async function captcha() {
  const cap = await api('GET', '/api/auth/captcha');
  return {
    captchaId: cap.captchaId,
    captchaAnswer: solvePow(cap.challenge, cap.difficulty),
    captchaEnv: CAPTCHA_ENV,
  };
}

async function api(method, path, body, token) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) throw new Error(method + ' ' + path + ' -> ' + res.status + ' ' + text);
  return data;
}

(async () => {
  const probe = await api('GET', '/api/auth/register-admin');
  let token;
  if (probe.needsInit) {
    console.error('step: register root');
    await api('POST', '/api/auth/register', Object.assign({
      username: 'demo',
      password: 'demo-pass-123',
      confirmPassword: 'demo-pass-123',
    }, await captcha()));
  } else {
    console.error('step: root already exists');
  }
  // 密码登录同样要过人机验证：现取一道挑战并解出工作量证明
  const login = await api('POST', '/api/auth/login', Object.assign(
    { username: 'demo', password: 'demo-pass-123' }, await captcha()));
  token = login.token;

  // 两把 Key：一把黑名单、一把白名单，控制台/密钥页都有可展示的行
  console.error('step: create key alpha');
  await api('POST', '/api/keys', {
    slug: 'demokey-alpha-001',
    baseUrl: 'http://127.0.0.1:9/v1',
    originalKey: 'sk-demo-original-alpha',
    protocolFormat: 'openai',
    ttlHours: 168,
    note: '演示用上游 A',
    ipLimit: { rpm: 60, tpm: 200000 },
    keyLimit: { rpm: 600, tpm: 2000000 },
    totalLimit: { maxTokens: 5000000, maxCost: 50 },
    modelPolicy: { mode: 'blacklist', models: ['gpt-4o-mini'] },
  }, token);
  await api('POST', '/api/keys', {
    slug: 'demokey-beta-002',
    baseUrl: 'http://127.0.0.1:9/v1',
    originalKey: 'sk-demo-original-beta',
    protocolFormat: 'anthropic',
    ttlHours: 24,
    note: '',
    modelPolicy: { mode: 'whitelist', models: ['claude-3-5-sonnet', 'claude-3-haiku'] },
  }, token);

  // 邀请码 + 第二个普通用户（管理页有非 root 行）
  const inv = await api('POST', '/api/invites', { ttlHours: 72 }, token);
  const inviteCode = inv.invite && inv.invite.code;
  if (inviteCode) {
    await api('POST', '/api/auth/register', Object.assign({
      username: 'demo2',
      password: 'demo-pass-456',
      confirmPassword: 'demo-pass-456',
      inviteCode,
    }, await captcha()));
  }

  process.stdout.write(JSON.stringify({ token, inviteCode: inviteCode || null }) + '\n');
})().catch((err) => {
  console.error('seed failed: ' + (err && err.message));
  process.exit(1);
});