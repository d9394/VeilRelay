// VeilRelay · test/run-all.js —— 顺序跑完全部测试（零依赖，node test/run-all.js）。
// 每个测试用独立的临时数据目录（VEIL_DATA_DIR），互不干扰，也不污染真实 data/。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DIR = __dirname;
const files = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.test.js'))
  .sort();

const only = process.argv.slice(2).filter((a) => a.indexOf('-') !== 0);
const list = only.length ? files.filter((f) => only.some((o) => f.indexOf(o) !== -1)) : files;

// 单个文件的上限：套件比以前多得多，正常文件最慢也就十几秒；180s 已经非常宽松。
// 没有这个上限时，一个卡住的子进程会把整个套件（以及它占用的端口）拖到天荒地老 —— 真的发生过：
// 2026-11-16 起套件挂了 23 小时，期间测试进程一直占着线上的 frp 边缘端口 7391。
const TEST_TIMEOUT_MS = Number(process.env.VEIL_TEST_TIMEOUT_MS) > 0
  ? Number(process.env.VEIL_TEST_TIMEOUT_MS)
  : 180000;

// 测试绝不能继承线上那套边缘监听配置：
// 这台机器的 shell 环境里带着 VEIL_EXTRA_LISTENERS=frp-proxy@127.0.0.1:7391，
// 子进程若原样继承，任何 startServer() 都会去绑生产的 7391/7390，把线上入口顶掉。
function childEnv(dataDir) {
  return Object.assign({}, process.env, {
    VEIL_DATA_DIR: dataDir,
    VEIL_EXTRA_LISTENERS: '',
  });
}

function runOne(file) {
  return new Promise((resolve) => {
    const dataDir = path.join(os.tmpdir(), 'veil-run-' + process.pid + '-' + file.replace(/[^a-z0-9]/gi, ''));
    const started = Date.now();
    let out = '';
    let settled = false;
    let timer = 0;

    const child = spawn(process.execPath, [path.join(DIR, file)], {
      env: childEnv(dataDir),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve(Object.assign({ file, ms: Date.now() - started, out }, result));
    };

    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { out += c.toString(); });
    // spawn 失败（管道受限 / EPERM / 找不到 node）不会触发 'close'，只会有 'error'。
    // 以前这里只有 'close'，所以一次 spawn 失败就能让整个套件永远等下去。
    child.on('error', (err) => finish({
      code: -1, fails: 1, passes: 0,
      error: 'spawn_failed: ' + (err && err.message),
    }));
    child.on('close', (code) => {
      finish({
        code,
        fails: (out.match(/^FAIL/gm) || []).length,
        passes: (out.match(/^PASS/gm) || []).length,
      });
    });

    timer = setTimeout(() => {
      const killed = killTree(child.pid);
      finish({
        code: -1, fails: 1, passes: 0,
        error: 'timeout ' + Math.round(TEST_TIMEOUT_MS / 1000) + 's，已' + (killed ? '杀掉' : '尝试杀掉') + '该测试进程树',
      });
    }, TEST_TIMEOUT_MS);
  });
}

// 杀整棵子树：只杀直接子进程会把它起的服务器/监听留在后台继续占端口。
function killTree(pid) {
  try {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return r.status === 0;
  } catch {
    try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; }
  }
}

(async () => {
  const leaked = process.env.VEIL_EXTRA_LISTENERS;
  if (leaked && leaked.trim()) {
    console.log('注意：环境里有 VEIL_EXTRA_LISTENERS=' + leaked + '（线上边缘监听），子进程已强制置空。\n');
  }
  console.log('VeilRelay 测试套件：共 ' + list.length + ' 个文件，单文件上限 ' + Math.round(TEST_TIMEOUT_MS / 1000) + 's\n');
  const results = [];
  for (const file of list) {
    process.stdout.write(('  运行 ' + file).padEnd(42, ' '));
    const r = await runOne(file);
    results.push(r);
    const status = r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL';
    console.log(status + ' pass=' + r.passes + ' fail=' + r.fails + ' (' + r.ms + 'ms)');
    if (status === 'FAIL') {
      if (r.error) console.log('      ! ' + r.error);
      const lines = r.out.split('\n').filter((l) => /^FAIL|FATAL|Error/.test(l)).slice(0, 8);
      lines.forEach((l) => console.log('      ' + l));
    }
  }

  const bad = results.filter((r) => r.code !== 0 || r.fails > 0);
  const totalPass = results.reduce((s, r) => s + r.passes, 0);
  const totalFail = results.reduce((s, r) => s + r.fails, 0);
  console.log('\n==========================================');
  console.log('文件 ' + results.length + ' 个 · PASS ' + totalPass + ' · FAIL ' + totalFail);
  if (bad.length) {
    console.log('失败文件：' + bad.map((b) => b.file).join(', '));
    process.exitCode = 1;
  } else {
    console.log('全部通过');
  }
})();
