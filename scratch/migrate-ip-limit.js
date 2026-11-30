// 一次性迁移：把所有 Key 的 ipLimit 置为 { rpm: 0, tpm: 0 }（IP 维度限流已停用）。
// 用法（先停服务）：node scratch/migrate-ip-limit.js
'use strict';

const store = require('../lib/store');
const keyManager = require('../lib/key-manager');

(async () => {
  const keys = (await store.read('keys', [])) || [];
  let changed = 0;
  const next = keys.map((k) => {
    const ip = k.ipLimit && typeof k.ipLimit === 'object' ? k.ipLimit : {};
    if (Number(ip.rpm) === 0 && Number(ip.tpm) === 0) return k;
    changed += 1;
    return Object.assign({}, k, { ipLimit: { rpm: 0, tpm: 0 } });
  });
  if (changed > 0) {
    await store.write('keys', next);
    keyManager.invalidateCache && keyManager.invalidateCache();
  }
  const after = (await store.read('keys', [])) || [];
  const bad = after.filter((k) => !k.ipLimit || Number(k.ipLimit.rpm) !== 0 || Number(k.ipLimit.tpm) !== 0).length;
  console.log('keys=' + after.length + ' changed=' + changed + ' remaining_nonzero=' + bad);
  store.flushAll();
  store.close();
})().catch((err) => {
  console.error('migrate failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});