require('./helpers/sandbox').enter();
// Host 標頭白名單（防 DNS rebinding）測試。同一個 process 起 runtime server，測完自己 close。
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const ROOT_DIR = path.resolve(__dirname, '..');

let agent;
let server;
let port;

// 用 http.request 自己帶 Host（null = 完全不送 Host 標頭）。
function requestWithHost(host, route = '/api/health') {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (host !== null) {
      headers.host = host;
    }
    const req = http.request(
      { hostname: '127.0.0.1', port, path: route, method: 'GET', agent: false, headers, setHost: host !== null },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test.before(async () => {
  process.env.MOCK_WORKER = '1';
  process.env.AIWFF_WORKER_PROVIDER = '';
  agent = require(path.join(ROOT_DIR, 'agent', 'index.js'));
  agent.ensureDirectories();
  server = agent.createRuntimeServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('三種本機 Host 寫法通過', async () => {
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`]) {
    const res = await requestWithHost(host);
    assert.equal(res.status, 200, `${host} 應通過，實際 ${res.status} ${res.raw}`);
  }
});

test('evil.example 被拒（421）', async () => {
  for (const host of [`evil.example:${port}`, 'evil.example', `127.0.0.1.evil.example:${port}`]) {
    const res = await requestWithHost(host);
    assert.equal(res.status, 421, `${host} 應被拒`);
  }
});

// HTTP/1.1 缺 Host：新版 Node（requireHostHeader 預設開）在進 handler 前就回 400；
// Node 18 沒有這道預檢，請求會走到我們的白名單 → 421。兩種都是拒絕，都算過。
// HTTP/1.0 允許不帶 Host，一律走到白名單 → 421。
test('缺 Host 被拒（HTTP/1.1 回 400 或 421，HTTP/1.0 由白名單回 421）', async () => {
  const res11 = await requestWithHost(null);
  assert.ok([400, 421].includes(res11.status), `缺 Host 應被拒，實際 ${res11.status}`);

  const raw10 = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET /api/health HTTP/1.0\r\n\r\n');
    });
    let raw = '';
    socket.on('data', (chunk) => {
      raw += chunk;
    });
    socket.on('end', () => resolve(raw));
    socket.on('error', reject);
  });
  assert.match(raw10, /^HTTP\/1\.[01] 421 /);
});

test('本機名但 port 不對或沒帶 port 被拒', async () => {
  for (const host of [`127.0.0.1:${port + 1}`, '127.0.0.1', 'localhost']) {
    const res = await requestWithHost(host);
    assert.equal(res.status, 421, `${host} 應被拒`);
  }
});

test('isAllowedHostHeader 單元判斷', () => {
  assert.equal(agent.isAllowedHostHeader('127.0.0.1:3100', 3100), true);
  assert.equal(agent.isAllowedHostHeader('[::1]:3100', 3100), true);
  assert.equal(agent.isAllowedHostHeader(undefined, 3100), false);
  assert.equal(agent.isAllowedHostHeader('', 3100), false);
  assert.equal(agent.isAllowedHostHeader('0.0.0.0:3100', 3100), false);
  assert.equal(agent.isAllowedHostHeader('[::ffff:127.0.0.1]:3100', 3100), false);
});
