// 仅供本地验证使用：零依赖 HTTP 压测（keep-alive 固定并发），输出 req/s 与分位延迟。
// 用法：node scratch/bench-http.js --base http://127.0.0.1:7411 --token <token> [--n 1200] [--c 24]
'use strict';

const http = require('http');
const { URL } = require('url');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const BASE = new URL(arg('base', 'http://127.0.0.1:7411'));
const TOKEN = arg('token', '');
const N = Number(arg('n', '1200'));
const C = Number(arg('c', '24'));
const ONLY = arg('only', '');

const agent = new http.Agent({ keepAlive: true, maxSockets: C + 4 });

const PATHS = [
  ['spa-shell', '/', {}],
  ['css-gzip', '/css/veil.css', {}],
  ['js-app', '/js/app.js', {}],
  ['api-health', '/api/health', {}],
  ['api-me', '/api/auth/me', { auth: true }],
  ['api-keys', '/api/keys', { auth: true }],
  ['api-overview', '/api/stats/overview', { auth: true }],
  ['api-admin-status', '/api/admin/status', { auth: true }],
  ['api-admin-users', '/api/admin/users', { auth: true }],
];

function once(path, auth) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'application/json', 'Accept-Encoding': 'gzip' };
    if (auth) headers.Authorization = 'Bearer ' + TOKEN;
    const t0 = process.hrtime.bigint();
    const req = http.request({
      hostname: BASE.hostname,
      port: BASE.port,
      path,
      method: 'GET',
      headers,
      agent,
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, status: res.statusCode }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

async function worker(path, auth, count, out) {
  for (let i = 0; i < count; i += 1) {
    const r = await once(path, auth);
    out.push(r.ms);
  }
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

(async () => {
  // 预热
  for (let i = 0; i < 40; i += 1) await once('/api/health', false);
  const rows = [];
  for (const [name, path, opts] of PATHS) {
    if (ONLY && name.indexOf(ONLY) === -1) continue;
    const lat = [];
    const perWorker = Math.max(1, Math.round(N / C));
    const t0 = process.hrtime.bigint();
    await Promise.all(Array.from({ length: C }, () => worker(path, !!opts.auth, perWorker, lat)));
    const secs = Number(process.hrtime.bigint() - t0) / 1e9;
    const sorted = lat.slice().sort((a, b) => a - b);
    rows.push({
      name,
      path,
      requests: lat.length,
      rps: Math.round(lat.length / secs),
      mean: +(sorted.reduce((s, v) => s + v, 0) / sorted.length).toFixed(2),
      p50: +pct(sorted, 50).toFixed(2),
      p95: +pct(sorted, 95).toFixed(2),
      p99: +pct(sorted, 99).toFixed(2),
    });
  }
  console.log('base=' + BASE.origin + ' n=' + N + ' c=' + C);
  for (const r of rows) {
    console.log(
      r.name.padEnd(18) +
      String(r.rps).padStart(7) + ' req/s  mean ' + String(r.mean).padStart(7) +
      'ms  p50 ' + String(r.p50).padStart(7) + '  p95 ' + String(r.p95).padStart(7) + '  p99 ' + String(r.p99).padStart(7)
    );
  }
  agent.destroy();
})().catch((err) => {
  console.error('bench failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});