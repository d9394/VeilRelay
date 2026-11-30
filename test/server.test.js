// VeilRelay · test/server.test.js —— server.js HTTP 集成自测（零依赖，node 直跑，http.request）。
// 运行：node test/server.test.js
//
// 本套件直接 require ../server.js（不经过 helpers），因此必须在 require 之前把数据目录指向临时目录、
// 并清空边缘监听：否则会打开真实 data/veil.db，还会去抢线上的 frp 端口 7391
//（这台机器的环境变量里带着 VEIL_EXTRA_LISTENERS=frp-proxy@127.0.0.1:7391）。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

if (!process.env.VEIL_SERVER_TEST_DATA_DIR) {
  const dir = path.join(os.tmpdir(), 'veil-server-test-' + process.pid + '-' + Date.now());
  fs.mkdirSync(dir, { recursive: true });
  process.env.VEIL_SERVER_TEST_DATA_DIR = dir;
  process.env.VEIL_DATA_DIR = dir;
}
process.env.VEIL_EXTRA_LISTENERS = '';

// 进程退出时删掉本次的临时目录（拿不到就直接留着，临时目录里无妨）
const DATA_DIR = process.env.VEIL_DATA_DIR;
process.on('exit', () => {
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const http = require('http');
const zlib = require('zlib');
// 让最小的 JSON 响应也走压缩分支，便于断言「客户端接受 gzip 时 API 响应会压缩」。
// 只影响本测试进程（server.js 在 require 时读取该变量）。
process.env.VEIL_API_GZIP_MIN_BYTES = '1';
const serverModule = require('../server.js');

let passCount = 0;
let failCount = 0;

// 签名: check(name: string, ok: boolean, detail?: string): void
function check(name, ok, detail) {
  const suffix = detail ? ' (' + detail + ')' : '';
  if (ok) {
    passCount += 1;
    console.log('PASS ' + name + suffix);
  } else {
    failCount += 1;
    console.log('FAIL ' + name + suffix);
  }
}

// 超时包装：任何一步卡死都判定 FAIL，测试进程不悬挂。
// 计时器 unref：正常完成后不因残留 timer 拖住事件循环（真挂死时仍有其他句柄撑着循环，会触发）。
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout: ' + label)), ms);
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);
}

// 单次 HTTP 请求；收到完整响应即 resolve；响应前 socket 出错才 reject。
function requestRaw(port, method, requestPath, bodyBuf, headers) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      { host: '127.0.0.1', port, method, path: requestPath, agent: false, headers: headers || {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: buf.toString('utf8'),
            raw: buf, // 压缩响应（gzip）断言用：body 是解压前字节的 utf8 视图
          });
        });
      }
    );
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

