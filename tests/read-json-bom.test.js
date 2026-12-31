require('./helpers/sandbox').enter();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TASKS_DIR = path.join(ROOT_DIR, 'data', 'tasks');
const agentModule = require('../agent/index.js');

// 記事本 / PowerShell 5.1 存的 UTF-8 JSON 開頭會帶 U+FEFF；readJsonFile 要先去掉再 parse，
// 否則 readTask 一律回 null（被當成壞檔），任務就此讀不回來。
test('readJsonFile: JSON with leading BOM parses; without BOM unchanged', () => {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const bomId = 'bom-test-11111111-2222-3333-4444-555555555555';
  const plainId = 'bom-test-66666666-7777-8888-9999-000000000000';
  const bomFile = path.join(TASKS_DIR, `${bomId}.json`);
  const plainFile = path.join(TASKS_DIR, `${plainId}.json`);
  try {
    fs.writeFileSync(bomFile, `\uFEFF${JSON.stringify({ id: bomId, status: 'queued' })}`, 'utf8');
    assert.equal(fs.readFileSync(bomFile)[0], 0xef, 'fixture must really start with a UTF-8 BOM');
    const withBom = agentModule.readTaskSafely(bomId, 'unit');
    assert.ok(withBom, 'BOM file should parse, not fall back to null');
    assert.equal(withBom.id, bomId);
    assert.equal(withBom.status, 'queued');

    fs.writeFileSync(plainFile, JSON.stringify({ id: plainId, status: 'running' }), 'utf8');
    const plain = agentModule.readTaskSafely(plainId, 'unit');
    assert.equal(plain.id, plainId);
    assert.equal(plain.status, 'running');
  } finally {
    fs.rmSync(bomFile, { force: true });
    fs.rmSync(plainFile, { force: true });
  }
});

function killPid(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    require('node:child_process').spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch (_) {}
}

// 另一個行程把半截檔補完。read 要在短暫重試裡讀到完整內容，不能把半截當成空資料。
test('torn task json is retried until the other process finishes the file', async () => {
  const id = 'torn-retry-0000-4000-8000-0000000000c1';
  const file = path.join(TASKS_DIR, `${id}.json`);
  const now = new Date().toISOString();
  const good = {
    id,
    title: 'torn',
    instruction: 'read',
    status: 'running',
    created_at: now,
    updated_at: now,
  };
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const writer = spawn(process.execPath, ['-e', `
process.stdout.write('ready\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const mark = buf.indexOf('\\n');
  if (mark < 0) return;
  const line = buf.slice(0, mark);
  const sep = line.indexOf('\\t');
  require('fs').writeFileSync(line.slice(0, sep), line.slice(sep + 1));
});
`], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('writer did not start')), 3000);
      writer.stdout.on('data', (chunk) => {
        if (String(chunk).includes('ready')) {
          clearTimeout(timer);
          resolve();
        }
      });
      writer.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('writer exited before ready'));
      });
    });
    fs.writeFileSync(file, '{"id":');
    writer.stdin.write(`${file}\t${JSON.stringify(good)}\n`);
    const row = agentModule.readJsonFile(file);
    assert.equal(row.status, 'running');
    assert.equal(row.title, 'torn');
    assert.equal(row.id, id);
  } finally {
    try { writer.stdin.end(); } catch (_) {}
    killPid(writer.pid);
    fs.rmSync(file, { force: true });
  }
});

