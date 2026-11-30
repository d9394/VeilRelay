// VeilRelay · lib/secret.js —— data/.secret（pepper）的唯一读取入口（零 npm 依赖）。
//
// 为什么单独成一个模块：
//   pepper 是 slug 哈希（app_keys.slug_hash）、令牌摘要（token hash）、IP/设备指纹、
//   验证码 HMAC、SMTP 口令封装、红包 sealed 凭据的总钥匙。crypto-util 与 logger 以前
//   各自读一遍这个文件、各自实现「缺失就生成、非法就覆盖」——两份实现一旦分叉，
//   或者遇到「文件存在但内容损坏」就静默覆盖，全站 slug 哈希会**一次性全部失效**
//   （库里的 Key 还在，但任何托管地址都再也解不开，且无法回滚）。
//
// 本模块的规则（fail-closed）：
//   1. 文件不存在（首次启动）→ 生成 32B hex 写盘（tmp + rename 原子写，mode 0600）。
//   2. 文件存在且是 64 位 hex（大小写均可，**按原始文本使用**，不改写大小写，
//      否则历史摘要会跟着变）→ 直接返回。
//   3. 文件存在但内容非法 → 抛 `secret_corrupt`，**绝不覆盖**；服务因此拒绝启动，
//      运维可以先把文件恢复回来。
//      只有在显式设置 `VEIL_SECRET_RECOVER=1`（或 true/yes）时才允许恢复：
//      把原文件原样备份成 `.secret.bak-<时间戳>`，再生成新的 pepper 并继续。
//      这一点很重要：自动覆盖不可逆，显式开关把「已知要重建」与「意外损坏」分开。
//   4. 除 ENOENT 以外的 IO 错误（权限、磁盘）一律向上抛，绝不当作「没有文件」重建。
//   5. 任何异常消息与日志都不含文件内容（pepper 本身），最多带路径与错误码。
//
// 进程内单例：首次读取后常驻；`clearCache()` 只给测试用。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = require('./paths').DATA_DIR; // Windows 兼容：不手工拼 '/'
const SECRET_FILE = path.join(DATA_DIR, '.secret');
const PEPPER_HEX_RE = /^[0-9a-fA-F]{64}$/; // 32 字节
const PEPPER_BYTES = 32;

let cachedPepper = null;
let recoveryInfo = null; // {backup, at} —— 只有发生恢复时非空

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function recoverEnabled() {
  const raw = String(process.env.VEIL_SECRET_RECOVER || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

// 备份文件名：.secret.bak-YYYYMMDD-HHMMSS；同一秒内重复则加序号，绝不覆盖旧备份。
function backupPathAt(now) {
  const d = new Date(now);
  const pad = (n, w) => String(n).padStart(w || 2, '0');
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  let candidate = SECRET_FILE + '.bak-' + stamp;
  for (let i = 2; fs.existsSync(candidate); i += 1) candidate = SECRET_FILE + '.bak-' + stamp + '-' + i;
  return candidate;
}

// 原子写：先写同目录临时文件再 rename，避免「写到一半进程被杀」留下半个 pepper。
function writePepperFile(pepper) {
  ensureDir();
  const tmp = SECRET_FILE + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, pepper + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, SECRET_FILE);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 临时文件已不在 */
    }
    throw err;
  }
  try {
    fs.chmodSync(SECRET_FILE, 0o600); // Windows 上仅映射只读位，失败不致命
  } catch {
    /* ignore */
  }
}

function corruptError(reason) {
  const err = new Error('secret_corrupt: ' + SECRET_FILE + ' ' + reason);
  err.code = 'secret_corrupt';
  // 只带路径与原因，绝不带文件内容
  err.path = SECRET_FILE;
  err.reason = reason;
  return err;
}

// 签名: load(): string —— 读取/创建 pepper（同步、单例、fail-closed）
function load() {
  if (cachedPepper !== null) return cachedPepper;

  let text = null;
  let readError = null;
  try {
    text = fs.readFileSync(SECRET_FILE, 'utf8');
  } catch (err) {
    readError = err;
  }

  if (readError !== null) {
    if (!readError || readError.code !== 'ENOENT') throw readError; // 权限/磁盘错误：不当作缺失
    // 首次启动：生成新 pepper
    const pepper = crypto.randomBytes(PEPPER_BYTES).toString('hex');
    writePepperFile(pepper);
    cachedPepper = pepper;
    return cachedPepper;
  }

  const trimmed = String(text).trim();
  if (PEPPER_HEX_RE.test(trimmed)) {
    cachedPepper = trimmed; // 按原始文本使用（大写也保留），避免改变既有摘要
    return cachedPepper;
  }

  // 文件存在但非法：绝不静默覆盖
  if (!recoverEnabled()) throw corruptError(trimmed === '' ? 'empty' : 'not_64_hex');

  const at = Date.now();
  const backup = backupPathAt(at);
  fs.renameSync(SECRET_FILE, backup); // 原文件原样保留
  const pepper = crypto.randomBytes(PEPPER_BYTES).toString('hex');
  writePepperFile(pepper);
  cachedPepper = pepper;
  recoveryInfo = { backup, at };
  return cachedPepper;
}

// 签名: getPepper(): string —— 进程内单例；失败抛错（code = secret_corrupt / IO 错误码）
function getPepper() {
  return load();
}

// 签名: getRecovery(): {backup, at}|null —— 本次进程是否因内容非法而重建过 pepper
function getRecovery() {
  return recoveryInfo === null ? null : Object.assign({}, recoveryInfo);
}

// 只给测试用：丢掉缓存（下一次 getPepper 重新读盘）
function clearCache() {
  cachedPepper = null;
  recoveryInfo = null;
}

module.exports = {
  SECRET_FILE,
  DATA_DIR,
  PEPPER_HEX_RE,
  getPepper,
  getRecovery,
  clearCache,
};