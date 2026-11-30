// 仅供本地验证：假上游，只实现 GET /v1/models（OpenAI 模型清单格式）。
'use strict';

const http = require('http');

const PORT = Number(process.env.FAKE_MODELS_PORT || 7450);
const MODELS = ['model-alpha', 'model-beta', 'model-gamma'];

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.indexOf('/v1/models') !== -1) {
    const body = JSON.stringify({ object: 'list', data: MODELS.map((id) => ({ id, object: 'model' })) });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not_found"}');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('fake models upstream on http://127.0.0.1:' + PORT + '/v1/models');
});