// 服务端在冲刷 413 后立即 destroy 请求，极端时序下客户端可能先看到 ECONNRESET：
// 该场景重试一次。
async function postWithRetry(port, method, requestPath, bodyBuf, label) {
  try {
    return await withTimeout(requestRaw(port, method, requestPath, bodyBuf), 8000, label);
  } catch (err) {
    if (err && (err.code === 'ECONNRESET' || err.code === 'EPIPE')) {
      return await withTimeout(requestRaw(port, method, requestPath, bodyBuf), 8000, label + ' retry');
    }
    throw err;
  }
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(() => resolve());
    // keep-alive/未完成连接一并关闭，保证 close 回调尽快触发
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

// 守卫单测用假 res：验证「返回 null 前必须已 writeHead+end」契约。
function makeStubRes() {
  return {
    headersSent: false,
    writableEnded: false,
    statusCode: 0,
    writeHead(code) {
      this.headersSent = true;
      this.statusCode = code;
    },
    end() {
      this.writableEnded = true;
    },
  };
}

async function main() {
  let server = null;
  try {
    // PORT=0（经环境变量路径）启动，取实际端口
    process.env.PORT = '0';
    server = await withTimeout(serverModule.startServer(), 10000, 'startServer');
    const port = server.address().port;
    check('startServer on PORT=0 binds an actual port', Number.isInteger(port) && port > 0, 'port=' + port);

  check(
    'exports: requireAuth/requireAdmin/requireRoot/startServer are functions',
    typeof serverModule.requireAuth === 'function' &&
      typeof serverModule.requireAdmin === 'function' &&
      typeof serverModule.requireRoot === 'function' &&
      typeof serverModule.startServer === 'function'
  );

  // GET / -> 200 或 404，绝不能 500
  const rootRes = await withTimeout(requestRaw(port, 'GET', '/'), 5000, 'GET /');
  check('GET / -> 200 or 404 (not 500)', rootRes.status === 200 || rootRes.status === 404, 'status=' + rootRes.status);

  // 压缩协商、实体缓存和资源缺失必须遵守 HTTP 语义。
  const plain = await requestRaw(port, 'GET', '/', null, { 'Accept-Encoding': 'gzip;q=0' });
  check('gzip;q=0 does not enable gzip', !plain.headers['content-encoding'] && plain.body.includes('<html'));
  const zipped = await requestRaw(port, 'HEAD', '/', null, { 'Accept-Encoding': 'GZip' });
  check('encoding names are case-insensitive', zipped.headers['content-encoding'] === 'gzip');
  check('gzip and identity use distinct strong ETags', zipped.headers.etag !== plain.headers.etag);
  const wildcard = await requestRaw(port, 'HEAD', '/', null, { 'Accept-Encoding': '*' });
  check('wildcard allows gzip', wildcard.headers['content-encoding'] === 'gzip');
  const excluded = await requestRaw(port, 'HEAD', '/', null, { 'Accept-Encoding': '*;q=1, gzip;q=0' });
  check('explicit gzip exclusion overrides wildcard', !excluded.headers['content-encoding']);
  const conditional = await requestRaw(port, 'GET', '/', null, { 'If-None-Match': '"other", W/' + plain.headers.etag });
  check('weak ETag in a list yields 304', conditional.status === 304 && conditional.body === '');
  const missing = await requestRaw(port, 'GET', '/definitely-missing.js');
  check('missing JS returns JSON, not SPA HTML', missing.status === 404 && /application\/json/.test(missing.headers['content-type']) && JSON.parse(missing.body).error === 'not_found');
  const missingPage = await requestRaw(port, 'GET', '/definitely-missing-page', null, { 'If-None-Match': plain.headers.etag });
  check('unknown SPA route stays 404 even with shell ETag', missingPage.status === 404);

  // API JSON 响应：客户端接受 gzip 时压缩（隧道后面几十 KB 的列表类响应省带宽），
  // 不接受时保持明文；两者的 JSON 内容必须完全一致。
  // 用 404 的固定 JSON 做探针（/api/health 带 uptime / 内存等实时字段，两次请求不会逐字节相同）。
  const apiProbePath = '/api/definitely-missing-endpoint';
  const apiPlain = await requestRaw(port, 'GET', apiProbePath);
  const apiGz = await requestRaw(port, 'GET', apiProbePath, null, { 'Accept-Encoding': 'gzip' });
  check('API JSON: 不接受 gzip 时回明文', !apiPlain.headers['content-encoding'] && apiPlain.status === 404);
  check('API JSON: 接受 gzip 时压缩并带 Vary', apiGz.headers['content-encoding'] === 'gzip' &&
    apiGz.headers.vary === 'Accept-Encoding', String(apiGz.headers['content-encoding']) + ' ' + String(apiGz.headers.vary));
  let apiGunzipped = '';
  try {
    apiGunzipped = zlib.gunzipSync(apiGz.raw).toString('utf8');
  } catch {
    apiGunzipped = '';
  }
  check('API JSON: 解压后与明文响应逐字节一致', apiGunzipped !== '' && apiGunzipped === apiPlain.body);
  const apiExcluded = await requestRaw(port, 'GET', apiProbePath, null, { 'Accept-Encoding': 'gzip;q=0' });
  check('API JSON: gzip;q=0 时不压缩', !apiExcluded.headers['content-encoding'] && apiExcluded.body === apiPlain.body);

  // 静态缓存 TTL：同一文件 1s 内不再 stat（所以改文件最多滞后 1s 生效），超时后重新读取。
  // 探针文件写在 public/ 下并在 finally 里删掉；run-all 串行跑，不会影响其它套件的静态扫描。
  const probeName = 'veil-cache-probe-' + process.pid + '.txt';
  const probeFile = path.join(__dirname, '..', 'public', probeName);
  try {
    fs.writeFileSync(probeFile, 'v1', 'utf8');
    const first = await requestRaw(port, 'GET', '/' + probeName);
    check('stat cache: 新文件首次请求返回 v1', first.status === 200 && first.body === 'v1', first.status + ' ' + first.body);
    fs.writeFileSync(probeFile, 'v2-longer', 'utf8');
    const stale = await requestRaw(port, 'GET', '/' + probeName);
    check('stat cache: TTL 内复用缓存实体（不每请求 stat）', stale.body === 'v1' && stale.headers.etag === first.headers.etag,
      stale.body);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const fresh = await requestRaw(port, 'GET', '/' + probeName);
    check('stat cache: TTL 过后读到新内容与新 ETag', fresh.body === 'v2-longer' && fresh.headers.etag !== first.headers.etag,
      fresh.status + ' ' + fresh.body);
  } finally {
    fs.rmSync(probeFile, { force: true });
    // 让下一次请求走「文件已删除」分支，避免缓存里留着探针条目
    await requestRaw(port, 'GET', '/' + probeName).catch(() => {});
  }

  // 路径穿越：原始 ..
  const trav1 = await withTimeout(
    requestRaw(port, 'GET', '/public/../../etc/passwd'),
    5000,
    'traversal raw'
  );
  check(
    'GET /public/../../etc/passwd -> 403/404, no file content',
    (trav1.status === 403 || trav1.status === 404) && trav1.body.indexOf('root:') === -1,
    'status=' + trav1.status
  );

  // 路径穿越：编码 %2e%2e（decodeURIComponent 之后才校验）
  const trav2 = await withTimeout(
    requestRaw(port, 'GET', '/public/%2e%2e/%2e%2e/%2e%2e/windows/win.ini'),
    5000,
    'traversal encoded'
  );
  check(
    'GET /public/%2e%2e/... -> 403/404, no file content',
    (trav2.status === 403 || trav2.status === 404) && trav2.body.indexOf('[fonts]') === -1,
    'status=' + trav2.status
  );

  // 1.5MB body -> 413
  const bigBody = Buffer.alloc(Math.floor(1.5 * 1024 * 1024), 0x61);
  const bigRes = await postWithRetry(port, 'POST', '/api/x', bigBody, 'POST 1.5MB');
  check('POST /api/x 1.5MB -> 413', bigRes.status === 413, 'status=' + bigRes.status);

  // 非法 JSON -> 400
  const badJson = await withTimeout(
    requestRaw(port, 'POST', '/api/x', Buffer.from('{not-json', 'utf8')),
    5000,
    'POST invalid json'
  );
  check('POST /api/x invalid JSON -> 400', badJson.status === 400, 'status=' + badJson.status);

  // 补充：/u/ 路由已接入 proxy（会话 9 后）：未持有有效 slug -> 401（proxy 语义），
  // 501 仅在 proxy 模块缺失时出现。非 GET/HEAD 静态路径 -> 405。
  const proxyRes = await withTimeout(
    requestRaw(port, 'GET', '/u/alice/abcDEF123456/v1/models'),
    5000,
    'GET /u/...'
  );
  check('GET /u/:username/:slug/* 路由接通 proxy（未持 slug -> 401）', proxyRes.status === 401, 'status=' + proxyRes.status);

  const patchRes = await withTimeout(requestRaw(port, 'PATCH', '/'), 5000, 'PATCH /');
  check('PATCH / -> 405 (非 GET/HEAD)', patchRes.status === 405, 'status=' + patchRes.status);
  } finally {
    // 无论中途哪一步抛错，都必须关闭 server，否则事件循环被 listening 句柄挂住，进程不退。
    if (server) {
      try {
        await withTimeout(closeServer(server), 5000, 'server.close');
        check('server.close() completes', true);
      } catch (err) {
        check('server.close() completes', false, String(err && err.message));
      }
    }
  }

  // 守卫契约单测（lib/auth 已实现）：未认证请求 -> 返回 null 且必须已写 401 响应
  const stub1 = makeStubRes();
  const r1 = await serverModule.requireAuth({}, stub1);
  check(
    'requireAuth: lib/auth 已实现，未认证 -> null 且已写响应(401)',
    r1 === null && stub1.headersSent && stub1.writableEnded && stub1.statusCode === 401,
    'code=' + stub1.statusCode
  );

  const stub2 = makeStubRes();
  const r2 = await serverModule.requireAdmin({}, stub2);
  check('requireAdmin: 未认证 -> null 且已写响应', r2 === null && stub2.headersSent && stub2.writableEnded);

  // root 身份不能绕过访问令牌的最小权限范围。
  const auth = require('../lib/auth');
  const originalAuthenticate = auth.authenticate;
  try {
    auth.authenticate = async () => ({ user: { id: 'root-test', role: 'root' }, scopes: ['keys:read'] });
    const restrictedRes = makeStubRes();
    const restricted = await serverModule.requireRoot({}, restrictedRes);
    check('requireRoot rejects root token lacking admin scope', restricted === null && restrictedRes.statusCode === 403);
    auth.authenticate = async () => ({ user: { id: 'root-test', role: 'root' }, scopes: ['admin'] });
    const allowedRes = makeStubRes();
    check('requireRoot accepts root token with admin scope', Boolean(await serverModule.requireRoot({}, allowedRes)) && !allowedRes.headersSent);
    auth.authenticate = async () => ({ user: { id: 'admin-test', role: 'admin' }, scopes: ['admin'] });
    const adminRes = makeStubRes();
    check('requireRoot rejects non-root administrator', await serverModule.requireRoot({}, adminRes) === null && adminRes.statusCode === 403);
  } finally {
    auth.authenticate = originalAuthenticate;
  }

  const stub3 = makeStubRes();
  const r3 = await serverModule.requireRoot({}, stub3);
  check('requireRoot: 未认证 -> null 且已写响应', r3 === null && stub3.headersSent && stub3.writableEnded);
}

main()
  .then(() => {
    console.log('---');
    console.log('PASS ' + passCount + ' / FAIL ' + failCount);
    process.exitCode = failCount > 0 ? 1 : 0;
  })
  .catch((err) => {
    console.log('---');
    console.log('PASS ' + passCount + ' / FAIL ' + failCount);
    console.log('FATAL ' + (err && err.stack ? err.stack.split('\n')[0] : String(err)));
    process.exitCode = 1;
  });
