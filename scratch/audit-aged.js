// 副本实验：把各清理队列「人为变老」，看每个 prune 到底清了什么 —— 用来定位「已用邀请码清不掉」这类 bug。
// 用法：$env:VEIL_DATA_DIR='<副本目录>'; node scratch/audit-aged.js
'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const { DATA_DIR } = require('../lib/paths');

const DAY = 24 * 3600 * 1000;
const now = Date.now();

// 1) 直接改库（副本，随便改）：把三条邀请码分别做成「25h 前用过」「31 天前过期」「正常」。
const raw = new DatabaseSync(path.join(DATA_DIR, 'veil.db'));
const rows = raw.prepare('SELECT code, uses, used_by, used_at FROM invites ORDER BY created_at').all();
console.log('初始邀请码：');
for (const r of rows) console.log('  ' + JSON.stringify(r));

if (rows.length >= 2) {
  raw.prepare('UPDATE invites SET used_at = ? WHERE code = ?').run(now - 25 * 3600e3, rows[0].code);
  raw.prepare('UPDATE invites SET used_at = NULL, used_by = NULL, uses = 0, expires_at = ? WHERE code = ?')
    .run(now - 31 * DAY, rows[1].code);
}
// 一条 25 小时前就过期的邮箱验证码
raw.prepare('INSERT OR REPLACE INTO email_codes(id, purpose, email, user_id, code_hash, created_at, expires_at, attempts, consumed_at, ip_hash) VALUES (?,?,?,?,?,?,?,?,?,?)')
  .run('ec-audit00000001', 'reset', 'audit@veil.test', null, 'x'.repeat(64), now - 26 * 3600e3, now - 25 * 3600e3, 0, null, 'deadbeefdeadbeef');
// 一个已撤销的兑换码
raw.prepare('INSERT OR REPLACE INTO redeem_codes(code, amount, created_by, created_at, expires_at, max_uses, uses, note, revoked) VALUES (?,?,?,?,?,?,?,?,?)')
  .run('0123456789abcdef', 10, null, now - DAY, now + DAY, 1, 0, 'audit', 1);
raw.close();

// 2) 走应用层，看每个 prune 的实际返回值
const auth = require('../lib/auth');

(async () => {
  console.log('\npruneInvites      → ' + (await auth.pruneInvites()));
  console.log('pruneEmailCodes   → ' + (await auth.pruneEmailCodes()));
  console.log('pruneRedeemCodes  → ' + (await auth.pruneRedeemCodes()));

  const raw2 = new DatabaseSync(path.join(DATA_DIR, 'veil.db'));
  console.log('\n剩余邀请码：');
  for (const r of raw2.prepare('SELECT code, uses, used_by, used_at, expires_at FROM invites').all()) {
    console.log('  ' + JSON.stringify(r));
  }
  console.log('剩余邮箱验证码：' + raw2.prepare('SELECT COUNT(*) AS c FROM email_codes').get().c);
  console.log('剩余兑换码：' + raw2.prepare('SELECT COUNT(*) AS c FROM redeem_codes').get().c);
  raw2.close();
  require('../lib/store').close();
})();