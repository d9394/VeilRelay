// VeilRelay 冒烟测试 —— 零 npm 依赖，直接 `node test/smoke.test.js` 运行。
// 断言：Node >= 22.5（node:sqlite 可用），且内置 SQLite 能正常打开。
'use strict';

const REQUIRED_MAJOR = 22;
const REQUIRED_MINOR = 5;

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

const raw = process.version; // 与 `node -v` 相同的字符串，例如 "v24.22.1"
const parsed = /^v(\d+)\.(\d+)\.\d+$/.exec(raw);

check('node -v parses as vMAJOR.MINOR.PATCH', parsed !== null, raw);

const major = parsed ? parseInt(parsed[1], 10) : -1;
const minor = parsed ? parseInt(parsed[2], 10) : -1;
check('node >= 22.5（内置 sqlite 要求）', major > REQUIRED_MAJOR || (major === REQUIRED_MAJOR && minor >= REQUIRED_MINOR), raw);

let sqliteOk = false;
try {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t (v TEXT)');
  db.prepare('INSERT INTO t VALUES (?)').run('1');
  const row = db.prepare('SELECT COUNT(*) AS n FROM t').get();
  sqliteOk = Number(row.n) === 1;
  db.close();
} catch {
  sqliteOk = false;
}
check('node:sqlite 可读写', sqliteOk);

console.log('PASS: ' + passCount + ' / FAIL: ' + failCount);
process.exitCode = failCount === 0 ? 0 : 1;