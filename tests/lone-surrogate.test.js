require('./helpers/sandbox').enter();
// Lone UTF-16 surrogates (half an emoji from a cut-off CLI chunk, or the 4000-char slice
// landing between a surrogate pair) must be replaced with U+FFFD before hitting disk, so the
// saved file is strict JSON / valid UTF-8 for any reader, not just Node.
// Source is kept pure ASCII: surrogates are built with String.fromCharCode at runtime.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HIGH = String.fromCharCode(0xd83d);
const LOW = String.fromCharCode(0xde00);
const REPL = String.fromCharCode(0xfffd);
const LONE_ESCAPE_RE = /\\ud[89a-f][0-9a-f]{2}/i;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-lone-surrogate-'));
process.env.AIWFF_CONVERSATIONS_DIR = TMP;
const store = require('../agent/conversation-store.js');
const agentModule = require('../agent/index.js');

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('toWellFormedText: lone halves become U+FFFD, real pairs untouched', () => {
  assert.equal(store.toWellFormedText(`a${HIGH}b`), `a${REPL}b`);
  assert.equal(store.toWellFormedText(`x${LOW}`), `x${REPL}`);
  assert.equal(store.toWellFormedText(`${LOW}${HIGH}`), `${REPL}${REPL}`);
  assert.equal(store.toWellFormedText(`${HIGH}${LOW}ok`), `${HIGH}${LOW}ok`);
  assert.equal(store.toWellFormedText(42), 42);
});

test('conversation append: lone surrogate and slice-split pair are saved as U+FFFD', () => {
  const id = 'lone-surrogate-test';
  assert.equal(store.append(id, { role: 'assistant', text: `half ${HIGH} emoji` }), true);
  // pair straddles MAX_LINE_CHARS, so slice() keeps only the high half
  const long = `${'a'.repeat(store.MAX_LINE_CHARS - 1)}${HIGH}${LOW}tail`;
  assert.equal(store.append(id, { role: 'assistant', text: long }), true);

  const raw = fs.readFileSync(store.conversationPath(id), 'utf8');
  assert.doesNotMatch(raw, LONE_ESCAPE_RE, 'no \\udXXX escapes may reach disk');
  const lines = raw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines[0].text, `half ${REPL} emoji`);
  assert.equal(lines[1].truncated, true);
  assert.equal(lines[1].text.length, store.MAX_LINE_CHARS);
  assert.equal(lines[1].text.slice(-1), REPL);
});

test('safeWriteJsonFile: nested string values are normalized before save', () => {
  const file = path.join(TMP, 'task.json');
  const value = { id: 't1', result: `out ${LOW}`, steps: [{ note: `n${HIGH}` }], ok: `${HIGH}${LOW}` };
  assert.equal(agentModule.safeWriteJsonFile(file, value), true);
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, LONE_ESCAPE_RE);
  const back = JSON.parse(raw);
  assert.equal(back.result, `out ${REPL}`);
  assert.equal(back.steps[0].note, `n${REPL}`);
  assert.equal(back.ok, `${HIGH}${LOW}`);
  assert.equal(Buffer.from(raw, 'utf8').toString('utf8'), raw);
});
