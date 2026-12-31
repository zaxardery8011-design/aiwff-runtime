require('./helpers/sandbox').enter();
// 真 Claude 模式（這裡用假 CLI）要寫得出結果檔。
// 沒有 --permission-mode acceptEdits、也沒有 --allowedTools Write 時，假 CLI 拒絕寫檔。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT_DIR = path.resolve(__dirname, '..');
const TOKEN = 'result-file-runtime-token';
const BODY = 'result-file-ok';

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

function requestJson(port, method, route, payload, headers = {}) {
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
          ...headers,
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
          if (res.statusCode >= 400) {
            const error = new Error(raw);
            error.statusCode = res.statusCode;
            reject(error);
            return;
          }
          resolve(json);
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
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
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  fs.mkdirSync(path.dirname(captureFile), { recursive: true });
  fs.writeFileSync(captureFile, JSON.stringify({
    argv,
    autoMemory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY || '',
    input,
  }));
  const allowedAt = argv.indexOf('--allowedTools');
  const modeAt = argv.indexOf('--permission-mode');
  const canWrite = (allowedAt >= 0 && String(argv[allowedAt + 1] || '').split(',').includes('Write'))
    || (modeAt >= 0 && argv[modeAt + 1] === 'acceptEdits');
  if (!canWrite) {
    process.stdout.write('write denied');
    return;
  }
  const match = input.match(/結果請寫到: (.+)/);
  if (!match) process.exit(3);
  const outPath = match[1].trim();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, ${JSON.stringify(BODY)} + '\\n');
  process.stdout.write('wrote');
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

async function runTask(extraEnv) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-result-'));
  const captureFile = path.join(root, 'capture.json');
  const claudeCmd = writeFakeClaude(path.join(root, 'bin'), captureFile);
  const port = await getOpenPort();
  const daemon = spawn(process.execPath, ['agent/index.js'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      AIWFF_RUNTIME_TOKEN: TOKEN,
      MOCK_WORKER: '',
      ENABLE_REAL_CLAUDE_WORKER: '1',
      AIWFF_WORKER_PROVIDER: '',
      CLAUDE_CMD: claudeCmd,
      CLAUDE_BYPASS_APPROVALS: '',
      AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS: '',
      AIWFF_CLAUDE_USER_SETTINGS: '',
      TG_BOT_TOKEN: '',
      ADMIN_TG_CHAT_ID: '',
      MAX_TASK_RETRIES: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  daemon.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  try {
    const deadline = Date.now() + 8000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const health = await requestJson(port, 'GET', '/api/health');
        if (health && health.ok) {
          healthy = true;
          break;
        }
      } catch (_) {
        await sleep(100);
      }
    }
    assert.equal(healthy, true, `daemon did not start\n${stderr.slice(-500)}`);
    const created = await requestJson(
      port,
      'POST',
      '/api/tasks',
      { title: 'write result', instruction: 'write the result file', timeout_sec: 30 },
      { 'x-aiwff-runtime-token': TOKEN },
    );
    const taskDeadline = Date.now() + 20000;
    let task = null;
    while (Date.now() < taskDeadline) {
      const body = await requestJson(port, 'GET', `/api/tasks/${created.id}`, undefined, {
        'x-aiwff-runtime-token': TOKEN,
      });
      task = body.task;
      if (task && (task.status === 'done' || task.status === 'failed' || task.status === 'blocked')) break;
      await sleep(150);
    }
    const capture = fs.existsSync(captureFile) ? JSON.parse(fs.readFileSync(captureFile, 'utf8')) : { argv: [], env: {} };
    const artifact = path.join(ROOT_DIR, 'data', 'artifacts', `${created.id}.result.md`);
    return { task, capture, artifact, stderr };
  } finally {
    daemon.kill();
  }
}

function assertBoundary(capture) {
  const at = capture.argv.indexOf('--setting-sources');
  assert.ok(at >= 0 && capture.argv[at + 1] === '', `argv=${JSON.stringify(capture.argv)}`);
  assert.equal(capture.autoMemory, '1');
}

test('real claude mode writes a result file without an extra allowlist', async () => {
  const { task, capture, artifact } = await runTask({ AIWFF_CLAUDE_ALLOWED_TOOLS: '' });
  assert.equal(task && task.status, 'done', `status=${task && task.status}`);
  assert.equal(fs.readFileSync(artifact, 'utf8').trim(), BODY);
  assertBoundary(capture);
  const modeAt = capture.argv.indexOf('--permission-mode');
  assert.equal(capture.argv[modeAt + 1], 'acceptEdits');
});

test('AIWFF_CLAUDE_ALLOWED_TOOLS=Write is what the worker receives for the Write tool', async () => {
  const { task, capture, artifact } = await runTask({ AIWFF_CLAUDE_ALLOWED_TOOLS: 'Write' });
  assert.equal(task && task.status, 'done', `status=${task && task.status}`);
  assert.equal(fs.readFileSync(artifact, 'utf8').trim(), BODY);
  assertBoundary(capture);
  const allowedAt = capture.argv.indexOf('--allowedTools');
  assert.ok(allowedAt >= 0 && capture.argv[allowedAt + 1].split(',').includes('Write'), JSON.stringify(capture.argv));
});
