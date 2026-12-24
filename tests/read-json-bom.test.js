require('./helpers/sandbox').enter();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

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
