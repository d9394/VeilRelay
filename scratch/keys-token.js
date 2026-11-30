// 仅供本地验证：给管理员签一个 1 小时的 api 令牌（截图用）。
//   node scratch/keys-token.js mint    → 打印 TOKEN/TID，并写入 scratch/ui-snap/keys-banner/token.json
//   node scratch/keys-token.js revoke  → 按 token.json 里的 tid 吊销
// 注意：server 的 users 缓存签名是「进程内 versions 计数」（lib/db.js），
//       所以别的进程写进来的新令牌要「重启服务」才认；签完一定要重启再截图。
'use strict';

const fs = require('fs');
const path = require('path');
const auth = require('../lib/auth');

const FILE = path.join(__dirname, 'ui-snap', 'keys-banner', 'token.json');
const cmd = (process.argv[2] || 'mint').toLowerCase();

async function main() {
  const users = await auth.listUsers();
  const admin = users.find((u) => u && (u.role === 'root' || u.role === 'admin'));
  if (!admin) throw new Error('没有可用的管理员账号');

  if (cmd === 'revoke') {
    if (!fs.existsSync(FILE)) throw new Error('没有 token.json，先 mint');
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    await auth.revokeToken(saved.userId, saved.tid);
    fs.rmSync(FILE, { force: true });
    console.log('revoked tid=' + saved.tid);
    return;
  }

  const minted = await auth.createToken(admin.id, { ttlHours: 1, label: 'ui-shot-keys-banner' });
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ userId: admin.id, username: admin.username, tid: minted.tid, token: minted.token }, null, 2));
  console.log('TOKEN=' + minted.token);
  console.log('TID=' + minted.tid);
  console.log('USER=' + admin.username);
}

main().catch((err) => {
  console.error('keys-token failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});