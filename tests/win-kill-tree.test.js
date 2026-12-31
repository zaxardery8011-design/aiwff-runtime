require('./helpers/sandbox').enter();
// Windows：殺之前核對建立時間；沒有 csc 時走 taskkill 並留下路徑；管道讀取有期限。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');
const { removeOwnedTempDir } = require('../scripts/owned-temp');

const ROOT = path.resolve(__dirname, '..');
const WIN_REASON = '這題要 Windows 的命名管道或行程建立時間，這台不是 win32，所以跳過';

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function killPid(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch (_) {}
}

if (process.platform !== 'win32') {
  process.stderr.write(`SKIP win-kill-tree identity/no-csc/pipe: ${WIN_REASON}\n`);
}

test('win-kill-tree does not kill when the creation time does not match', { timeout: 60000, skip: process.platform === 'win32' ? false : WIN_REASON }, async () => {
  const agent = require(path.join(ROOT, 'agent', 'index.js'));
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  try {
    assert.ok(sleeper.pid);
    const creation = await agent.bindWinIdentity(sleeper.pid);
    assert.match(String(creation), /^\d+$/, `沒綁到建立時間: ${creation}`);
    sleeper.aiwffIdentity = Promise.resolve('1');
    const mismatched = await agent.killProcessTree(sleeper);
    assert.match(mismatched.record, /reason=creation/);
    assert.equal(mismatched.path, 'helper');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alive(sleeper.pid), true, '建立時間不符卻把行程殺掉了');
    sleeper.aiwffIdentity = Promise.resolve(creation);
    const matched = await agent.killProcessTree(sleeper);
    assert.match(matched.record, /path=helper/);
    assert.doesNotMatch(matched.record, /reason=creation/);
    const deadline = Date.now() + 3000;
    while (alive(sleeper.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(alive(sleeper.pid), false, '建立時間相符卻沒有殺掉');
  } finally {
    killPid(sleeper.pid);
  }
});

test('win-kill-tree without csc uses taskkill and says which path', { timeout: 30000, skip: process.platform === 'win32' ? false : WIN_REASON }, async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-nocsc-'));
  const outFile = path.join(emptyDir, 'result.json');
  const probe = path.join(emptyDir, 'probe.js');
  // Node 24 若在啟動當下把 SystemRoot 指到空目錄，會在 CSPRNG 直接中止（結束碼 134）。
  // 子行程的 TEMP 指到這個空目錄，就不會拿到先前編好的 helper。
  // 要殺的行程先拉起來，再只改 WINDIR。findCsc 先看 WINDIR，所以找不到 csc。
  // SystemRoot 留著，taskkill 才殺得掉；PATH 沒改，taskkill 還在 System32。
  fs.writeFileSync(probe, `
const fs = require('fs');
const { spawn } = require('child_process');
const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
process.env.WINDIR = ${JSON.stringify(emptyDir)};
const agent = require(${JSON.stringify(path.join(ROOT, 'agent', 'index.js'))});
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
setTimeout(async () => {
  const before = alive(sleeper.pid);
  const result = await agent.killProcessTree(sleeper);
  await new Promise((resolve) => setTimeout(resolve, 400));
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    before,
    after: alive(sleeper.pid),
    record: result && result.record,
    path: result && result.path,
    pid: sleeper.pid,
  }));
  process.exit(0);
}, 300);
`);
  const child = spawn(process.execPath, [probe], {
    env: { ...process.env, TEMP: emptyDir, TMP: emptyDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', () => {});
  const status = await new Promise((resolve) => child.on('close', resolve));
  try {
    assert.equal(status, 0, `no-csc probe exit ${status}; stderr=${stderr.slice(-500)}`);
    const result = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(result.before, true);
    assert.equal(result.after, false, `taskkill 沒有停掉行程: ${result.record}`);
    assert.equal(result.path, 'taskkill');
    assert.match(result.record, /reason=no-csc/);
    assert.match(stderr, /win-kill-tree path=taskkill/);
    assert.match(stderr, /reason=no-csc/);
    killPid(result.pid);
  } finally {
    removeOwnedTempDir(emptyDir, 'aiwff-nocsc-');
  }
});

test('pipe read deadline does not block the event loop', { timeout: 5000, skip: process.platform === 'win32' ? false : WIN_REASON }, async () => {
  const pipePath = `\\\\.\\pipe\\aiwff-deadline-${process.pid}-${Date.now()}`;
  const serverProc = spawn(process.execPath, ['-e', `
const net = require('net');
const server = net.createServer((socket) => { socket.on('error', () => {}); });
server.listen(process.env.AIWFF_PIPE, () => { process.stdout.write('up\\n'); });
`], {
    env: { ...process.env, AIWFF_PIPE: pipePath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let socket = null;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('pipe server did not listen')), 2000);
      serverProc.stdout.on('data', (chunk) => {
        if (String(chunk).includes('up')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const agent = require(path.join(ROOT, 'agent', 'index.js'));
    socket = await new Promise((resolve, reject) => {
      const client = net.connect(pipePath);
      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error('pipe open timed out'));
      }, 2000);
      client.once('connect', () => {
        clearTimeout(timer);
        resolve(client);
      });
      client.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    let timerFired = false;
    const started = Date.now();
    const timer = setTimeout(() => { timerFired = true; }, 80);
    try {
      await assert.rejects(() => agent.readPipeLine(socket, 450), /pipe read deadline/);
      const elapsed = Date.now() - started;
      assert.equal(timerFired, true);
      assert.ok(elapsed < 1500, `deadline took ${elapsed}ms`);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (socket) {
      try { socket.destroy(); } catch (_) {}
    }
    if (serverProc && serverProc.pid) killPid(serverProc.pid);
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeRunningTask(agent, id) {
  const now = new Date().toISOString();
  const task = {
    id,
    title: 'identity timeout',
    instruction: 'stop the worker',
    status: 'running',
    created_at: now,
    updated_at: now,
  };
  fs.mkdirSync(path.join(ROOT, 'data', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), `${JSON.stringify(task)}\n`);
  return task;
}

function removeTaskFiles(id) {
  fs.rmSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), { force: true });
  fs.rmSync(path.join(ROOT, 'data', 'tasks', `${id}.progress.jsonl`), { force: true });
  fs.rmSync(path.join(ROOT, 'data', 'inbox', `${id}.blocked.json`), { force: true });
}

// 主腦 probe_identity_reject.js：綁定身分的 promise 以 pipe read deadline 拒絕時，
// 行程要停、呼叫端要接得住，任務狀態要離開 running。
test('identity bind timeout still stops the process and the task leaves running', { timeout: 30000, skip: process.platform === 'win32' ? false : WIN_REASON }, async () => {
  const agent = require(path.join(ROOT, 'agent', 'index.js'));
  const id = 'timeout-identity-r4a';
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  const rejectedIdentity = Promise.reject(new Error('pipe read deadline'));
  rejectedIdentity.catch(() => {});
  sleeper.aiwffIdentity = rejectedIdentity;
  const task = writeRunningTask(agent, id);
  try {
    let rejected = null;
    const killed = await agent.killProcessTree(sleeper).catch((error) => {
      rejected = error.message;
      return null;
    });
    assert.equal(rejected, null, `killProcessTree rejected: ${rejected}`);
    assert.match(killed.record, /taskkill/);
    assert.match(killed.record, /pipe-deadline/);
    const deadline = Date.now() + 3000;
    while (alive(sleeper.pid) && Date.now() < deadline) {
      await sleep(50);
    }
    assert.equal(alive(sleeper.pid), false, '綁定逾時後行程還活著');
    const settled = await agent.settleWorkerTimeout(sleeper, id, task, null);
    const saved = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), 'utf8'));
    assert.equal(saved.status, 'blocked');
    assert.notEqual(saved.status, 'running');
    assert.match(saved.last_error, /^Worker timed out after /);
    assert.equal(String(saved.last_error).includes('停不掉'), false);
    assert.equal(settled && settled.status, 'blocked');
  } finally {
    killPid(sleeper.pid);
    removeTaskFiles(id);
  }
});

// 殺不掉時帳上要寫明，畫面用的 status 不能留在 running。
test('a worker that is still alive after the timeout kill is marked blocked and says so', { timeout: 60000, skip: process.platform === 'win32' ? false : WIN_REASON }, async () => {
  const agent = require(path.join(ROOT, 'agent', 'index.js'));
  const id = 'timeout-identity-r4b';
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  sleeper.aiwffIdentity = Promise.resolve('1');
  const task = writeRunningTask(agent, id);
  try {
    const settled = await agent.settleWorkerTimeout(sleeper, id, task, null);
    await sleep(200);
    assert.equal(alive(sleeper.pid), true, '建立時間不符的行程不該被殺掉');
    const saved = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tasks', `${id}.json`), 'utf8'));
    assert.equal(saved.status, 'blocked');
    assert.notEqual(saved.status, 'running');
    assert.match(saved.last_error, /停不掉/);
    assert.match(saved.last_error, /還在/);
    assert.match(saved.last_error, new RegExp(`pid=${sleeper.pid}`));
    const progress = fs.readFileSync(path.join(ROOT, 'data', 'tasks', `${id}.progress.jsonl`), 'utf8');
    assert.match(progress, /停不掉/);
    assert.equal(settled && settled.status, 'blocked');
  } finally {
    killPid(sleeper.pid);
    removeTaskFiles(id);
  }
});

// 讀取逾時後，晚到的那一行不能被同一條連線的下一次讀取拿走。
test('a late pipe reply is not returned by the next read', async () => {
  const agent = require(path.join(ROOT, 'agent', 'index.js'));
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    setTimeout(() => {
      try { socket.write('LATE\n'); } catch (_) {}
    }, 400);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address();
  const socket = await new Promise((resolve, reject) => {
    const client = net.connect(port, '127.0.0.1');
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error('connect timeout'));
    }, 2000);
    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  try {
    await assert.rejects(() => agent.readPipeLine(socket, 150), /pipe read deadline/);
    let got = '';
    try {
      got = String(await agent.readPipeLine(socket, 800));
    } catch (error) {
      got = `ERR ${error.message}`;
    }
    assert.equal(got.includes('LATE'), false, `下一讀讀到晚到的回覆: ${got}`);
  } finally {
    try { socket.destroy(); } catch (_) {}
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
