// 仅供本地验证：只读对比「桶里的请求/Token 合计」与「lifetime 合计」，判断是否还有新用量落盘。
'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'veil.db'), { readOnly: true });
const sum = (sql, scope) => db.prepare(sql).get(scope);
const b = sum('SELECT COUNT(*) rows, SUM(CAST(requests AS INTEGER)) req, SUM(CAST(tokens_in AS INTEGER)) tin FROM stat_buckets WHERE scope = ?', 'p');
const l = sum('SELECT requests req, tokens_in tin FROM stat_lifetime WHERE scope = ?', 'p');
console.log('platform buckets  ', JSON.stringify(b));
console.log('platform lifetime ', JSON.stringify(l));
console.log('--- newest 6 buckets in p ---');
for (const r of db.prepare("SELECT bucket_start, requests, tokens_in FROM stat_buckets WHERE scope = 'p' ORDER BY bucket_start DESC LIMIT 6").all()) {
  console.log(new Date(Number(r.bucket_start)).toISOString(), 'req', r.requests, 'tin', r.tokens_in);
}
db.close();