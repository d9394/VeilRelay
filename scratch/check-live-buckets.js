// 仅供本地验证：只读检查桶的时间分布（定位「新桶没落盘」）。
'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'veil.db'), { readOnly: true });
const one = (sql) => db.prepare(sql).get();
console.log('now            ', Date.now(), new Date().toISOString());
console.log('min/max start  ', JSON.stringify(one('SELECT MIN(bucket_start) a, MAX(bucket_start) b FROM stat_buckets')));
console.log('typeof sample  ', JSON.stringify(one('SELECT typeof(bucket_start) t, bucket_start v FROM stat_buckets LIMIT 1')));
console.log('recent 24h rows', one('SELECT COUNT(*) n FROM stat_buckets WHERE CAST(bucket_start AS INTEGER) > ' + (Date.now() - 86400000)).n);
for (const r of db.prepare('SELECT scope, COUNT(*) n, MAX(bucket_start) m FROM stat_buckets GROUP BY scope ORDER BY m DESC LIMIT 5').all()) {
  console.log('scope', r.scope, 'rows', r.n, 'max', r.m, new Date(Number(r.m)).toISOString());
}
db.close();