// 啟動時壞掉的 bot 設定逐一點名、其餘照跑：
// bot 目錄放兩個正常檔＋兩個會被略過的檔（檔名不合法、超過 64KB），起一個真的 runtime，
// 驗啟動輸出那一行點名兩個壞檔與原因、/api/bots 仍列出兩個正常 bot、/api/doctor 的 bots 檢查也點名。
// runtime 跑在複製到系統暫存目錄的 agent/ 上，不碰 repo 自己的 data/；只綁 127.0.0.1，不叫真 claude、不連網路。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TOKEN = 'bots-startup-failed-test-token';

function getOpenPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.listen(0, '127.0.0.1');
  });
}

function getJson(port, route) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: route, method: 'GET', agent: false, headers: { 'x-aiwff-runtime-token': TOKEN } },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(raw) });
          } catch (error) {
            reject(new Error(`bad JSON from ${route}: ${raw.slice(0, 200)}`));
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('broken bot files are named with reasons at startup and in doctor; other bots still load', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-bots-startup-'));
  fs.cpSync(path.join(ROOT_DIR, 'agent'), path.join(tmpRoot, 'agent'), { recursive: true });
  const botsDir = path.join(tmpRoot, 'bots');
  fs.mkdirSync(botsDir, { recursive: true });
  fs.writeFileSync(path.join(botsDir, 'alpha.md'), '---\nname: Alpha\n---\n你是阿爾法。\n');
  fs.writeFileSync(path.join(botsDir, 'beta.md'), '---\nname: Beta\n---\n你是貝塔。\n');
  fs.writeFileSync(path.join(botsDir, 'Bad_Name.md'), '---\nname: Bad\n---\n壞檔名。\n');
  fs.writeFileSync(path.join(botsDir, 'huge.md'), `---\nname: Huge\n---\n${'x'.repeat(70 * 1024)}\n`);

  const port = await getOpenPort();
  const runtime = spawn(process.execPath, [path.join('agent', 'index.js')], {
    cwd: tmpRoot,
    env: {
      ...process.env,
      PORT: String(port),
      AIWFF_RUNTIME_TOKEN: TOKEN,
      AIWFF_BOTS_DIR: botsDir,
      AIWFF_CHAT_STATE_FILE: path.join(tmpRoot, 'state', 'chat_state.json'),
      TG_BOT_TOKEN: '',
      ADMIN_TG_CHAT_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  runtime.stdout.setEncoding('utf8');
  runtime.stderr.setEncoding('utf8');
  runtime.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  runtime.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  try {
    const deadline = Date.now() + 10000;
    while (!/bot 設定載入失敗/.test(stdout)) {
      if (Date.now() > deadline || runtime.exitCode !== null) {
        throw new Error(`no startup bot failure line; stdout: ${stdout}; stderr: ${stderr}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const line = stdout.split(/\r?\n/).find((text) => text.includes('bot 設定載入失敗'));
    assert.match(line, /bot 設定載入失敗 2 個：/);
    assert.match(line, /Bad_Name\.md（檔名要符合/);
    assert.match(line, /huge\.md（超過 64KB/);
    assert.match(stdout, /AIWFF Runtime listening on/);

    // 其他 bot 照常可用：兩個正常檔都在清單裡，預設是依檔名排序的第一個。
    const bots = await getJson(port, '/api/bots');
    assert.equal(bots.status, 200);
    assert.deepEqual(
      bots.body.bots.map((bot) => bot.id),
      ['alpha', 'beta'],
    );

    // doctor 同步點名。
    const doctor = await getJson(port, '/api/doctor');
    assert.equal(doctor.status, 200);
    const check = doctor.body.checks.find((item) => item.id === 'bots');
    assert.ok(check, 'doctor has a bots check');
    assert.equal(check.ok, false);
    assert.match(check.detail, /2 個，預設 alpha/);
    assert.match(check.detail, /Bad_Name\.md/);
    assert.match(check.detail, /huge\.md/);
  } finally {
    runtime.kill();
    await new Promise((resolve) => (runtime.exitCode !== null ? resolve() : runtime.once('close', resolve)));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startupBotFailureLines prints nothing when no bot file failed', () => {
  const runtime = require('../agent/index.js');
  assert.deepEqual(runtime.startupBotFailureLines({ failed: [] }), []);
  assert.deepEqual(runtime.startupBotFailureLines({}), []);
  assert.deepEqual(runtime.startupBotFailureLines({ failed: [{ file: 'x.md', reason: '讀不到（EACCES）' }] }), [
    'bot 設定載入失敗 1 個：x.md（讀不到（EACCES））；其他 bot 照常可用，詳見 npm run doctor。',
  ]);
});
