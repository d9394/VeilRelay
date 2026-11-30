// 副本实验：用临时实例 + 现签的 root 令牌，验证后台维护接口的返回结构与手动清理。
// 用法：$env:VEIL_DATA_DIR='<副本目录>'; node scratch/audit-admin-api.js
'use strict';
const store = require('../lib/store');
const auth = require('../lib/auth');
const server = require('../server');

(async () => {
  const srv = await server.startServer({ port: 0, maintenance: false });
  const base = 'http://127.0.0.1:' + srv.address().port;
  const users = await store.read('users');
  const root = users.find((u) => u.role === 'root');
  const tok = await auth.createToken(root.id, { scopes: ['admin', 'keys:read', 'keys:write', 'stats:read'], label: 'audit', ttlHours: 1 });

  const call = (method, p, body) => fetch(base + p, {
    method,
    headers: { authorization: 'Bearer ' + tok.token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ s: r.status, j: await r.json().catch(() => null) }));

  const st = await call('GET', '/api/admin/status');
  const m = (st.j && st.j.maintenance) || {};
  console.log('status.maintenance =', JSON.stringify({
    running: m.running, lastRun: m.lastRun, lastTask: m.lastTask, lastResult: m.lastResult,
  }));
  console.log('counts.activeInvites =', st.j && st.j.counts && st.j.counts.activeInvites, '/ invites =', st.j && st.j.counts && st.j.counts.invites);

  const manual = await call('POST', '/api/admin/maintenance', { task: 'prune-invites' });
  console.log('POST prune-invites →', manual.s, JSON.stringify(manual.j));
  const all = await call('POST', '/api/admin/maintenance', { task: 'all' });
  console.log('POST all →', all.s, JSON.stringify(all.j));
  const st2 = await call('GET', '/api/admin/status');
  console.log('status.lastTask 之后 =', JSON.stringify(st2.j && st2.j.maintenance && st2.j.maintenance.lastTask));

  srv.close();
  store.close();
})();