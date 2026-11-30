// VeilRelay · lib/logger.js —— 零依赖结构化日志（同步追加 + 10MB 轮转 + 递归脱敏）。
// 契约：
//   logger.info/warn/error(event: string, meta?: object): void
//     追加一行到 data/veil.log，行格式：`ISO LEVEL event k=v k=v`
//     veil.log 超过 10MB 时轮转更名为 veil.log.1（覆盖旧 .1）。
//   脱敏：meta 中（含任意深度嵌套对象/数组）key ∈ SENSITIVE_KEYS 的值整体替换为 '[REDACTED]'。
//   logger.ipHash(ip: string): Promise<string>  sha256(ip+pepper) 前 16 位 hex。
// 控制台镜像：
//   VEIL_LOG_CONSOLE=1（start.bat 前台窗口启动时设置）时，同一行日志再打印到 stdout，
//   即「新开的服务窗口里能直接看到日志」。未设置时按 stdout 是否控制台自动判断；
//   静默启动（start-silent.vbs 把 stdout 重定向到 data/service.log）不会重复输出。
//   窗口关闭/管道断开时镜像静默失败。
// 说明：日志量小，采用同步写入保证「log 调用返回即可读到」；为降低每请求开销，
// 持有常驻 fd（省掉 open/close 与路径解析），目录只 mkdir 一次。
// 轮转判定：用「开档时的真实大小 + 已写入字节数」估算，每 64 行或每秒才 fstat 校准一次
// （旧实现每行一次 fstat，中继热路径每请求付一次系统调用）。超出 10MB 立刻轮转。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const secret = require('./secret');

const DATA_DIR = require('./paths').DATA_DIR;
const LOG_FILE = path.join(DATA_DIR, 'veil.log');
const LOG_ROTATED = path.join(DATA_DIR, 'veil.log.1');
const MAX_LOG_BYTES = 10 * 1024 * 1024; // 10MB

const SENSITIVE_KEYS = new Set(['originalKey', 'slug', 'marker', 'authorization', 'body', 'password']);
const LEVEL_TAGS = { info: 'INFO', warn: 'WARN', error: 'ERROR' };

// 控制台镜像开关（见文件头说明）：
//   VEIL_LOG_CONSOLE=1 / true / yes / on → 强制开；=0 / false / no / off → 强制关；
//   未设置 → 看 stdout 是不是控制台（前台窗口/终端自动开，静默启动重定向到文件时自动关）。
const CONSOLE_MIRROR = (() => {
  const raw = String(process.env.VEIL_LOG_CONSOLE || '').trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  try {
    return Boolean(process.stdout && process.stdout.isTTY);
  } catch {
    return false;
  }
})();

// 轮转校准频率：每 64 行或每 1 秒做一次真实 fstat（估算值仍然是精确的，只是不信任外部改动）
const SIZE_CHECK_EVERY_LINES = 64;
const SIZE_CHECK_INTERVAL_MS = 1000;

let dirReady = false;
let logFd = null;
let fdSize = 0; // 打开时的真实大小 + 之后写入的字节数
let linesSinceSizeCheck = 0;
let lastSizeCheckAt = 0;

function ensureDataDir() {
  if (dirReady) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  dirReady = true;
}

function openLogFd() {
  ensureDataDir();
  try {
    logFd = fs.openSync(LOG_FILE, 'a');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    // 数据目录被外部删掉：重建后重试一次
    dirReady = false;
    ensureDataDir();
    logFd = fs.openSync(LOG_FILE, 'a');
  }
  rememberFdSize();
  return logFd;
}

// 记录当前 fd 的真实大小（打开时 / 轮转校准时机各一次）
function rememberFdSize() {
  linesSinceSizeCheck = 0;
  lastSizeCheckAt = Date.now();
  try {
    fdSize = fs.fstatSync(logFd).size;
  } catch {
    fdSize = 0; // 拿不到就退化成「按已写字节估算」，不影响写入
  }
  return fdSize;
}

// 递归脱敏：数组逐元素、对象逐 key 下沉；命中敏感 key 的值在下沉前整体替换，
// 因此敏感子树（如 body 内的 password）根本不会进入输出。
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = SENSITIVE_KEYS.has(key) ? '[REDACTED]' : redact(value[key]);
    }
    return out;
  }
  return value;
}

// k=v 序列化：含空白/特殊字符的值用 JSON 字符串包裹，保证「空格分隔 token」可解析。
function safeToken(token) {
  return /\s/.test(token) ? JSON.stringify(token) : token;
}