test('a torn file that stays torn throws the original parse error and is not empty data', () => {
  const id = 'torn-still-0000-4000-8000-0000000000c2';
  const file = path.join(TASKS_DIR, `${id}.json`);
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.writeFileSync(file, '{"id":');
  try {
    assert.throws(() => agentModule.readJsonFile(file), (error) => {
      assert.equal(error instanceof SyntaxError, true);
      assert.equal(error.name, 'SyntaxError');
      return true;
    });
    const row = agentModule.readTaskSafely(id, 'torn-still');
    assert.equal(row, null);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('mock worker writes a task file by rename, not by overwriting it in place', () => {
  const text = fs.readFileSync(path.join(ROOT_DIR, 'examples', 'mock-worker', 'worker.js'), 'utf8');
  const start = text.indexOf('function writeJsonFile');
  const end = text.indexOf('function appendObservationLine');
  assert.ok(start >= 0 && end > start);
  const fn = text.slice(start, end);
  assert.match(fn, /renameSync/);
  assert.equal(fn.includes('writeFileSync(filePath'), false);
});

function countBadReads(fn) {
  let reads = 0;
  let waits = 0;
  let tracking = false;
  const originalRead = fs.readFileSync;
  const originalWait = Atomics.wait;
  fs.readFileSync = function patchedRead(filePath, ...readRest) {
    const name = path.basename(String(filePath));
    tracking = name.startsWith('list-bad-') || name.startsWith('inbox-bad-');
    if (tracking) reads += 1;
    return originalRead.call(fs, filePath, ...readRest);
  };
  Atomics.wait = function patchedWait(...waitRest) {
    if (tracking) waits += 1;
    return originalWait.apply(Atomics, waitRest);
  };
  try {
    const value = fn();
    return { reads, waits, value };
  } finally {
    fs.readFileSync = originalRead;
    Atomics.wait = originalWait;
  }
}

// 永久壞檔在清單上只讀一次。等待次數用 Atomics.wait，不靠碼表。
// 單一檔的 readJsonFile 仍重試 8 次（7 次等待）。
test('listTasks reads five permanently bad files once each and still shows every row', () => {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const ids = [];
  const files = [];
  for (let index = 0; index < 5; index += 1) {
    const id = `list-bad-${index}`;
    const file = path.join(TASKS_DIR, `${id}.json`);
    fs.writeFileSync(file, '{"id":');
    ids.push(id);
    files.push(file);
  }
  try {
    const listed = countBadReads(() => agentModule.listTasks());
    const rows = listed.value.filter((row) => ids.includes(row.id));
    assert.equal(rows.length, 5);
    for (const row of rows) {
      assert.equal(row.title, '任務檔無法讀取');
      assert.equal(row.status, 'failed');
      assert.equal(row.instruction.length > 0, true);
    }
    assert.equal(listed.reads, 5);
    assert.equal(listed.waits, 0);

    const single = countBadReads(() => {
      assert.throws(() => agentModule.readJsonFile(files[0]), (error) => {
        assert.equal(error instanceof SyntaxError, true);
        return true;
      });
    });
    assert.equal(single.reads, 8);
    assert.equal(single.waits, 7);
  } finally {
    for (const file of files) fs.rmSync(file, { force: true });
  }
});

test('collectInboxEvents reads five permanently bad files once each and still lists every row', () => {
  const inboxDir = path.join(ROOT_DIR, 'data', 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  const names = [];
  for (let index = 0; index < 5; index += 1) {
    const name = `inbox-bad-${index}.json`;
    fs.writeFileSync(path.join(inboxDir, name), '{"id":');
    names.push(name);
  }
  try {
    const listed = countBadReads(() => agentModule.collectInboxEvents());
    const rows = listed.value.filter((row) => names.includes(row.file));
    assert.equal(rows.length, 5);
    for (const row of rows) {
      assert.equal(row.event, 'unreadable');
      assert.equal(row.title, '收件匣事件無法讀取');
      assert.equal(String(row.summary).length > 0, true);
    }
    assert.equal(listed.reads, 5);
    assert.equal(listed.waits, 0);
  } finally {
    for (const name of names) fs.rmSync(path.join(inboxDir, name), { force: true });
  }
});

function taskFile(id, fields) {
  const now = new Date().toISOString();
  return JSON.stringify({
    id,
    title: 'retry',
    instruction: 'read',
    created_at: now,
    updated_at: now,
    ...fields,
  });
}

function withOneBusyRead(fileName, fn) {
  let left = 1;
  const originalRead = fs.readFileSync;
  fs.readFileSync = function patchedRead(filePath, ...readRest) {
    if (left > 0 && path.basename(String(filePath)) === fileName) {
      left -= 1;
      const error = new Error('EBUSY: resource busy or locked');
      error.code = 'EBUSY';
      throw error;
    }
    return originalRead.call(fs, filePath, ...readRest);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = originalRead;
  }
}

// 啟動清掃讀失敗一次時，佔位列的 status 是 failed，running 不會被收成 blocked。
test('startup sweep still blocks a running task after one EBUSY', () => {
  const id = 'eb570001-0000-4000-8000-0000000000c3';
  const file = path.join(TASKS_DIR, `${id}.json`);
  const inboxFile = path.join(ROOT_DIR, 'data', 'inbox', `${id}.blocked.json`);
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.writeFileSync(file, taskFile(id, { status: 'running' }));
  try {
    const swept = withOneBusyRead(`${id}.json`, () => agentModule.sweepOrphanRunningTasks());
    assert.deepEqual(swept, [id]);
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(row.status, 'blocked');
    assert.equal(row.blocked_reason, 'interrupted');
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(inboxFile, { force: true });
  }
});

// 找待答任務讀失敗一次時，/answer 會當成沒有等待中的任務。
test('listQuestionTasks still finds a waiting task after one EBUSY', () => {
  const id = 'eb570002-0000-4000-8000-0000000000c4';
  const file = path.join(TASKS_DIR, `${id}.json`);
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.writeFileSync(file, taskFile(id, {
    status: 'blocked',
    blocked_reason: 'question',
    question: '要用哪個資料夾？',
  }));
  try {
    const found = withOneBusyRead(`${id}.json`, () => agentModule.listQuestionTasks((task) => task.id === id));
    assert.equal(found.length, 1);
    assert.equal(found[0].id, id);
    assert.equal(found[0].question, '要用哪個資料夾？');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

// 永久壞檔在啟動清掃仍重試到單檔上限，但不改寫、不刪除，也不讓清掃拋出去。
test('startup sweep retries one permanently bad file to the limit and does not rewrite it', () => {
  const runningId = 'eb570003-0000-4000-8000-0000000000c5';
  const runningFile = path.join(TASKS_DIR, `${runningId}.json`);
  const badFile = path.join(TASKS_DIR, 'list-bad-sweep.json');
  const inboxFile = path.join(ROOT_DIR, 'data', 'inbox', `${runningId}.blocked.json`);
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.writeFileSync(runningFile, taskFile(runningId, { status: 'running' }));
  fs.writeFileSync(badFile, '{"id":');
  const before = fs.readFileSync(badFile);
  try {
    const swept = countBadReads(() => agentModule.sweepOrphanRunningTasks());
    assert.deepEqual(swept.value, [runningId]);
    assert.equal(swept.reads, 8);
    assert.equal(swept.waits, 7);
    assert.equal(fs.existsSync(badFile), true);
    assert.equal(fs.readFileSync(badFile).equals(before), true);
    const running = JSON.parse(fs.readFileSync(runningFile, 'utf8'));
    assert.equal(running.status, 'blocked');
    assert.equal(running.blocked_reason, 'interrupted');
  } finally {
    fs.rmSync(runningFile, { force: true });
    fs.rmSync(badFile, { force: true });
    fs.rmSync(inboxFile, { force: true });
  }
});
