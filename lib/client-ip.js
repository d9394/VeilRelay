// VeilRelay · lib/client-ip.js —— 边缘入口 → 真实客户端 IP（唯一解析入口）。
//
// 为什么需要它：中继前面挂着两条隧道（Cloudflare Tunnel 与 frp），两条都把 TCP 连接
// 从本机 loopback 转进来。只看 socket.remoteAddress 会把所有客户端折叠成 127.0.0.1，
// 让「按 IP 限流」退化成「整个入口共享一个桶」（实测 2020 条日志只有 1 个 ipHash）。
//
// 解析策略由【监听端点】决定（req.edgeProfile），绝不由请求头或 Host 决定：
//   direct     直连入口：只信 socket 地址，任何代理头一律忽略。
//   cloudflare 仅 cloudflared 连入的端点：只读 CF-Connecting-IP，且要求对端在可信网段。
//   frp        frp https2http 插件入口：插件会丢弃 PROXY 头，并把「frpc → frps 工作连接」
//              的对端（frps 地址）塞进 X-Forwarded-For，所以这里【不读任何头】，用聚合
//              身份（edge:frp）——它只影响本入口，不会和别的入口互相计数。
//   frp-http   frps 注入 X-Forwarded-For 的入口（type=http）：从右往左取第一个非可信的
//              合法公网 IP，绝不取最左侧用户可控值。
//   frp-proxy  frp type=tcp + Proxy Protocol v2：本地 TLS 终结器解析 PROXY 头后注入
//              X-Veil-Client-IP，这里只在该端点信任它。
//
// 安全约定：
//   * 头只能作为「可信代理追加的值」被读取；不可信对端一律退回 socket 地址。
//   * 解析结果必须是合法公网 IP；私网/保留/回环/非法格式一律视为不可信输入 →
//     退回聚合身份（fail-closed，既不绕过限流也不把 127.0.0.1 当成真实客户端）。
'use strict';

const net = require('node:net');

const PROFILES = ['direct', 'cloudflare', 'frp', 'frp-http', 'frp-proxy'];
const DEFAULT_TRUSTED = ['127.0.0.1/32', '::1/128'];
const AGGREGATE_PREFIX = 'edge:';
const MAX_IP_TEXT = 64;
const MAX_XFF_HOPS = 16;
// 归一化 / 公网判定的小缓存（有界，超了整表清空——与 logger.ipHash 同一套策略）。
const HOT_CACHE_MAX = 4096;
const normCache = new Map();
const publicCache = new Map();
// 不可作为「真实客户端」的地址段（与 lib/key-manager 的 SSRF 段同源，但语义独立：
// 这里判的是「这个 IP 能不能当限流身份」，不是「能不能连」）。
const NON_PUBLIC_CIDRS = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8', '2001:db8::/32', '64:ff9b::/96',
];

// ---- IP 字面量 ----

function parseIPv4(text) {
  if (typeof text !== 'string') return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  let value = 0;
  for (let i = 1; i <= 4; i += 1) {
    const part = Number(m[i]);
    if (part > 255) return null;
    value = value * 256 + part;
  }
  return value >>> 0;
}

// 展开成 8 个 16 位分组；不合法返回 null。不支持 zone id（fe80::1%eth0），刻意拒绝。
function parseIPv6(text) {
  if (typeof text !== 'string' || text.indexOf(':') === -1) return null;
  let s = text.toLowerCase();
  if (s.indexOf('%') !== -1) return null;
  // 末尾 IPv4（::ffff:1.2.3.4 已在 normalizeIp 里折成 v4，这里兜底其它写法）
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).indexOf('.') !== -1) {
    const tail = s.slice(lastColon + 1);
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    const hi = (v4 >>> 16) & 0xffff;
    const lo = v4 & 0xffff;
    s = s.slice(0, lastColon + 1) + hi.toString(16) + ':' + lo.toString(16);
  }
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] === '' ? [] : parts[0].split(':');
  const tail = parts.length === 2 ? (parts[1] === '' ? [] : parts[1].split(':')) : [];
  if (head.length + tail.length > 8) return null;
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [];
  for (const g of head) groups.push(g);
  for (let i = 0; i < fill; i += 1) groups.push('0');
  for (const g of tail) groups.push(g);
  if (groups.length !== 8) return null;
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

