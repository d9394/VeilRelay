// 仅供本地验证使用：端到端压测（临时数据目录 + 假上游），覆盖中继、静态资源与常用 API。
//
// 数据规模按线上库实测铺底：26 用户 / 42 Key / 4389 个统计桶。
// 用法：node scratch/bench-server.js [--n 1500] [--c 16] [--only relay|api|static]
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const N = Number(arg('n', '1500'));
const C = Number(arg('c', '16'));
const ONLY = arg('only', '');
const STATS_EVERY = Number(arg('stats-every', '200')); // recordUsage 触发落盘的请求数（线上默认 200）

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-bench-server-'));
process.env.VEIL_DATA_DIR = DATA;
process.env.VEIL_EDGE_PROFILE = 'direct';
process.env.VEIL_EXTRA_LISTENERS = '';
process.env.VEIL_ALLOW_PRIVATE = '1'; // 假上游在 127.0.0.1（与 test/integration-* 同口径）

const H = require(path.join(__dirname, '..', 'test', 'helpers.js'));
const store = require(path.join(__dirname, '..', 'lib', 'store.js'));
const cryptoUtil = require(path.join(__dirname, '..', 'lib', 'crypto-util.js'));

// ---------- 假上游 ----------
const UPSTREAM_JSON = JSON.stringify({
  id: 'chatcmpl-bench',
  object: 'chat.completion',
  created: 1700000000,
  model: 'bench-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello from bench upstream' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});
const STREAM_EVENTS = (() => {
  const parts = [];
  for (let i = 0; i < 20; i += 1) {
    parts.push('data: ' + JSON.stringify({ id: 'chatcmpl-bench', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'tok' + i + ' ' }, finish_reason: null }] }) + '\n\n');
  }
  parts.push('data: ' + JSON.stringify({ id: 'chatcmpl-bench', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }) + '\n\n');
  parts.push('data: [DONE]\n\n');
  return parts.join('');
})();

function startUpstream() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (body.indexOf('"stream":true') !== -1) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.end(STREAM_EVENTS);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(UPSTREAM_JSON);
        }
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

