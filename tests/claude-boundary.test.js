require('./helpers/sandbox').enter();
// 真 worker 的 --settings 與版本門檻。低於 2.1.317 或讀不到版本就不啟動，也不許把 --print 送出去。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const RUNTIME_TOKEN = 'boundary-runtime-token';
const AUTH_HEADERS = { 'x-aiwff-runtime-token': RUNTIME_TOKEN };
const agent = require(path.join(ROOT, 'agent', 'index.js'));
const { requestJson } = require(path.join(ROOT, 'scripts', 'demo.js'));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function resetDataDir() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function writeVersionCmd(name, versionBody) {
  const binDir = path.join(DATA_DIR, 'test-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const marker = path.join(binDir, `${name}-spawned.txt`);
  const commandPath = path.join(binDir, `${name}.cmd`);
  const shPath = path.join(binDir, name);
  if (process.platform === 'win32') {
    fs.writeFileSync(commandPath, `@echo off\r\n${versionBody}\r\necho spawned>"${marker}"\r\nexit /b 0\r\n`);
    return { commandPath, marker };
  }
  fs.writeFileSync(shPath, `#!/bin/sh\n${versionBody}\necho spawned > "${marker}"\nexit 0\n`);
  fs.chmodSync(shPath, 0o755);
  return { commandPath: shPath, marker };
}

async function startDaemon(env) {
  const port = await freePort();
  const daemon = spawn(process.execPath, [path.join('agent', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      TG_BOT_TOKEN: '',
      TG_API_BASE_URL: '',
      ADMIN_TG_CHAT_ID: '',
      MOCK_WORKER: '',
      ENABLE_REAL_CLAUDE_WORKER: '1',
      AIWFF_WORKER_PROVIDER: '',
      AIWFF_RUNTIME_TOKEN: RUNTIME_TOKEN,
      CLAUDE_BYPASS_APPROVALS: '',
      AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { stderr: '' };
  daemon.stdout.on('data', () => {});
  daemon.stderr.on('data', (chunk) => { logs.stderr += chunk; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null) {
      throw new Error(`daemon exited ${daemon.exitCode}: ${logs.stderr.slice(-400)}`);
    }
    try {
      if ((await requestJson(port, 'GET', '/api/health')).ok) return { daemon, logs, port };
    } catch (_) {
      await sleep(100);
    }
  }
  await stopDaemon(daemon);
  throw new Error(`daemon health timed out: ${logs.stderr.slice(-400)}`);
}

const teardownFailures = [];

function noteTeardownFailure(pid, taskName, reason) {
  const line = `teardown failure pid=${pid} task=${taskName} reason=${reason}`;
  process.stderr.write(`${line}\n`);
  teardownFailures.push({ pid, taskName, reason, line });
}

function hasExited(daemon) {
  return !daemon || daemon.exitCode !== null || daemon.signalCode !== null;
}

function waitForDaemonExit(daemon, ms) {
  if (hasExited(daemon)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      daemon.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    timer = setTimeout(() => finish(false), ms);
    daemon.once('exit', onExit);
    if (hasExited(daemon)) finish(true);
  });
}

function taskkillDetail(result) {
  const parts = [];
  if (result.error) parts.push(result.error.code || result.error.message);
  if (result.status === null || result.status === undefined) parts.push('status null');
  else if (result.status !== 0) parts.push(`status ${result.status}`);
  const errText = String(result.stderr || '').trim();
  if (errText) parts.push(errText.slice(0, 200));
  return parts.join(' ') || 'ok';
}

// 只對這支測試自己 spawn 的 daemon 送訊號。總期限：SIGTERM 後 5 秒 SIGKILL，再 5 秒仍在就記失敗並返回。
async function stopDaemon(daemon) {
  if (!daemon || !daemon.pid || hasExited(daemon)) return;
  let sigkillTimer = null;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(daemon.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'pipe',
        timeout: 5000,
        encoding: 'utf8',
      });
      const detail = taskkillDetail(result);
      const taskkillFailed = Boolean(result.error) || result.status !== 0;
      if (hasExited(daemon)) return;
      const exited = await waitForDaemonExit(daemon, 5000);
      if (exited) return;
      noteTeardownFailure(
        daemon.pid,
        'daemon',
        taskkillFailed ? `taskkill ${detail}; still alive` : 'still alive after taskkill',
      );
      return;
    }
    let signalError = '';
    try {
      daemon.kill('SIGTERM');
    } catch (error) {
      if (error && error.code === 'ESRCH') return;
      signalError = (error && (error.code || error.message)) || 'SIGTERM failed';
    }
    if (hasExited(daemon)) return;
    let sigkillError = '';
    sigkillTimer = setTimeout(() => {
      try {
        daemon.kill('SIGKILL');
      } catch (error) {
        sigkillError = (error && (error.code || error.message)) || 'SIGKILL failed';
      }
    }, 5000);
    const exited = await waitForDaemonExit(daemon, 10000);
    if (!exited) {
      const tail = 'still alive 5s after SIGKILL';
      let reason = tail;
      if (sigkillError) reason = `${sigkillError}; ${tail}`;
      if (signalError) reason = `${signalError}; ${reason}`;
      noteTeardownFailure(daemon.pid, 'daemon', reason);
    }
  } finally {
    if (sigkillTimer) clearTimeout(sigkillTimer);
  }
}

