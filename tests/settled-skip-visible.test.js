// 任務收尾（task_settled）的後續步驟被前一道檢查擋掉時，任務進度（progress.jsonl）要留一行，
// 寫明事件名與被哪道檢查略過；不能只寫 stderr、看任務的人完全看不到。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const TASKS_DIR = path.join(ROOT_DIR, 'data', 'tasks');
const TMP_CONVERSATIONS = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-settled-skip-test-'));
process.env.AIWFF_CONVERSATIONS_DIR = TMP_CONVERSATIONS;
const agent = require('../agent/index.js');

function makeTask(fields) {
  const now = new Date().toISOString();
  const task = { id: crypto.randomUUID(), title: 'settled skip', instruction: 'x', status: 'failed', error: 'boom', created_at: now, updated_at: now, ...fields };
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.writeFileSync(path.join(TASKS_DIR, `${task.id}.json`), `${JSON.stringify(task, null, 2)}\n`);
  return task;
}

function progressLines(taskId) {
  const file = path.join(TASKS_DIR, `${taskId}.progress.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).text);
}

function cleanup(taskId) {
  fs.rmSync(path.join(TASKS_DIR, `${taskId}.json`), { force: true });
  fs.rmSync(path.join(TASKS_DIR, `${taskId}.progress.jsonl`), { force: true });
}

test.after(() => fs.rmSync(TMP_CONVERSATIONS, { recursive: true, force: true }));

test('conversation_id 不合法：對話紀錄與 TG 通知被略過，進度留一行寫明事件與略過者', () => {
  const task = makeTask({ conversation_id: '../escape' });
  try {
    agent.onTaskSettled(task);
    const lines = progressLines(task.id).filter((line) => line.startsWith('Skipped on task_settled'));
    assert.equal(lines.length, 1, JSON.stringify(progressLines(task.id)));
    assert.match(lines[0], /^Skipped on task_settled \(failed\): conversation record and Telegram notice, skipped by conversation_id check/);
  } finally {
    cleanup(task.id);
  }
});

test('chat 不是 ADMIN_TG_CHAT_ID：結果照寫進對話，TG 通知被略過並留一行', () => {
  const savedAdmin = process.env.ADMIN_TG_CHAT_ID;
  const savedToken = process.env.TG_BOT_TOKEN;
  process.env.ADMIN_TG_CHAT_ID = '4242';
  process.env.TG_BOT_TOKEN = '';
  const task = makeTask({ status: 'done', conversation_id: 'tg-999' });
  try {
    agent.onTaskSettled(task);
    const lines = progressLines(task.id).filter((line) => line.startsWith('Skipped on task_settled'));
    assert.deepEqual(lines, ['Skipped on task_settled (done): Telegram notice, skipped by ADMIN_TG_CHAT_ID check (chat is not the admin chat)']);
    assert.ok(fs.existsSync(path.join(TMP_CONVERSATIONS, 'tg-999.jsonl')) || fs.readdirSync(TMP_CONVERSATIONS).length > 0, '對話紀錄那一步沒被略過');
  } finally {
    process.env.ADMIN_TG_CHAT_ID = savedAdmin || '';
    process.env.TG_BOT_TOKEN = savedToken || '';
    cleanup(task.id);
  }
});

test('沒被略過（非 tg- 對話）不留紀錄；任務檔不存在時不產生孤兒進度檔', () => {
  const task = makeTask({ status: 'done', conversation_id: 'webui-settled-skip' });
  try {
    agent.onTaskSettled(task);
    assert.deepEqual(progressLines(task.id).filter((line) => line.startsWith('Skipped on task_settled')), []);
  } finally {
    cleanup(task.id);
  }
  const ghostId = crypto.randomUUID();
  agent.onTaskSettled({ id: ghostId, title: 'ghost', status: 'failed', error: 'x', conversation_id: '../escape' });
  assert.equal(fs.existsSync(path.join(TASKS_DIR, `${ghostId}.progress.jsonl`)), false);
});
