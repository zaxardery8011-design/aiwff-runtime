// 找不到的資源要回 404，不能回 500。盤點三種輸入：
//   1. 名稱格式正常但不存在
//   2. 名稱本身不合法（路徑穿越之類）
//   3. 名稱的 %-編碼是斷的（decodeURIComponent 會拋 URIError）——修之前這種會變 500
// 同一個 process 內起 runtime server（只綁 127.0.0.1），不叫真 worker、不連網路。
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_KEYS = ['PORT', 'AIWFF_RUNTIME_TOKEN', 'MOCK_WORKER', 'TG_BOT_TOKEN', 'ADMIN_TG_CHAT_ID'];
const savedEnv = {};
let server;
let port;

function getOpenPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolve(address.port));
    });
  });
}

function getStatus(route) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method: 'GET' }, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test.before(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  port = await getOpenPort();
  process.env.PORT = String(port);
  process.env.AIWFF_RUNTIME_TOKEN = 'missing-resource-token';
  process.env.MOCK_WORKER = '1';
  process.env.TG_BOT_TOKEN = '';
  process.env.ADMIN_TG_CHAT_ID = '';
  const agent = require(path.join(ROOT_DIR, 'agent', 'index.js'));
  agent.ensureDirectories();
  agent.initRuntimeToken();
  server = agent.createRuntimeServer();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const MISSING_ID = '00000000-0000-4000-8000-000000000000';

const cases = [
  ['memory: well-formed but missing', '/api/memory/no-such-file-404.md', '找不到記憶文件'],
  ['memory: unsafe name', '/api/memory/..%5Csecret.md', '找不到記憶文件'],
  ['memory: broken percent-encoding', '/api/memory/%E0%A4%A.md', '找不到記憶文件'],
  ['progress: well-formed but missing', `/api/tasks/${MISSING_ID}/progress`, '找不到進度紀錄'],
  ['progress: unsafe id', '/api/tasks/..%2F..%2Fpackage/progress', '找不到進度紀錄'],
  ['progress: broken percent-encoding', '/api/tasks/%E0%A4%A/progress', '找不到進度紀錄'],
  ['task: well-formed but missing', `/api/tasks/${MISSING_ID}`, '找不到任務'],
];

for (const [name, route, error] of cases) {
  test(`${name} -> 404, not 500`, async () => {
    const response = await getStatus(route);
    assert.equal(response.status, 404, `${route} returned ${response.status}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.error, error);
  });
}
