// VeilRelay · test/logger.test.js —— 日志：文件行格式、脱敏、控制台镜像开关、轮转校准。
//
// 控制台镜像由环境变量 VEIL_LOG_CONSOLE 在模块加载时读取，因此这两种情形都放到子进程里验证：
// 同一个进程内改环境变量不会影响已经算好的开关。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const H = require('./helpers');

const ROOT = path.join(__dirname, '..');
const LOGGER = path.join(ROOT, 'lib', 'logger.js');

function runChild(dataDir, env) {
  const script = 'require(' + JSON.stringify(LOGGER) + ").info('mirror_probe', { k: 'v' });";
  return execFileSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { VEIL_DATA_DIR: dataDir }, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readLog(dataDir) {
  const file = path.join(dataDir, 'veil.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

async function main() {
  H.reset();

  // ---------- 1. 默认（静默启动）不往 stdout 打印 ----------
  const quietDir = path.join(os.tmpdir(), 'veil-logger-quiet-' + process.pid);
  fs.rmSync(quietDir, { recursive: true, force: true });
  fs.mkdirSync(quietDir, { recursive: true });
  const quietOut = runChild(quietDir, { VEIL_LOG_CONSOLE: '' });
  H.check('未开镜像时 stdout 不含日志行', quietOut.indexOf('mirror_probe') === -1, JSON.stringify(quietOut.slice(0, 80)));
  const quietLog = readLog(quietDir);
  H.check('未开镜像时仍然写入文件日志', /INFO mirror_probe k=v/.test(quietLog));
  H.check('文件日志带 ISO 时间戳', /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(quietLog));

  // ---------- 2. VEIL_LOG_CONSOLE=1：镜像到 stdout，文件日志不变 ----------
  const loudDir = path.join(os.tmpdir(), 'veil-logger-loud-' + process.pid);
  fs.rmSync(loudDir, { recursive: true, force: true });
  fs.mkdirSync(loudDir, { recursive: true });
  const loudOut = runChild(loudDir, { VEIL_LOG_CONSOLE: '1' });
  H.check('开镜像后 stdout 打印同一行', /\[\d{2}:\d{2}:\d{2}\] INFO mirror_probe k=v/.test(loudOut), JSON.stringify(loudOut.slice(0, 120)));
  H.check('开镜像后文件日志照旧', /INFO mirror_probe k=v/.test(readLog(loudDir)));
  H.check('镜像行首是本地时间而非 ISO 时间戳（窗口里更短）', !/^\d{4}-\d{2}-\d{2}T/m.test(loudOut));

  // ---------- 3. 脱敏在镜像里同样生效 ----------
  const script = 'require(' + JSON.stringify(LOGGER) + ").info('mirror_secret', { slug: 'TopSecret', keep: 'ok' });";
  const secretOut = execFileSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { VEIL_DATA_DIR: loudDir, VEIL_LOG_CONSOLE: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  H.check('镜像输出同样脱敏', secretOut.indexOf('TopSecret') === -1 && secretOut.indexOf('slug=[REDACTED]') !== -1);
  H.check('镜像输出保留非敏感字段', secretOut.indexOf('keep=ok') !== -1);

  // ---------- 4. 显式关闭（=0）优先于自动判断 ----------
  const offDir = path.join(os.tmpdir(), 'veil-logger-off-' + process.pid);
  fs.rmSync(offDir, { recursive: true, force: true });
  fs.mkdirSync(offDir, { recursive: true });
  const offOut = runChild(offDir, { VEIL_LOG_CONSOLE: '0' });
  H.check('VEIL_LOG_CONSOLE=0 时不镜像', offOut.indexOf('mirror_probe') === -1, JSON.stringify(offOut.slice(0, 80)));

  // ---------- 5. 本进程内开关可见 ----------
  const logger = require('../lib/logger');
  H.check('consoleMirror 默认关闭（测试进程未设置）', logger.consoleMirror === false);
  H.check('ipHash 仍可用', typeof logger.ipHash === 'function');

  for (const d of [quietDir, loudDir, offDir]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  H.summary('logger');
}

main().catch((err) => {
  console.error('logger.test failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});