// 热路径：绝大多数输入是「干净的 IPv4 字面量」，先走一条极短的路；
// 带作用域/方括号/::ffff:/IPv6 的写法交给慢路径（保持热函数足够小，V8 才愿意内联）。
function normalizeIp(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length <= MAX_IP_TEXT && V4_RE.test(raw)) return parseIPv4(raw) === null ? null : raw;
  const hit = normCache.get(raw);
  if (hit !== undefined) return hit || null; // 缓存里用 '' 表示「不是 IP」
  const out = normalizeIpSlow(raw);
  if (normCache.size >= HOT_CACHE_MAX) normCache.clear();
  normCache.set(raw, out === null ? '' : out);
  return out;
}

function normalizeIpSlow(raw) {
  let s = raw.trim();
  if (s === '' || s.length > MAX_IP_TEXT) return null;
  // 去掉 IPv6 链路本地作用域（Windows 的 socket.remoteAddress 可能带 %12）
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  // [::1]:1234 / [::1]
  if (s[0] === '[') {
    const end = s.indexOf(']');
    if (end === -1) return null;
    s = s.slice(1, end);
  }
  // IPv4-mapped IPv6 归一成 IPv4，保证同一客户端稳定分桶
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped) return parseIPv4(mapped[1]) === null ? null : mapped[1];
  if (V4_RE.test(s)) return parseIPv4(s) === null ? null : s;
  if (s.indexOf(':') === -1) return null;
  return net.isIPv6(s) ? s.toLowerCase() : null;
}

function splitCidr(cidr) {
  if (typeof cidr !== 'string') return null;
  const text = cidr.trim();
  const slash = text.indexOf('/');
  const addr = slash === -1 ? text : text.slice(0, slash);
  const ip = normalizeIp(addr);
  if (!ip) return null;
  const bits = slash === -1 ? (net.isIPv4(ip) ? 32 : 128) : Number(text.slice(slash + 1));
  const max = net.isIPv4(ip) ? 32 : 128;
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  return { ip, bits };
}

function isValidCidr(cidr) {
  return splitCidr(cidr) !== null;
}

function ipv4InCidr(ip, base, bits) {
  const a = parseIPv4(ip);
  const b = parseIPv4(base);
  if (a === null || b === null) return false;
  return maskEq4(a, b, bits);
}

