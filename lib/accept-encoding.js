// VeilRelay · lib/accept-encoding.js —— Accept-Encoding 的唯一解析入口（零 npm 依赖）。
//
// 为什么单独一个模块：静态资源、API JSON、中继 JSON 三处都要判断「客户端能不能收 gzip」。
// 以前只有静态服务里有一份实现，另外两处要复制一遍 —— 两份解析一旦分叉，
// 就会出现「静态能压、API 压了但客户端不认」这种只在个别客户端上炸的问题。
//
// 语义（与历史实现完全一致）：
//   * 编码名大小写不敏感；参数里的 q 值只认 0～1（含 0.5、1.0 这类写法）；
//   * 显式 `gzip` 优先于 `*`；`gzip;q=0` 是明确拒绝，不能被 `*` 翻回来；
//   * q 写成非法值（`q=abc`）按 0 处理；没写 q 视为 1。
'use strict';

const CACHE_MAX = 64;
const cache = new Map(); // header -> boolean（同一客户端反复带同一串，省掉每请求拆分）

// 解析任意 Accept-Encoding 头 → 是否接受 gzip（纯函数，测试可直接调用）
function parseAcceptGzip(acceptEncoding) {
  const raw = typeof acceptEncoding === 'string' ? acceptEncoding : '';
  const encodings = raw.split(',').map((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const quality = params.map((p) => /^\s*q\s*=\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*$/.exec(p)).find(Boolean);
    return { name, q: quality ? Number(quality[1]) : (params.some((p) => /^\s*q\s*=/.test(p)) ? 0 : 1) };
  });
  const gzip = encodings.find((e) => e.name === 'gzip') || encodings.find((e) => e.name === '*');
  return Boolean(gzip && gzip.q > 0);
}

// 签名: acceptsGzip(header): boolean —— 带一个 64 条的有界缓存（热路径每请求都会问一次）
function acceptsGzip(acceptEncoding) {
  const header = typeof acceptEncoding === 'string' ? acceptEncoding : '';
  if (header === '') return false;
  const hit = cache.get(header);
  if (hit !== undefined) return hit;
  const value = parseAcceptGzip(header);
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(header, value);
  return value;
}

module.exports = { parseAcceptGzip, acceptsGzip };