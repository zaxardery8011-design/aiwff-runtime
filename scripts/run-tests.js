'use strict';
// npm test 在暫存複本裡跑，不讀、不改呼叫端的 data/。
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SKIP = new Set(['data', '.git', 'node_modules']);

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-tests-'));
copyTree(ROOT, dest);

const steps = [
  ['tests/chat-task-link.test.js', '--snapshot-repo-data'],
  ['tests/task-question.test.js', '--snapshot-repo-data'],
  ['tests/smoke.test.js'],
  ['--test', 'tests/reliability.test.js'],
  ['--test', 'tests/port-bind-exit.test.js'],
  ['--test', 'tests/webui-login.test.js'],
  ['--test', 'tests/host-header.test.js'],
  ['--test', 'tests/chat-result.test.js'],
  ['--test', 'tests/webui-doctor.test.js'],
  ['--test', 'tests/webui-question-card.test.js'],
  ['--test', 'tests/webui-progress-error.test.js'],
  ['--test', 'tests/resume-checkpoint.test.js'],
  ['--test', 'tests/env-failure.test.js'],
  ['--test', 'tests/chat-mode.test.js'],
  ['--test', 'tests/conversation.test.js'],
  ['--test', 'tests/telegram-ux.test.js'],
  ['--test', 'tests/bots.test.js'],
  ['--test', 'tests/chat-task-link.test.js'],
  ['--test', 'tests/task-question.test.js'],
  ['--test', 'tests/read-json-bom.test.js'],
  ['--test', 'tests/memory-empty.test.js'],
  ['--test', 'tests/read-body-utf8.test.js'],
  ['--test', 'tests/lone-surrogate.test.js'],
  ['--test', 'tests/worker-env.test.js'],
  ['--test', 'tests/user-data-untouched.test.js'],
  ['--test', 'tests/claude-settings-isolation.test.js'],
  ['--test', 'tests/claude-result-file.test.js'],
];

const env = {
  ...process.env,
  AIWFF_ISOLATED_RUNNER: '1',
  AIWFF_CALLER_REPO: ROOT,
};

const failed = [];
for (const args of steps) {
  const result = spawnSync(process.execPath, args, { cwd: dest, env, stdio: 'inherit' });
  if (result.status !== 0) {
    const line = `test step failed (${result.status == null ? 'null' : result.status}): node ${args.join(' ')}`;
    process.stderr.write(`${line}\n`);
    failed.push(line);
  }
}
if (failed.length) {
  process.stderr.write(`test steps failed: ${failed.length}\n`);
  process.exit(1);
}
