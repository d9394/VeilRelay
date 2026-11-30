// VeilRelay · test/secret.test.js —— data/.secret（pepper）生命周期：单例、原样使用、fail-closed。
//
// 这个文件守的是一条数据安全红线：pepper 一旦被静默改写，库里所有 slug 哈希、令牌摘要、
// 设备指纹都会对不上（托管地址全 401、登录全失效），而且不可逆。
// 因此非法内容必须「拒绝启动」而不是「覆盖重建」，重建必须显式开 VEIL_SECRET_RECOVER=1
// 且先把原文件备份下来。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const H = require('./helpers'); // 必须最先引入：设置临时 VEIL_DATA_DIR

const secret = require('../lib/secret');
const cryptoUtil = require('../lib/crypto-util');
const logger = require('../lib/logger');

const SECRET_FILE = path.join(process.env.VEIL_DATA_DIR, '.secret');
const PEPPER_RE = /^[0-9a-fA-F]{64}$/;

function readSecretFile() {
  return fs.readFileSync(SECRET_FILE, 'utf8').trim();
}

function writeSecretFile(text) {
  fs.writeFileSync(SECRET_FILE, text, 'utf8');
}

function restorePepper() {
  writeSecretFile(crypto.randomBytes(32).toString('hex'));
  secret.clearCache();
}

async function main() {
  H.reset();

  // ---------- 1. 首次启动：文件缺失 → 生成并落盘 ----------
  {
    secret.clearCache();
    const p = secret.getPepper();
    H.check('缺失 .secret 时生成 64 位 hex', PEPPER_RE.test(p));
    H.check('.secret 落盘内容与返回值一致', readSecretFile() === p);
    H.check('同进程二次调用命中缓存（同一份 pepper）', secret.getPepper() === p && cryptoUtil.getPepper() === p);
    H.check('.secret 含 32 字节（64 hex）', Buffer.from(readSecretFile(), 'hex').length === 32);
    H.check('未发生恢复时不报告恢复信息', secret.getRecovery() === null);
  }

  // ---------- 2. 大小写按原文使用（不能改写成小写，否则历史摘要会变） ----------
  {
    const upper = crypto.randomBytes(32).toString('hex').toUpperCase();
    writeSecretFile(upper + '\n');
    secret.clearCache();
    H.check('大写 hex 原样接受（不改写大小写）', secret.getPepper() === upper);
    H.check('slugHash 用的是文件里的原文', cryptoUtil.slugHash('slugCase01') ===
      crypto.createHash('sha256').update('slugCase01' + upper, 'utf8').digest('hex'));
  }

  // ---------- 3. 内容非法：拒绝、且绝不覆盖 ----------
  {
    const corrupt = 'this-is-not-a-pepper';
    writeSecretFile(corrupt);
    secret.clearCache();
    let err = null;
    try {
      secret.getPepper();
    } catch (e) {
      err = e;
    }
    H.check('非法内容抛 secret_corrupt', err !== null && err.code === 'secret_corrupt', err && err.code);
    H.check('非法内容不被覆盖（原文件原样保留）', readSecretFile() === corrupt);
    H.check('异常消息不含文件内容', err !== null && String(err.message).indexOf(corrupt) === -1);
    H.check('crypto-util 同样 fail-closed', (() => {
      try {
        cryptoUtil.getPepper();
        return false;
      } catch (e) {
        return e && e.code === 'secret_corrupt';
      }
    })());
    let ipHashFailed = false;
    try {
      await logger.ipHash('9.9.9.9');
    } catch {
      ipHashFailed = true;
    }
    H.check('logger.ipHash 也 fail-closed（与 crypto-util 同一入口）', ipHashFailed);
  }

  // ---------- 4. 显式恢复：备份原文件 + 生成新 pepper ----------
  {
    const corrupt = 'corrupt-pepper-for-recovery';
    writeSecretFile(corrupt);
    secret.clearCache();
    process.env.VEIL_SECRET_RECOVER = '1';
    try {
      const p = secret.getPepper();
      H.check('VEIL_SECRET_RECOVER=1 时重建成功', PEPPER_RE.test(p) && p !== corrupt);
      H.check('重建后 .secret 已是新 pepper', readSecretFile() === p);
      const rec = secret.getRecovery();
      H.check('报告恢复信息（含备份路径）', rec !== null && typeof rec.backup === 'string' &&
        fs.existsSync(rec.backup), rec && path.basename(rec.backup || ''));
      H.check('备份文件保存的是原始损坏内容', rec !== null && fs.readFileSync(rec.backup, 'utf8').trim() === corrupt);
      H.check('备份文件名带 .secret.bak- 前缀', rec !== null && path.basename(rec.backup).indexOf('.secret.bak-') === 0);
    } finally {
      delete process.env.VEIL_SECRET_RECOVER;
      // 清掉本轮产生的备份，避免影响后续断言（临时目录，删不删都行，这里保持干净）
      for (const name of fs.readdirSync(process.env.VEIL_DATA_DIR)) {
        if (name.indexOf('.secret.bak-') === 0) fs.rmSync(path.join(process.env.VEIL_DATA_DIR, name), { force: true });
      }
    }
  }

  // ---------- 5. 共享一份缓存：logger.ipHash 与 crypto-util 用同一个 pepper ----------
  {
    restorePepper();
    const pepper = readSecretFile();
    const expected = crypto.createHash('sha256').update('8.8.8.8' + pepper, 'utf8').digest('hex').slice(0, 16);
    H.check('logger.ipHash 使用 .secret 里的 pepper', (await logger.ipHash('8.8.8.8')) === expected);
    H.check('crypto-util.slugHash 与 secret 同源', cryptoUtil.slugHash('slugSamePepper') ===
      crypto.createHash('sha256').update('slugSamePepper' + pepper, 'utf8').digest('hex'));
  }

  // ---------- 6. 启动守卫：pepper 不可用时 startServer 必须拒绝启动 ----------
  {
    writeSecretFile('broken-at-boot');
    secret.clearCache();
    const serverModule = require('../server');
    let started = null;
    let failure = null;
    try {
      started = await serverModule.startServer({ port: 0, maintenance: false });
    } catch (err) {
      failure = err;
    }
    if (started) {
      H.check('pepper 损坏时不应启动服务', false, 'server started unexpectedly');
      await new Promise((resolve) => {
        started.close(() => resolve());
        if (typeof started.closeAllConnections === 'function') started.closeAllConnections();
      });
    } else {
      H.check('pepper 损坏时 startServer 拒绝启动', failure !== null && failure.code === 'secret_unavailable',
        failure && failure.code);
      H.check('拒绝启动的消息给出可操作提示', failure !== null && String(failure.message).indexOf('VEIL_SECRET_RECOVER=1') !== -1);
    }
    // 恢复成合法 pepper，保证进程收尾时（以及可能存在的后续用例）状态正常
    restorePepper();
  }

  H.summary('secret');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});