function serializeValue(value) {
  if (typeof value === 'string') return safeToken(value);
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function serializeMeta(meta) {
  if (meta === null || meta === undefined) return '';
  const safe = redact(meta);
  return Object.keys(safe)
    .map((key) => safeToken(key) + '=' + serializeValue(safe[key]))
    .join(' ');
}

// 用常驻 fd 判轮转：估算值够用，但每 64 行 / 每秒校准一次真实 size，
// 这样外部把日志挪走或写爆也能在下一次校准时发现。轮转时先关 fd 再 rename
//（Windows 上打开中的文件不能改名），下一次写入会自动重开新文件。
function rotateIfNeeded() {
  if (logFd === null) return;
  linesSinceSizeCheck += 1;
  const dueForCheck =
    fdSize >= MAX_LOG_BYTES ||
    linesSinceSizeCheck >= SIZE_CHECK_EVERY_LINES ||
    Date.now() - lastSizeCheckAt >= SIZE_CHECK_INTERVAL_MS;
  if (!dueForCheck) return;
  const size = rememberFdSize();
  if (size < MAX_LOG_BYTES) return;
  try {
    fs.closeSync(logFd);
  } catch {
    /* 已关闭 */
  }
  logFd = null;
  fdSize = 0;
  try {
    // rename 覆盖已存在的 .1（Windows 下 libuv 用 MOVEFILE_REPLACE_EXISTING，行为一致）。
    fs.renameSync(LOG_FILE, LOG_ROTATED);
  } catch (err) {
    // 轮转失败不应阻断日志写入，丢弃本次轮转即可。
  }
}

function writeLine(line) {
  if (logFd === null) openLogFd();
  const bytes = Buffer.byteLength(line);
  try {
    fs.writeSync(logFd, line);
    fdSize += bytes;
  } catch (err) {
    // fd 失效（文件被外部删除/替换）：重开一次再写，仍失败就照旧抛出
    try {
      fs.closeSync(logFd);
    } catch {
      /* ignore */
    }
    logFd = null;
    dirReady = false;
    openLogFd();
    fs.writeSync(logFd, line);
    fdSize += bytes;
  }
}

// 控制台镜像：与文件日志同一行内容，只是换成更短的本地时间前缀，方便在窗口里看。
function mirrorToConsole(tag, event, metaText) {
  try {
    if (!process.stdout || process.stdout.destroyed || process.stdout.writableEnded) return;
    const now = new Date();
    const pad = (n) => (n < 10 ? '0' + n : String(n));
    const stamp = pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
    process.stdout.write('[' + stamp + '] ' + tag + ' ' + event + (metaText ? ' ' + metaText : '') + '\n');
  } catch {
    /* 窗口已关闭 / 管道断开：镜像失败绝不影响文件日志与业务 */
  }
}

function log(level, event, meta) {
  const tag = LEVEL_TAGS[level] || String(level).toUpperCase();
  const metaText = serializeMeta(meta);
  const line = new Date().toISOString() + ' ' + tag + ' ' + event + (metaText ? ' ' + metaText : '') + '\n';
  rotateIfNeeded();
  writeLine(line);
  if (CONSOLE_MIRROR) mirrorToConsole(tag, event, metaText);
}

// 签名: logger.info(event: string, meta?: object): void
function info(event, meta) {
  log('info', event, meta);
}

// 签名: logger.warn(event: string, meta?: object): void
function warn(event, meta) {
  log('warn', event, meta);
}

// 签名: logger.error(event: string, meta?: object): void
function error(event, meta) {
  log('error', event, meta);
}

// ---- pepper（ipHash 用）----
// 与 lib/crypto-util.js 共用 lib/secret.js 的同一份缓存：
// 以前两处各读一遍、各自实现「非法就覆盖」，一旦分叉或误覆盖，全站 slug 摘要一起失效。
// 读取是同步的（65 字节文件、进程内只发生一次），ipHash 仍是 Promise（保持既有契约）。

// 签名: logger.ipHash(ip: string): Promise<string>
//   IP 指纹在每个受管请求上都要算一次，同一 IP 会反复出现：用有界缓存避免重复 sha256。
const IP_HASH_CACHE_MAX = 4096;
const ipHashCache = new Map();

async function ipHash(ip) {
  const key = String(ip);
  const cached = ipHashCache.get(key);
  if (cached !== undefined) return cached;
  const pepper = secret.getPepper();
  const out = crypto.createHash('sha256').update(key + pepper, 'utf8').digest('hex').slice(0, 16);
  if (ipHashCache.size >= IP_HASH_CACHE_MAX) ipHashCache.clear();
  ipHashCache.set(key, out);
  return out;
}

module.exports = { info, warn, error, ipHash, consoleMirror: CONSOLE_MIRROR };
