require('./helpers/sandbox').enter();
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function startRuntime(port, rootDir = ROOT_DIR) {
  return new Promise((resolve, reject) => {
    const runtime = spawn(process.execPath, [path.join('agent', 'index.js')], {
      cwd: rootDir,
      env: {
        ...process.env,
        PORT: String(port),
        TG_BOT_TOKEN: '',
        ADMIN_TG_CHAT_ID: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    runtime.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timeout = setTimeout(() => {
      runtime.kill();
      reject(new Error(`runtime did not exit after listen failure; stderr: ${stderr}`));
    }, 5000);
    runtime.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    runtime.once('close', (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal, stderr });
    });
  });
}

test('runtime exits 1 and reports EADDRINUSE when its port is occupied', async () => {
  const holder = net.createServer();
  await listen(holder);
  const { port } = holder.address();

  try {
    const result = await startRuntime(port);
    assert.equal(result.code, 1);
    assert.equal(result.signal, null);
    assert.match(result.stderr, /EADDRINUSE/);
    // 光說 EADDRINUSE 新手不知道下一步；兩種 shell 的換 port 指令都要印出來。
    assert.match(result.stderr, /PowerShell: \$env:PORT=3200; npm run web/);
    assert.match(result.stderr, /bash \/ macOS \/ Linux: PORT=3200 npm run web/);
  } finally {
    await close(holder);
  }
});

test('second runtime that fails to bind does not sweep the first instance\'s running tasks', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  // runtime 以 agent/ 的上一層當根目錄：把 agent/ 複製到暫存資料夾再啟動，
  // 種的假任務與 runtime 寫的檔都落在暫存資料夾，不碰 repo 自己的 data/。
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-port-sweep-'));
  fs.cpSync(path.join(ROOT_DIR, 'agent'), path.join(tmpRoot, 'agent'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT_DIR, 'scripts', 'owned-temp.js'), path.join(tmpRoot, 'scripts', 'owned-temp.js'));
  const tasksDir = path.join(tmpRoot, 'data', 'tasks');
  const taskId = '00000000-0000-4000-8000-0000000000b1';
  const taskFile = path.join(tasksDir, `${taskId}.json`);
  fs.mkdirSync(tasksDir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    taskFile,
    JSON.stringify({ id: taskId, title: 'live', instruction: 'x', status: 'running', created_at: now, updated_at: now }),
  );
  const holder = net.createServer();
  await listen(holder);
  const { port } = holder.address();

  try {
    const result = await startRuntime(port, tmpRoot);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /EADDRINUSE/);
    // 綁不上 port 代表另一個實例還活著；它正在跑的任務不能被標成中斷。
    assert.equal(JSON.parse(fs.readFileSync(taskFile, 'utf8')).status, 'running');
    assert.doesNotMatch(result.stderr, /startup-sweep/);
  } finally {
    await close(holder);
    const { removeOwnedTempDir } = require('../scripts/owned-temp');
    removeOwnedTempDir(tmpRoot, 'aiwff-port-sweep-');
  }
});