async function waitBlocked(port, taskId, logs) {
  const deadline = Date.now() + 45000;
  let last = '';
  while (Date.now() < deadline) {
    const file = path.join(DATA_DIR, 'tasks', `${taskId}.json`);
    if (fs.existsSync(file)) {
      last = fs.readFileSync(file, 'utf8');
      const saved = JSON.parse(last);
      if (saved.status === 'blocked' || saved.status === 'failed' || saved.status === 'done') return saved;
    }
    await sleep(150);
  }
  const stderr = logs && logs.stderr ? logs.stderr.slice(-800) : '';
  throw new Error(`task ${taskId} did not settle; task=${last.slice(0, 600)}; stderr=${stderr}`);
}

test('version compare allows 2.1.317 and refuses older or unreadable text', () => {
  assert.equal(agent.claudeVersionAllowsBoundary(agent.parseClaudeVersion('2.1.316')), false);
  assert.equal(agent.claudeVersionAllowsBoundary(agent.parseClaudeVersion('2.1.317')), true);
  assert.equal(agent.claudeVersionAllowsBoundary(agent.parseClaudeVersion('claude 2.1.354\n')), true);
  assert.equal(agent.claudeVersionAllowsBoundary(agent.parseClaudeVersion('no-version')), false);
  assert.equal(agent.claudeVersionAllowsBoundary(null), false);
});

test('settings file sits outside the workspace and artifacts, and Bash,PowerShell stay denied', () => {
  const saved = {
    AIWFF_CLAUDE_ALLOWED_TOOLS: process.env.AIWFF_CLAUDE_ALLOWED_TOOLS,
    AIWFF_CLAUDE_DISALLOWED_TOOLS: process.env.AIWFF_CLAUDE_DISALLOWED_TOOLS,
    CLAUDE_BYPASS_APPROVALS: process.env.CLAUDE_BYPASS_APPROVALS,
    AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS: process.env.AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS,
  };
  delete process.env.AIWFF_CLAUDE_ALLOWED_TOOLS;
  delete process.env.AIWFF_CLAUDE_DISALLOWED_TOOLS;
  delete process.env.CLAUDE_BYPASS_APPROVALS;
  delete process.env.AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS;
  try {
    const args = ['--print'];
    agent.appendClaudeBoundaryArgs(args);
    assert.equal(args[1], '--settings');
    assert.equal(args[2], agent.CLAUDE_BOUNDARY_SETTINGS);
    assert.equal(path.relative(ROOT, args[2]), path.join('.aiwff', 'claude-boundary.json'));
    assert.ok(!args[2].includes(`${path.sep}data${path.sep}workspaces`));
    assert.ok(!args[2].includes(`${path.sep}data${path.sep}artifacts`));
    assert.equal(args[args.indexOf('--disallowedTools') + 1], 'Bash,PowerShell');
    assert.deepEqual(JSON.parse(fs.readFileSync(args[2], 'utf8')), {
      permissions: { blockWritesOutsideWorkingDirectories: true },
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('claude 2.1.316 does not start a real worker and does not spawn --print', { timeout: 60000 }, async () => {
  resetDataDir();
  const versionBody = process.platform === 'win32'
    ? 'if /i "%~1"=="--version" (\r\n  echo 2.1.316\r\n  exit /b 0\r\n)'
    : 'if [ "$1" = "--version" ]; then\n  echo 2.1.316\n  exit 0\nfi';
  const fake = writeVersionCmd('old-claude', versionBody);
  const runtime = await startDaemon({ CLAUDE_CMD: fake.commandPath });
  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'old claude',
      instruction: 'do not spawn',
      timeout_sec: 30,
    }, AUTH_HEADERS);
    const saved = await waitBlocked(runtime.port, created.id, runtime.logs);
    assert.equal(saved.status, 'blocked');
    assert.equal(saved.env_cause, 'claude_version');
    assert.equal(saved.last_error, '不開啟真 worker：Claude Code 版本是 2.1.316，需要 2.1.317 或更新，才擋得住工作資料夾以外的寫入。請先升級 Claude Code。');
    assert.equal(fs.existsSync(fake.marker), false);
    assert.doesNotMatch(runtime.logs.stderr, /Claude spawn args=/);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('unreadable claude --version does not start a real worker', { timeout: 60000 }, async () => {
  resetDataDir();
  const versionBody = process.platform === 'win32'
    ? 'if /i "%~1"=="--version" (\r\n  echo unreadable 1>&2\r\n  exit /b 2\r\n)'
    : 'if [ "$1" = "--version" ]; then\n  echo unreadable >&2\n  exit 2\nfi';
  const fake = writeVersionCmd('blind-claude', versionBody);
  const runtime = await startDaemon({ CLAUDE_CMD: fake.commandPath });
  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'blind claude',
      instruction: 'do not spawn',
      timeout_sec: 30,
    }, AUTH_HEADERS);
    const saved = await waitBlocked(runtime.port, created.id, runtime.logs);
    assert.equal(saved.status, 'blocked');
    assert.equal(saved.env_cause, 'claude_version');
    assert.equal(saved.last_error, '不開啟真 worker：讀不到 claude --version（結束碼 2）。需要 Claude Code 2.1.317 或更新，才擋得住工作資料夾以外的寫入。');
    assert.equal(fs.existsSync(fake.marker), false);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test.after(() => {
  if (teardownFailures.length === 0) return;
  const detail = teardownFailures.map((item) => item.line).join('\n');
  assert.fail(`teardown failures:\n${detail}`);
});
