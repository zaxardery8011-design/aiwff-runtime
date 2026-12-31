require('./helpers/sandbox').enter();
// npm test 必須在自己的暫存複本裡跑，呼叫端 data/ 裡原本就有的檔不能少、也不能被改。
// 隔離 runner 會設 AIWFF_ISOLATED_RUNNER=1，這支在那裡面跳過，避免套件再套一層完整測試。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT_DIR = path.resolve(__dirname, '..');
const SKIP = new Set(['data', '.git', 'node_modules']);
const { removeOwnedTempDir } = require('../scripts/owned-temp');

function isSecretName(name) {
  if (name === '.env.example') return false;
  const lower = String(name).toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12') || lower.endsWith('.pfx')) return true;
  return false;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.isSymbolicLink() || isSecretName(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test(
  'npm test leaves five pre-existing data files unchanged',
  { skip: process.env.AIWFF_ISOLATED_RUNNER === '1', timeout: 1500000 },
  () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-user-data-'));
    try {
    copyTree(ROOT_DIR, copy);
    const dataDir = path.join(copy, 'data', 'keep');
    fs.mkdirSync(dataDir, { recursive: true });
    const planted = [];
    for (let index = 1; index <= 5; index += 1) {
      const file = path.join(dataDir, `keep-${index}.txt`);
      fs.writeFileSync(file, `canary-${index}\n`);
      planted.push({ file, hash: sha256(file) });
    }

    // npm test 的本體就是這支 runner。從 node --test 裡再叫一層 npm.cmd，
    // 子行程會繼承測試器的 channel，幾秒就返回，整套其實沒跑完。
    // 這裡直接叫 runner，並拿掉那三個測試器變數。
    const childEnv = { ...process.env };
    delete childEnv.NODE_CHANNEL_FD;
    delete childEnv.NODE_CHANNEL_SERIALIZATION_MODE;
    delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['scripts/run-tests.js'], {
      cwd: copy,
      encoding: 'utf8',
      env: childEnv,
      timeout: 1400000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });

    const left = planted.map((item) => ({
      name: path.basename(item.file),
      exists: fs.existsSync(item.file),
      same: fs.existsSync(item.file) && sha256(item.file) === item.hash,
    }));
    const tail = `${(result.stdout || '').slice(-800)}\n${(result.stderr || '').slice(-800)}`;
    assert.deepEqual(
      left,
      planted.map((item) => ({ name: path.basename(item.file), exists: true, same: true })),
      `data files changed: ${JSON.stringify(left)}; npm exit ${result.status}; ${result.error ? result.error.message : ''}\n${tail}`,
    );
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.equal(output.includes('repo data snapshot written'), true, `runner did not start\n${tail}`);
    assert.equal(
      output.includes('AIWFF_CLAUDE_ALLOWED_TOOLS=Write is what the worker receives'),
      true,
      `runner did not finish the suite (exit ${result.status})\n${tail}`,
    );
    } finally {
      removeOwnedTempDir(copy, 'aiwff-user-data-');
    }
  },
);
