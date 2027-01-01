require('./helpers/sandbox').enter();
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const RUNTIME_TOKEN = 'test-runtime-token';
const AUTH_HEADERS = { 'x-aiwff-runtime-token': RUNTIME_TOKEN };
const agentModule = require(path.join(ROOT_DIR, 'agent', 'index.js'));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startFakeTelegram(failTimes) {
  let getUpdatesCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url.includes('/getUpdates')) {
      getUpdatesCount += 1;
      if (getUpdatesCount <= failTimes) {
        req.socket.destroy();
        return;
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: [] }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, getCount: () => getUpdatesCount });
    });
  });
}

function retryClaudeScript(counterFile, failTimes) {
  return `
const fs = require('fs');
const path = require('path');
const counter = ${JSON.stringify(counterFile)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let n = 0;
  try { n = parseInt(fs.readFileSync(counter, 'utf8'), 10) || 0; } catch (_) {}
  n += 1;
  fs.writeFileSync(counter, String(n));
  if (n <= ${failTimes}) {
    console.error('attempt ' + n + ' intentional failure');
    process.exit(1);
  }
  const match = input.match(/結果請寫到: (.+)/);
  const outPath = path.resolve(__dirname, '..', '..', match[1].trim().replace(/\\//g, path.sep));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'DONE ok attempt ' + n);
  console.log('attempt ' + n + ' wrote artifact');
});
`;
}

function resetDataDir() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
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

// 這支 harness 以前也自己抄了一份 requestJson。三份同源副本代表「中途斷線要 signal 成 abort」
// 得修三次、還會各自漂走；改成共用 demo.js 那一份，修一次三邊同時生效。
const { readBackArtifact, requestJson } = require(path.join(ROOT_DIR, 'scripts', 'demo.js'));

async function startDaemon(env = {}) {
  const port = await getOpenPort();
  const daemon = spawn(process.execPath, ['agent/index.js'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      TG_BOT_TOKEN: '',
      ADMIN_TG_CHAT_ID: '',
      CLAUDE_BYPASS_APPROVALS: '',
      MOCK_WORKER: '1',
      ENABLE_REAL_CLAUDE_WORKER: '',
      AIWFF_WORKER_PROVIDER: '',
      AIWFF_RUNTIME_TOKEN: RUNTIME_TOKEN,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { stdout: '', stderr: '' };
  daemon.stdout.on('data', (chunk) => {
    logs.stdout += chunk.toString();
  });
  daemon.stderr.on('data', (chunk) => {
    logs.stderr += chunk.toString();
  });
  await waitForHealth(port, daemon);
  return { daemon, logs, port };
}

const teardownFailures = [];

function noteTeardownFailure(pid, taskName, reason) {
  const line = `teardown failure pid=${pid} task=${taskName} reason=${reason}`;
  process.stderr.write(`${line}\n`);
  teardownFailures.push({ pid, taskName, reason, line });
}

function daemonHasExited(daemon) {
  return !daemon || daemon.exitCode != null || daemon.signalCode != null;
}

// WORKER.pid 的號碼只做存在探測（signal 0）。不對這個號碼送終止訊號；它可能已經被別的行程重用。
const seenReadFailureKeys = [];

function noteReadFailure(pid, taskName, reason) {
  const key = `${taskName}\0${reason}`;
  if (seenReadFailureKeys.indexOf(key) !== -1) return;
  seenReadFailureKeys.push(key);
  noteTeardownFailure(pid, taskName, reason);
}

function snapshotWorkerPids(recordInvalid) {
  const workspacesDir = path.join(DATA_DIR, 'workspaces');
  let names;
  try {
    names = fs.readdirSync(workspacesDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    const code = (error && error.code) || (error && error.message) || 'read error';
    noteReadFailure('?', workspacesDir, `readdir ${code}`);
    return [];
  }
  const found = [];
  for (const name of names) {
    const pidFile = path.join(workspacesDir, name, 'WORKER.pid');
    let text;
    try {
      text = fs.readFileSync(pidFile, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      const code = (error && error.code) || (error && error.message) || 'read error';
      noteReadFailure('?', name, `read ${code}`);
      continue;
    }
    const pid = Number(String(text).trim());
    if (!Number.isInteger(pid) || pid <= 0) {
      if (recordInvalid) {
        noteTeardownFailure(String(text).trim() || '?', name, 'pid file is not a positive integer');
      }
      continue;
    }
    found.push({ pid, taskName: name });
  }
  return found;
}

function mergeWorkerEntries(before, after) {
  const merged = [];
  const seen = [];
  const groups = [before, after];
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex];
    for (let index = 0; index < group.length; index += 1) {
      const entry = group[index];
      const key = `${entry.taskName}\0${entry.pid}`;
      if (seen.indexOf(key) !== -1) continue;
      seen.push(key);
      merged.push(entry);
    }
  }
  return merged;
}

async function waitWorkerPidsGone(entries) {
  const pending = entries.slice();
  const deadline = Date.now() + 10000;
  while (pending.length > 0 && Date.now() < deadline) {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const entry = pending[index];
      try {
        process.kill(entry.pid, 0);
      } catch (error) {
        const code = error && error.code;
        if (code === 'ESRCH') {
          pending.splice(index, 1);
          continue;
        }
        noteTeardownFailure(entry.pid, entry.taskName, code || (error && error.message) || 'kill probe failed');
        pending.splice(index, 1);
      }
    }
    if (pending.length > 0) await sleep(50);
  }
  for (const entry of pending) {
    noteTeardownFailure(entry.pid, entry.taskName, 'timeout');
  }
}

async function stopDaemon(daemon) {
  const beforeStop = snapshotWorkerPids(false);
  if (!daemonHasExited(daemon)) {
    try {
      daemon.kill();
    } catch (error) {
      if (!(error && error.code === 'ESRCH')) {
        noteTeardownFailure(
          daemon && daemon.pid ? daemon.pid : '?',
          'daemon',
          (error && (error.code || error.message)) || 'daemon kill failed',
        );
      }
    }
    const deadline = Date.now() + 5000;
    while (!daemonHasExited(daemon) && Date.now() < deadline) {
      await sleep(50);
    }
    if (!daemonHasExited(daemon)) {
      let sigkillError = '';
      try {
        daemon.kill('SIGKILL');
      } catch (error) {
        sigkillError = (error && (error.code || error.message)) || 'SIGKILL failed';
      }
      const killDeadline = Date.now() + 5000;
      while (!daemonHasExited(daemon) && Date.now() < killDeadline) {
        await sleep(50);
      }
      if (!daemonHasExited(daemon)) {
        noteTeardownFailure(
          daemon && daemon.pid ? daemon.pid : '?',
          'daemon',
          sigkillError
            ? `${sigkillError}; daemon timeout after SIGKILL`
            : 'daemon timeout after SIGKILL',
        );
      }
    }
  }
  const afterStop = snapshotWorkerPids(true);
  await waitWorkerPidsGone(mergeWorkerEntries(beforeStop, afterStop));
}

async function waitForHealth(port, daemon) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null) {
      throw new Error(`daemon exited early with code ${daemon.exitCode}`);
    }
    try {
      const health = await requestJson(port, 'GET', '/api/health');
      if (health.ok) {
        return health;
      }
    } catch (_) {
      await sleep(100);
    }
  }
  throw new Error('daemon health check timed out');
}

async function waitForTaskStatus(port, taskId, statuses, timeoutMs = 15000) {
  const wanted = new Set(statuses);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await requestJson(port, 'GET', `/api/tasks/${taskId}`);
    if (wanted.has(response.task.status)) {
      return response.task;
    }
    await sleep(200);
  }
  throw new Error(`task ${taskId} did not reach ${statuses.join('/')} within ${timeoutMs}ms`);
}

