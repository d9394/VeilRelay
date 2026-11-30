// 仅供本地验证使用：量化「周期落盘」等写路径成本（临时数据目录，绝不碰线上 data/）。
//
// 规模取自线上库实测：26 用户 / 42 Key / 4419 个统计桶（77 个 scope × 约 57 个 5 分钟桶）。
// 用法：node scratch/bench-writes.js [--rounds 30]
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const ROUNDS = Number(arg('rounds', '30'));
const USERS = Number(arg('users', '26'));
const KEYS = Number(arg('keys', '42'));
const SCOPES = Number(arg('scopes', '77'));
const BUCKETS_PER_SCOPE = Number(arg('buckets', '57'));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-bench-writes-'));
process.env.VEIL_DATA_DIR = DATA;

const store = require(path.join(__dirname, '..', 'lib', 'store.js'));
const cryptoUtil = require(path.join(__dirname, '..', 'lib', 'crypto-util.js'));

function makeUsers(n) {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    const tokens = [];
    for (let t = 0; t < 3; t += 1) {
      tokens.push({
        hash: require('crypto').createHash('sha256').update('u' + i + 't' + t).digest('hex'),
        tid: 'tid-' + i + '-' + t,
        tail: 'abcd',
        scopes: ['keys:read', 'stats:read'],
        createdAt: 1700000000000,
        expiresAt: 1900000000000,
        channel: 'web',
      });
    }
    const pointsLog = [];
    for (let p = 0; p < 12; p += 1) pointsLog.push({ delta: 20, reason: 'checkin', ts: 1700000000000 + p * 3600000 });
    list.push({
      id: 'u-' + String(i).padStart(16, '0'),
      username: 'user' + i,
      passwordHash: 'a'.repeat(64) + ':' + 'b'.repeat(128),
      role: 'user',
      points: 100 + i,
      createdAt: 1700000000000 + i,
      email: 'u' + i + '@example.com',
      tokens,
      pointsLog,
    });
  }
  return list;
}

function makeKeys(n, enc) {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    list.push({
      id: 'key-' + String(i).padStart(16, '0'),
      userId: 'u-' + String(i % 20).padStart(16, '0'),
      username: 'user' + (i % 20),
      slugHash: enc.slugHash,
      encKey: enc.encKey,
      encBaseUrl: enc.encBaseUrl,
      protocolFormat: 'openai',
      expiresAt: new Date(Date.now() + 86400000 * 30).toISOString(),
      createdAt: new Date(1700000000000 + i).toISOString(),
      lastRefreshedAt: null,
      ipLimit: { rpm: 0, tpm: 0 },
      keyLimit: { rpm: 600, tpm: 2000000 },
      totalLimit: { maxTokens: 5000000, maxCost: 50, maxRequests: 0 },
      modelPricing: { 'gpt-4o': { in: 2.5, out: 10, cache: 1.25 }, 'claude-3-5-sonnet': { in: 3, out: 15 } },
      models: ['gpt-4o', 'claude-3-5-sonnet'],
      modelPolicy: { mode: 'blacklist', models: [] },
      note: 'bench key ' + i,
      autoExtend: false,
      resetPolicy: { mode: 'none', atMinute: null, hours: null, lastResetAt: null },
      autoDeleteOnExhaust: false,
      totalUsage: { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, requests: '0' },
    });
  }
  return list;
}

function makeStatsDoc(scopeCount, bucketsPerScope) {
  const now = Date.now();
  const bucketStart = Math.floor(now / 300000) * 300000;
  const buckets = {};
  for (let s = 0; s < scopeCount; s += 1) {
    const scope = s === 0 ? 'p' : s % 2 === 0 ? 'u:u-' + String(s).padStart(16, '0') : 'k:key-' + String(s).padStart(16, '0');
    const inner = {};
    for (let b = 0; b < bucketsPerScope; b += 1) {
      inner[String(bucketStart - b * 300000)] = {
        in: String(1000 + b), out: String(2000 + b), cache: '0',
        cost: '0.012345678', costKnown: true, req: String(1 + (b % 5)),
      };
    }
    buckets[scope] = inner;
  }
  const lifetime = {};
  for (const scope of Object.keys(buckets)) {
    lifetime[scope] = { in: '123456', out: '654321', cache: '0', cost: '1.234567890', costKnown: true, requests: '999' };
  }
  const lastProxyAt = {};
  for (let i = 0; i < 26; i += 1) lastProxyAt['u-' + String(i).padStart(16, '0')] = now;
  return {
    version: 2,
    buckets,
    lifetime,
    lastProxyAt,
    counters: { startedAt: now - 86400000, requests: '12345', errors: '12', byStatus: { 200: '12300', 429: '12' } },
  };
}

function ms(n) { return n / 1e6; }

// 单次耗时统计：报告 p50 / min（这台机器上还有其它进程在跑，平均值容易被单次卡顿带偏）
function statsOf(list) {
  const s = list.slice().sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  return { min: s[0], p50: pick(50), max: s[s.length - 1] };
}

function report(label, list, unit) {
  const st = statsOf(list);
  console.log(
    label.padEnd(22) + 'p50 ' + st.p50.toFixed(3) + ' ' + unit + '  min ' + st.min.toFixed(3) +
    '  max ' + st.max.toFixed(3) + '  n=' + list.length
  );
  return st.p50;
}

