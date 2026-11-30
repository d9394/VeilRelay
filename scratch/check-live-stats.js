// 仅供本地验证：只读检查线上统计是否在正常落盘（不写库）。
'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'veil.db'), { readOnly: true });
const n = (sql) => db.prepare(sql).get().n;
console.log('buckets total          ', n('SELECT COUNT(*) n FROM stat_buckets'));
console.log('buckets last hour      ', n('SELECT COUNT(*) n FROM stat_buckets WHERE bucket_start > ' + (Date.now() - 3600000)));
console.log('platform lifetime      ', JSON.stringify(db.prepare("SELECT requests, tokens_in, cost FROM stat_lifetime WHERE scope = 'p'").get()));
console.log('lifetime rows          ', n('SELECT COUNT(*) n FROM stat_lifetime'));
console.log('counters               ', JSON.stringify(db.prepare('SELECT requests, errors FROM stat_counters WHERE id = 1').get()));
db.close();