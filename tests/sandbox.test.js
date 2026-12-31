require('./helpers/sandbox').enter();
// 對照組不走隔離，呼叫端的假 bot 要收到請求。隔離之後同一個呼叫端必須是 0。
// 測試自己開的假 bot 分開計。這支不讀呼叫端的 .env，假 .env 只寫在自己的複本裡。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');
const { removeOwnedTempDir } = require('../scripts/owned-temp');
const sandbox = require('./helpers/sandbox');

const REPO = path.resolve(__dirname, '..');
const ENTER_LINE = "require('./helpers/sandbox').enter();";

function hasEnterFirst(text) {
  const lines = String(text).split(/\r?\n/);
  let inBlock = false;
  let sawStrict = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (inBlock) {
      if (line.includes('*/')) inBlock = false;
      continue;
    }
    if (!line) continue;
    if (line.startsWith('//')) continue;
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlock = true;
      continue;
    }
    if (!sawStrict && (line === "'use strict';" || line === '"use strict";')) {
      sawStrict = true;
      continue;
    }
    return line === ENTER_LINE;
  }
  return false;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const holder = net.createServer();
    holder.once('error', reject);
    holder.listen(0, '127.0.0.1', () => {
      const { port } = holder.address();
      holder.close(() => resolve(port));
    });
  });
}

function startBot() {
  const hits = { n: 0 };
  const server = http.createServer((req, res) => {
    hits.n += 1;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: [] }));
  });
  return { hits, server };
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { child.kill('SIGTERM'); } catch (_) {}
}

function drain(child) {
  const logs = { err: '' };
  if (child.stdout) child.stdout.on('data', () => {});
  if (child.stderr) child.stderr.on('data', (chunk) => { logs.err += chunk; });
  return logs;
}

function waitHit(hits, baseline, ms) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (hits.n > baseline) return resolve(Date.now() - start);
      if (Date.now() - start >= ms) return resolve(-1);
      setTimeout(tick, 40);
    };
    tick();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('every tests/*.test.js enters isolation before other code', () => {
  const missed = [];
  for (const name of fs.readdirSync(__dirname)) {
    if (!name.endsWith('.test.js')) continue;
    const text = fs.readFileSync(path.join(__dirname, name), 'utf8');
    if (!hasEnterFirst(text)) missed.push(name);
  }
  assert.deepEqual(missed, [], `漏了隔離入口: ${missed.join(', ')}`);
});

test('isolation keeps the caller bot at zero and counts the test bot separately', { timeout: 60000 }, async () => {
  const caller = startBot();
  const own = startBot();
  const callerPort = await listen(caller.server);
  const ownPort = await listen(own.server);
  const callerUrl = `http://127.0.0.1:${callerPort}`;
  const ownUrl = `http://127.0.0.1:${ownPort}`;
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), sandbox.PREFIX));
  const children = [];
  try {
    sandbox.copyRepo(REPO, fixture);
    fs.writeFileSync(path.join(fixture, '.env'), [
      'TG_BOT_TOKEN=caller-token',
      `TG_API_BASE_URL=${callerUrl}`,
      'ADMIN_TG_CHAT_ID=42',
      '',
    ].join('\n'));
    const callerEnv = {
      ...process.env,
      TG_BOT_TOKEN: 'caller-token',
      TG_API_BASE_URL: callerUrl,
      ADMIN_TG_CHAT_ID: '42',
      MOCK_WORKER: '1',
      ENABLE_REAL_CLAUDE_WORKER: '',
    };
    const controlPort = await freePort();
    const beforeControl = caller.hits.n;
    const control = spawn(process.execPath, ['agent/index.js'], {
      cwd: fixture,
      env: {
        ...callerEnv,
        TG_BOT_TOKEN: '',
        TG_API_BASE_URL: '',
        ADMIN_TG_CHAT_ID: '',
        PORT: String(controlPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(control);
    const controlLogs = drain(control);
    const controlMs = await waitHit(caller.hits, beforeControl, 8000);
    killTree(control);
    assert.ok(controlMs >= 0, `對照組沒打到呼叫端假 bot。stderr=${controlLogs.err.slice(-400)}`);
    assert.ok(caller.hits.n - beforeControl > 0);

    async function runIsolated(extra, label) {
      const port = await freePort();
      const callerBefore = caller.hits.n;
      const ownBefore = own.hits.n;
      const launched = sandbox.launchIsolated(fixture, ['agent/index.js'], callerEnv, {
        ...extra,
        PORT: String(port),
        MOCK_WORKER: '1',
        ENABLE_REAL_CLAUDE_WORKER: '',
      });
      children.push(launched.child);
      drain(launched.child);
      await sleep(Math.max(controlMs, 800));
      const callerDelta = caller.hits.n - callerBefore;
      const ownDelta = own.hits.n - ownBefore;
      killTree(launched.child);
      launched.cleanup();
      return { callerDelta, ownDelta, label };
    }

    const cleared = await runIsolated({
      TG_BOT_TOKEN: '',
      TG_API_BASE_URL: '',
      ADMIN_TG_CHAT_ID: '42',
    }, 'clear');
    assert.equal(cleared.callerDelta, 0, 'clear 模式仍打到呼叫端');

    const inherited = await runIsolated({}, 'inherit');
    assert.equal(inherited.callerDelta, 0, 'inherit 模式仍打到呼叫端');

    const owned = await runIsolated({
      TG_BOT_TOKEN: 'own-token',
      TG_API_BASE_URL: ownUrl,
      ADMIN_TG_CHAT_ID: '7',
    }, 'own');
    assert.equal(owned.callerDelta, 0, 'own 模式打到了呼叫端');
    assert.ok(owned.ownDelta > 0, '測試自己的假 bot 沒被計到');
  } finally {
    for (const child of children) killTree(child);
    removeOwnedTempDir(fixture, sandbox.PREFIX);
    await closeServer(caller.server);
    await closeServer(own.server);
  }
});