function maskEq4(a, b, bits) {
  if (bits === 0) return true;
  if (bits === 32) return a === b;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

function groupsEq6(a, b, bits) {
  let left = bits;
  for (let i = 0; i < 8; i += 1) {
    if (left <= 0) return true;
    if (left >= 16) {
      if (a[i] !== b[i]) return false;
      left -= 16;
    } else {
      const mask = (0xffff << (16 - left)) & 0xffff;
      return (a[i] & mask) === (b[i] & mask);
    }
  }
  return true;
}

function ipv6InCidr(ip, base, bits) {
  const a = parseIPv6(ip);
  const b = parseIPv6(base);
  if (a === null || b === null) return false;
  return groupsEq6(a, b, bits);
}

// ---- 预解析：常量 CIDR / 可信 CIDR / 待判定地址只解析一次，避免每请求重复走正则拼装 ----

// V4_RE 只做粗筛，严谨性交给 parseIPv4（它会拒绝 999.1.1.1 这类越界值）。
const V4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

// 返回 { v4:int|null, v6:groups|null, bits, mask } ；不合法返回 null（mask 预计算，判定时只做位与）
function parseCidrStruct(cidr) {
  const parsed = splitCidr(cidr);
  if (!parsed) return null;
  if (net.isIPv4(parsed.ip)) {
    const bits = parsed.bits;
    const mask = bits === 0 ? 0 : bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
    return { v4: parseIPv4(parsed.ip), v6: null, bits, mask };
  }
  return { v4: null, v6: parseIPv6(parsed.ip), bits: parsed.bits, mask: 0 };
}

// 已归一化的 IP → { v4, v6 }
function parseAddr(ip) {
  if (typeof ip !== 'string' || ip === '') return null;
  if (V4_RE.test(ip)) {
    const v4 = parseIPv4(ip);
    return v4 === null ? null : { v4, v6: null };
  }
  if (ip.indexOf(':') === -1) return null;
  const v6 = parseIPv6(ip);
  return v6 === null ? null : { v4: null, v6 };
}

function addrInStruct(addr, c) {
  if (c.v4 !== null) return addr.v4 !== null && maskEq4(addr.v4, c.v4, c.bits);
  return addr.v6 !== null && groupsEq6(addr.v6, c.v6, c.bits);
}

const NON_PUBLIC_PARSED = [];
for (const cidr of NON_PUBLIC_CIDRS) {
  const parsed = parseCidrStruct(cidr);
  if (parsed) NON_PUBLIC_PARSED.push(parsed);
}

// 可信列表解析结果按「数组身份」缓存（WeakMap，不产生字符串键、不阻碍回收）：
// configure() 换新数组即自动失效，热路径上零分配。
const trustedByArray = new WeakMap();
const trustedDefaultParsed = [];
for (const cidr of DEFAULT_TRUSTED) {
  const parsed = parseCidrStruct(cidr);
  if (parsed) trustedDefaultParsed.push(parsed);
}

function parsedTrusted(list) {
  if (!Array.isArray(list) || list.length === 0) return trustedDefaultParsed;
  const hit = trustedByArray.get(list);
  if (hit !== undefined) return hit;
  const parsed = [];
  for (const cidr of list) {
    const one = parseCidrStruct(cidr);
    if (one) parsed.push(one);
  }
  if (parsed.length === 0) return trustedDefaultParsed;
  trustedByArray.set(list, parsed);
  return parsed;
}

// 单个 IP 是否落在某个 CIDR 内（CIDR 与 IP 家族不一致时返回 false）
function ipInCidr(ip, cidr) {
  const addr = parseAddr(normalizeIp(ip) || '');
  const c = parseCidrStruct(cidr);
  if (!addr || !c) return false;
  return addrInStruct(addr, c);
}

// 已归一化的地址版本（resolve 内部用，省一次 normalizeIp）
function isTrustedNormalized(ip, trusted) {
  const addr = parseAddr(ip);
  if (!addr) return false;
  const list = parsedTrusted(trusted);
  for (let i = 0; i < list.length; i += 1) if (addrInStruct(addr, list[i])) return true;
  return false;
}

function isTrustedIp(ip, trusted) {
  return isTrustedNormalized(normalizeIp(ip) || '', trusted);
}

// 归一化结果 / 公网判定都按输入缓存（有界 4096，超了整表清空——和 logger.ipHash 同一套策略）：
// 同一批客户端 IP 会反复出现，省掉重复的正则与 21 段比对的固定开销。

// 已归一化的 IP 是否公网（内部热路径用，省掉一次 normalizeIp）。
// 拆成 v4 / v6 两条循环，IPv4 只做「掩码与比较」，不再逐个调用通用判定。
function isPublicNormalized(ip) {
  const hit = publicCache.get(ip);
  if (hit !== undefined) return hit;
  const v = computePublic(ip);
  if (publicCache.size >= HOT_CACHE_MAX) publicCache.clear();
  publicCache.set(ip, v);
  return v;
}

function computePublic(ip) {
  const addr = parseAddr(ip);
  if (!addr) return false;
  if (addr.v4 !== null) {
    const v = addr.v4;
    for (let i = 0; i < NON_PUBLIC_PARSED.length; i += 1) {
      const c = NON_PUBLIC_PARSED[i];
      if (c.v4 === null) continue;
      if (c.bits === 0) return false;
      if (((v & c.mask) >>> 0) === ((c.v4 & c.mask) >>> 0)) return false;
    }
    return true;
  }
  const { v6 } = addr;
  for (let i = 0; i < NON_PUBLIC_PARSED.length; i += 1) {
    const c = NON_PUBLIC_PARSED[i];
    if (c.v6 === null) continue;
    if (groupsEq6(v6, c.v6, c.bits)) return false;
  }
  return true;
}

function isPublicIp(ip) {
  const addr = normalizeIp(ip);
  return addr ? isPublicNormalized(addr) : false;
}

// ---- 请求头 ----

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const raw = headers[name];
  if (Array.isArray(raw)) return raw.length ? String(raw[raw.length - 1]) : '';
  return typeof raw === 'string' ? raw : '';
}

