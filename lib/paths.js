// VeilRelay · lib/paths.js —— 数据目录解析（零 npm 依赖）。
//
// 默认 <repo>/data；环境变量 VEIL_DATA_DIR 可覆盖（测试用临时目录，避免污染真实数据）。
// 其余模块（store / logger / crypto-util）统一从这里取，保证三者始终指向同一目录。
'use strict';

const path = require('path');

const DATA_DIR = process.env.VEIL_DATA_DIR
  ? path.resolve(process.env.VEIL_DATA_DIR)
  : path.join(__dirname, '..', 'data');

module.exports = { DATA_DIR };
