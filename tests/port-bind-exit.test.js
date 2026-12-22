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

test('a malformed PORT is named with the value actually used, not turned into NaN', async () => {
  const holder = net.createServer();
  await listen(holder);
  const { port } = holder.address();

  try {
    // 「<port>abc」：parseInt 拿得到數字但帶尾巴，runtime 要點名 PORT 並說出採用值，
    // 再拿那個值去綁（被占，所以會撞 EADDRINUSE——證明真的用了它，不是 NaN）。
    const result = await startRuntime(`${port}abc`);
    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(`WARN env PORT="${port}abc" is not a whole number; using ${port}`));
    assert.match(result.stderr, new RegExp(`127\\.0\\.0\\.1:${port}`));
    assert.doesNotMatch(result.stderr, /NaN/);
  } finally {
    await close(holder);
  }
});

test('doctor names a non-numeric PORT and the fallback it probed', () => {
  const { spawnSync } = require('node:child_process');
  const run = (args) =>
    spawnSync(process.execPath, [path.join('scripts', 'doctor.js'), ...args], {
      cwd: ROOT_DIR,
      env: { ...process.env, PORT: 'abc' },
      encoding: 'utf8',
    });
  const json = JSON.parse(run(['--json']).stdout);
  const portCheck = json.checks.find((check) => check.id === 'port_available');
  assert.match(portCheck.detail, /port 3100 /);
  assert.match(portCheck.detail, /PORT="abc" is not a number; using 3100/);
  const text = run([]).stdout;
  assert.match(text, /WARN PORT="abc" is not a number; using 3100/);
  assert.doesNotMatch(text, /NaN/);
});

test('second runtime that fails to bind does not sweep the first instance\'s running tasks', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  // runtime 以 agent/ 的上一層當根目錄：把 agent/ 複製到暫存資料夾再啟動，
  // 種的假任務與 runtime 寫的檔都落在暫存資料夾，不碰 repo 自己的 data/。
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-port-sweep-'));
  fs.cpSync(path.join(ROOT_DIR, 'agent'), path.join(tmpRoot, 'agent'), { recursive: true });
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
    // 綁不上 port 代表另一個實例還活著；它正在跑的任務不能被標成中斷。
    assert.equal(JSON.parse(fs.readFileSync(taskFile, 'utf8')).status, 'running');
    assert.doesNotMatch(result.stderr, /startup-sweep/);
  } finally {
    await close(holder);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
