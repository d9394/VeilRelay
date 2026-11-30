// 仅供本地验证使用：比对两次接口抓取（结构 + 值 + 选定响应头），忽略服务端实时指标。
// 用法：node scratch/api-compare.js --a a.json --b b.json [--verbose]
'use strict';

const fs = require('fs');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const A = JSON.parse(fs.readFileSync(arg('a', ''), 'utf8'));
const B = JSON.parse(fs.readFileSync(arg('b', ''), 'utf8'));
const VERBOSE = process.argv.indexOf('--verbose') !== -1;

// 服务端实时/环境指标：每次启动必然不同，不属于契约
const IGNORE = [
  /(^|\.)ts$/,
  /(^|\.)uptime(Sec)?$/,
  /(^|\.)memory(Usage)?$/,
  /(^|\.)dataDirSize$/,
  /(^|\.)cryptoCache(\..*)?$/,
  /(^|\.)lastUsedAt$/,
  /(^|\.)lastRunAt$/,
  /(^|\.)lastRun(\..*)?$/,
  /(^|\.)startedAt$/,
  /(^|\.)nextRunAt$/,
  /(^|\.)checkedAt$/,
];
const ignore = (p) => IGNORE.some((re) => re.test(p));

function walk(a, b, path, out) {
  if (out.length > 40) return;
  if (ignore(path)) return;
  if (a === b) return;
  const ta = a === null ? 'null' : Array.isArray(a) ? 'array' : typeof a;
  const tb = b === null ? 'null' : Array.isArray(b) ? 'array' : typeof b;
  if (ta !== tb) {
    out.push(path + ': type ' + ta + ' vs ' + tb);
    return;
  }
  if (ta === 'array') {
    if (a.length !== b.length) out.push(path + '.length: ' + a.length + ' vs ' + b.length);
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) walk(a[i], b[i], path + '[' + i + ']', out);
    return;
  }
  if (ta === 'object') {
    const keys = new Set(Object.keys(a).concat(Object.keys(b)));
    for (const k of keys) walk(a[k], b[k], path ? path + '.' + k : k, out);
    return;
  }
  out.push(path + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b));
}

const mapA = new Map(A.map((r) => [r.name, r]));
const mapB = new Map(B.map((r) => [r.name, r]));
const names = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
let bad = 0;

for (const name of names) {
  const a = mapA.get(name);
  const b = mapB.get(name);
  if (!a || !b) {
    bad += 1;
    console.log('MISSING ' + name);
    continue;
  }
  const diffs = [];
  if (a.status !== b.status) diffs.push('status: ' + a.status + ' vs ' + b.status);
  if (a.error !== b.error) diffs.push('error: ' + a.error + ' vs ' + b.error);
  const hk = new Set(Object.keys(a.headers || {}).concat(Object.keys(b.headers || {})));
  for (const h of hk) {
    const va = (a.headers || {})[h];
    const vb = (b.headers || {})[h];
    if (va !== vb) diffs.push('header ' + h + ': ' + JSON.stringify(va) + ' vs ' + JSON.stringify(vb));
  }
  walk(a.body, b.body, 'body', diffs);
  if (diffs.length) {
    bad += 1;
    console.log('DIFF ' + name + (a.path ? ' ' + a.path : ''));
    for (const d of diffs.slice(0, VERBOSE ? 40 : 8)) console.log('   ' + d);
  } else if (VERBOSE) {
    console.log('ok   ' + name);
  }
}

console.log('\n' + (bad ? 'FAIL: ' + bad + '/' + names.length + ' 个用例不一致' : 'OK: ' + names.length + ' 个用例完全一致'));
process.exitCode = bad ? 1 : 0;