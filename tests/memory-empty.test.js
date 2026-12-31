require('./helpers/sandbox').enter();
// 記憶檔（facts.md / preferences.md）不在時 worker 照跑，但要有訊號：
// 讀的時候留一筆 memory_empty 到 stderr，health 回 memory_files 列出各檔在不在。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT_DIR = path.resolve(__dirname, '..');
const agentModule = require(path.join(ROOT_DIR, 'agent', 'index.js'));

function captureStderr(fn) {
  const original = process.stderr.write;
  let captured = '';
  process.stderr.write = (chunk, ...rest) => {
    captured += chunk.toString();
    return true;
  };
  try {
    return { result: fn(), captured };
  } finally {
    process.stderr.write = original;
  }
}

test('missing memory file returns empty text and writes a memory_empty record', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-memempty-'));
  try {
    const missing = path.join(dir, 'facts.md');
    const run = captureStderr(() => agentModule.readTextFileIfExists(missing, { signalIfMissing: true }));
    assert.equal(run.result, '');
    assert.match(run.captured, /memory_empty/);
    assert.ok(run.captured.includes(missing));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('present memory file is read without a memory_empty record', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-memempty-'));
  try {
    const file = path.join(dir, 'facts.md');
    fs.writeFileSync(file, '  hello  \n');
    const run = captureStderr(() => agentModule.readTextFileIfExists(file, { signalIfMissing: true }));
    assert.equal(run.result, 'hello');
    assert.doesNotMatch(run.captured, /memory_empty/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memoryFilesStatus lists facts.md and preferences.md separately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-memempty-'));
  try {
    assert.deepEqual(agentModule.memoryFilesStatus(dir), { 'facts.md': false, 'preferences.md': false });
    fs.writeFileSync(path.join(dir, 'preferences.md'), 'x');
    assert.deepEqual(agentModule.memoryFilesStatus(dir), { 'facts.md': false, 'preferences.md': true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