// ---------- 铺底数据（与线上同量级） ----------
async function makeRoot() {
  return {
    id: 'u-root00000000000000',
    username: 'benchroot',
    passwordHash: await cryptoUtil.hashPassword('benchrootpass123'),
    role: 'root',
    points: 0,
    createdAt: 1700000000000,
    tokens: [],
    pointsLog: [],
  };
}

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
    list.push({
      id: 'u-' + String(i).padStart(16, '0'),
      username: 'user' + i,
      passwordHash: 'a'.repeat(64) + ':' + 'b'.repeat(128),
      role: 'user',
      points: 100 + i,
      createdAt: 1700000000000 + i,
      tokens,
      pointsLog: [{ delta: 20, reason: 'checkin', ts: 1700000000000 }],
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
      keyLimit: { rpm: 0, tpm: 0 },
      totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 0 },
      modelPricing: { 'bench-model': { in: 1, out: 2, cache: 0 } },
      models: ['bench-model'],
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
  const start = Math.floor(now / 300000) * 300000;
  const buckets = {};
  for (let s = 0; s < scopeCount; s += 1) {
    const scope = s === 0 ? 'p' : s % 2 === 0 ? 'u:u-' + String(s).padStart(16, '0') : 'k:key-' + String(s).padStart(16, '0');
    const inner = {};
    for (let b = 0; b < bucketsPerScope; b += 1) {
      inner[String(start - b * 300000)] = {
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
  return { version: 2, buckets, lifetime, lastProxyAt, counters: { startedAt: now - 86400000, requests: '12345', errors: '0', byStatus: { 200: '12345' } } };
}

// ---------- 压测工具 ----------
const agent = new http.Agent({ keepAlive: true, maxSockets: C + 8 });

function once(opts) {
  const payload = opts.body === undefined ? null : Buffer.from(opts.body, 'utf8');
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const req = http.request({
      hostname: opts.host, port: opts.port, path: opts.path, method: opts.method || 'GET',
      headers: Object.assign(
        { accept: 'application/json', 'accept-encoding': 'gzip' },
        payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
        opts.token ? { authorization: 'Bearer ' + opts.token } : {}
      ),
      agent,
    }, (res) => {
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; });
      res.on('end', () => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, status: res.statusCode, bytes }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function measure(label, opts, n, c) {
  const lat = [];
  const per = Math.max(1, Math.round(n / c));
  const cpu0 = process.cpuUsage();
  const t0 = process.hrtime.bigint();
  await Promise.all(Array.from({ length: c }, async () => {
    for (let i = 0; i < per; i += 1) {
      const r = await once(opts);
      if (r.status >= 400) throw new Error(label + ' -> ' + r.status);
      lat.push(r.ms);
    }
  }));
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  const cpu = process.cpuUsage(cpu0);
  const cpuMsPerReq = (cpu.user + cpu.system) / 1000 / lat.length;
  lat.sort((a, b) => a - b);
  const pick = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];
  return { label, n: lat.length, rps: Math.round(lat.length / secs), mean: lat.reduce((s, v) => s + v, 0) / lat.length, p50: pick(50), p95: pick(95), cpuMsPerReq };
}

function print(rows) {
  for (const r of rows) {
    console.log(
      r.label.padEnd(22) + String(r.rps).padStart(7) + ' req/s  mean ' + r.mean.toFixed(2).padStart(7) +
      'ms  p50 ' + r.p50.toFixed(2).padStart(7) + '  p95 ' + r.p95.toFixed(2).padStart(7) +
      '  cpu ' + r.cpuMsPerReq.toFixed(3).padStart(6) + 'ms/req  n=' + r.n
    );
  }
}

(async () => {
  const upstream = await startUpstream();
  const upstreamPort = upstream.address().port;

  H.reset();
  // 铺底：用户 / Key（同一 slug 复用同一份密文，省掉几十次 scrypt）/ 统计桶
  const enc = {
    slugHash: cryptoUtil.slugHash('benchpass123'),
    encKey: cryptoUtil.encryptWithSlug('benchpass123', 'sk-bench-upstream-key'),
    encBaseUrl: cryptoUtil.encryptWithSlug('benchpass123', 'http://127.0.0.1:' + upstreamPort + '/v1'),
  };
  await store.write('users', [await makeRoot()].concat(makeUsers(26)));
  await store.write('keys', makeKeys(42, enc));
  await store.write('stats', makeStatsDoc(77, 57));

  const app = await H.start({ reset: false, maintenance: false });
  const port = app.port;
  const host = '127.0.0.1';
  const rows = [];
  // 统计落盘节奏：默认 200（线上），传大值等于关掉「按调用数触发」，用于对比落盘开销
  try {
    const statsMod = require(path.join(__dirname, '..', 'lib', 'stats.js'));
    if (Number.isFinite(STATS_EVERY) && STATS_EVERY > 0) statsMod.options.flushEveryN = STATS_EVERY;
  } catch { /* ignore */ }
  try {
    // 首个账号是铺底数据里的 root：直接登录
    const login = await H.login(app.base, 'benchroot', 'benchrootpass123');
    const token = login.token;
    const slug = 'benchbigslug';
    const mk = await H.req(app.base, 'POST', '/api/keys', {
      slug,
      baseUrl: 'http://127.0.0.1:' + upstreamPort + '/v1',
      originalKey: 'sk-bench-upstream',
      protocolFormat: 'openai',
      ttlHours: 24,
      note: 'bench-relay',
      ipLimit: { rpm: 0, tpm: 0 },
      keyLimit: { rpm: 0, tpm: 0 },
      totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 0 },
    }, token);
    if (mk.status !== 200) throw new Error('create key failed: ' + mk.status + ' ' + mk.text);
    const username = login.username;

    const relayPath = '/u/' + username + '/' + slug + '/v1/chat/completions';
    const jsonBody = JSON.stringify({ model: 'bench-model', messages: [{ role: 'user', content: 'hi' }] });
    const sseBody = JSON.stringify({ model: 'bench-model', stream: true, messages: [{ role: 'user', content: 'hi' }] });

    // 预热
    for (let i = 0; i < 60; i += 1) await once({ host, port, path: relayPath, method: 'POST', body: jsonBody });

    if (!ONLY || ONLY.indexOf('relay') !== -1) {
      rows.push(await measure('relay-json', { host, port, path: relayPath, method: 'POST', body: jsonBody }, N, C));
      rows.push(await measure('relay-sse', { host, port, path: relayPath, method: 'POST', body: sseBody }, Math.round(N / 2), Math.max(4, Math.round(C / 2))));
    }
    if (!ONLY || ONLY.indexOf('static') !== -1) {
      rows.push(await measure('static-shell', { host, port, path: '/' }, N * 2, C));
      rows.push(await measure('static-css', { host, port, path: '/css/veil.css' }, N * 2, C));
      rows.push(await measure('static-js', { host, port, path: '/js/app.js' }, N * 2, C));
    }
    if (!ONLY || ONLY.indexOf('api') !== -1) {
      rows.push(await measure('api-health', { host, port, path: '/api/health' }, N * 2, C));
      rows.push(await measure('api-me', { host, port, path: '/api/auth/me', token }, N, C));
      rows.push(await measure('api-keys', { host, port, path: '/api/keys', token }, Math.round(N / 2), C));
      rows.push(await measure('api-overview', { host, port, path: '/api/stats/overview', token }, Math.round(N / 2), C));
      rows.push(await measure('api-admin-status', { host, port, path: '/api/admin/status', token }, Math.round(N / 2), C));
    }
    console.log('data=' + DATA + ' n=' + N + ' c=' + C);
    print(rows);
  } finally {
    agent.destroy();
    await app.stop();
    upstream.close();
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})().catch((err) => {
  console.error('bench failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});