// 保留非法项（null），因为「右起第一个非可信项非法」必须终止并降级，不能继续往左找。
function parseForwardedFor(value, maxHops) {
  const limit = Number.isInteger(maxHops) && maxHops > 0 ? maxHops : MAX_XFF_HOPS;
  if (typeof value !== 'string' || value.trim() === '') return [];
  const parts = value.split(',');
  const slice = parts.slice(Math.max(0, parts.length - limit));
  return slice.map((p) => normalizeIp(p));
}

function aggregateIp(profile) {
  return AGGREGATE_PREFIX + profile;
}

function normalizeProfile(profile) {
  return PROFILES.indexOf(profile) === -1 ? 'direct' : profile;
}

// ---- 解析 ----

// ---- 进程级配置（由 server.startServer 按环境变量注入；proxy 侧共用同一份）----
// trusted：可信代理 CIDR，默认只信本机 loopback（cloudflared / 本地终结器）。
// requireCfHeader：cloudflare 入口缺失 CF-Connecting-IP 时是否直接 403（默认只降级 + 告警）。
const config = {
  trusted: DEFAULT_TRUSTED.slice(),
  requireCfHeader: process.env.VEIL_CF_REQUIRE_HEADER === '1',
};

function configure(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (Array.isArray(o.trusted)) {
    const list = o.trusted.filter((c) => isValidCidr(c));
    config.trusted = list.length ? list.slice() : DEFAULT_TRUSTED.slice();
  }
  if (typeof o.requireCfHeader === 'boolean') config.requireCfHeader = o.requireCfHeader;
  return { trusted: config.trusted.slice(), requireCfHeader: config.requireCfHeader };
}

function getConfig() {
  return { trusted: config.trusted.slice(), requireCfHeader: config.requireCfHeader };
}