function writeFakeClaude(name, scriptBody) {
  const binDir = path.join(DATA_DIR, 'test-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, `${name}.js`);
  fs.writeFileSync(scriptPath, scriptBody);

  if (process.platform === 'win32') {
    const commandPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(commandPath, `@echo off\r\nif /i "%~1"=="--version" (\r\n  echo 2.1.354\r\n  exit /b 0\r\n)\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return commandPath;
  }

  const commandPath = path.join(binDir, name);
  fs.writeFileSync(commandPath, `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo 2.1.354\n  exit 0\nfi\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
  fs.chmodSync(commandPath, 0o755);
  return commandPath;
}

const CAPTURE_CLAUDE = `
const fs = require('fs');
const path = require('path');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const required = ["single ' quote", 'backtick \` mark', '- dash-leading line', '繁中 payload'];
  for (const token of required) {
    if (!input.includes(token)) {
      console.error('missing token: ' + token);
      process.exit(2);
    }
  }
  const outMatch = input.match(/結果請寫到: (.+)/);
  if (!outMatch) {
    console.error('missing artifact path');
    process.exit(3);
  }
  const outPath = path.resolve(__dirname, '..', '..', outMatch[1].trim().replace(/\\//g, path.sep));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'DONE: captured stdin payload\\\\n');
  console.log('received stdin bytes ' + Buffer.byteLength(input));
});
`;

const NO_ARTIFACT_CLAUDE = `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log('completed without artifact');
});
`;

// 內部錯誤後「無輸出地退出」：stdout/stderr 全空、exit 0、沒有產物。
const SILENT_CLAUDE = `
process.stdin.resume();
process.stdin.on('end', () => {
  process.exit(0);
});
`;

// 非零退出但 stderr 全空：帳上不能只剩一個 exit code。
const SILENT_FAILURE_CLAUDE = `
process.stdin.resume();
process.stdin.on('end', () => {
  process.exit(3);
});
`;

function captureSpawnClaudeScript(captureFile) {
  return `
const fs = require('fs');
const path = require('path');
const captureFile = ${JSON.stringify(captureFile)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const outMatch = input.match(/結果請寫到: (.+)/);
  if (!outMatch) {
    console.error('missing artifact path');
    process.exit(3);
  }
  fs.mkdirSync(path.dirname(captureFile), { recursive: true });
  fs.writeFileSync(captureFile, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }, null, 2));
  const outPath = path.resolve(__dirname, '..', '..', outMatch[1].trim().replace(/\\//g, path.sep));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'DONE: captured spawn boundary\\\\n');
});
`;
}

test('POST /api/tasks requires runtime token and accepts the correct token', async () => {
  resetDataDir();
  const runtime = await startDaemon({ AIWFF_RUNTIME_TOKEN: RUNTIME_TOKEN, MOCK_WORKER: '1' });

  try {
    await assert.rejects(
      () =>
        requestJson(runtime.port, 'POST', '/api/tasks', {
          title: 'missing token',
          instruction: 'should be rejected',
        }),
      (error) => error.statusCode === 401 && /token/i.test(error.message),
    );

    const created = await requestJson(
      runtime.port,
      'POST',
      '/api/tasks',
      {
        title: 'authorized task',
        instruction: 'should be accepted',
      },
      AUTH_HEADERS,
    );
    assert.match(created.id, /^[0-9a-f-]{36}$/i);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('POST /api/tasks without configured token uses an auto-generated token and prints a login link', async () => {
  resetDataDir();
  const runtime = await startDaemon({ AIWFF_RUNTIME_TOKEN: '', MOCK_WORKER: '1' });

  try {
    // 沒設 AIWFF_RUNTIME_TOKEN 時 token 為啟動時自動產生，猜不到的固定值一律 401。
    await assert.rejects(
      () =>
        requestJson(
          runtime.port,
          'POST',
          '/api/tasks',
          {
            title: 'missing configured token',
            instruction: 'should be rejected',
          },
          AUTH_HEADERS,
        ),
      (error) => error.statusCode === 401 && /token/i.test(error.message),
    );
    const deadline = Date.now() + 3000;
    while (!/登入 WebUI：/.test(runtime.logs.stdout) && Date.now() < deadline) {
      await sleep(50);
    }
    // stdout 被導走（非 TTY）時，完整連結只寫進 data/webui_login_url.txt，log 裡只有遮罩版。
    const loginUrlText = fs.readFileSync(path.join(DATA_DIR, 'webui_login_url.txt'), 'utf8');
    const match = loginUrlText.match(/(http:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{48}))/);
    assert.ok(match, `login link missing from login url file: ${loginUrlText}`);
    assert.equal(Number(match[2]), runtime.port);
    assert.ok(!runtime.logs.stdout.includes(match[3]), 'full token must not appear in startup stdout');
    assert.match(runtime.logs.stdout, /token 已遮罩/);

    const created = await requestJson(
      runtime.port,
      'POST',
      '/api/tasks',
      { title: 'generated token', instruction: 'should be accepted' },
      { 'x-aiwff-runtime-token': match[3] },
    );
    assert.match(created.id, /^[0-9a-f-]{36}$/i);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('POST /api/tasks rejects cross-origin browser writes', async () => {
  resetDataDir();
  const runtime = await startDaemon({ AIWFF_RUNTIME_TOKEN: RUNTIME_TOKEN, MOCK_WORKER: '1' });

  try {
    await assert.rejects(
      () =>
        requestJson(
          runtime.port,
          'POST',
          '/api/tasks',
          {
            title: 'csrf',
            instruction: 'should be rejected',
          },
          { ...AUTH_HEADERS, origin: 'https://example.invalid' },
        ),
      (error) => error.statusCode === 403 && /Cross-origin/.test(error.message),
    );
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('real worker spawn is scoped to a per-task workspace and logs args/cwd', async () => {
  resetDataDir();
  const captureFile = path.join(DATA_DIR, 'spawn-capture.json');
  const claudeCmd = writeFakeClaude('spawn-capture-claude', captureSpawnClaudeScript(captureFile));
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
    CLAUDE_BYPASS_APPROVALS: '1',
    AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS: '',
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'spawn boundary',
      instruction: 'capture args and cwd',
      timeout_sec: 10,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['done']);
    assert.equal(task.status, 'done');

    const capture = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(capture.cwd, path.join(DATA_DIR, 'workspaces', created.id));
    assert.notEqual(capture.cwd, ROOT_DIR);
    assert.deepEqual(capture.argv, [
      '--print',
      '--settings',
      path.join(ROOT_DIR, '.aiwff', 'claude-boundary.json'),
      '--add-dir',
      path.join(DATA_DIR, 'artifacts'),
      '--setting-sources',
      '',
      '--permission-mode',
      'acceptEdits',
      '--disallowedTools',
      'Bash,PowerShell',
    ]);
    assert.match(runtime.logs.stderr, /CLAUDE_BYPASS_APPROVALS ignored/);

    const progress = await requestJson(runtime.port, 'GET', `/api/tasks/${created.id}/progress`);
    assert.ok(
      progress.lines.some((line) => line.includes('"--add-dir"') && line.includes(' cwd=')),
      `expected spawn args/cwd progress line, got: ${JSON.stringify(progress.lines)}`,
    );
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('dangerous Claude bypass requires explicit double opt-in and emits a warning', async () => {
  resetDataDir();
  const captureFile = path.join(DATA_DIR, 'spawn-dangerous-capture.json');
  const claudeCmd = writeFakeClaude('spawn-dangerous-claude', captureSpawnClaudeScript(captureFile));
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
    CLAUDE_BYPASS_APPROVALS: '1',
    AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS: '1',
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'dangerous spawn boundary',
      instruction: 'capture dangerous args',
      timeout_sec: 10,
    }, AUTH_HEADERS);
    await waitForTaskStatus(runtime.port, created.id, ['done']);

    const capture = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.deepEqual(capture.argv, [
      '--dangerously-skip-permissions',
      '--print',
      '--settings',
      path.join(ROOT_DIR, '.aiwff', 'claude-boundary.json'),
      '--add-dir',
      path.join(DATA_DIR, 'artifacts'),
      '--setting-sources',
      '',
      '--disallowedTools',
      'Bash,PowerShell',
    ]);
    assert.equal(capture.cwd, path.join(DATA_DIR, 'workspaces', created.id));
    assert.match(runtime.logs.stderr, /--dangerously-skip-permissions/);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('real worker receives special-character and long zh-TW task text through stdin', async () => {
  resetDataDir();
  const claudeCmd = writeFakeClaude('capture-claude', CAPTURE_CLAUDE);
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
  });

  try {
    const instruction = [
      '- dash-leading line',
      "single ' quote",
      'backtick ` mark',
      `繁中 payload ${'這是一段很長的繁體中文內容。'.repeat(160)}`,
    ].join('\n');
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'stdin reliability',
      instruction,
      timeout_sec: 10,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['done']);
    assert.equal(task.status, 'done');
    assert.match(task.artifact_path, /\.result\.md$/);
    assert.ok(fs.existsSync(path.join(ROOT_DIR, task.artifact_path)));
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('timeout marks task blocked and writes an inbox event', async () => {
  resetDataDir();
  const runtime = await startDaemon({ MOCK_WORKER: '1' });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'timeout reliability',
      instruction: 'mock worker should be stopped by timeout',
      timeout_sec: 2,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['blocked'], 8000);
    assert.equal(task.blocked_reason, 'timeout');
    const inboxFile = path.join(DATA_DIR, 'inbox', `${created.id}.blocked.json`);
    assert.ok(fs.existsSync(inboxFile), `missing inbox event: ${inboxFile}`);
    const event = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
    assert.equal(event.event, 'blocked');
    assert.equal(event.summary, '卡住：timeout');
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('startup sweep: orphan running task from a previous process becomes blocked, not rerun', async () => {
  resetDataDir();
  const taskId = '00000000-0000-4000-8000-000000000001';
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(TASKS_DIR, `${taskId}.json`),
    JSON.stringify({ id: taskId, title: 'orphan', instruction: 'x', status: 'running', created_at: now, updated_at: now }),
  );
  const runtime = await startDaemon({ MOCK_WORKER: '1' });

  try {
    const { task } = await requestJson(runtime.port, 'GET', `/api/tasks/${taskId}`);
    assert.equal(task.status, 'blocked');
    assert.equal(task.blocked_reason, 'interrupted');
    assert.match(task.last_error, /restarted/);
    assert.ok(fs.existsSync(path.join(DATA_DIR, 'inbox', `${taskId}.blocked.json`)));
    assert.match(runtime.logs.stderr, /startup-sweep: marked 1 interrupted running task/);
    await sleep(500);
    const again = await requestJson(runtime.port, 'GET', `/api/tasks/${taskId}`);
    assert.equal(again.task.status, 'blocked');
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('real worker success without artifact fails clearly', async () => {
  resetDataDir();
  const claudeCmd = writeFakeClaude('no-artifact-claude', NO_ARTIFACT_CLAUDE);
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'missing artifact',
      instruction: 'exit zero but do not write the result file',
      timeout_sec: 10,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['failed']);
    assert.equal(task.error, 'no artifact produced');
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('silent headless worker gets a named cause, not a bare missing artifact', async () => {
  resetDataDir();
  const claudeCmd = writeFakeClaude('silent-claude', SILENT_CLAUDE);
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'silent worker',
      instruction: 'exit zero without printing anything',
      timeout_sec: 10,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['failed']);
    assert.equal(
      task.error,
      'headless worker exited 0 with no output and no artifact (silent internal error)',
    );
    assert.notEqual(task.error, 'no artifact produced');
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('non-zero exit without stderr still records a named cause', async () => {
  resetDataDir();
  const claudeCmd = writeFakeClaude('silent-failure-claude', SILENT_FAILURE_CLAUDE);
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'silent failure worker',
      instruction: 'exit non-zero without printing anything',
      timeout_sec: 10,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['failed']);
    assert.equal(task.error, 'Claude exited with code 3: no stderr or stdout output');
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('Telegram token without admin chat id refuses polling', async () => {
  resetDataDir();
  const runtime = await startDaemon({
    TG_BOT_TOKEN: 'placeholder-token',
    ADMIN_TG_CHAT_ID: '',
  });

  try {
    const deadline = Date.now() + 3000;
    while (!runtime.logs.stderr.includes('Refusing Telegram polling') && Date.now() < deadline) {
      await sleep(100);
    }
    assert.match(runtime.logs.stderr, /Refusing Telegram polling/);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

// --- (0) 硬閘截斷：按 code point 邊界切 ---
const TRUNCATION_DIR = path.join(DATA_DIR, 'truncation-fixture');

function writeTruncationFixture(name, text) {
  fs.mkdirSync(TRUNCATION_DIR, { recursive: true });
  const filePath = path.join(TRUNCATION_DIR, name);
  fs.writeFileSync(filePath, text, 'utf8');
  return filePath;
}

test('truncation: head limit never splits a multi-byte character', () => {
  const text = '這是一段繁體中文內容'; // 每字 3 bytes，共 30 bytes
  const filePath = writeTruncationFixture('head-multibyte.md', text);

  // 正向 fixture：上限 10 落在第 4 個字（bytes 9..11）中間。
  const cut = agentModule.readUtf8WithinLimit(filePath, 10);
  assert.ok(!cut.text.includes('�'), `切點壞字: ${JSON.stringify(cut.text)}`);
  assert.equal(cut.text, '這是一');
  assert.ok(text.startsWith(cut.text));
  assert.equal(cut.truncated, true);
  assert.equal(cut.size_bytes, 30);

  // 負向 fixture：上限 9 本來就落在邊界上，行為不得被本次修正改掉。
  const aligned = agentModule.readUtf8WithinLimit(filePath, 9);
  assert.equal(aligned.text, '這是一');
  assert.equal(aligned.truncated, true);

  // 未超過上限時整份回傳、truncated=false。
  const whole = agentModule.readUtf8WithinLimit(filePath, 1024);
  assert.equal(whole.text, text);
  assert.equal(whole.truncated, false);
});

test('truncation: head limit never splits a 4-byte emoji', () => {
  const filePath = writeTruncationFixture('head-emoji.md', 'ab🙂cd');
  const cut = agentModule.readUtf8WithinLimit(filePath, 4); // 落在 emoji 的 4 bytes 中間
  assert.ok(!cut.text.includes('�'), `切點壞字: ${JSON.stringify(cut.text)}`);
  assert.equal(cut.text, 'ab');
  assert.equal(cut.truncated, true);
});

test('truncation: tail limit never splits a multi-byte character', () => {
  const text = '這是一段繁體中文內容';
  const filePath = writeTruncationFixture('tail-multibyte.md', text);

  // 正向 fixture：30-10=20 落在「中」（bytes 18..20）中間。
  const tail = agentModule.readUtf8Tail(filePath, 10);
  assert.ok(!tail.text.includes('�'), `切點壞字: ${JSON.stringify(tail.text)}`);
  assert.equal(tail.text, '文內容');
  assert.ok(text.endsWith(tail.text));
  assert.equal(tail.truncated, true);

  // 負向 fixture：30-12=18 剛好是邊界，回傳不得被本次修正改掉。
  const alignedTail = agentModule.readUtf8Tail(filePath, 12);
  assert.equal(alignedTail.text, '中文內容');
  assert.equal(alignedTail.truncated, true);

  // 未超過上限時整份回傳、truncated=false。
  const whole = agentModule.readUtf8Tail(filePath, 1024);
  assert.equal(whole.text, text);
  assert.equal(whole.truncated, false);
});

// --- (1) 崩潰護欄 ---
test('crash guardrail: installProcessGuards adds survivor handlers that do not rethrow', () => {
  const beforeUncaught = process.listeners('uncaughtException').slice();
  const beforeUnhandled = process.listeners('unhandledRejection').slice();

  agentModule.installProcessGuards();

  const addedUncaught = process.listeners('uncaughtException').filter((fn) => !beforeUncaught.includes(fn));
  const addedUnhandled = process.listeners('unhandledRejection').filter((fn) => !beforeUnhandled.includes(fn));

  try {
    assert.equal(addedUncaught.length, 1);
    assert.equal(addedUnhandled.length, 1);
    // 直接叫用 handler：確認它吞掉例外、只記 stderr，不把例外重拋出去。
    assert.doesNotThrow(() => addedUncaught[0](new Error('boom')));
    assert.doesNotThrow(() => addedUnhandled[0]('rejected reason'));
  } finally {
    for (const fn of addedUncaught) {
      process.removeListener('uncaughtException', fn);
    }
    for (const fn of addedUnhandled) {
      process.removeListener('unhandledRejection', fn);
    }
  }
});

test('crash guardrail: safeWriteJsonFile survives an unwritable path and reports failure', () => {
  resetDataDir();
  const dir = path.join(DATA_DIR, 'safe-write');
  fs.mkdirSync(dir, { recursive: true });

  const goodPath = path.join(dir, 'ok.json');
  assert.equal(agentModule.safeWriteJsonFile(goodPath, { value: 1 }), true);
  assert.ok(fs.existsSync(goodPath));

  // 用「檔案當父層」製造寫入失敗：blocker 是檔案，寫 blocker/child.json 必失敗。
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const badPath = path.join(blocker, 'child.json');
  let result;
  assert.doesNotThrow(() => {
    result = agentModule.safeWriteJsonFile(badPath, { value: 2 });
  });
  assert.equal(result, false);
});

// 存檔當下驗 schema：壞掉的 task 不該先落檔、再靠讀取端事後補救。
test('save-time schema gate: named cause per violation, and a valid task still lands', () => {
  const validTask = {
    id: '11111111-2222-3333-4444-555555555555',
    title: 'ok',
    instruction: 'do it',
    status: 'pending',
    created_at: '2026-09-18T00:00:00.000Z',
    updated_at: '2026-09-18T00:00:00.000Z',
  };
  assert.equal(agentModule.taskSchemaViolation(validTask), null);

  // 執行期真的會寫的兩個欄位（retry 路徑），必須是合法的，否則這道閘會擋掉正常重試。
  assert.equal(
    agentModule.taskSchemaViolation({ ...validTask, status: 'running', retry_count: 1, last_error: 'boom' }),
    null,
  );

  const cases = [
    [null, 'not_an_object:null'],
    [[], 'not_an_object:array'],
    [{ ...validTask, status: 'weird' }, 'enum:status=weird'],
    [{ ...validTask, title: '' }, 'too_short:title'],
    [{ ...validTask, timeout_sec: '600' }, 'type:timeout_sec expected integer got string'],
    [{ ...validTask, timeout_sec: 99999 }, 'above_maximum:timeout_sec=99999'],
    [{ ...validTask, surprise: 1 }, 'unknown_property:surprise'],
  ];
  for (const [value, expected] of cases) {
    assert.equal(agentModule.taskSchemaViolation(value), expected);
  }

  const missingTitle = { ...validTask };
  delete missingTitle.title;
  assert.equal(agentModule.taskSchemaViolation(missingTitle), 'missing_required:title');

  // 落檔口：驗不過就不換檔，目標檔留的必須還是上一份好內容。
  resetDataDir();
  const dir = path.join(DATA_DIR, 'schema-gate');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'task.json');
  assert.equal(agentModule.safeWriteTaskFile(target, validTask), true);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).title, 'ok');

  assert.equal(agentModule.safeWriteTaskFile(target, { ...validTask, status: 'weird', title: 'clobbered' }), false);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).title, 'ok');
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).status, 'pending');
});

// worker 回呼讀壞掉的 task 檔不得整趟爆掉：爆掉的話失敗收據會跟著消失。
test('failure receipt: a corrupt task file degrades to a named cause instead of throwing out of the callback', () => {
  resetDataDir();
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const taskId = '99999999-8888-7777-6666-555555555555';

  // 檔不存在：本來就回 null，不是這題的重點，但要確認沒有改壞。
  assert.equal(agentModule.readTaskSafely(taskId, 'unit'), null);

  // 檔在但截斷（worker 寫到一半被砍就長這樣）——舊寫法 readTask 會拋，
  // 回呼裡一拋就跳過後面所有落收據的動作。
  fs.writeFileSync(path.join(TASKS_DIR, `${taskId}.json`), '{"id":"99999999-8888');
  let value;
  assert.doesNotThrow(() => {
    value = agentModule.readTaskSafely(taskId, 'unit');
  });
  assert.equal(value, null);

  // 好檔照樣讀得回來。
  fs.writeFileSync(
    path.join(TASKS_DIR, `${taskId}.json`),
    JSON.stringify({ id: taskId, status: 'running' }),
  );
  assert.equal(agentModule.readTaskSafely(taskId, 'unit').status, 'running');
});

test('config: blank env value counts as unset and falls back to .env', () => {
  resetDataDir();
  const dir = path.join(DATA_DIR, 'dotenv');
  fs.mkdirSync(dir, { recursive: true });
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, 'AIWFF_TEST_DOTENV_KEY=from-file\n');
  const key = 'AIWFF_TEST_DOTENV_KEY';
  try {
    delete process.env[key];
    agentModule.loadDotEnv(envPath);
    const unsetResult = process.env[key];

    for (const blank of ['', '   ']) {
      process.env[key] = blank;
      agentModule.loadDotEnv(envPath);
      assert.equal(process.env[key], unsetResult, `blank ${JSON.stringify(blank)} should behave like unset`);
    }

    process.env[key] = 'from-shell';
    agentModule.loadDotEnv(envPath);
    assert.equal(process.env[key], 'from-shell');
  } finally {
    delete process.env[key];
  }
});

// --- (2) 任務失敗基本 retry ---
test('task retry: real worker recovers on a later attempt and records retry_count', async () => {
  resetDataDir();
  const counterFile = path.join(DATA_DIR, 'test-bin', 'retry-recover.attempts');
  const claudeCmd = writeFakeClaude('retry-recover-claude', retryClaudeScript(counterFile, 1));
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
    MAX_TASK_RETRIES: '2',
    RETRY_BACKOFF_MS: '50',
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'retry recover',
      instruction: 'fail once then succeed',
      timeout_sec: 20,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['done'], 20000);
    assert.equal(task.status, 'done');
    assert.equal(task.retry_count, 1);
    const progress = await requestJson(runtime.port, 'GET', `/api/tasks/${created.id}/progress`);
    assert.ok(
      progress.lines.some((line) => /retrying \(1\/2\)/.test(line)),
      `expected retry progress line, got: ${JSON.stringify(progress.lines)}`,
    );
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

test('task retry: real worker gives up as failed after retries are exhausted', async () => {
  resetDataDir();
  const counterFile = path.join(DATA_DIR, 'test-bin', 'retry-exhaust.attempts');
  const claudeCmd = writeFakeClaude('retry-exhaust-claude', retryClaudeScript(counterFile, 99));
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    ENABLE_REAL_CLAUDE_WORKER: '1',
    CLAUDE_CMD: claudeCmd,
    MAX_TASK_RETRIES: '1',
    RETRY_BACKOFF_MS: '50',
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'retry exhaust',
      instruction: 'always fail',
      timeout_sec: 20,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['failed'], 20000);
    assert.equal(task.status, 'failed');
    assert.equal(task.retry_count, 1);
    assert.match(task.error, /exited with code 1/);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

// --- (3) Telegram 斷線重連 ---
test('telegram reconnect: polling backs off then recovers after transient disconnects', async () => {
  resetDataDir();
  const fake = await startFakeTelegram(2);
  const runtime = await startDaemon({
    TG_BOT_TOKEN: 'test-token',
    ADMIN_TG_CHAT_ID: '123456',
    TG_API_BASE_URL: `http://127.0.0.1:${fake.port}`,
    TG_POLL_BASE_MS: '100',
    TG_POLL_MAX_BACKOFF_MS: '300',
    TG_REQUEST_TIMEOUT_MS: '2000',
  });

  try {
    const deadline = Date.now() + 8000;
    while (!/recovered after/.test(runtime.logs.stderr) && Date.now() < deadline) {
      await sleep(100);
    }
    assert.match(runtime.logs.stderr, /reconnecting, attempt/);
    assert.match(runtime.logs.stderr, /recovered after/);
    // 斷線後 daemon 仍存活、健康檢查正常。
    const health = await requestJson(runtime.port, 'GET', '/api/health');
    assert.equal(health.ok, true);
  } finally {
    await stopDaemon(runtime.daemon);
    fake.server.close();
  }
});

// --- health 回報 failed 積壓數與最舊時間，ok 語意不變 ---
test('health: failed_backlog counts failed tasks and names the oldest, ok stays true', async () => {
  assert.deepEqual(agentModule.failedTaskBacklog([]), { count: 0, oldest_at: null });
  assert.deepEqual(agentModule.failedTaskBacklog([
    { status: 'done', updated_at: '2026-10-01T00:00:00.000Z' },
    { status: 'failed', updated_at: '2026-10-05T00:00:00.000Z' },
    { status: 'failed', updated_at: '2026-10-03T00:00:00.000Z' },
  ]), { count: 2, oldest_at: '2026-10-03T00:00:00.000Z' });

  resetDataDir();
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  for (const [id, status, at] of [
    ['backlog-done', 'done', '2026-10-01T00:00:00.000Z'],
    ['backlog-old', 'failed', '2026-10-02T00:00:00.000Z'],
    ['backlog-new', 'failed', '2026-10-04T00:00:00.000Z'],
  ]) {
    fs.writeFileSync(path.join(TASKS_DIR, `${id}.json`), JSON.stringify({
      id, status, title: id, instruction: 'x', created_at: at, updated_at: at,
    }));
  }
  const runtime = await startDaemon();
  try {
    const health = await requestJson(runtime.port, 'GET', '/api/health');
    assert.equal(health.ok, true);
    assert.deepEqual(health.failed_backlog, { count: 2, oldest_at: '2026-10-02T00:00:00.000Z' });
  } finally {
    await stopDaemon(runtime.daemon);
    resetDataDir();
  }
});

// --- health 帶 package.json version，讀不到回 null ---
test('health: reports package.json version, null when unreadable', async () => {
  const expected = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
  assert.equal(agentModule.readRuntimeVersion(), expected);
  assert.equal(agentModule.readRuntimeVersion(path.join(__dirname, 'no-such-package.json')), null);

  const runtime = await startDaemon();
  try {
    const health = await requestJson(runtime.port, 'GET', '/api/health');
    assert.equal(health.ok, true);
    assert.equal(health.version, expected);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

// --- (4) 讀取端遇未知 row type 跳筆、不整條凍結 ---
test('ledger reader: a task row that parses but is not an object does not freeze the whole list', () => {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const fixtures = {
    'ossship-good.json': JSON.stringify({
      id: 'ossship-good',
      status: 'done',
      title: '正常 row',
      created_at: '2026-08-29T00:00:00.000Z',
      updated_at: '2026-08-29T00:00:00.000Z',
    }),
    'ossship-row-null.json': 'null',
    'ossship-row-array.json': '[{"id":"nested"}]',
  };
  for (const [name, text] of Object.entries(fixtures)) {
    fs.writeFileSync(path.join(TASKS_DIR, name), text);
  }

  try {
    const tasks = agentModule.listTasks();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    // 正常 row 仍要吐出來——這是「跳該筆」與「整條凍結」的分界。
    assert.ok(byId.has('ossship-good'), '正常 row 必須仍在清單裡');
    for (const unknownId of ['ossship-row-null', 'ossship-row-array']) {
      const row = byId.get(unknownId);
      assert.ok(row, `${unknownId} 要留下佔位 row`);
      assert.equal(row.status, 'failed');
      assert.match(String(row.instruction), /unknown row type/);
    }
  } finally {
    for (const name of Object.keys(fixtures)) {
      fs.rmSync(path.join(TASKS_DIR, name), { force: true });
    }
  }
});

// --- (5) 閘類改動的耦合 regression：checked>=1 才算過 ---
const SCAN_SCRIPT = path.join(ROOT_DIR, 'scripts', 'ip-redline-scan.js');

// token 形狀的字串一律用拼接建出來，避免這支測試檔自己變成 redline 命中。
const FAKE_TOKEN = ['ghp', '_', 'A'.repeat(24)].join('');

function makeScanRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-redline-'));
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), text, 'utf8');
  }
  return root;
}

// 私有詞判準一律用假詞 fixture：真詞表只在維護者本機、不進版控，測試不得依賴它，
// 也不得把任何真詞（含編碼後的形式）寫進這支檔。假詞是刻意造的無意義字串，不是真詞的變形。
const FAKE_TERM = 'quokkaplinthfixture';
const FAKE_TERM_HASH = require('node:crypto').createHash('sha256').update(FAKE_TERM, 'utf8').digest('hex');
const FAKE_TERM_HASHES = new Set([FAKE_TERM_HASH]);
const FAKE_TERMS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-redline-terms-'));
const FAKE_TERMS_FILE = path.join(FAKE_TERMS_DIR, 'terms.fixture.json');
fs.writeFileSync(FAKE_TERMS_FILE, JSON.stringify({ hashes: [FAKE_TERM_HASH] }), 'utf8');
process.on('exit', () => fs.rmSync(FAKE_TERMS_DIR, { recursive: true, force: true }));

// 掃描根一律用明示參數交給腳本；ambient IP_SCAN_ROOT 先清掉，要測繼承行為的測項自己塞回去。
// 詞表預設帶假詞 fixture；terms=null 表示不帶 --terms，terms='' 表示帶了旗標卻沒給檔。
function runScan(rootDir, { explicit = true, ambientRoot = null, terms = FAKE_TERMS_FILE } = {}) {
  const env = { ...process.env };
  delete env.IP_SCAN_ROOT;
  if (ambientRoot !== null) {
    env.IP_SCAN_ROOT = ambientRoot;
  }
  const args = explicit ? [SCAN_SCRIPT, `--root=${rootDir}`] : [SCAN_SCRIPT];
  if (terms !== null) {
    args.push(`--terms=${terms}`);
  }
  const result = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

function readChecked(output) {
  const match = output.match(/files_checked=(\d+) lines_checked=(\d+)/);
  assert.ok(match, `輸出未帶 checked 計數: ${JSON.stringify(output)}`);
  return { files: Number(match[1]), lines: Number(match[2]) };
}

test('ip redline guard: zero files checked fails closed instead of printing PASS', () => {
  const roots = {
    clean: makeScanRoot({ 'readme.md': 'nothing sensitive here\n' }),
    dirty: makeScanRoot({ 'leak.md': `token: ${FAKE_TOKEN}\n` }),
    empty: makeScanRoot({}),
  };

  try {
    // 正向：有東西可掃且乾淨 → PASS，且 checked 計數必須是活的（>=1）。
    const clean = runScan(roots.clean);
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /^PASS /m);
    const cleanChecked = readChecked(clean.out);
    assert.equal(cleanChecked.files, 1);
    assert.ok(cleanChecked.lines >= 1, `lines_checked 應 >=1，實得 ${cleanChecked.lines}`);

    // 負向一（偵測力）：同一支腳本仍抓得到 redline，證明 PASS 不是因為它瞎了。
    const dirty = runScan(roots.dirty);
    assert.equal(dirty.code, 1, dirty.out);
    assert.match(dirty.out, /found private markers or token-shaped secrets/);
    assert.equal(readChecked(dirty.out).files, 1);

    // 負向二（本次修正的判準）：掃到 0 個檔時，零命中不得判過。
    const empty = runScan(roots.empty);
    assert.equal(readChecked(empty.out).files, 0);
    assert.notEqual(empty.code, 0, `checked 0 檔卻回 exit 0: ${empty.out}`);
    assert.equal(empty.code, 2, empty.out);
    assert.match(empty.out, /checked 0 files/);
    assert.doesNotMatch(empty.out, /^PASS /m);

    // 三態必須互不相同，否則三個 fixture 全綠也不證明有鑑別力。
    assert.deepEqual(
      [clean.code, dirty.code, empty.code],
      [0, 1, 2],
      '乾淨／命中／空掃三態的 exit code 必須可區分',
    );
  } finally {
    for (const root of Object.values(roots)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('ip redline guard: skipped directories are disclosed as unverified instead of hidden behind PASS', () => {
  // in-scope 有東西可掃（PASS 才有意義），out-of-scope 的 logs/ 裡放一顆真的會被抓到的 token。
  const scoped = makeScanRoot({ 'readme.md': 'nothing sensitive here\n' });
  fs.mkdirSync(path.join(scoped, 'logs'));
  fs.writeFileSync(path.join(scoped, 'logs', 'leak.md'), `token: ${FAKE_TOKEN}\n`, 'utf8');

  // 控制組：同一顆 token 放在射程內的子目錄 → 必須被抓到，證明上面的 PASS 是射程造成的，不是瞎了。
  const inScope = makeScanRoot({ 'readme.md': 'nothing sensitive here\n' });
  fs.mkdirSync(path.join(inScope, 'notlogs'));
  fs.writeFileSync(path.join(inScope, 'notlogs', 'leak.md'), `token: ${FAKE_TOKEN}\n`, 'utf8');

  // 對照組：整棵樹都在射程內 → 不得有任何「未驗」揭露，否則揭露行變成每次都印的噪音。
  const noSkip = makeScanRoot({ 'readme.md': 'nothing sensitive here\n' });

  try {
    const skipped = runScan(scoped);
    assert.equal(skipped.code, 0, skipped.out);
    assert.match(skipped.out, /^PASS /m);
    // 本次修正的判準：射程外的目錄要對帳實際目錄樹、逐個具名，並在 checked 計數裡留下分母。
    assert.match(skipped.out, /skipped_dirs=1\b/, `PASS 未揭露射程外目錄數: ${skipped.out}`);
    assert.match(
      skipped.out,
      /counted as unverified \(not as clean\): logs$/m,
      `PASS 未具名射程外目錄: ${skipped.out}`,
    );

    const caught = runScan(inScope);
    assert.equal(caught.code, 1, caught.out);
    assert.match(caught.out, /notlogs\/leak\.md:\d+ \[secret-token\]/);

    const clean = runScan(noSkip);
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /skipped_dirs=0\b/, clean.out);
    assert.doesNotMatch(clean.out, /counted as unverified/, `射程全覆蓋時不該印揭露行: ${clean.out}`);
  } finally {
    for (const root of [scoped, inScope, noSkip]) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

// 直接 require 正式腳本匯出的函式，讓測試驗的是產品碼本身的判準。
const scanModule = require(SCAN_SCRIPT);

test('ip redline guard: an inherited scan root without --root fails closed instead of scanning it', () => {
  const wrongTree = makeScanRoot({ 'readme.md': 'nothing sensitive here\n' });
  const staleRoot = path.join(os.tmpdir(), 'ip-redline-stale-root-does-not-exist');

  try {
    // 主判準：只有繼承來的 IP_SCAN_ROOT、呼叫端沒宣告 --root → 拒掃。
    // 舊行為會直接吃下這個值、掃 fixture 樹、還因為 files_checked>=1 印出 PASS。
    const inherited = runScan(wrongTree, { explicit: false, ambientRoot: wrongTree });
    assert.equal(inherited.code, 5, inherited.out);
    assert.doesNotMatch(inherited.out, /^PASS /m, `繼承來的根不得產出通過證據: ${inherited.out}`);
    assert.match(inherited.out, /inherited IP_SCAN_ROOT=/);

    // 負向控制（證明拒的是「沒宣告」不是「有 ambient 值」）：同一個殘留值在明示參數在場時
    // 完全不參與判斷，掃的是 --root 指的那棵樹。
    const explicit = runScan(wrongTree, { ambientRoot: staleRoot });
    assert.equal(explicit.code, 0, explicit.out);
    assert.match(explicit.out, /^PASS /m);
    assert.equal(readChecked(explicit.out).files, 1);

    // 旗標在場但沒帶目錄 ＝ 參數沒填好，不得退化成 repo root。
    const emptyFlag = runScan('', { ambientRoot: null });
    assert.equal(emptyFlag.code, 5, emptyFlag.out);
    assert.match(emptyFlag.out, /--root was given without a directory/);

    // 三個 rc 要跟既有四態分得開，否則「根拿不到」在 rc 層等同「掃到了」。
    assert.ok(![0, 1, 2, 3, 4].includes(inherited.code), `root 拒絕態的 rc 撞到既有態: ${inherited.code}`);
  } finally {
    fs.rmSync(wrongTree, { recursive: true, force: true });
  }
});

test('ip redline guard: an unusable term list exits 6 and a refused root exits 5 before terms are read', () => {
  const root = makeScanRoot({ 'readme.md': 'nothing sensitive here\n' });
  const badTerms = path.join(FAKE_TERMS_DIR, 'invalid.fixture.json');
  fs.writeFileSync(badTerms, JSON.stringify({ hashes: ['not-a-sha256'] }), 'utf8');
  const missingTerms = path.join(FAKE_TERMS_DIR, 'does-not-exist.json');

  try {
    // 正向對照：同一棵樹帶可用的假詞 fixture → PASS，證明下面的 6 是詞表造成的。
    const ok = runScan(root);
    assert.equal(ok.code, 0, ok.out);

    // code 6：詞表缺檔／格式錯／旗標沒帶檔，一律連掃都不掃，不得印 PASS。
    const cases = [
      { label: 'missing', terms: missingTerms, reason: /reason=terms_file_missing/ },
      { label: 'invalid', terms: badTerms, reason: /reason=terms_file_invalid/ },
      { label: 'empty flag', terms: '', reason: /reason=empty_explicit_terms/ },
    ];
    for (const entry of cases) {
      const run = runScan(root, { terms: entry.terms });
      assert.equal(run.code, 6, `${entry.label}: ${run.out}`);
      assert.match(run.out, entry.reason, run.out);
      assert.match(run.out, /private term matching was not executed/);
      assert.doesNotMatch(run.out, /^PASS /m);
      assert.doesNotMatch(run.out, /files_checked=/, `${entry.label}: 拒掃卻有掃描計數`);
    }

    // code 5 先於 code 6：根拿不到時，詞表再壞也回 5——根是第一道判準。
    const emptyRoot = runScan('', { terms: missingTerms });
    assert.equal(emptyRoot.code, 5, emptyRoot.out);
    assert.match(emptyRoot.out, /--root was given without a directory/);
    const inherited = runScan(root, { explicit: false, ambientRoot: root, terms: badTerms });
    assert.equal(inherited.code, 5, inherited.out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(badTerms, { force: true });
  }
});

test('ip redline guard: resolveRootDir names every branch and never reads ambient state as a declaration', () => {
  // 明示旗標 → 用它，且殘留的 ambient 值不參與判斷。
  const explicit = scanModule.resolveRootDir(['--root=/tmp/x'], { IP_SCAN_ROOT: '/tmp/stale' });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.reason, 'explicit_flag');
  assert.equal(explicit.root, path.resolve('/tmp/x'));

  // 只有繼承值、沒有旗標 → fail closed，且事由與繼承來的值都要具名。
  const inherited = scanModule.resolveRootDir([], { IP_SCAN_ROOT: '/tmp/stale' });
  assert.equal(inherited.ok, false);
  assert.equal(inherited.reason, 'inherited_root_without_flag');
  assert.equal(inherited.root, null);
  const refusal = scanModule.refuseRootVerdict(inherited);
  assert.equal(refusal.code, 5);
  assert.match(refusal.lines[0], /IP_SCAN_ROOT=/);

  // 旗標在場但沒帶目錄的三種寫法都算「參數沒填好」。
  for (const argv of [['--root'], ['--root='], ['--root=   ']]) {
    const empty = scanModule.resolveRootDir(argv, {});
    assert.equal(empty.ok, false, `${JSON.stringify(argv)} 應判參數沒填好`);
    assert.equal(empty.reason, 'empty_explicit_root');
  }

  // 兩者都沒有 → 預設 repo root，而它只從 __dirname 推導、不含 ambient 成分。
  const fallback = scanModule.resolveRootDir([], {});
  assert.equal(fallback.ok, true);
  assert.equal(fallback.reason, 'default_repo_root');
  assert.equal(fallback.root, ROOT_DIR);
  // 空字串／全空白的 ambient 值不是宣告，不得把預設路徑擠掉。
  for (const blank of ['', '   ']) {
    assert.equal(scanModule.resolveRootDir([], { IP_SCAN_ROOT: blank }).reason, 'default_repo_root');
  }
});

test('ip redline guard: a read error is its own state and never swallows the scan summary', () => {
  const roots = [];
  const newRoot = (files) => {
    const root = makeScanRoot(files);
    roots.push(root);
    return root;
  };

  try {
    const root = newRoot({ 'readme.md': 'nothing sensitive here\n' });
    fs.mkdirSync(path.join(root, 'sub'));

    // 真實 fs 錯誤、不是注入的假物件：對目錄 readFileSync 在 win32 與 POSIX 都拋 EISDIR。
    const counters = { files_checked: 0, lines_checked: 0, binary_skipped: 0, read_errors: [] };
    const findings = scanModule.scanFile(path.join(root, 'sub'), root, counters);
    assert.deepEqual(findings, [], '讀不到的檔不得偽造成命中');
    assert.equal(counters.files_checked, 0, '讀失敗的檔不得被算進 checked');
    assert.equal(counters.read_errors.length, 1);
    assert.equal(counters.read_errors[0].file, 'sub');
    assert.match(counters.read_errors[0].code, /^E[A-Z]+$/, `errno 應具名: ${counters.read_errors[0].code}`);

    // 收尾沒被吞掉：判決仍帶得出 checked 計數與具名事由。
    const base = { files_checked: 1, lines_checked: 1, binary_skipped: 0, read_errors: [] };
    const broken = scanModule.decideExit({ ...base, findings: [], read_errors: counters.read_errors }, root);
    assert.equal(broken.code, 3);
    assert.match(broken.lines[0], /could not read 1 file\(s\)/);
    assert.match(broken.lines[0], /files_checked=1 lines_checked=1 binary_skipped=0 read_errors=1/);
    assert.match(broken.lines[1], /^sub \[read-error\] E[A-Z]+: /);

    // 四態的 exit code 必須互不相同，否則「掃壞了」在 rc 層等同「掃到了」。
    const clean = scanModule.decideExit({ ...base, findings: [] }, root);
    const dirty = scanModule.decideExit(
      { ...base, findings: [{ file: 'leak.md', line: 1, id: 'secret-token', match: '<redacted secret pattern>' }] },
      root,
    );
    const empty = scanModule.decideExit({ ...base, files_checked: 0, findings: [] }, root);
    assert.deepEqual(
      [clean.code, dirty.code, empty.code, broken.code],
      [0, 1, 2, 3],
      '乾淨／命中／空掃／讀不到四態的 exit code 必須可區分',
    );

    // 遮蔽能力要有可跑測試：偵測器抓到 token 之後，輸出不得把 token 原文再吐一次。
    const leaked = runScan(newRoot({ 'leak.md': `token: ${FAKE_TOKEN}\n` }));
    assert.equal(leaked.code, 1, leaked.out);
    assert.ok(!leaked.out.includes(FAKE_TOKEN), `偵測器輸出洩漏了它抓到的 token: ${leaked.out}`);
    assert.match(leaked.out, /<redacted secret pattern>/);
  } finally {
    for (const root of roots) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('ip redline guard: an empty allowlist scope or pattern never becomes match-all', () => {
  const LEAK_LINE = `token: ${FAKE_TOKEN}`;
  const REAL = { file: null, regex: /token: gh/, reason: '對照組：填好的條目確實會豁免' };

  // 正向對照：條目填好時豁免真的生效——證明後面的 false 不是因為 isAllowed 整支瞎了。
  assert.equal(scanModule.isAllowed('leak.md', LEAK_LINE, [REAL]), true);
  assert.equal(scanModule.isUsableAllowEntry(REAL), true);

  // 每一種空值／空 wildcard 都必須走拒絕分支（不匹配），而不是放行全部。
  const rejected = {
    'empty pattern': { file: null, regex: new RegExp('') },
    'literal empty regex': { file: null, regex: /(?:)/ },
    'dot-star wildcard': { file: null, regex: /.*/ },
    'empty file scope': { file: '', regex: /token: gh/ },
    'blank file scope': { file: '   ', regex: /token: gh/ },
    'missing regex': { file: null },
    'string instead of regex': { file: null, regex: 'token: gh' },
  };
  for (const [label, entry] of Object.entries(rejected)) {
    assert.equal(scanModule.isUsableAllowEntry(entry), false, `${label} 不該被當成可用條目`);
    assert.equal(scanModule.isAllowed('leak.md', LEAK_LINE, [entry]), false, `${label} 被當成 match-all 放行`);
    // 壞條目不得連帶把同一份清單裡填好的條目一起廢掉。
    assert.equal(scanModule.isAllowed('leak.md', LEAK_LINE, [entry, REAL]), true, `${label} 汙染了同清單的好條目`);
  }

  // scope 的三態要可區分：null＝全檔、對得上的檔名＝該檔、對不上的檔名＝不匹配。
  assert.equal(scanModule.isAllowed('other.md', LEAK_LINE, [{ file: 'leak.md', regex: /token: gh/ }]), false);
  assert.equal(scanModule.isAllowed('leak.md', LEAK_LINE, [{ file: 'leak.md', regex: /token: gh/ }]), true);

  // 正式清單自己必須全數合規，否則線上那份就是壞的。
  for (const entry of scanModule.ALLOWLIST) {
    assert.equal(scanModule.isUsableAllowEntry(entry), true, `正式白名單有不合規條目: ${entry.reason}`);
  }

  // 端到端：壞條目不得讓真的 redline 靜默消失。
  const root = makeScanRoot({ 'leak.md': `${LEAK_LINE}\n` });
  try {
    const leaked = runScan(root);
    assert.equal(leaked.code, 1, leaked.out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ip redline guard: an empty predicate list is refused at startup, not scanned into a fake PASS', () => {
  const GOOD = { id: 'good', regex: /token: gh/ };

  // 正向對照：線上那兩份清單自己必須合規且不觸發警告，否則後面的 false 只是整支判準瞎了。
  const live = scanModule.checkListPredicates();
  assert.equal(live.ok, true, '正式偵測清單判成不可用');
  assert.equal(live.usable_patterns, scanModule.REDLINE_PATTERNS.length);
  assert.equal(live.usable_allow, scanModule.ALLOWLIST.length);
  assert.deepEqual(live.warnings, [], `正式清單不該有啟動警告: ${live.warnings}`);

  // 偵測清單這一側：空清單與「宣告了但一條可用的都沒有」都要走拒絕分支。
  const refused = {
    'empty list': [],
    'not an array': null,
    'missing id': [{ regex: /token: gh/ }],
    'blank id': [{ id: '   ', regex: /token: gh/ }],
    'string instead of regex': [{ id: 'bad', regex: 'token: gh' }],
    'null entry': [null],
  };
  for (const [label, patterns] of Object.entries(refused)) {
    const check = scanModule.checkListPredicates(patterns, [GOOD]);
    assert.equal(check.ok, false, `${label} 不該被當成可用的偵測清單`);
    assert.equal(check.usable_patterns, 0, `${label} 的 usable 計數對不上`);
    // 壞條目不得連帶把同清單裡填好的條目一起廢掉。
    const mixed = scanModule.checkListPredicates([...(patterns || []), GOOD], [GOOD]);
    assert.equal(mixed.ok, true, `${label} 汙染了同清單的好條目`);
    assert.equal(mixed.usable_patterns, 1);
  }

  // 判準不可用時，一個檔都不准讀就得收手——「不等第一筆請求」講的就是這個順序。
  const root = makeScanRoot({ 'leak.md': `token: ${FAKE_TOKEN}\n` });
  try {
    const dead = scanModule.checkListPredicates([], scanModule.ALLOWLIST);
    const result = scanModule.scanTree(root, dead);
    assert.equal(result.files_checked, 0, '判準已空還去讀檔');
    assert.deepEqual(result.findings, []);
    const verdict = scanModule.decideExit(result, root);
    assert.equal(verdict.code, 4, JSON.stringify(verdict));
    assert.equal(verdict.stream, 'error');
    assert.match(verdict.lines[0], /^FAIL /);
    assert.match(verdict.lines[0], /refused before reading any file/);
    assert.match(verdict.lines[0], /usable_patterns=0\/0/, '拒絕訊息要講得出分母');

    // 正向對照：同一個 root 在判準健全時確實掃得到東西，證明 files_checked=0 是被拒絕擋下的。
    const alive = scanModule.scanTree(root);
    assert.ok(alive.files_checked >= 1, '健全判準下仍掃 0 個檔，對照組不成立');
    assert.equal(alive.findings.length, 1);

    // 五態的 exit code 必須互不相同，否則「判準空了」在 rc 層等同「掃到了」。
    const base = { files_checked: 1, lines_checked: 1, binary_skipped: 0, read_errors: [] };
    const codes = [
      scanModule.decideExit({ ...base, findings: [] }, root).code,
      scanModule.decideExit(
        { ...base, findings: [{ file: 'leak.md', line: 1, id: 'secret-token', match: '<redacted secret pattern>' }] },
        root,
      ).code,
      scanModule.decideExit({ ...base, files_checked: 0, findings: [] }, root).code,
      scanModule.decideExit(
        { ...base, findings: [], read_errors: [{ file: 'sub', code: 'EISDIR', message: 'is a directory' }] },
        root,
      ).code,
      verdict.code,
    ];
    assert.deepEqual(codes, [0, 1, 2, 3, 4], '乾淨／命中／空掃／讀不到／判準空五態的 exit code 必須可區分');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // 白名單這一側：空清單不擋掃描，但要在啟動時就具名警告，而且講得出分母。
  const emptyAllow = scanModule.checkListPredicates(scanModule.REDLINE_PATTERNS, []);
  assert.equal(emptyAllow.ok, true, '白名單空不該擋下掃描');
  assert.equal(emptyAllow.warnings.length, 1, JSON.stringify(emptyAllow.warnings));
  assert.match(emptyAllow.warnings[0], /^WARN /);
  assert.match(emptyAllow.warnings[0], /declared=0 usable=0/);

  // 宣告了兩條卻全被 fail closed 掉，是最該被吼出來的那一種空：declared 與 usable 對不上。
  // 每一條被拒都要單獨落帳（被拒原文＋具名理由），最後才是「一條都不剩」那句總結。
  const allBad = scanModule.checkListPredicates(scanModule.REDLINE_PATTERNS, [
    { file: '', regex: /token: gh/ },
    { file: null, regex: /.*/ },
  ]);
  assert.equal(allBad.usable_allow, 0);
  assert.equal(allBad.rejected_allow.length, 2, JSON.stringify(allBad.rejected_allow));
  assert.equal(allBad.rejected_allow[0].reason, 'file is an empty string (not a wildcard)');
  assert.match(allBad.rejected_allow[0].definition, /regex=\/token: gh\//);
  assert.equal(allBad.rejected_allow[1].reason, 'regex matches the empty string (match-all)');
  assert.equal(allBad.warnings.length, 3, JSON.stringify(allBad.warnings));
  assert.match(allBad.warnings[0], /^WARN .*entry #0 refused \(file is an empty string/);
  assert.match(allBad.warnings[2], /declared=2 usable=0/);

  // 部分被拒才是最容易靜默的那一種：usable_allow 仍 >0，總結那句不會響，
  // 所以被拒的那一條必須自己有一行帳，否則攔截率沒有分母。
  const partial = scanModule.checkListPredicates(scanModule.REDLINE_PATTERNS, [GOOD, { file: '' }]);
  assert.equal(partial.usable_allow, 1);
  assert.equal(partial.rejected_allow.length, 1);
  assert.equal(partial.rejected_allow[0].index, 1);
  assert.equal(partial.warnings.length, 1, JSON.stringify(partial.warnings));
  assert.match(partial.warnings[0], /entry #1 refused/);
  // 沒有任何一條被拒時，警告要真的是空的，否則警告本身沒有鑑別力。
  assert.deepEqual(scanModule.checkListPredicates(scanModule.REDLINE_PATTERNS, [GOOD]).warnings, []);

  // 被拒對象的原文要逐字落帳，摘要掉就對不回是哪一條。
  assert.equal(
    scanModule.describeAllowEntry({ file: 'docs/x.md', regex: /abc/i, reason: 'documented sample' }),
    'file="docs/x.md" regex=/abc/i reason="documented sample"',
  );
  assert.equal(scanModule.allowEntryRejectReason(GOOD), null);
  assert.equal(scanModule.allowEntryRejectReason(null), 'entry is not an object');
  assert.equal(scanModule.allowEntryRejectReason({ file: null }), 'regex is not a RegExp');
  assert.equal(
    scanModule.allowEntryRejectReason({ file: 7, regex: /abc/ }),
    'file is neither null nor a string',
  );
});

// --- (6) 落地類命令的 exit 0 必須綁「實際寫了什麼」的回讀 ---
// 直接 require 正式腳本匯出的函式（不抄一份判準到測試裡），避免測試與產品碼脫鉤。readBackArtifact
// 已在檔頭與 requestJson 一起 require 進來。

function makeArtifactRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'demo-artifact-'));
}

function catchMessage(fn) {
  try {
    fn();
  } catch (error) {
    return error.message;
  }
  return null;
}

test('demo readback: task reported done never counts as shipped without an artifact readback', () => {
  const root = makeArtifactRoot();
  const taskId = '11111111-2222-3333-4444-555555555555';
  const artifactPath = path.join(root, `${taskId}.result.json`);

  try {
    // 負向一：任務回 done 但檔根本沒寫 → 必須有錯，不得靜默放行。
    const missing = catchMessage(() => readBackArtifact(artifactPath, taskId));

    // 負向二：檔在但 0 bytes（寫入失敗最常見的殘骸形狀）。
    fs.writeFileSync(artifactPath, '');
    const empty = catchMessage(() => readBackArtifact(artifactPath, taskId));

    // 負向三：檔非空但不是合法 JSON（寫到一半被砍）。
    fs.writeFileSync(artifactPath, '{"task_id": ');
    const broken = catchMessage(() => readBackArtifact(artifactPath, taskId));

    // 負向四：合法 JSON 但內容對不上這次的任務（回讀到別人的 artifact）。
    fs.writeFileSync(
      artifactPath,
      JSON.stringify({ task_id: 'other-task', completed_at: '2026-09-01T00:00:00.000Z' }),
    );
    const mismatch = catchMessage(() => readBackArtifact(artifactPath, taskId));

    // 負向五：task_id 對得上但缺 completed_at → 存在＋非空仍不算完成。
    fs.writeFileSync(artifactPath, JSON.stringify({ task_id: taskId }));
    const incomplete = catchMessage(() => readBackArtifact(artifactPath, taskId));

    for (const [label, message] of Object.entries({ missing, empty, broken, mismatch, incomplete })) {
      assert.ok(message, `${label} 應該讓 demo 失敗，實際卻通過了`);
    }
    assert.match(missing, /no artifact was written/);
    assert.match(empty, /is empty \(0 bytes\)/);
    assert.match(broken, /not valid JSON/);
    assert.match(mismatch, /task_id mismatch/);
    assert.match(incomplete, /completed_at is missing/);

    // 五種失敗訊息必須互不相同，否則「有擋」不等於「擋得出是哪一種」。
    const messages = [missing, empty, broken, mismatch, incomplete];
    assert.equal(new Set(messages).size, messages.length, `失敗訊息無鑑別力: ${JSON.stringify(messages)}`);

    // 正向：真的寫好了才回讀成功，且回讀量測是活的（bytes = 實際位元組數）。
    const good = { task_id: taskId, completed_at: '2026-09-01T00:00:00.000Z', output: 'ok' };
    fs.writeFileSync(artifactPath, JSON.stringify(good));
    const receipt = readBackArtifact(artifactPath, taskId);
    assert.equal(receipt.completed_at, good.completed_at);
    assert.equal(receipt.bytes, Buffer.byteLength(JSON.stringify(good)));
    assert.ok(receipt.bytes > 0, 'bytes 應為實際位元組數');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- (7) 串流中途出錯要 signal 成 abort，不得回報 clean EOF ---
// 用裸 socket 當假伺服器，才能製造「送了 header、body 送一半就砍線」這種 http.createServer 做不出來的收場。
function withRawServer(handler, run) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer((sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      sock.on('error', () => {}); // 我們就是故意砍線，socket 這頭的 ECONNRESET 不該把測試打掛
      handler(sock);
    });
    server.listen(0, '127.0.0.1', async () => {
      let outcome;
      try {
        outcome = { ok: await run(server.address().port) };
      } catch (error) {
        outcome = { error };
      }
      // net.Server 沒有 closeAllConnections()（那是 http.Server 才有）：keep-alive 的連線會讓
      // server.close() 等不到回呼，測試就掛在收尾而不是判準上。手動把 socket 收乾淨。
      for (const sock of sockets) {
        sock.destroy();
      }
      server.close(() => (outcome.error ? reject(outcome.error) : resolve(outcome.ok)));
    });
  });
}

// 舊寫法只掛 'end'，而中途被砍的回應根本不發 'end'（node v22 實測只發 aborted/error/close），
// 所以 Promise 會永遠不 settle。這裡的 2 秒上限就是「不再無聲卡死」的判準本身。
async function settleWithin(promise, ms, label) {
  let timer;
  const verdict = await Promise.race([
    promise.then((value) => ({ kind: 'resolved', value }), (error) => ({ kind: 'rejected', error })),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'hung' }), ms);
    }),
  ]);
  clearTimeout(timer);
  assert.notEqual(verdict.kind, 'hung', `${label}: requestJson 在 ${ms}ms 內沒有 settle（等同無聲卡死）`);
  return verdict;
}

test('stream abort: 回應中途被砍要具名 reject，不得無聲卡死也不得當成 clean EOF', async () => {
  // A. 宣告 Content-Length 100 卻只送 10 bytes 就砍線
  const truncated = await withRawServer(
    (sock) => {
      sock.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n');
      sock.write('{"ok":true');
      setTimeout(() => sock.destroy(), 30);
    },
    (port) => settleWithin(requestJson(port, 'GET', '/api/health'), 2000, 'truncated'),
  );
  assert.equal(truncated.kind, 'rejected', '半截 body 不得被當成成功回應');
  assert.match(truncated.error.message, /aborted after 10 bytes/);
  assert.match(truncated.error.message, /GET \/api\/health/, '錯誤訊息要指得出是哪一個請求');

  // B. header 之後一個 body byte 都沒送就砍線 —— 舊寫法連 raw 都是空的，最像「乾淨結束」
  const zeroByte = await withRawServer(
    (sock) => {
      sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n');
      setTimeout(() => sock.destroy(), 30);
    },
    (port) => settleWithin(requestJson(port, 'GET', '/api/tasks'), 2000, 'zero-byte abort'),
  );
  assert.equal(zeroByte.kind, 'rejected', '零位元組的中斷不得回報成功');
  assert.match(zeroByte.error.message, /aborted after 0 bytes/);

  // C. 合法收尾但 body 是空的：這條走 'end'，舊寫法會 resolve({}) —— 正是「回報 clean EOF」
  const emptyBody = await withRawServer(
    (sock) => {
      sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
    },
    (port) => settleWithin(requestJson(port, 'GET', '/api/health'), 2000, 'empty body'),
  );
  assert.equal(emptyBody.kind, 'rejected', '空 body 不得折成 {} 當成功 JSON 回應');
  assert.match(emptyBody.error.message, /closed with an empty body/);

  // 三種收場的訊息必須互不相同，否則「有擋」不等於「擋得出是哪一種」。
  const messages = [truncated.error.message, zeroByte.error.message, emptyBody.error.message];
  assert.equal(new Set(messages).size, 3, `中斷訊息無鑑別力: ${JSON.stringify(messages)}`);

  // 正向對照：完整回應照樣 resolve，上面三條不是靠「全部都 reject」過關的。
  const good = await withRawServer(
    (sock) => {
      const payload = JSON.stringify({ ok: true, note: 'complete' });
      sock.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n`);
      sock.end(payload);
    },
    (port) => settleWithin(requestJson(port, 'GET', '/api/health'), 2000, 'complete body'),
  );
  assert.equal(good.kind, 'resolved', '完整回應不得被誤判成中斷');
  assert.deepEqual(good.value, { ok: true, note: 'complete' });

  // 錯誤碼路徑仍要吃 body 裡的具名 error，中斷處理沒有把它蓋掉。
  const failed = await withRawServer(
    (sock) => {
      const payload = JSON.stringify({ error: 'task not found' });
      sock.write(`HTTP/1.1 404 Not Found\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n`);
      sock.end(payload);
    },
    (port) => settleWithin(requestJson(port, 'GET', '/api/tasks/x'), 2000, 'http 404'),
  );
  assert.equal(failed.kind, 'rejected');
  assert.equal(failed.error.message, 'task not found');
});

// --- (8) 通過宣告的分母必須是實跑過的檢查，不是名目上的「doctor」 ---
const DOCTOR_SCRIPT = path.join(ROOT_DIR, 'scripts', 'doctor.js');

function runDoctor(args, env) {
  const result = spawnSync(process.execPath, [DOCTOR_SCRIPT, ...args], {
    cwd: ROOT_DIR,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}`, stdout: result.stdout };
}

function readDoctorCoverage(output) {
  const match = output.match(/checks_run=(\d+)\/(\d+) not_run=([^;)]*)/);
  assert.ok(match, `doctor 收尾未帶檢查分母: ${JSON.stringify(output)}`);
  return {
    ran: Number(match[1]),
    declared: Number(match[2]),
    not_run: match[3] === 'none' ? [] : match[3].split(','),
  };
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// --- (4) OpenAI 相容端點插槽 ---
function startFakeOpenAI(failureStatus) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push({ url: req.url, authorization: req.headers.authorization, taskId: req.headers['x-aiwff-task-id'], body });
      if (failureStatus && requests.length === 1) {
        res.writeHead(failureStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'intentional test failure' }));
        return;
      }
      const userText = (body.messages || []).map((m) => m.content).join('\n');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `分類：${/退款/.test(userText) ? 'refund' : 'other'}` }, finish_reason: 'stop' }],
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, requests });
    });
  });
}

function withOccupiedPort(run) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address();
      let outcome;
      try {
        outcome = { ok: await run(port) };
      } catch (error) {
        outcome = { error };
      }
      server.close(() => (outcome.error ? reject(outcome.error) : resolve(outcome.ok)));
    });
  });
}

test('doctor coverage: the pass line names how many checks actually ran, not the nominal "doctor"', async () => {
  // --json 建出來的 checks 是「這支腳本到底有幾項檢查」的唯一事實來源。
  const json = runDoctor(['--json'], {});
  const report = JSON.parse(json.stdout);
  const jsonIds = report.checks.map((check) => check.id);
  assert.ok(jsonIds.length >= 2, `--json 只回了 ${jsonIds.length} 項檢查，對照組不成立`);
  assert.equal(new Set(jsonIds).size, jsonIds.length, `--json 的 check id 有重複: ${jsonIds}`);

  // 正向：預設 text 模式在 PASS 時就要把分母印出來（挑一個沒人佔的 port，避免走到 WARN）。
  const passOut = runDoctor([], { PORT: String(await freePort()) });
  assert.match(passOut.out, /✓ Doctor passed/, passOut.out);
  const passed = readDoctorCoverage(passOut.out);

  // 分母漂移釘死：宣告的總數必須等於 --json 實際跑的檢查數。
  // 之後有人往 runJsonDoctor 加第 9 項卻忘了更新宣告清單，這一條會紅，而不是讓揭露靜默過時。
  assert.equal(
    passed.declared,
    jsonIds.length,
    `text 模式宣告的分母 ${passed.declared} 對不上 --json 的 ${jsonIds.length} 項檢查`,
  );

  // 分子與未涵蓋清單要湊得回分母，否則這個比值只是兩個無關的數字擺在一起。
  assert.equal(passed.ran + passed.not_run.length, passed.declared, JSON.stringify(passed));
  assert.ok(passed.ran >= 1 && passed.ran < passed.declared, `text 模式應覆蓋部分而非全部: ${JSON.stringify(passed)}`);

  // 未涵蓋的每一項都要是真的存在的檢查 id，不能是寫錯字的幽靈名字。
  for (const id of passed.not_run) {
    assert.ok(jsonIds.includes(id), `not_run 列了不存在的檢查 id: ${id}`);
  }

  // 具名點出這次修正最在意的那個缺口：攔 CLAUDE_BYPASS_APPROVALS 的 env_valid 預設不會跑，
  // 沒有這行揭露時，一個 ✓ 會被讀成「不安全旗標也驗過了」。
  assert.ok(passed.not_run.includes('env_valid'), `未涵蓋清單漏了 env_valid: ${JSON.stringify(passed)}`);

  // 分母要跟著每一種收尾走，不是只有 PASS 那行才帶：占住 port 讓它走 WARN。
  const warnOut = await withOccupiedPort(async (busyPort) => runDoctor([], { PORT: String(busyPort) }));
  assert.match(warnOut.out, /Doctor completed with warnings/, warnOut.out);
  const warned = readDoctorCoverage(warnOut.out);
  assert.deepEqual(warned, passed, 'WARN 收尾的分母與 PASS 不一致');

  // 鑑別力：PASS 與 WARN 是兩種真的不同的收場，不是同一句話被比對兩次。
  assert.notEqual(passOut.out, warnOut.out);
  assert.doesNotMatch(warnOut.out, /✓ Doctor passed/);
});

// --- (9) 狀態有歧義時不寫權威標記：磁碟上已有別人的終局判決就拒寫並具名診斷 ---
const MOCK_WORKER_SCRIPT = path.join(ROOT_DIR, 'examples', 'mock-worker', 'worker.js');
const ARTIFACTS_DIR = path.join(DATA_DIR, 'artifacts');

function runMockWorker(taskId) {
  const result = spawnSync(process.execPath, [MOCK_WORKER_SCRIPT, taskId], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  return { code: result.status, out: `${result.stdout || ''}${result.stderr || ''}` };
}

function fixtureTaskPath(taskId) {
  return path.join(TASKS_DIR, `${taskId}.json`);
}

function writeTaskFixture(taskId, status, extra = {}) {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const stamp = new Date().toISOString();
  const task = { id: taskId, title: `fixture ${taskId}`, instruction: 'noop', status, created_at: stamp, updated_at: stamp, ...extra };
  fs.writeFileSync(fixtureTaskPath(taskId), `${JSON.stringify(task, null, 2)}\n`);
  return task;
}

function readTaskFixture(taskId) {
  return JSON.parse(fs.readFileSync(fixtureTaskPath(taskId), 'utf8'));
}

test('mock worker: an authoritative status already on disk is never overwritten, the refusal is named', () => {
  const blockedId = 'fixture-terminal-owned-on-disk';
  const ambiguousId = 'fixture-status-unreadable';
  const okId = 'fixture-status-writable';
  const created = [blockedId, ambiguousId, okId];
  try {
    // daemon 的 timeout 路徑就是這樣落的：先把任務標成 blocked(timeout)、再砍 worker。
    // 這一棒若還活著跑完，舊行為會把別人的終局判決蓋成 done——而且行程內的
    // terminalStatusOwner 在新行程裡是 null，看不到磁碟上已經有人擁有。
    const before = writeTaskFixture(blockedId, 'blocked', { blocked_reason: 'timeout' });
    const refused = runMockWorker(blockedId);
    assert.notEqual(refused.code, 0, `拒寫權威標記時必須非零收場: ${JSON.stringify(refused)}`);
    assert.match(refused.out, /terminal_status_owned_on_disk/, refused.out);
    assert.match(refused.out, new RegExp(`${blockedId} is already blocked on disk`), refused.out);
    // 拒絕要帶著具名理由回到呼叫端，不是一個 null deref 的 TypeError。
    assert.match(refused.out, /status_write_refused/, refused.out);
    assert.doesNotMatch(refused.out, /Cannot read propert/, refused.out);
    // 最硬的證據：磁碟上那份判決一個欄位都沒被動到（連 updated_at 都沒刷新）。
    assert.deepEqual(readTaskFixture(blockedId), before, '磁碟上的 blocked 判決被覆寫了');
    assert.equal(fs.existsSync(path.join(ARTIFACTS_DIR, `${blockedId}.result.json`)), false);

    // 判不出來也算歧義：status 欄空著時不得當成「沒人擁有」而放行覆寫。
    const ambiguousBefore = writeTaskFixture(ambiguousId, '');
    const ambiguous = runMockWorker(ambiguousId);
    assert.notEqual(ambiguous.code, 0, JSON.stringify(ambiguous));
    assert.match(ambiguous.out, /unreadable\(missing_status\)/, ambiguous.out);
    assert.deepEqual(readTaskFixture(ambiguousId), ambiguousBefore);

    // 鑑別力：沒有歧義的 pending 任務照跑到 done，這條閘不是把 worker 一律鎖死。
    writeTaskFixture(okId, 'pending');
    const shipped = runMockWorker(okId);
    assert.equal(shipped.code, 0, shipped.out);
    assert.doesNotMatch(shipped.out, /terminal_status_owned_on_disk/, shipped.out);
    assert.equal(readTaskFixture(okId).status, 'done');
    assert.equal(fs.existsSync(path.join(ARTIFACTS_DIR, `${okId}.result.json`)), true);
  } finally {
    for (const id of created) {
      fs.rmSync(fixtureTaskPath(id), { force: true });
      fs.rmSync(path.join(TASKS_DIR, `${id}.progress.jsonl`), { force: true });
      fs.rmSync(path.join(ARTIFACTS_DIR, `${id}.result.json`), { force: true });
    }
  }
});

// --- (10) 健康紅燈要落存失敗原因與時戳，不是只翻一個 exit code ---
const HEALTH_RECORD_PATH = path.join(DATA_DIR, 'health', 'last-run.json');

function runDoctorAndReadHealth(args, env) {
  // 先砍掉舊記錄，這樣「檔案在」本身就證明是這一輪寫的，不是上一輪留下來的。
  fs.rmSync(HEALTH_RECORD_PATH, { force: true });
  const run = runDoctor(args, env);
  assert.ok(fs.existsSync(HEALTH_RECORD_PATH), `doctor 收尾沒落存健康記錄: ${run.out}`);
  return { run, record: JSON.parse(fs.readFileSync(HEALTH_RECORD_PATH, 'utf8')) };
}

test('doctor health record: a red verdict persists the named reason and a UTC timestamp, not just the exit code', async () => {
  const before = Date.now();

  // 紅燈：CLAUDE_BYPASS_APPROVALS=1 會讓 env_valid 翻紅，而且帶著具名 rule。
  const red = runDoctorAndReadHealth(['--json'], { CLAUDE_BYPASS_APPROVALS: '1' });
  assert.notEqual(red.run.code, 0, `不安全旗標下應收非零: ${red.run.out}`);
  assert.equal(red.record.ok, false, JSON.stringify(red.record));
  assert.equal(red.record.mode, 'json');

  // 時戳要是 UTC 帶 Z、而且真的是這一輪寫的，不是抄來的字串。
  assert.match(red.record.checked_at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/, red.record.checked_at);
  const stamp = Date.parse(red.record.checked_at);
  assert.ok(stamp >= before && stamp <= Date.now() + 1000, `checked_at 不在本輪窗口內: ${red.record.checked_at}`);

  // 核心：讀記錄的人要看得出「哪一項紅、哪條規則觸發的」，而不是只拿到一個布林值。
  const envFailure = red.record.failures.find((item) => item.id === 'env_valid');
  assert.ok(envFailure, `紅燈記錄沒點名 env_valid: ${JSON.stringify(red.record.failures)}`);
  assert.ok(envFailure.rule_ids.includes('env.unsafe_flag'), JSON.stringify(envFailure));
  assert.match(envFailure.detail, /CLAUDE_BYPASS_APPROVALS/, envFailure.detail);

  // 恢復後要覆寫，否則磁碟上那份過期的紅會被下一個讀的人當現況——
  // 那等於把「只翻旗標」的毛病原封不動搬進檔案裡。
  const after = runDoctorAndReadHealth(['--json'], { CLAUDE_BYPASS_APPROVALS: '0' });
  assert.equal(
    after.record.failures.some((item) => item.id === 'env_valid'),
    false,
    `旗標移除後記錄還留著舊的 env_valid 紅燈: ${JSON.stringify(after.record.failures)}`,
  );
  assert.ok(Date.parse(after.record.checked_at) >= stamp, '記錄的時戳沒有跟著這一輪往前走');

  // text 模式也要落存，而且要把分母一起帶進記錄：沒有它，一筆 ok:true 會被讀成「八項全過」，
  // 而 text 模式其實只跑得動三項。
  const text = runDoctorAndReadHealth([], { PORT: String(await freePort()) });
  assert.match(text.run.out, /✓ Doctor passed/, text.run.out);
  assert.equal(text.record.mode, 'text');
  assert.equal(text.record.ok, true, JSON.stringify(text.record));
  assert.deepEqual(text.record.failures, []);
  assert.ok(text.record.coverage, `text 模式的健康記錄沒帶分母: ${JSON.stringify(text.record)}`);
  assert.equal(text.record.coverage.ran, 3, JSON.stringify(text.record.coverage));
  assert.ok(
    text.record.coverage.ran < text.record.coverage.declared,
    `text 模式的分母應小於宣告總數: ${JSON.stringify(text.record.coverage)}`,
  );
  assert.ok(text.record.coverage.not_run.includes('env_valid'), JSON.stringify(text.record.coverage));
});

// --- (11) 截斷揭露 + 進度時間戳：這一包 API 之前零測試覆蓋，連入口都沒開 ---
// 分界說清楚：collect* 回「未切過的全量」，list* 回「切過上限的畫面用量」，
// 兩者分得開，dropped 才有分母。以下每條測的都是「上限砍掉的東西有沒有被誠實講出來」。
const INBOX_DIR = path.join(DATA_DIR, 'inbox');

function uniqueSuffix() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

test('truncationInfo: dropped 是實際計數；total 拿不到時回 null，不准拿 0 充數', () => {
  const { truncationInfo } = agentModule;

  const cut = truncationInfo(137, 50, 'events_list_cap', 50, '事件清單上限 50 筆');
  assert.equal(cut.truncated, true);
  assert.equal(cut.dropped, 87, JSON.stringify(cut));
  assert.equal(cut.total, 137);
  assert.equal(cut.limit, 50);
  assert.equal(cut.limit_name, 'events_list_cap');
  assert.equal(cut.reason, '事件清單上限 50 筆');

  const whole = truncationInfo(12, 12, 'events_list_cap', 50, 'r');
  assert.equal(whole.truncated, false);
  assert.equal(whole.dropped, 0, JSON.stringify(whole));

  // total 不可得、而且 returned 已經頂到上限 → 是「不知道有沒有被砍」，不是「沒被砍」。
  // 這裡如果退化成 false 或 dropped=0，畫面就會把一份可能缺資料的清單顯示成完整的。
  const unknownAtCap = truncationInfo(null, 50, 'events_list_cap', 50, 'r');
  assert.equal(unknownAtCap.truncated, null, JSON.stringify(unknownAtCap));
  assert.equal(unknownAtCap.dropped, null);
  assert.equal(unknownAtCap.total, null);

  // total 不可得但沒頂到上限 → 可以斷定不是上限砍的，這時 false 是真的。
  const unknownBelowCap = truncationInfo(undefined, 3, 'events_list_cap', 50, 'r');
  assert.equal(unknownBelowCap.truncated, false, JSON.stringify(unknownBelowCap));
  assert.equal(unknownBelowCap.dropped, null);
});

test('normalizeProgressLimit: 壞值一律退回 30，合法值收在 1..500，不讓 querystring 決定讀多大一份檔', () => {
  const { normalizeProgressLimit } = agentModule;
  assert.equal(normalizeProgressLimit(undefined), 30);
  assert.equal(normalizeProgressLimit(null), 30);
  assert.equal(normalizeProgressLimit(''), 30);
  assert.equal(normalizeProgressLimit('abc'), 30);
  assert.equal(normalizeProgressLimit(0), 30);
  assert.equal(normalizeProgressLimit(-5), 30);
  assert.equal(normalizeProgressLimit(1.5), 30);
  assert.equal(normalizeProgressLimit('50'), 50);
  assert.equal(normalizeProgressLimit(500), 500);
  assert.equal(normalizeProgressLimit(100000), 500);
});

test('parseProgressTs: 兩種寫入端格式都認得，認不出就回 null 而不是丟一個假時戳', () => {
  const { parseProgressTs } = agentModule;
  // appendProgressText 寫 ts（毫秒數）
  assert.equal(parseProgressTs(JSON.stringify({ ts: 1700000000000, text: 'x' })), 1700000000000);
  // mock worker 寫 at（ISO 字串）
  assert.equal(parseProgressTs(JSON.stringify({ at: '2026-09-17T06:00:00.000Z', message: 'x' })), Date.parse('2026-09-17T06:00:00.000Z'));
  // 認不出來的一律 null：時間軸寧可少畫一個點，也不要畫在錯的位置
  assert.equal(parseProgressTs(JSON.stringify({ at: 'not-a-date' })), null);
  assert.equal(parseProgressTs(JSON.stringify({ text: 'no timestamp' })), null);
  assert.equal(parseProgressTs('"plain string line"'), null);
  assert.equal(parseProgressTs('{ not json'), null);
  assert.equal(parseProgressTs(''), null);
});

test('readProgressEntries / countProgressLines: entries 切上限、count 數整份檔，兩個數字合起來才算得出 dropped', () => {
  const { readProgressEntries, countProgressLines, truncationInfo } = agentModule;
  fs.mkdirSync(TASKS_DIR, { recursive: true });

  const taskId = `trunc-probe-${uniqueSuffix()}`;
  const progressFile = path.join(TASKS_DIR, `${taskId}.progress.jsonl`);
  const total = 7;
  const lines = [];
  for (let i = 0; i < total; i += 1) {
    lines.push(JSON.stringify({ ts: 1700000000000 + i * 1000, text: `step ${i}` }));
  }
  // 中間夾一行空行：count 數的是「非空行」，空行不該把分母灌水。
  fs.writeFileSync(progressFile, `${lines.join('\n')}\n\n`);

  try {
    const entries = readProgressEntries(taskId, 3);
    assert.equal(entries.length, 3, JSON.stringify(entries));
    // 切的是尾巴（最近的 3 筆），不是頭
    assert.deepEqual(entries.map((e) => e.text), ['step 4', 'step 5', 'step 6']);
    assert.equal(entries[0].ts, 1700000000000 + 4000);

    // count 必須看整份檔，否則 dropped 永遠是 0——這正是截斷揭露最容易失效的地方
    assert.equal(countProgressLines(taskId), total);
    const info = truncationInfo(countProgressLines(taskId), entries.length, 'progress_load_cap', 3, 'r');
    assert.equal(info.truncated, true);
    assert.equal(info.dropped, 4, JSON.stringify(info));

    // limit 夠大時就沒有截斷，dropped 要真的是 0 而不是沿用上一次的值
    const all = readProgressEntries(taskId, 30);
    assert.equal(all.length, total);
    assert.equal(truncationInfo(countProgressLines(taskId), all.length, 'progress_load_cap', 30, 'r').dropped, 0);
  } finally {
    fs.rmSync(progressFile, { force: true });
  }

  // 不安全的 id 與不存在的檔都回 null（不是 [] / 0）：讓上層顯示「不可得」而不是「空的」
  assert.equal(readProgressEntries('../etc/passwd', 30), null);
  assert.equal(countProgressLines('../etc/passwd'), null);
  assert.equal(readProgressEntries(`missing-${uniqueSuffix()}`, 30), null);
  assert.equal(countProgressLines(`missing-${uniqueSuffix()}`), null);
});

test('collectInboxEvents: 回未切上限的全量並依 ts 新到舊排序，壞檔降級成具名 unreadable 而不是整趟炸掉', () => {
  const { collectInboxEvents, INBOX_LIST_CAP } = agentModule;
  fs.mkdirSync(INBOX_DIR, { recursive: true });

  const tag = uniqueSuffix();
  const written = [
    { name: `probe-${tag}-old.done.json`, body: JSON.stringify({ task_id: `probe-${tag}-old`, event: 'done', ts: 1700000000000 }) },
    { name: `probe-${tag}-new.done.json`, body: JSON.stringify({ task_id: `probe-${tag}-new`, event: 'done', ts: 1700000009000 }) },
    { name: `probe-${tag}-broken.done.json`, body: '{ not json' },
  ];
  for (const item of written) {
    fs.writeFileSync(path.join(INBOX_DIR, item.name), item.body);
  }

  try {
    const events = collectInboxEvents();
    const mine = events.filter((event) => String(event.file).includes(tag));
    assert.equal(mine.length, 3, JSON.stringify(mine));

    // 壞掉的那筆要被具名列出來，不能靜默消失——收件匣少一筆比報錯更難發現
    const broken = mine.find((event) => event.file === `probe-${tag}-broken.done.json`);
    assert.ok(broken, JSON.stringify(mine));
    assert.equal(broken.event, 'unreadable');
    assert.equal(broken.status, 'blocked');

    // 全量排序：新的在前
    const ordered = mine.map((event) => Number(event.ts) || Date.parse(event.timestamp || '') || 0);
    assert.deepEqual(ordered, [...ordered].sort((a, b) => b - a), JSON.stringify(ordered));

    // collect* 不切上限，切上限是 list* 的事；這裡釘住那條分界
    assert.equal(INBOX_LIST_CAP, 100);
    assert.ok(events.length >= mine.length);
  } finally {
    for (const item of written) {
      fs.rmSync(path.join(INBOX_DIR, item.name), { force: true });
    }
  }
});

test('collectTaskEvents: sinceMs 之前的不進來，回未切上限的全量並依 ts 舊到新排序', () => {
  const { collectTaskEvents, EVENT_LIST_CAP } = agentModule;
  fs.mkdirSync(TASKS_DIR, { recursive: true });

  const tag = uniqueSuffix();
  const base = 1700000000000;
  const rows = [
    { id: `evt-${tag}-a`, title: 'A', status: 'done', updated_at: new Date(base + 2000).toISOString(), summary: 'sa' },
    { id: `evt-${tag}-b`, title: 'B', status: 'running', updated_at: new Date(base + 1000).toISOString(), summary: 'sb' },
    { id: `evt-${tag}-stale`, title: 'S', status: 'done', updated_at: new Date(base - 5000).toISOString(), summary: 'ss' },
  ];
  const files = rows.map((row) => path.join(TASKS_DIR, `${row.id}.json`));
  rows.forEach((row, i) => fs.writeFileSync(files[i], JSON.stringify(row)));

  try {
    const events = collectTaskEvents(base);
    const mine = events.filter((event) => String(event.id).includes(tag));

    // sinceMs 是嚴格大於：base 之前的那筆不該出現
    assert.deepEqual(mine.map((event) => event.id), [`evt-${tag}-b`, `evt-${tag}-a`], JSON.stringify(mine));
    assert.equal(mine[0].ts, base + 1000);
    assert.equal(mine[1].status, 'done');
    assert.equal(mine[1].summary, 'sa');

    // 全量排序：舊到新（list* 才會 slice(-cap) 取尾巴，所以排序方向不能反）
    const ordered = events.map((event) => event.ts);
    assert.deepEqual(ordered, [...ordered].sort((a, b) => a - b));
    assert.equal(EVENT_LIST_CAP, 50);
  } finally {
    for (const file of files) {
      fs.rmSync(file, { force: true });
    }
  }
});

// --- (6) git metadata 射程：外洩不是只走檔案內容 ---
// 注入用的禁詞就是假詞 fixture（runScan 預設帶 --terms 指向它），不用任何真詞或真詞的編碼形式。
const REDLINE_WORD = FAKE_TERM;
const CLEAN_NAME = 'aiwff-runtime maintainer';
const CLEAN_EMAIL = 'maintainer@example.invalid';

function makeGitScanRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ip-redline-git-')));
  const git = (...args) => {
    const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} 失敗: ${res.stderr}`);
    return res.stdout;
  };
  git('init', '-q');
  git('config', 'user.name', CLEAN_NAME);
  git('config', 'user.email', CLEAN_EMAIL);
  fs.writeFileSync(path.join(root, 'readme.md'), 'nothing sensitive here\n', 'utf8');
  git('add', '.');
  git('commit', '-q', '--no-verify', '-m', 'seed commit');
  return { root, git };
}

const GIT_AUTHOR_TEST = 'ip redline guard: commit authors, ref names and the current identity are inside the scan scope';
const GIT_SKIP_REASON = '這題一定要用 Git，但 PATH 裡沒有 git，所以只跳過這一題';
const gitProbe = spawnSync('git', ['--version'], { encoding: 'utf8' });
const gitMissing = Boolean(gitProbe.error) || gitProbe.status !== 0;
if (gitMissing) {
  process.stderr.write(`SKIP ${GIT_AUTHOR_TEST}: ${GIT_SKIP_REASON}\n`);
}

test(GIT_AUTHOR_TEST, gitMissing ? { skip: GIT_SKIP_REASON } : {}, () => {
  const { root, git } = makeGitScanRoot();
  try {
    // 正向對照：乾淨的 repo 要真的綠，而且 metadata 這一塊要有活的分母
    // （commits>=1），否則後面的紅只證明「有東西壞了」，不證明這道閘有鑑別力。
    const clean = runScan(root);
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /^PASS /m);
    assert.match(clean.out, /metadata_domain=git_metadata/);
    assert.match(clean.out, /metadata_hits=0/);
    const cleanMeta = scanModule.scanGitMetadata(root, FAKE_TERM_HASHES);
    assert.equal(cleanMeta.ok, true, JSON.stringify(cleanMeta));
    assert.equal(cleanMeta.commits_checked, 1);
    assert.ok(cleanMeta.refs_checked >= 3, `branch/tag/config 的分母不該是 ${cleanMeta.refs_checked}`);
    assert.deepEqual(cleanMeta.findings, []);

    // 四類 metadata 各自塞一個假命中證明會紅，還原後證明會綠。
    // 每一類都是獨立的載體：只補一類等於另外三類仍然無閘。
    const injections = [
      {
        label: 'commit author',
        scope: 'commit',
        field: 'author_name',
        inject: () => git('commit', '--amend', '--no-edit', '--no-verify', '--author', `${REDLINE_WORD} <x@example.invalid>`),
        restore: () => git('commit', '--amend', '--no-edit', '--no-verify', '--author', `${CLEAN_NAME} <${CLEAN_EMAIL}>`),
      },
      {
        label: 'commit email',
        scope: 'commit',
        field: 'author_email',
        inject: () => git('commit', '--amend', '--no-edit', '--no-verify', '--author', `${CLEAN_NAME} <${REDLINE_WORD}@example.invalid>`),
        restore: () => git('commit', '--amend', '--no-edit', '--no-verify', '--author', `${CLEAN_NAME} <${CLEAN_EMAIL}>`),
      },
      {
        label: 'branch name',
        scope: 'branch',
        field: 'name',
        inject: () => git('branch', `feat/${REDLINE_WORD}-probe`),
        restore: () => git('branch', '-D', `feat/${REDLINE_WORD}-probe`),
      },
      {
        label: 'tag name',
        scope: 'tag',
        field: 'name',
        inject: () => git('tag', `v0-${REDLINE_WORD}`),
        restore: () => git('tag', '-d', `v0-${REDLINE_WORD}`),
      },
      {
        label: 'current identity',
        scope: 'config',
        field: 'value',
        inject: () => git('config', 'user.name', REDLINE_WORD),
        restore: () => git('config', 'user.name', CLEAN_NAME),
      },
    ];

    for (const injection of injections) {
      injection.inject();
      const red = runScan(root);
      assert.equal(red.code, 1, `${injection.label} 塞了假命中卻沒紅: ${red.out}`);
      assert.match(red.out, /^FAIL /m);
      assert.doesNotMatch(red.out, /^PASS /m);

      const meta = scanModule.scanGitMetadata(root, FAKE_TERM_HASHES);
      const hit = meta.findings.find(
        (finding) => finding.scope === injection.scope && finding.field === injection.field,
      );
      assert.ok(hit, `${injection.label} 沒被具名指認: ${JSON.stringify(meta.findings)}`);
      assert.equal(hit.id, 'private-term-hash');
      assert.ok(hit.ref && hit.ref.trim() !== '', `${injection.label} 命中沒講是哪顆 commit／哪個 ref`);
      // 具名到 commit／ref 這一層才算「講得出是哪顆」，只說「有命中」等於要人自己去翻。
      assert.match(red.out, new RegExp(`git-metadata ${injection.scope}:`), red.out);

      injection.restore();
      const back = runScan(root);
      assert.equal(back.code, 0, `${injection.label} 還原後沒轉綠: ${back.out}`);
      assert.match(back.out, /metadata_hits=0/);
    }

    // HEAD 走不到的 ref 是「沒驗到」，不是「驗過且乾淨」：它一旦被 push 就整串上去。
    git('checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(root, 'side.md'), 'side branch file\n', 'utf8');
    git('add', '.');
    git('commit', '-q', '--no-verify', '-m', 'side commit');
    git('checkout', '-q', 'master');
    const withSide = scanModule.scanGitMetadata(root);
    assert.ok(
      withSide.unverified.some((entry) => entry.includes('side') && entry.includes('unreachable from HEAD')),
      `HEAD 走不到的 ref 沒被列成未驗: ${JSON.stringify(withSide.unverified)}`,
    );
    const disclosed = runScan(root);
    assert.equal(disclosed.code, 0, disclosed.out);
    assert.match(disclosed.out, /NOTE out of git-metadata scan scope, counted as unverified \(not as clean\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ip redline guard: an unreachable git metadata domain is warned, never silently counted as clean', () => {
  // 非 git checkout 的根：metadata 這一整塊沒驗到，要當場吼出來並在收尾講得出三態的哪一態。
  const root = makeScanRoot({ 'readme.md': 'nothing sensitive here\n' });
  try {
    const meta = scanModule.scanGitMetadata(root);
    assert.equal(meta.ok, false, JSON.stringify(meta));
    assert.equal(meta.commits_checked, 0);
    assert.deepEqual(meta.findings, []);

    const run = runScan(root);
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /WARN IP redline scan could not bind to the git metadata domain/);
    assert.match(run.out, /metadata_domain=unavailable:/);
    // 「沒掃」與「掃了、零命中」不得長得一樣：三態要在收尾那串計數裡分得開。
    assert.doesNotMatch(run.out, /metadata_domain=git_metadata/);
    const notScanned = scanModule.decideExit(
      { files_checked: 1, lines_checked: 1, binary_skipped: 0, read_errors: [], findings: [] },
      root,
    );
    assert.match(notScanned.lines[0], /metadata_domain=not_scanned/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- (12) 「卡住不恢復」與「只是慢」要是兩個具名判定，不是同一個 timeout ---
test('timeout kind: 一路吐字撞到總預算判 slow，無進展超標才判 stalled', () => {
  const { classifyTimeout, WORKER_STALL_IDLE_SEC } = agentModule;
  const budget = 600;
  assert.ok(WORKER_STALL_IDLE_SEC < budget, `門檻要小於預算才分得開: ${WORKER_STALL_IDLE_SEC}`);

  // 這一條就是缺陷本身：worker 從頭到尾穩定吐字、只是做不完，
  // 舊寫法只有一個 timeout（stuck_sec 還會一路長大）看起來跟真卡住一模一樣。
  assert.equal(classifyTimeout('streaming', 1, budget), 'slow');
  assert.equal(classifyTimeout('streaming', WORKER_STALL_IDLE_SEC - 1, budget), 'slow');
  // 無進展時間「超標」才判 stuck，門檻上是閉區間。
  assert.equal(classifyTimeout('streaming', WORKER_STALL_IDLE_SEC, budget), 'stalled');
  assert.equal(classifyTimeout('streaming', budget, budget), 'stalled');
});

test('timeout kind: 門檻被該 task 的預算夾住，短預算任務不會全部退化成 slow', () => {
  const { classifyTimeout, WORKER_STALL_IDLE_SEC } = agentModule;
  const shortBudget = 5;
  assert.ok(shortBudget < WORKER_STALL_IDLE_SEC);
  // 不夾住的話 idle 永遠達不到 120s，短預算任務的兩種卡法又會被壓回同一個名字。
  assert.equal(classifyTimeout('streaming', shortBudget, shortBudget), 'stalled');
  assert.equal(classifyTimeout('streaming', shortBudget - 3, shortBudget), 'slow');
});

test('timeout kind: 沒有進展管道就回 unknown，不准拿「我沒看」當「它卡住」', () => {
  const { classifyTimeout } = agentModule;
  // mock worker 是 stdio ignore，detach 後一個位元組都看不到；沒帶追蹤器的呼叫端同理。
  assert.equal(classifyTimeout('detached_no_stdio', 999, 600), 'unknown');
  assert.equal(classifyTimeout('unknown', 999, 600), 'unknown');
  // idle 量不到時（null）也不得猜，回 unknown。
  assert.equal(classifyTimeout('streaming', null, 600), 'unknown');
  assert.equal(classifyTimeout('streaming', undefined, 600), 'unknown');
});

test('phase tracker: idle_sec 跟著每個 chunk 歸零，stuck_sec 只認 phase 轉換', async () => {
  const tracker = agentModule.createWorkerPhaseTracker('spawn');
  tracker.enter('streaming');
  await sleep(1100);
  // 同 phase 再進來 = 又吐了一個 chunk：idle 歸零，但「進 streaming 多久了」不該被洗掉。
  tracker.enter('streaming');
  const snap = tracker.snapshot();
  assert.equal(snap.phase, 'streaming');
  assert.ok(snap.stuck_sec >= 1, `stuck_sec 應累積到 >=1: ${JSON.stringify(snap)}`);
  assert.equal(snap.idle_sec, 0, `idle_sec 應被最後一次進展歸零: ${JSON.stringify(snap)}`);
  // 兩個數字分得開，才有辦法判成 slow 而不是 stalled。
  assert.equal(agentModule.classifyTimeout(snap.phase, snap.idle_sec, 600), 'slow');
});

// --- (13) phase 要記成 span，時間軸不得有洞 ---
test('phase spans: 每段接著上一段開始，spawn 到 now 這條線沒有任何一秒沒歸屬', async () => {
  const tracker = agentModule.createWorkerPhaseTracker('spawn');
  await sleep(1100);
  tracker.enter('prompt_sent');
  await sleep(1100);
  tracker.enter('streaming');
  tracker.enter('streaming'); // 同 phase 再進來是「又吐一個 chunk」，不該多切一段
  await sleep(1100);
  const snap = tracker.snapshot();
  const spans = snap.phase_spans;
  const dump = JSON.stringify(spans);

  // 這一條就是缺陷本身：舊寫法只留「當下是 streaming、待了 1s」，
  // 前面那 2s 花在 spawn 還是 prompt_sent 完全讀不出來。
  assert.deepEqual(spans.map((s) => s.phase), ['spawn', 'prompt_sent', 'streaming'], dump);
  assert.equal(spans[0].start_sec, 0, dump);
  for (let i = 1; i < spans.length; i += 1) {
    // 無 gap 的定義：前一段的終點就是後一段的起點，逐字相等（不是「差不多」）。
    assert.equal(spans[i].start_sec, spans[i - 1].end_sec, `span ${i} 與前一段之間有洞: ${dump}`);
  }
  // 最後一段收在 snapshot 當下，而不是停在最後一次 enter——不然尾巴會缺一塊。
  assert.ok(spans[spans.length - 1].end_sec >= 3, dump);
  assert.equal(spans[spans.length - 1].phase, snap.phase, dump);
  // 各段長度加總 === 全長。這條擋的是另一種湊法：先把每段的毫秒長度各自 round
  // 再累加當邊界——0.6s+0.6s 會變成 1+1=2，全長卻只有 1，誤差一路往後漂。
  const covered = spans.reduce((sum, s) => sum + (s.end_sec - s.start_sec), 0);
  assert.equal(covered, spans[spans.length - 1].end_sec, `覆蓋總長對不上全長: ${dump}`);
});

test('phase spans: 同一毫秒內連換兩次 phase，零長段仍首尾相接不被吃掉', () => {
  const tracker = agentModule.createWorkerPhaseTracker('spawn');
  // 一個位元組都還沒回就連跳兩段：三段都是 0 秒，但三段都得在帳上。
  tracker.enter('prompt_sent');
  tracker.enter('streaming');
  const spans = tracker.snapshot().phase_spans;
  const dump = JSON.stringify(spans);
  assert.equal(spans.length, 3, dump);
  for (let i = 1; i < spans.length; i += 1) {
    assert.equal(spans[i].start_sec, spans[i - 1].end_sec, dump);
  }
  // 零長段被丟掉或邊界倒著長，時間軸就不是那次執行真正走過的路。
  for (const span of spans) {
    assert.ok(span.end_sec >= span.start_sec, dump);
  }
});

test('phase spans: 收據把時間軸算成一行字串，量不到就整個不寫', () => {
  const { formatPhaseSpans } = agentModule;
  assert.equal(
    formatPhaseSpans([
      { phase: 'spawn', start_sec: 0, end_sec: 3 },
      { phase: 'prompt_sent', start_sec: 3, end_sec: 5 },
      { phase: 'streaming', start_sec: 5, end_sec: 600 },
    ]),
    'spawn 0-3s > prompt_sent 3-5s > streaming 5-600s',
  );
  // 沒帶追蹤器的呼叫端（mock 那條 stdio ignore 的路）量不到 span：
  // 回 null 讓收據整個欄位不寫，空字串會讓「沒量到」看起來像「量到一條空的時間軸」。
  assert.equal(formatPhaseSpans(null), null);
  assert.equal(formatPhaseSpans([]), null);
});

test('phase spans: 時間軸欄位進得了 task schema，收據才落得了檔', () => {
  const { taskSchemaViolation } = agentModule;
  const base = {
    id: '11111111-2222-4333-8444-555555555556',
    title: 'phase spans fixture',
    instruction: 'x',
    status: 'blocked',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    blocked_reason: 'timeout',
    timeout_phase: 'streaming',
    timeout_kind: 'stalled',
  };
  // additionalProperties:false：欄位沒進 schema 的話整張 blocked 收據落不了檔。
  assert.equal(
    taskSchemaViolation({ ...base, timeout_phase_timeline: 'spawn 0-3s > streaming 3-600s' }),
    null,
  );
  // 空字串不是合法時間軸——真的量不到時應該連欄位都不要出現。
  assert.ok(taskSchemaViolation({ ...base, timeout_phase_timeline: '' }));
});

test('timeout kind: blocked 收據把 kind 寫進 task，schema 收得下這個欄位', () => {
  const { taskSchemaViolation } = agentModule;
  const base = {
    id: '11111111-2222-4333-8444-555555555555',
    title: 'timeout kind fixture',
    instruction: 'x',
    status: 'blocked',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    blocked_reason: 'timeout',
    timeout_phase: 'streaming',
    timeout_phase_stuck_sec: 600,
  };
  // 欄位沒進 schema 的話 additionalProperties:false 會讓整張 blocked 收據落不了檔。
  assert.equal(taskSchemaViolation({ ...base, timeout_kind: 'stalled', timeout_idle_sec: 600 }), null);
  assert.equal(taskSchemaViolation({ ...base, timeout_kind: 'slow', timeout_idle_sec: 1 }), null);
  assert.equal(taskSchemaViolation({ ...base, timeout_kind: 'unknown' }), null);
  assert.ok(taskSchemaViolation({ ...base, timeout_kind: 'probably_stuck' }));
});

test('openai_compatible provider: task is answered by the configured endpoint and written as artifact', async () => {
  resetDataDir();
  const fake = await startFakeOpenAI();
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    AIWFF_WORKER_PROVIDER: 'openai_compatible',
    AIWFF_OPENAI_BASE_URL: `http://127.0.0.1:${fake.port}/v1/`,
    AIWFF_OPENAI_MODEL: 'qwen3-32b-test',
    AIWFF_OPENAI_API_KEY: 'sk-test',
  });

  try {
    const settings = await requestJson(runtime.port, 'GET', '/api/settings');
    assert.equal(settings.worker_mode, 'openai_compatible');
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: '客服分類',
      instruction: '把這句分類：我要退款',
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['done', 'failed'], 10000);
    assert.equal(task.status, 'done', `task error: ${task.error}`);
    assert.equal(fake.requests.length, 1);
    assert.equal(fake.requests[0].url, '/v1/chat/completions');
    assert.equal(fake.requests[0].authorization, 'Bearer sk-test');
    assert.equal(fake.requests[0].taskId, created.id);
    assert.equal(fake.requests[0].body.model, 'qwen3-32b-test');
    assert.match(fake.requests[0].body.messages[1].content, /我要退款/);
    const artifact = fs.readFileSync(path.join(ROOT_DIR, task.artifact_path), 'utf8');
    assert.equal(artifact, '分類：refund\n');
  } finally {
    await stopDaemon(runtime.daemon);
    fake.server.close();
  }
});

test('openai_compatible provider: missing base_url/model fails clearly without calling anything', async () => {
  resetDataDir();
  const runtime = await startDaemon({
    MOCK_WORKER: '',
    AIWFF_WORKER_PROVIDER: 'openai_compatible',
    AIWFF_OPENAI_BASE_URL: '',
    AIWFF_OPENAI_MODEL: '',
    MAX_TASK_RETRIES: '2',
    RETRY_BACKOFF_MS: '10',
  });

  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: 'no config',
      instruction: 'should fail',
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['failed'], 10000);
    assert.equal(task.retry_count, 0);
    assert.match(task.error, /AIWFF_OPENAI_BASE_URL and AIWFF_OPENAI_MODEL are required/);
  } finally {
    await stopDaemon(runtime.daemon);
  }
});

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}

