'use strict';
// npm test 在暫存複本裡跑，不讀、不改呼叫端的 data/。
// 複本只含測試要的白名單；.env、.env.*（.env.example 除外）和金鑰檔不進複本。
// 跑完、失敗、Ctrl+C 都刪掉複本。刪不掉就印出路徑。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeOwnedTempDir } = require('./owned-temp');

const ROOT = path.resolve(__dirname, '..');
const COPY_DIRS = new Set(['.github', 'agent', 'docs', 'examples', 'memory', 'schemas', 'scripts', 'templates', 'tests']);
const COPY_FILES = new Set([
  '.env.example',
  '.gitattributes',
  '.gitignore',
  '.ip-redline-terms.local.json.example',
  'AGENTS.md',
  'CHANGELOG.md',
  'CLAUDE.md',
  'INSTALL_AI.md',
  'LICENSE',
  'README.md',
  'README.zh-TW.md',
  'SECURITY.md',
  'config.example.json',
  'install.ps1',
  'package.json',
]);

function isSecretName(name) {
  if (name === '.env.example') return false;
  const lower = String(name).toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12') || lower.endsWith('.pfx') || lower.endsWith('.kdbx')) return true;
  if (lower === 'id_rsa' || lower === 'id_dsa' || lower === 'id_ecdsa' || lower === 'id_ed25519') return true;
  if (lower === 'credentials.json' || lower === 'secrets.json') return true;
  return false;
}

function copyAllowed(src, dst, top) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || isSecretName(entry.name)) continue;
    if (top) {
      const allowed = entry.isDirectory() ? COPY_DIRS.has(entry.name) : entry.isFile() && COPY_FILES.has(entry.name);
      if (!allowed) continue;
    }
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyAllowed(from, to, false);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-tests-'));
let removed = false;
let current = null;
let stopping = false;

function removeDest() {
  if (removed) return;
  removed = true;
  removeOwnedTempDir(dest, 'aiwff-tests-');
}

function killCurrent() {
  if (!current || !current.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(current.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { current.kill('SIGTERM'); } catch (_) {}
}

function stopFromSignal(code) {
  if (stopping) return;
  stopping = true;
  killCurrent();
  removeDest();
  process.exit(code);
}

process.on('SIGINT', () => stopFromSignal(130));
process.on('SIGTERM', () => stopFromSignal(143));
process.on('SIGBREAK', () => stopFromSignal(149));
process.on('exit', () => removeDest());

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
  ['--test', 'tests/owned-temp.test.js'],
];

const env = {
  ...process.env,
  AIWFF_ISOLATED_RUNNER: '1',
  AIWFF_CALLER_REPO: ROOT,
};

function runStep(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: dest, env, stdio: 'inherit' });
    current = child;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (current === child) current = null;
      resolve(code);
    };
    child.on('error', () => finish(1));
    child.on('close', (code) => finish(code === 0 ? 0 : (code == null ? 1 : code)));
  });
}

process.stderr.write(`test copy: ${dest}\n`);
copyAllowed(ROOT, dest, true);

(async () => {
  const failed = [];
  for (const args of steps) {
    if (stopping) break;
    const status = await runStep(args);
    if (status !== 0) {
      const line = `test step failed (${status}): node ${args.join(' ')}`;
      process.stderr.write(`${line}\n`);
      failed.push(line);
    }
  }
  removeDest();
  if (failed.length) {
    process.stderr.write(`test steps failed: ${failed.length}\n`);
    process.exit(1);
  }
})().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  removeDest();
  process.exit(1);
});
