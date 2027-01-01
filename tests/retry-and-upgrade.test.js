require('./helpers/sandbox').enter();
// 升級 Claude 後不用重開 runtime；自動重試不拿上一棒的半成品交差；續跑時不刪工作資料夾那份成果；暫存夾上層是連結時仍刪得掉自己建的夾。
// 啟動擁有權：版本探測還沒開工人時，續跑接手；不是當下擁有者的那次不准寫任務、不准開工、不准結案。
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

function request(port, method, route, body, timeoutMs) {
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
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

let daemonQueue = Promise.resolve();

async function withDaemon(run, extraEnv = {}) {
  const previous = daemonQueue;
  let release;
  daemonQueue = new Promise((resolve) => { release = resolve; });
  await previous;
  try {
    return await startDaemon(run, extraEnv);
  } finally {
    release();
  }
}

async function startDaemon(run, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-fake-'));
  const script = path.join(dir, 'fake.js');
  fs.writeFileSync(script, `
const fs = require('fs'); const path = require('path'); const dir = ${JSON.stringify(dir)};
if (process.argv[2] === '--version') {
  fs.appendFileSync(path.join(dir, 'probes'), '1');
  let mode = 'fast';
  try { mode = fs.readFileSync(path.join(dir, 'version-mode'), 'utf8').trim(); } catch (e) {}
  if (mode === 'hang') { fs.writeFileSync(path.join(dir, 'probe.pid'), String(process.pid)); setInterval(() => {}, 1000000); return; }
  if (mode === 'hold') {
    fs.writeFileSync(path.join(dir, 'probe.pid'), String(process.pid));
    fs.writeFileSync(path.join(dir, 'probe-holding'), '1');
    const releasePath = path.join(dir, 'version-release');
    const look = () => {
      let action = '';
      try { action = fs.readFileSync(releasePath, 'utf8').trim(); } catch (e) { setTimeout(look, 20); return; }
      if (action === 'fail') process.exit(1);
      process.stdout.write(fs.readFileSync(path.join(dir, 'version'), 'utf8'));
      process.exit(0);
    };
    look();
    return;
  }
  if (mode === 'delay-fail') { setTimeout(() => process.exit(1), 800); return; }
  const write = () => { process.stdout.write(fs.readFileSync(path.join(dir, 'version'), 'utf8')); process.exit(0); };
  if (mode === 'slow') { setTimeout(write, 700); return; }
  write();
}
process.stdin.resume();
process.stdin.setEncoding('utf8');
let promptText = '';
process.stdin.on('data', (chunk) => { promptText += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(dir, 'prompt'), promptText);
  const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8');
  fs.appendFileSync(path.join(dir, 'runs'), 'x');
  const n = fs.readFileSync(path.join(dir, 'runs'), 'utf8').length;
  const out = path.basename(process.cwd()) + '.result.md';
  if (mode === 'half' && n === 1) { fs.writeFileSync(out, 'HALF'); console.error('boom'); process.exit(1); }
  if (mode === 'half') process.exit(0);
  if (mode === 'leftover' && n === 1) {
    require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true }).unref();
    setInterval(() => {}, 1000000);
    return;
  }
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
    env: { ...process.env, PORT: String(port), MOCK_WORKER: '', ENABLE_REAL_CLAUDE_WORKER: '1', CLAUDE_CMD: command, AIWFF_RUNTIME_TOKEN: TOKEN, MAX_TASK_RETRIES: '1', RETRY_BACKOFF_MS: '50', ...extraEnv },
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
    const readTask = (id) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), 'utf8'));
    await run({ port, put, settle, create, dir, readTask });
  } finally {
    try {
      const probePid = Number(fs.readFileSync(path.join(dir, 'probe.pid'), 'utf8'));
      if (probePid > 0) {
        if (win) spawnSync('taskkill', ['/PID', String(probePid), '/T', '/F'], { stdio: 'ignore' });
        else { try { process.kill(probePid, 'SIGKILL'); } catch (_) {} }
      }
    } catch (_) {}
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

test('parking throw before a Claude retry fails the task and leaves the original file', { timeout: 60000 }, () => withDaemon(async ({ put, settle, create, dir, readTask }) => {
  put('mode', 'half');
  const id = await create();
  let scheduled = false;
  for (const end = Date.now() + 20000; Date.now() < end && !scheduled; await sleep(50)) {
    try {
      const task = readTask(id);
      scheduled = task.status === 'running' && task.retry_count === 1;
    } catch (_) {}
  }
  assert.equal(scheduled, true);
  const artifact = path.join(ROOT, 'data', 'artifacts', `${id}.result.md`);
  const workspaceDir = path.join(ROOT, 'data', 'workspaces', id);
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.copyFileSync(path.join(workspaceDir, `${id}.result.md`), artifact);
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.writeFileSync(workspaceDir, 'not-a-directory');
  const failed = await settle(id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry_count, 1);
  assert.match(failed.error, /could not set aside the previous result/);
  const progress = fs.readFileSync(path.join(ROOT, 'data', 'tasks', `${id}.progress.jsonl`), 'utf8');
  assert.match(progress, /could not set aside the previous result/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'HALF');
  assert.equal(fs.existsSync(path.join(workspaceDir, `${id}.result.kept-attempt-1.md`)), false);
  assert.equal(fs.readFileSync(path.join(dir, 'runs'), 'utf8'), 'x');
}, { RETRY_BACKOFF_MS: '5000' }));

test('health answers while claude --version is stuck', { timeout: 30000 }, () => withDaemon(async ({ port, put }) => {
  put('version-mode', 'hang');
  const pending = request(port, 'POST', '/api/tasks', { title: 't', instruction: 'i', timeout_sec: 30 });
  pending.catch(() => {});
  await sleep(200);
  const started = Date.now();
  let health;
  try {
    health = await request(port, 'GET', '/api/health', undefined, 1500);
  } catch (error) {
    assert.fail(`health did not answer while version probe was stuck: ${error.message}`);
  }
  assert.equal(health.status, 200);
  assert.ok(Date.now() - started < 1500, `health took ${Date.now() - started}ms`);
}));

test('a failed version check does not stick, so a later task sees the upgraded Claude', { timeout: 60000 }, () => withDaemon(async ({ put, settle, create }) => {
  put('version', '2.1.316\n');
  const first = await create();
  assert.equal((await settle(first)).env_cause, 'claude_version');
  put('version', '2.1.354\n');
  const second = await create();
  assert.equal((await settle(second)).status, 'done');
}));

test('two tasks at once only probe claude --version once', { timeout: 60000 }, () => withDaemon(async ({ port, put, settle, dir }) => {
  put('version-mode', 'delay-fail');
  put('version', '2.1.354\n');
  const [first, second] = await Promise.all([
    request(port, 'POST', '/api/tasks', { title: 'a', instruction: 'i', timeout_sec: 30 }),
    request(port, 'POST', '/api/tasks', { title: 'b', instruction: 'i', timeout_sec: 30 }),
  ]);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal((await settle(first.body.id)).env_cause, 'claude_version');
  assert.equal((await settle(second.body.id)).env_cause, 'claude_version');
  assert.equal(fs.readFileSync(path.join(dir, 'probes'), 'utf8'), '1');
  assert.equal(fs.existsSync(path.join(dir, 'runs')), false);
}));

test('a task cancelled during the version probe does not gain a worker', { timeout: 30000 }, () => withDaemon(async ({ put, create, dir, readTask }) => {
  put('version-mode', 'slow');
  put('version', '2.1.354\n');
  const id = await create();
  let sawRunning = false;
  for (const end = Date.now() + 5000; Date.now() < end && !sawRunning; await sleep(20)) {
    try { sawRunning = readTask(id).status === 'running'; } catch (_) {}
  }
  assert.equal(sawRunning, true);
  const task = readTask(id);
  task.status = 'failed';
  task.error = 'cancelled';
  fs.writeFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), JSON.stringify(task));
  await sleep(1200);
  const after = readTask(id);
  assert.equal(after.status, 'failed');
  assert.equal(after.error, 'cancelled');
  assert.equal(fs.existsSync(path.join(dir, 'runs')), false);
}));

test('a task timeout during the version probe does not start a worker', { timeout: 30000 }, () => withDaemon(async ({ port, put, dir }) => {
  put('version-mode', 'hang');
  const pending = request(port, 'POST', '/api/tasks', { title: 't', instruction: 'i', timeout_sec: 1 });
  pending.catch(() => {});
  let blocked = null;
  for (const end = Date.now() + 8000; Date.now() < end && !blocked; await sleep(100)) {
    const tasksDir = path.join(ROOT, 'data', 'tasks');
    if (!fs.existsSync(tasksDir)) continue;
    for (const name of fs.readdirSync(tasksDir)) {
      if (!name.endsWith('.json') || name.endsWith('.progress.json')) continue;
      try {
        const task = JSON.parse(fs.readFileSync(path.join(tasksDir, name), 'utf8'));
        if (task.blocked_reason === 'timeout') blocked = task;
      } catch (_) {}
    }
  }
  assert.ok(blocked, 'task did not time out during the version probe');
  assert.equal(blocked.status, 'blocked');
  assert.equal(fs.existsSync(path.join(dir, 'runs')), false);
}));

function waitUntil(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const end = Date.now() + timeoutMs;
    const look = () => {
      let value = null;
      try { value = predicate(); } catch (_) { value = null; }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() >= end) {
        reject(new Error('condition not met'));
        return;
      }
      setTimeout(look, 20);
    };
    look();
  });
}

const ROUND2_ANSWER = 'ROUND2-ANSWER';

async function resumeWhileProbeHeld(ctx, { timeoutSec, leaveRunning, release }) {
  const { port, put, dir, readTask } = ctx;
  put('version-mode', 'hold');
  put('version', '2.1.354\n');
  const created = await request(port, 'POST', '/api/tasks', {
    title: 't', instruction: 'i', timeout_sec: timeoutSec,
  });
  assert.equal(created.status, 201);
  const id = created.body.id;
  if (leaveRunning) {
    await waitUntil(() => readTask(id).status === 'running' && fs.existsSync(path.join(dir, 'probe-holding')));
    const task = readTask(id);
    task.status = 'failed';
    task.error = 'cancelled';
    fs.writeFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), JSON.stringify(task));
  } else {
    await waitUntil(() => {
      const task = readTask(id);
      return task.status === 'blocked' && task.blocked_reason === 'timeout' && fs.existsSync(path.join(dir, 'probe-holding'));
    });
  }
  const resumed = await request(port, 'POST', `/api/tasks/${id}/resume`, { answer: ROUND2_ANSWER });
  assert.equal(resumed.status, 202);
  assert.equal(resumed.body.task.resume_count, 1);
  assert.equal(resumed.body.task.resume_answer, ROUND2_ANSWER);
  await waitUntil(() => {
    const task = readTask(id);
    return task.status === 'running' && task.resume_count === 1;
  });
  put('version-release', release);
  return id;
}

test('launch owner: timeout then immediate resume uses the new prompt when the version passes', { timeout: 30000 }, () => withDaemon(async (ctx) => {
  const id = await resumeWhileProbeHeld(ctx, { timeoutSec: 2, leaveRunning: false, release: 'ok' });
  const done = await waitUntil(() => {
    const task = ctx.readTask(id);
    return task.status === 'done' && task.resume_count === 1 ? task : null;
  });
  assert.equal(done.resume_answer, ROUND2_ANSWER);
  assert.equal(fs.readFileSync(path.join(ctx.dir, 'runs'), 'utf8'), 'x');
  assert.match(fs.readFileSync(path.join(ctx.dir, 'prompt'), 'utf8'), /ROUND2-ANSWER/);
}));

test('launch owner: timeout then immediate resume keeps resume_count when the version fails', { timeout: 30000 }, () => withDaemon(async (ctx) => {
  const id = await resumeWhileProbeHeld(ctx, { timeoutSec: 2, leaveRunning: false, release: 'fail' });
  const blocked = await waitUntil(() => {
    const task = ctx.readTask(id);
    return task.status === 'blocked' && task.env_cause === 'claude_version' && task.resume_count === 1 ? task : null;
  });
  assert.equal(blocked.resume_answer, ROUND2_ANSWER);
  assert.equal(fs.existsSync(path.join(ctx.dir, 'runs')), false);
}));

test('launch owner: leaving running then immediate resume uses the new prompt when the version passes', { timeout: 30000 }, () => withDaemon(async (ctx) => {
  const id = await resumeWhileProbeHeld(ctx, { timeoutSec: 30, leaveRunning: true, release: 'ok' });
  const done = await waitUntil(() => {
    const task = ctx.readTask(id);
    return task.status === 'done' && task.resume_count === 1 ? task : null;
  });
  assert.equal(done.resume_answer, ROUND2_ANSWER);
  assert.equal(fs.readFileSync(path.join(ctx.dir, 'runs'), 'utf8'), 'x');
  assert.match(fs.readFileSync(path.join(ctx.dir, 'prompt'), 'utf8'), /ROUND2-ANSWER/);
}));

test('launch owner: leaving running then immediate resume keeps resume_count when the version fails', { timeout: 30000 }, () => withDaemon(async (ctx) => {
  const id = await resumeWhileProbeHeld(ctx, { timeoutSec: 30, leaveRunning: true, release: 'fail' });
  const blocked = await waitUntil(() => {
    const task = ctx.readTask(id);
    return task.status === 'blocked' && task.env_cause === 'claude_version' && task.resume_count === 1 ? task : null;
  });
  assert.equal(blocked.resume_answer, ROUND2_ANSWER);
  assert.equal(fs.existsSync(path.join(ctx.dir, 'runs')), false);
}));

test('launch owner: leaving running with the version probe still hanging is not rewritten as timed out', { timeout: 30000 }, () => withDaemon(async ({ port, put, dir, readTask }) => {
  put('version-mode', 'hang');
  const created = await request(port, 'POST', '/api/tasks', { title: 't', instruction: 'i', timeout_sec: 2 });
  assert.equal(created.status, 201);
  const id = created.body.id;
  await waitUntil(() => readTask(id).status === 'running' && fs.existsSync(path.join(dir, 'probe.pid')));
  const task = readTask(id);
  task.status = 'failed';
  task.error = 'cancelled';
  fs.writeFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), JSON.stringify(task));
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const current = readTask(id);
    assert.equal(current.status, 'failed');
    assert.equal(current.error, 'cancelled');
    assert.equal(current.blocked_reason, undefined);
    await sleep(50);
  }
  assert.equal(fs.existsSync(path.join(dir, 'runs')), false);
}));

test('launch owner: resume starts a worker even if a leftover child still holds the old output pipe', { timeout: 30000 }, () => withDaemon(async ({ port, put, dir, readTask }) => {
  put('mode', 'leftover');
  const created = await request(port, 'POST', '/api/tasks', { title: 't', instruction: 'i', timeout_sec: 2 });
  assert.equal(created.status, 201);
  const id = created.body.id;
  await waitUntil(() => readTask(id).blocked_reason === 'timeout');
  let resumed;
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
    resumed = await request(port, 'POST', `/api/tasks/${id}/resume`, { answer: ROUND2_ANSWER });
    if (resumed.status !== 409) break;
  }
  assert.equal(resumed.status, 202);
  await waitUntil(() => readTask(id).status === 'done');
  assert.equal(fs.readFileSync(path.join(dir, 'runs'), 'utf8'), 'xx');
}));

// 把目標路徑換成資料夾，製造真的 EISDIR。收尾只改名，不刪。
function parkPathAsDirectory(target) {
  const fileAside = `${target}.file-aside`;
  const dirAside = `${target}.dir-aside`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) fs.renameSync(target, fileAside);
  fs.mkdirSync(target);
  return () => {
    if (fs.existsSync(target) && fs.lstatSync(target).isDirectory()) fs.renameSync(target, dirAside);
    if (!fs.existsSync(target) && fs.existsSync(fileAside)) fs.renameSync(fileAside, target);
  };
}

function workerLeftBehind(id) {
  return fs.existsSync(path.join(ROOT, 'data', 'workspaces', id, 'WORKER.pid'));
}

async function prepFaultThenResume(ctx, target) {
  const restore = parkPathAsDirectory(target);
  let id;
  try {
    const created = await request(ctx.port, 'POST', '/api/tasks', { title: 't', instruction: 'i', timeout_sec: 30 });
    assert.equal(created.status, 201);
    id = created.body.id;
    const settled = await waitUntil(() => {
      const task = ctx.readTask(id);
      if (task.status !== 'failed' && task.status !== 'blocked') return null;
      if (workerLeftBehind(id)) return null;
      if (fs.existsSync(path.join(ctx.dir, 'runs'))) return null;
      return task;
    });
    const reason = [settled.error, settled.last_error, settled.env_hint].filter(Boolean).join(' ');
    assert.match(reason, /EISDIR/);
  } finally {
    restore();
  }
  const resumed = await request(ctx.port, 'POST', `/api/tasks/${id}/resume`, { answer: ROUND2_ANSWER });
  assert.equal(resumed.status, 202);
  assert.equal(resumed.body.task.resume_count, 1);
  const done = await waitUntil(() => {
    const task = ctx.readTask(id);
    return task.status === 'done' && task.resume_count === 1 ? task : null;
  });
  assert.equal(done.resume_answer, ROUND2_ANSWER);
  assert.equal(fs.readFileSync(path.join(ctx.dir, 'runs'), 'utf8'), 'x');
  assert.match(fs.readFileSync(path.join(ctx.dir, 'prompt'), 'utf8'), /ROUND2-ANSWER/);
  assert.equal(workerLeftBehind(id), false);
}

test('launch cleanup: unreadable CLAUDE.md settles the task and resume finishes after the file is restored', { timeout: 30000 }, () => withDaemon((ctx) => prepFaultThenResume(ctx, path.join(ROOT, 'CLAUDE.md'))));

test('launch cleanup: boundary settings path that is a directory settles the task and resume finishes after it is restored', { timeout: 30000 }, () => withDaemon((ctx) => prepFaultThenResume(ctx, path.join(ROOT, '.aiwff', 'claude-boundary.json'))));