test('agy provider: only AIWFF_WORKER_PROVIDER=agy or ENABLE_AGY_WORKER turns it on; MOCK_WORKER wins', () => {
  const base = { AIWFF_WORKER_PROVIDER: undefined, ENABLE_AGY_WORKER: undefined, MOCK_WORKER: undefined, AGY_CMD: undefined };
  withEnv(base, () => assert.equal(agentModule.shouldUseAgyWorker(), false));
  withEnv({ ...base, AGY_CMD: 'agy' }, () => assert.equal(agentModule.shouldUseAgyWorker(), false));
  withEnv({ ...base, AIWFF_WORKER_PROVIDER: 'agy' }, () => assert.equal(agentModule.shouldUseAgyWorker(), true));
  withEnv({ ...base, ENABLE_AGY_WORKER: '1' }, () => assert.equal(agentModule.shouldUseAgyWorker(), true));
  withEnv({ ...base, AIWFF_WORKER_PROVIDER: 'agy', MOCK_WORKER: '1' }, () =>
    assert.equal(agentModule.shouldUseAgyWorker(), false),
  );
});

test('agy provider: AGY_MODEL set adds --model <value>; unset adds no --model', () => {
  const promptFile = path.join(DATA_DIR, 'workspaces', 'x', 'AGY_PROMPT.md');
  withEnv({ AGY_MODEL: 'gemini-test-model', AGY_SKIP_PERMISSIONS: undefined }, () => {
    const args = agentModule.buildAgyArgs(promptFile);
    const index = args.indexOf('--model');
    assert.ok(index >= 0, `--model missing: ${JSON.stringify(args)}`);
    assert.equal(args[index + 1], 'gemini-test-model');
    assert.ok(!args.includes('--dangerously-skip-permissions'));
  });
  withEnv({ AGY_MODEL: undefined, AGY_SKIP_PERMISSIONS: undefined }, () => {
    const args = agentModule.buildAgyArgs(promptFile);
    assert.ok(!args.includes('--model'), `unexpected --model: ${JSON.stringify(args)}`);
  });
  withEnv({ AGY_MODEL: '   ', AGY_SKIP_PERMISSIONS: '1' }, () => {
    const args = agentModule.buildAgyArgs(promptFile);
    assert.ok(!args.includes('--model'));
    assert.equal(args[0], '--dangerously-skip-permissions');
  });
});

