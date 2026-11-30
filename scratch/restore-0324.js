// 一次性恢复脚本（不进仓库）：把 2026-11-16 被「不活跃清理」误删的账号写回 users 表。
// 数据来源：data/veil.db-wal 的 page#4 旧页镜像（删除前的最后一版），逐列还原。
// 用法：$env:VEIL_DATA_DIR='L:\VeilRelay\data'; node restore-0324.js   （必须先停服务）
'use strict';
const store = require('../lib/store');

const USER = {
  id: 'u-e951e5883de3101b',
  username: '0324',
  // 与删除前完全一致：<32 hex salt>:<128 hex scrypt 摘要>，原密码照旧可用
  passwordHash: '676d71610595e6bd7b97e6128718e5d5:ad958ea6fbf02293ad2a109749ac2cfa8974ebedc012c165a8f79fdcedf1a514c42f2a87ef9742f41185bbecc0b586a38f8aba5b75775fdd24c02c4373f140de',
  role: 'user',
  points: 119,
  inviteCode: 'aa0d8e9721ad3a457b61c456',
  createdAt: 1794808620287,
  lastProxyAt: 0,
  lastCheckInAt: 1794808660595,
  lastLoginAt: 1794808622165,
  // 原来的网页会话（30 天有效，到 2026-12-16）；浏览器里还留着令牌的话可以接着用
  tokens: [{
    tid: '9575f33b',
    hash: '6c72510143b6bcdb1df7451c42927e9d092e1337d8907d84e125ddabe32d8cc7',
    tail: 'e5a2',
    scopes: ['keys:read', 'keys:write', 'stats:read', 'playground', 'profile:write', 'tokens:manage'],
    label: 'login',
    channel: 'web',
    createdAt: 1794808622165,
    expiresAt: 1797400622165,
    lastUsedAt: 1794808650785,
  }],
  pointsLog: [
    { ts: 1794808620287, delta: 100, reason: 'welcome', meta: null },
    { ts: 1794808660595, delta: 19, reason: 'checkin', meta: null },
  ],
  email: '3771735624@qq.com',
};

(async () => {
  const users = await store.read('users');
  if (!Array.isArray(users)) throw new Error('users 读取失败');
  if (users.some((u) => u.id === USER.id)) {
    console.log('已存在同 id，跳过写入');
  } else if (users.some((u) => u.username === USER.username)) {
    throw new Error('用户名已被占用：' + USER.username);
  } else if (users.some((u) => u.email === USER.email)) {
    throw new Error('邮箱已被占用：' + USER.email);
  } else {
    users.push(USER);
    await store.write('users', users);
    console.log('已写回：' + USER.username + ' / ' + USER.email);
  }
  const after = await store.read('users');
  console.log('当前用户数：' + after.length);
  for (const u of after) {
    console.log('  - ' + u.id + '  ' + u.username + '  role=' + u.role + '  points=' + u.points +
      '  email=' + (u.email || '—') + '  tokens=' + (Array.isArray(u.tokens) ? u.tokens.length : 0));
  }
  store.close();
})();