// 签名: resolve({
//   profile,            // 'direct' | 'cloudflare' | 'frp' | 'frp-http' | 'frp-proxy'
//   peer,               // req.socket.remoteAddress
//   headers,            // Node 的 req.headers（只按 profile 读其中允许的头）
//   trusted,            // 可信代理 CIDR 数组（缺省取 configure 的全局配置）
//   requireCfHeader,    // true → 缺失 CF-Connecting-IP 时置 reject（调用方回 403）
// }) → { ip, source, degraded, reason, profile, hops, reject }
//   source ∈ socket | cf | xff | proxy | aggregate
function resolve(input) {
  const o = input && typeof input === 'object' ? input : {};
  const profile = normalizeProfile(o.profile);
  const peer = normalizeIp(o.peer) || '';
  const trusted = Array.isArray(o.trusted) && o.trusted.length ? o.trusted : config.trusted;
  const out = { ip: peer || 'unknown', source: 'socket', degraded: false, reason: '', profile, reject: false };

  // 1) 直连：头一律不看
  if (profile === 'direct') return out;

  // 2) 该入口没有可信客户端 IP（frp https2http）：用聚合身份，绝不把 127.0.0.1 当客户端
  if (profile === 'frp') {
    return Object.assign(out, {
      ip: aggregateIp('frp'), source: 'aggregate', degraded: true, reason: 'entry_has_no_client_ip',
    });
  }

  // 3) 其余入口都要求对端来自可信代理；否则退回 socket 地址（直连场景下反而是对的）
  if (!isTrustedNormalized(peer, trusted)) {
    out.degraded = true;
    out.reason = 'untrusted_peer';
    return out;
  }

  if (profile === 'cloudflare') {
    const cfRaw = headerValue(o.headers, 'cf-connecting-ip');
    const cf = normalizeIp(cfRaw);
    if (cf && isPublicNormalized(cf)) {
      return Object.assign(out, { ip: cf, source: 'cf' });
    }
    out.ip = aggregateIp('cloudflare');
    out.source = 'aggregate';
    out.degraded = true;
    out.reason = cfRaw ? 'cf_not_public' : 'cf_missing';
    out.reject = out.reason === 'cf_missing' && o.requireCfHeader === true;
    return out;
  }

  if (profile === 'frp-http') {
    const hops = parseForwardedFor(headerValue(o.headers, 'x-forwarded-for'));
    out.hops = hops.length;
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const hop = hops[i];
      if (hop && isTrustedNormalized(hop, trusted)) continue; // 可信代理自己追加的，跳过
      // 右起第一个非可信项：是合法公网 IP 才是客户端，否则链条不可信 → 停止并降级
      if (hop && isPublicNormalized(hop)) return Object.assign(out, { ip: hop, source: 'xff' });
      out.ip = aggregateIp('frp-http');
      out.source = 'aggregate';
      out.degraded = true;
      out.reason = hop ? 'xff_not_public' : 'xff_invalid';
      return out;
    }
    out.ip = aggregateIp('frp-http');
    out.source = 'aggregate';
    out.degraded = true;
    out.reason = hops.length ? 'xff_only_trusted' : 'xff_missing';
    return out;
  }

  // frp-proxy：只认本地终结器注入的头
  const injected = normalizeIp(headerValue(o.headers, 'x-veil-client-ip'));
  if (injected && isPublicNormalized(injected)) {
    return Object.assign(out, { ip: injected, source: 'proxy' });
  }
  out.ip = aggregateIp('frp-proxy');
  out.source = 'aggregate';
  out.degraded = true;
  out.reason = injected ? 'proxy_not_public' : 'proxy_missing';
  return out;
}

// 从 Node 的 req 直接解析（业务代码只需传 profile，不再自己读头）。
// 同一个 req 只解析一次：入口 profile 在监听器上固定，鉴权/限流/日志三处拿到同一个结果，
// 既省一次头解析，也保证三处记的是同一个身份（不会被中途改头影响）。
function resolveRequest(req, profile, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const cacheable = req && typeof req === 'object' && opts.trusted === undefined && opts.requireCfHeader === undefined;
  if (cacheable) {
    const hit = req.__edgeIp;
    if (hit && hit.profile === normalizeProfile(profile)) return hit;
  }
  const headers = req && req.headers ? req.headers : null;
  const out = resolve({
    profile,
    peer: req && req.socket ? req.socket.remoteAddress : '',
    headers,
    trusted: opts.trusted,
    requireCfHeader: typeof opts.requireCfHeader === 'boolean' ? opts.requireCfHeader : config.requireCfHeader,
  });
  if (cacheable) req.__edgeIp = out;
  return out;
}

module.exports = {
  PROFILES,
  DEFAULT_TRUSTED,
  aggregateIp,
  configure,
  getConfig,
  headerValue,
  ipInCidr,
  isPublicIp,
  isValidCidr,
  isTrustedIp,
  normalizeIp,
  parseForwardedFor,
  resolve,
  resolveRequest,
};