test('agy provider: long prompt goes to a workspace file, not the command line', () => {
  ensureDirectoriesForAgyTest();
  const workerCwd = path.join(DATA_DIR, 'workspaces', 'agy-long-prompt-test');
  fs.mkdirSync(workerCwd, { recursive: true });
  const longInstruction = 'x'.repeat(40000);
  const task = { id: 'agy-long-prompt-test', title: 'long', instruction: longInstruction };
  const promptFile = agentModule.writeAgyPromptFile(task, workerCwd);
  assert.equal(path.dirname(promptFile), workerCwd);
  assert.ok(fs.readFileSync(promptFile, 'utf8').includes(longInstruction));
  const args = withEnv({ AGY_MODEL: undefined, AGY_SKIP_PERMISSIONS: undefined }, () => agentModule.buildAgyArgs(promptFile));
  const commandLine = args.join(' ');
  assert.ok(commandLine.length < 2000, `command line too long: ${commandLine.length}`);
  assert.ok(!commandLine.includes(longInstruction.slice(0, 100)));
  assert.ok(args[args.indexOf('-p') + 1].includes(promptFile));
  fs.rmSync(workerCwd, { recursive: true, force: true });
});

function findCsc() {
  const windowsDir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(windowsDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windowsDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

function fakeAgyRetryHalfProgram() {
  return `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const prompt = fs.readFileSync(path.join(process.cwd(), 'AGY_PROMPT.md'), 'utf8');
const marker = '\\u7D50\\u679C\\u8ACB\\u5BEB\\u5230: ';
const at = prompt.indexOf(marker);
if (at < 0) process.exit(3);
const rest = prompt.slice(at + marker.length);
const nl = rest.search(/\\r|\\n/);
const to = (nl < 0 ? rest : rest.slice(0, nl)).trim();
const counter = path.join(__dirname, 'attempts.txt');
let n = 0;
try { n = parseInt(fs.readFileSync(counter, 'utf8'), 10) || 0; } catch (_) {}
n += 1;
fs.writeFileSync(counter, String(n));
if (n === 1) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, 'HALF FROM ATTEMPT 1\\n');
  process.stderr.write('boom');
  process.exit(1);
}
process.exit(0);
`;
}

function fakeAgyRetryHalfCSharp() {
  return `using System;
using System.IO;
class FakeAgy {
  static int Main() {
    var prompt = File.ReadAllText(Path.Combine(Directory.GetCurrentDirectory(), "AGY_PROMPT.md"), new System.Text.UTF8Encoding(false));
    var marker = "\\u7D50\\u679C\\u8ACB\\u5BEB\\u5230: ";
    var at = prompt.IndexOf(marker);
    if (at < 0) return 3;
    var rest = prompt.Substring(at + marker.Length);
    var nl = rest.IndexOfAny(new char[] { '\\r', '\\n' });
    var target = (nl < 0 ? rest : rest.Substring(0, nl)).Trim();
    var counter = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "attempts.txt");
    var n = 0;
    if (File.Exists(counter)) int.TryParse(File.ReadAllText(counter), out n);
    n += 1;
    File.WriteAllText(counter, n.ToString(), new System.Text.UTF8Encoding(false));
    if (n == 1) {
      var parent = Path.GetDirectoryName(target);
      if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
      File.WriteAllText(target, "HALF FROM ATTEMPT 1\\n", new System.Text.UTF8Encoding(false));
      Console.Error.Write("boom");
      return 1;
    }
    return 0;
  }
}
`;
}

function fakeAgyProgram(mode) {
  if (mode === 'retry-half') return fakeAgyRetryHalfProgram();
  const writeStdout = mode === 'stdout'
    ? "process.stdout.write('STDOUT BODY ONLY\\n');"
    : (mode === 'done' ? "process.stdout.write('DONE: summary only\\n');" : '');
  const writeFile = mode === 'stdout'
    ? ''
    : `fs.mkdirSync(path.dirname(to), { recursive: true });
fs.writeFileSync(to, 'FULL RESULT BODY\\n');`;
  return `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const prompt = fs.readFileSync(path.join(process.cwd(), 'AGY_PROMPT.md'), 'utf8');
const marker = '\\u7D50\\u679C\\u8ACB\\u5BEB\\u5230: ';
const at = prompt.indexOf(marker);
if (at < 0) process.exit(3);
const rest = prompt.slice(at + marker.length);
const nl = rest.search(/\\r|\\n/);
const to = (nl < 0 ? rest : rest.slice(0, nl)).trim();
${writeFile}
${writeStdout}
`;
}

function fakeAgyCSharp(mode) {
  if (mode === 'retry-half') return fakeAgyRetryHalfCSharp();
  const writeStdout = mode === 'stdout'
    ? 'Console.Write("STDOUT BODY ONLY\\n");'
    : (mode === 'done' ? 'Console.Write("DONE: summary only\\n");' : '');
  const writeFile = mode === 'stdout'
    ? ''
    : `var parent = Path.GetDirectoryName(target);
    if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
    File.WriteAllText(target, "FULL RESULT BODY\\n", new System.Text.UTF8Encoding(false));`;
  return `using System;
using System.IO;
class FakeAgy {
  static int Main() {
    var prompt = File.ReadAllText(Path.Combine(Directory.GetCurrentDirectory(), "AGY_PROMPT.md"), new System.Text.UTF8Encoding(false));
    var marker = "\\u7D50\\u679C\\u8ACB\\u5BEB\\u5230: ";
    var at = prompt.IndexOf(marker);
    if (at < 0) return 3;
    var rest = prompt.Substring(at + marker.Length);
    var nl = rest.IndexOfAny(new char[] { '\\r', '\\n' });
    var target = (nl < 0 ? rest : rest.Substring(0, nl)).Trim();
    ${writeFile}
    ${writeStdout}
    return 0;
  }
}
`;
}

function writeFakeAgy(name, mode) {
  const binDir = path.join(DATA_DIR, 'test-bin', name);
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const source = path.join(binDir, 'fake-agy.cs');
    const exe = path.join(binDir, 'fake-agy.exe');
    fs.writeFileSync(source, fakeAgyCSharp(mode));
    const csc = findCsc();
    assert.ok(csc, 'csc.exe not found');
    const compiled = spawnSync(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${exe}`, source], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `${compiled.stdout || ''}\n${compiled.stderr || ''}`);
    return exe;
  }
  const script = path.join(binDir, 'fake-agy');
  fs.writeFileSync(script, fakeAgyProgram(mode));
  fs.chmodSync(script, 0o755);
  return script;
}

function writeAgyRenameBusyPreload() {
  const filePath = path.join(DATA_DIR, 'test-bin', 'agy-result-rename-busy.js');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    "'use strict';",
    "const fs = require('fs');",
    'const original = fs.renameSync;',
    'const counter = process.env.PROBE_EBUSY_COUNT;',
    'fs.renameSync = function (from, to) {',
    "  if (process.env.PROBE_EBUSY === '1' && /\\.result\\.md$/i.test(String(from)) && /artifacts/i.test(String(to))) {",
    '    if (counter) {',
    '      let n = 0;',
    "      try { n = parseInt(fs.readFileSync(counter, 'utf8'), 10) || 0; } catch (_) {}",
    '      fs.writeFileSync(counter, String(n + 1));',
    '    }',
    "    const error = new Error('EBUSY: resource busy or locked, rename (probe)');",
    "    error.code = 'EBUSY';",
    '    throw error;',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    '',
  ];
  fs.writeFileSync(filePath, lines.join('\n'));
  return filePath;
}

async function runFakeAgy(mode, extraEnv = {}) {
  resetDataDir();
  const agyCmd = writeFakeAgy(`agy-${mode}`, mode);
  const env = {
    MOCK_WORKER: '',
    AIWFF_WORKER_PROVIDER: 'agy',
    AGY_CMD: agyCmd,
    MAX_TASK_RETRIES: '0',
    RETRY_BACKOFF_MS: '10',
    ...extraEnv,
  };
  if (env.PROBE_EBUSY === '1') {
    const preload = writeAgyRenameBusyPreload().replace(/\\/g, '/');
    env.NODE_OPTIONS = `--require ${preload}`;
    env.PROBE_EBUSY_COUNT = path.join(DATA_DIR, 'test-bin', 'ebusy-count.txt');
  }
  const runtime = await startDaemon(env);
  try {
    const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
      title: `agy ${mode}`,
      instruction: 'write the workspace result',
      timeout_sec: 30,
    }, AUTH_HEADERS);
    const task = await waitForTaskStatus(runtime.port, created.id, ['done', 'failed', 'blocked'], 30000);
    const artifactPath = path.join(DATA_DIR, 'artifacts', `${created.id}.result.md`);
    const artifact = fs.existsSync(artifactPath) ? fs.readFileSync(artifactPath, 'utf8') : '';
    return { task, artifact, stderr: runtime.logs.stderr };
  } finally {
    await stopDaemon(runtime.daemon);
  }
}

test('agy keeps the workspace result when the process prints nothing', async () => {
  const { task, artifact, stderr } = await runFakeAgy('silent');
  assert.equal(task.status, 'done', `${task.error || ''}\n${stderr.slice(-500)}`);
  assert.equal(artifact, 'FULL RESULT BODY\n');
});

test('agy keeps the workspace result when stdout is only a DONE summary', async () => {
  const { task, artifact, stderr } = await runFakeAgy('done');
  assert.equal(task.status, 'done', `${task.error || ''}\n${stderr.slice(-500)}`);
  assert.equal(artifact, 'FULL RESULT BODY\n');
  assert.equal(artifact.includes('summary only'), false);
});

test('agy stdout becomes the artifact when no result file is written', async () => {
  const { task, artifact, stderr } = await runFakeAgy('stdout');
  assert.equal(task.status, 'done', `${task.error || ''}\n${stderr.slice(-500)}`);
  assert.equal(artifact, 'STDOUT BODY ONLY\n');
});

test('agy retry leaves the previous partial out of the result', async () => {
  const { task, artifact, stderr } = await runFakeAgy('retry-half', {
    MAX_TASK_RETRIES: '1',
    RETRY_BACKOFF_MS: '10',
  });
  assert.notEqual(task.status, 'done', `status=${task.status} artifact=${JSON.stringify(artifact)} error=${task.error || ''} stderr=${stderr.slice(-500)}`);
  assert.equal(task.status, 'failed');
  assert.equal(artifact, '');
  assert.equal(fs.readFileSync(path.join(DATA_DIR, 'test-bin', 'agy-retry-half', 'attempts.txt'), 'utf8').trim(), '2');
  const workspace = path.join(DATA_DIR, 'workspaces', task.id);
  const kept = fs.readdirSync(workspace).filter((name) => name.includes('.result.kept-'));
  assert.equal(kept.length, 1, fs.readdirSync(workspace).join(','));
  assert.equal(fs.readFileSync(path.join(workspace, kept[0]), 'utf8'), 'HALF FROM ATTEMPT 1\n');
  assert.equal(fs.existsSync(path.join(workspace, `${task.id}.result.md`)), false);
  const progress = fs.readFileSync(path.join(DATA_DIR, 'tasks', `${task.id}.progress.jsonl`), 'utf8');
  const texts = progress.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line).text);
  assert.ok(texts.some((text) => text.includes(kept[0])), texts.join('\n'));
});

test('agy result move failure is not a done summary', async () => {
  const { task, artifact, stderr } = await runFakeAgy('done', { PROBE_EBUSY: '1' });
  assert.notEqual(task.status, 'done', `status=${task.status} artifact=${JSON.stringify(artifact)} error=${task.error || ''} stderr=${stderr.slice(-500)}`);
  assert.equal(task.status, 'failed');
  assert.equal(artifact, '');
  const workspaceFile = path.join(DATA_DIR, 'workspaces', task.id, `${task.id}.result.md`);
  assert.equal(fs.readFileSync(workspaceFile, 'utf8'), 'FULL RESULT BODY\n');
  assert.match(task.error, /full text remains at/);
  assert.ok(task.error.includes(workspaceFile), task.error);
  assert.equal(fs.readFileSync(path.join(DATA_DIR, 'test-bin', 'ebusy-count.txt'), 'utf8').trim(), '6');
  assert.equal(String(task.error).includes('summary only'), false);
});

function ensureDirectoriesForAgyTest() {
  agentModule.ensureDirectories();
}

test('startup login lines: non-TTY output masks the token, TTY keeps the full link', () => {
  agentModule.initRuntimeToken();
  const fullUrl = agentModule.runtimeLoginUrl();
  const token = new URL(fullUrl).searchParams.get('token');
  const logLines = agentModule.startupLoginLines(false).join('\n');
  assert.ok(!logLines.includes(token), `token leaked into non-TTY startup output: ${logLines}`);
  assert.ok(logLines.includes(token.slice(0, 4)));
  assert.ok(logLines.includes(agentModule.LOGIN_URL_FILE));
  assert.ok(agentModule.startupLoginLines(true).join('\n').includes(fullUrl));
});


for (const status of [400, 401, 404, 408, 429, 503]) {
  test(`openai_compatible provider: HTTP ${status} classifies retry by status`, async () => {
    resetDataDir();
    const fake = await startFakeOpenAI(status);
    const runtime = await startDaemon({
      MOCK_WORKER: '',
      AIWFF_WORKER_PROVIDER: 'openai_compatible',
      AIWFF_OPENAI_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
      AIWFF_OPENAI_MODEL: 'test-model',
      MAX_TASK_RETRIES: '2',
      RETRY_BACKOFF_MS: '10',
    });
    try {
      const created = await requestJson(runtime.port, 'POST', '/api/tasks', {
        title: 'retry classification', instruction: 'respond',
      }, AUTH_HEADERS);
      const task = await waitForTaskStatus(runtime.port, created.id, ['done', 'failed'], 10000);
      const retryable = [408, 429, 503].includes(status);
      assert.equal(task.status, retryable ? 'done' : 'failed');
      assert.equal(fake.requests.length, retryable ? 2 : 1);
      assert.equal(task.retry_count, retryable ? 1 : 0);
      assert.match(retryable ? task.last_error : task.error, new RegExp(`HTTP ${status}:`));
    } finally {
      await stopDaemon(runtime.daemon);
      fake.server.close();
    }
  });
}

test.after(() => {
  if (teardownFailures.length === 0) return;
  const detail = teardownFailures.map((item) => item.line).join('\n');
  assert.fail(`teardown failures:\n${detail}`);
});
