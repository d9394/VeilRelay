// 仅供本地验证使用：汇总 V8 CPU profile 的自耗时排名。
// 用法：node scratch/prof-top.js <x.cpuprofile> [topN]
'use strict';
const fs = require('fs');
const file = process.argv[2];
const TOP = Number(process.argv[3] || 30);
const prof = JSON.parse(fs.readFileSync(file, 'utf8'));
const byId = new Map();
for (const n of prof.nodes) byId.set(n.id, n);
const self = new Map();
const dt = prof.timeDeltas || [];
const samples = prof.samples || [];
for (let i = 0; i < samples.length; i += 1) {
  const id = samples[i];
  const delta = dt[i] || 0;
  const node = byId.get(id);
  if (!node) continue;
  const cf = node.callFrame || {};
  const key = (cf.functionName || '(anon)') + ' @ ' + String(cf.url || '').replace(/^file:\/\/\/L:\/VeilRelay\//, '').replace(/\\/g, '/') + ':' + (cf.lineNumber + 1);
  self.set(key, (self.get(key) || 0) + delta);
}
const total = Array.from(self.values()).reduce((s, v) => s + v, 0) || 1;
const rows = Array.from(self.entries()).sort((a, b) => b[1] - a[1]).slice(0, TOP);
console.log('total sampled ' + (total / 1000).toFixed(0) + ' ms');
for (const [key, us] of rows) {
  console.log((us / 1000).toFixed(1).padStart(9) + ' ms  ' + ((us / total) * 100).toFixed(1).padStart(5) + '%  ' + key);
}