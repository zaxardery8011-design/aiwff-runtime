require('./helpers/sandbox').enter();
// 四件事：升級 Claude 後不用重開 runtime；自動重試不拿上一棒的半成品交差；續跑時不刪工作資料夾那份成果；暫存夾上層是連結時仍刪得掉自己建的夾。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TOKEN = 'retry-upgrade-token';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      port, method, path: route, host: '127.0.0.1',
      headers: { 'content-type': 'application/json', 'x-aiwff-runtime-token': TOKEN },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function withDaemon(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-fake-'));
  const script = path.join(dir, 'fake.js');
  fs.writeFileSync(script, `
const fs = require('fs'); const path = require('path'); const dir = ${JSON.stringify(dir)};
if (process.argv[2] === '--version') { process.stdout.write(fs.readFileSync(path.join(dir, 'version'), 'utf8')); process.exit(0); }
process.stdin.resume(); process.stdin.on('end', () => {
  const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8');
  fs.appendFileSync(path.join(dir, 'runs'), 'x');
  const n = fs.readFileSync(path.join(dir, 'runs'), 'utf8').length;
  const out = path.basename(process.cwd()) + '.result.md';
  if (mode === 'half' && n === 1) { fs.writeFileSync(out, 'HALF'); console.error('boom'); process.exit(1); }
  if (mode === 'half') process.exit(0);
  fs.writeFileSync(out, 'FULL'); console.log('DONE: ok');
});`);
  const win = process.platform === 'win32';
  const command = path.join(dir, win ? 'claude.cmd' : 'claude');
  fs.writeFileSync(command, win
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  if (!win) fs.chmodSync(command, 0o755);
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  put('version', '2.1.354\n');
  put('mode', 'ok');
  const port = await freePort();
  const daemon = spawn(process.execPath, ['agent/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), MOCK_WORKER: '', ENABLE_REAL_CLAUDE_WORKER: '1', CLAUDE_CMD: command, AIWFF_RUNTIME_TOKEN: TOKEN, MAX_TASK_RETRIES: '1', RETRY_BACKOFF_MS: '50' },
    stdio: 'ignore',
  });
  const settle = async (id) => {
    for (const end = Date.now() + 30000; Date.now() < end; await sleep(100)) {
      try {
        const task = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), 'utf8'));
        if (['done', 'failed', 'blocked'].includes(task.status)) return task;
      } catch (_) {}
    }
    throw new Error('task did not settle');
  };
  try {
    for (let ready = false, end = Date.now() + 15000; !ready;) {
      try { ready = (await request(port, 'GET', '/api/health')).status === 200; } catch (error) {
        if (Date.now() > end) throw error;
        await sleep(100);
      }
    }
    const create = async () => (await request(port, 'POST', '/api/tasks', { title: 't', instruction: 'i', timeout_sec: 30 })).body.id;
    await run({ port, put, settle, create });
  } finally {
    if (win) spawnSync('taskkill', ['/PID', String(daemon.pid), '/T', '/F'], { stdio: 'ignore' });
    else daemon.kill();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('upgrading Claude is picked up on resume without restarting the runtime', { timeout: 60000 }, () => withDaemon(async ({ port, put, settle, create }) => {
  put('version', '2.1.316\n');
  const id = await create();
  assert.equal((await settle(id)).env_cause, 'claude_version');
  put('version', '2.1.354\n');
  assert.equal((await request(port, 'POST', `/api/tasks/${id}/resume`, {})).status, 202);
  assert.equal((await settle(id)).status, 'done');
}));

test('a silent retry does not hand in the half result of the failed attempt', { timeout: 60000 }, () => withDaemon(async ({ put, settle, create }) => {
  put('mode', 'half');
  const id = await create();
  assert.equal((await settle(id)).status, 'failed');
  assert.equal(fs.existsSync(path.join(ROOT, 'data', 'artifacts', `${id}.result.md`)), false);
  const kept = path.join(ROOT, 'data', 'workspaces', id, `${id}.result.kept-attempt-1.md`);
  assert.equal(fs.readFileSync(kept, 'utf8'), 'HALF');
}));

test('resume keeps the workspace result when the artifacts folder already has one', { timeout: 60000 }, () => withDaemon(async ({ port, put, settle, create }) => {
  put('mode', 'half');
  const id = await create();
  assert.equal((await settle(id)).status, 'failed');
  const workspace = path.join(ROOT, 'data', 'workspaces', id);
  const artifacts = path.join(ROOT, 'data', 'artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(path.join(artifacts, `${id}.result.md`), 'IN ARTIFACTS');
  fs.writeFileSync(path.join(workspace, `${id}.result.md`), 'IN WORKSPACE');
  put('mode', 'ok');
  assert.equal((await request(port, 'POST', `/api/tasks/${id}/resume`, {})).status, 202);
  assert.equal((await settle(id)).status, 'done');
  assert.equal(fs.readFileSync(path.join(workspace, `${id}.result.kept-resume-1.md`), 'utf8'), 'IN WORKSPACE');
  assert.equal(fs.readFileSync(path.join(artifacts, `${id}.result.prev.md`), 'utf8'), 'IN ARTIFACTS');
}));

test('own temp dir is removed even when the temp root sits behind a link', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-link-'));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  try {
    fs.mkdirSync(path.join(base, 'real'));
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'), 'junction');
    for (const key of Object.keys(saved)) process.env[key] = path.join(base, 'link');
    const { removeOwnedTempDir } = require('../scripts/owned-temp');
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-chat-'));
    removeOwnedTempDir(own, 'aiwff-chat-');
    assert.equal(fs.existsSync(own), false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