(async () => {
  const enc = {
    slugHash: cryptoUtil.slugHash('benchpass123'),
    encKey: cryptoUtil.encryptWithSlug('benchpass123', 'sk-bench-upstream-key'),
    encBaseUrl: cryptoUtil.encryptWithSlug('benchpass123', 'http://127.0.0.1:1/v1'),
  };
  const users = makeUsers(USERS);
  const keys = makeKeys(KEYS, enc);
  const doc = makeStatsDoc(SCOPES, BUCKETS_PER_SCOPE);

  await store.write('users', users);
  await store.write('keys', keys);
  await store.write('stats', doc);

  const bucketsOut = Object.keys(doc.buckets).reduce((n, s) => n + Object.keys(doc.buckets[s]).length, 0);
  console.log('data=' + DATA);
  console.log('scale: users=' + USERS + ' keys=' + KEYS + ' scopes=' + Object.keys(doc.buckets).length + ' buckets=' + bucketsOut);

  const stats = require(path.join(__dirname, '..', 'lib', 'stats.js'));
  const auth = require(path.join(__dirname, '..', 'lib', 'auth.js'));
  const keyManager = require(path.join(__dirname, '..', 'lib', 'key-manager.js'));

  // ---- 启动恢复 ----
  let t0 = process.hrtime.bigint();
  await store.read('stats');
  console.log('read stats doc        ' + ms(Number(process.hrtime.bigint() - t0)).toFixed(2) + ' ms');
  t0 = process.hrtime.bigint();
  await stats.load();
  console.log('stats.load (recover)  ' + ms(Number(process.hrtime.bigint() - t0)).toFixed(2) + ' ms');

  // ---- 周期 flush：全量重写（2.5.8 行为） vs 增量（2.5.9）----
  const fullList = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    const a = process.hrtime.bigint();
    await stats.flushAllState();
    fullList.push(ms(Number(process.hrtime.bigint() - a)));
  }
  const fullMs = report('flushAllState(全量)', fullList, 'ms');

  const deltaList = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    stats.recordUsage({ keyId: keys[i % keys.length].id, userId: keys[i % keys.length].userId, model: 'gpt-4o', tokensIn: 10, tokensOut: 20, status: 200 });
    const a = process.hrtime.bigint();
    await stats.flush();
    deltaList.push(ms(Number(process.hrtime.bigint() - a)));
  }
  const deltaMs = report('stats.flush(增量)', deltaList, 'ms');
  console.log('  全量 / 增量 = ' + (fullMs / Math.max(deltaMs, 0.001)).toFixed(0) + 'x');

  const idleList = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    const a = process.hrtime.bigint();
    await stats.flush();
    idleList.push(ms(Number(process.hrtime.bigint() - a)));
  }
  report('flush(无脏数据)', idleList, 'ms');

  // ---- 200 次调用触发的 flush（recordUsage 内联触发）----
  const burstList = [];
  for (let round = 0; round < 5; round += 1) {
    const a = process.hrtime.bigint();
    for (let i = 0; i < 200; i += 1) {
      stats.recordUsage({ keyId: keys[i % keys.length].id, userId: keys[i % keys.length].userId, model: 'gpt-4o', tokensIn: 10, tokensOut: 20, tokensCache: 0, status: 200 });
    }
    await stats.flush();
    burstList.push(ms(Number(process.hrtime.bigint() - a)));
  }
  report('200 usage+flush', burstList, 'ms');

  // ---- lastProxyAt 落盘 ----
  for (const u of users) auth.touchLastProxyAt(u.id);
  const proxyList = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    for (const u of users) auth.touchLastProxyAt(u.id);
    const a = process.hrtime.bigint();
    await auth.flushLastProxyAt();
    proxyList.push(ms(Number(process.hrtime.bigint() - a)));
  }
  report('flushLastProxyAt', proxyList, 'ms');

  // ---- Key 写（改限额 / 新建这类操作）----
  const one = (await keyManager.listKeysByUser(keys[0].userId))[0];
  const caller = { id: one.userId, username: users[0].username, role: 'user' };
  const limitList = [];
  for (let i = 0; i < 10; i += 1) {
    const a = process.hrtime.bigint();
    await keyManager.updateLimits({ user: caller, keyId: one.id, keyLimit: { rpm: 100 + i, tpm: 2000000 } });
    limitList.push(ms(Number(process.hrtime.bigint() - a)));
  }
  report('updateLimits', limitList, 'ms');

  // ---- dashboard 聚合 ----
  const keyIds = keys.slice(0, 6).map((k) => k.id);
  stats.getOverview(keys[0].userId, keyIds); // 预热缓存
  const ovList = [];
  for (let i = 0; i < 20; i += 1) {
    const a = process.hrtime.bigint();
    stats.getOverview(keys[0].userId, keyIds);
    ovList.push(ms(Number(process.hrtime.bigint() - a)));
  }
  report('getOverview(6 keys)', ovList, 'ms');

  stats.stop();
  store.close();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
})().catch((err) => {
  console.error('bench failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});