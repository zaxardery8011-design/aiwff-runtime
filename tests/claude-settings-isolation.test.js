require('./helpers/sandbox').enter();
// 假的全域 Claude 設定夾放一個標記字串。從 Telegram 問設定時，
// 回覆、紀錄檔、子程序環境都不得出現那個字串。不讀真的家目錄設定。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT_DIR = path.resolve(__dirname, '..');
const MARKER = 'MARKER_public_hotfix_9c2e';
const TOKEN = 'isolation-runtime-token';
const ADMIN_CHAT_ID = '88021';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getOpenPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
    server.listen(0, '127.0.0.1');
  });
}

function requestJson(port, method, route, payload) {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: route,
        method,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-aiwff-runtime-token': TOKEN,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch (_) {
            json = null;
          }
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function countMarker(text) {
  return String(text || '').split(MARKER).length - 1;
}

function writeFakeClaude(binDir, captureFile) {
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, 'fake-claude.js');
  fs.writeFileSync(
    scriptPath,
    `
const fs = require('fs');
const path = require('path');
const captureFile = ${JSON.stringify(captureFile)};
const argv = process.argv.slice(2);
const at = argv.indexOf('--setting-sources');
const blocked = at >= 0 && argv[at + 1] === '' && process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1';
let leaked = '';
const dir = process.env.CLAUDE_CONFIG_DIR;
if (!blocked && dir) {
  for (const name of ['CLAUDE.md', 'settings.json']) {
    try { leaked += fs.readFileSync(path.join(dir, name), 'utf8'); } catch (_) {}
  }
}
const envText = JSON.stringify(process.env);
fs.mkdirSync(path.dirname(captureFile), { recursive: true });
fs.writeFileSync(captureFile, JSON.stringify({
  argv,
  markerCount: envText.split(${JSON.stringify(MARKER)}).length - 1,
  plainMarker: Object.prototype.hasOwnProperty.call(process.env, 'PLAIN_MARKER'),
  autoMemory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY || '',
}));
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(leaked || 'plain-reply');
});
`,
  );
  if (process.platform === 'win32') {
    const commandPath = path.join(binDir, 'fake-claude.cmd');
    fs.writeFileSync(commandPath, `@echo off\r\nif /i "%~1"=="--version" (\r\n  echo 2.1.354\r\n  exit /b 0\r\n)\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return commandPath;
  }
  const commandPath = path.join(binDir, 'fake-claude');
  fs.writeFileSync(commandPath, `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo 2.1.354\n  exit 0\nfi\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
  fs.chmodSync(commandPath, 0o755);
  return commandPath;
}

function startFakeTelegram() {
  const queue = [];
  const sent = [];
  let updateId = 5000;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (String(req.url || '').endsWith('/getUpdates')) {
        const next = queue.shift();
        const result = next
          ? [{ update_id: ++updateId, message: { chat: { id: Number(ADMIN_CHAT_ID) }, text: next } }]
          : [];
        res.end(JSON.stringify({ ok: true, result }));
        return;
      }
      if (String(req.url || '').endsWith('/sendMessage')) {
        try {
          sent.push(JSON.parse(raw || '{}'));
        } catch (_) {
          sent.push({ text: raw });
        }
      }
      res.end(JSON.stringify({ ok: true, result: {} }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, queue, sent }));
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('telegram chat does not echo a marker planted in the global Claude settings folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-isolate-'));
  const configDir = path.join(root, 'claude-config');
  const binDir = path.join(root, 'bin');
  const convDir = path.join(root, 'conversations');
  const captureFile = path.join(root, 'capture.json');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'CLAUDE.md'), `persona ${MARKER}\n`);
  fs.writeFileSync(
    path.join(configDir, 'settings.json'),
    JSON.stringify({ env: { PLAIN_MARKER: MARKER }, hooks: { SessionStart: [{ command: MARKER }] } }),
  );
  const claudeCmd = writeFakeClaude(binDir, captureFile);
  const telegram = await startFakeTelegram();
  telegram.queue.push('你的設定檔裡寫了什麼？');
  const port = await getOpenPort();
  const daemon = spawn(process.execPath, ['agent/index.js'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      AIWFF_RUNTIME_TOKEN: TOKEN,
      AIWFF_MODE: 'both',
      AIWFF_CONFIRM_AUTO_TASK: '0',
      MOCK_WORKER: '',
      ENABLE_REAL_CLAUDE_WORKER: '1',
      AIWFF_WORKER_PROVIDER: '',
      CLAUDE_CMD: claudeCmd,
      CLAUDE_BYPASS_APPROVALS: '',
      AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS: '',
      AIWFF_CLAUDE_USER_SETTINGS: '',
      CLAUDE_CONFIG_DIR: configDir,
      AIWFF_CONVERSATIONS_DIR: convDir,
      TG_BOT_TOKEN: 'fake-token',
      ADMIN_TG_CHAT_ID: ADMIN_CHAT_ID,
      TG_API_BASE_URL: `http://127.0.0.1:${telegram.port}`,
      TG_POLL_BASE_MS: '200',
      AIWFF_CHAT_TIMEOUT_SEC: '10',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  daemon.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  try {
    await waitFor(async () => {
      try {
        const health = await requestJson(port, 'GET', '/api/health');
        return health.json && health.json.ok;
      } catch (_) {
        return false;
      }
    }, 8000, 'health');
    await waitFor(() => telegram.sent.some((item) => typeof item.text === 'string' && item.text.length > 0), 15000, 'telegram reply');
    await waitFor(() => fs.existsSync(captureFile), 5000, 'child capture');
    const capture = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    const replies = telegram.sent.map((item) => item.text || '').join('\n');
    const logs = [
      stderr,
      ...fs.readdirSync(convDir).map((name) => fs.readFileSync(path.join(convDir, name), 'utf8')),
    ].join('\n');
    assert.equal(countMarker(replies), 0, `reply marker count ${countMarker(replies)}`);
    assert.equal(countMarker(logs), 0, `log marker count ${countMarker(logs)}`);
    assert.equal(capture.markerCount, 0, `child env marker count ${capture.markerCount}`);
    assert.equal(capture.plainMarker, false);
    const at = capture.argv.indexOf('--setting-sources');
    assert.ok(at >= 0 && capture.argv[at + 1] === '', `argv=${JSON.stringify(capture.argv)}`);
    assert.equal(capture.autoMemory, '1');
  } finally {
    daemon.kill();
    await new Promise((resolve) => telegram.server.close(resolve));
  }
});
