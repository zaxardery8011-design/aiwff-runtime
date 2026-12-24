'use strict';
// 測試隔離的唯一入口。npm test、node --test、node 某支都走這裡。
// 複本不含 .env、data、bots。子行程清掉外面 shell 帶進來的 bot 與真 worker 設定。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeOwnedTempDir } = require('../../scripts/owned-temp');

const SANDBOX_FLAG = 'AIWFF_TEST_SANDBOX';
const PREFIX = 'aiwff-tests-';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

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
const NEVER_COPY = new Set(['.env', 'data', 'bots', 'logs', '.git', 'node_modules']);

const SCRUB_KEYS = new Set([
  'TG_BOT_TOKEN',
  'TG_API_BASE_URL',
  'ADMIN_TG_CHAT_ID',
  'ENABLE_REAL_CLAUDE_WORKER',
  'AIWFF_WORKER_PROVIDER',
  'ENABLE_AGY_WORKER',
  'CLAUDE_BYPASS_APPROVALS',
  'AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS',
  'AIWFF_CLAUDE_ALLOWED_TOOLS',
  'AIWFF_CLAUDE_DISALLOWED_TOOLS',
  'AIWFF_CLAUDE_USER_SETTINGS',
  'CLAUDE_CMD',
  'AGY_CMD',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);

const FORWARD_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-timeout',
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

function copyRepo(src, dst) {
  copyTree(src, dst, true);
}

function copyTree(src, dst, top) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || isSecretName(entry.name) || NEVER_COPY.has(entry.name)) continue;
    if (top) {
      const allowed = entry.isDirectory() ? COPY_DIRS.has(entry.name) : entry.isFile() && COPY_FILES.has(entry.name);
      if (!allowed) continue;
    }
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to, false);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function scrubEnv(source) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (SCRUB_KEYS.has(key)) delete env[key];
  }
  return env;
}

function childEnv(source, extra) {
  return { ...scrubEnv(source), ...extra };
}

function forwardExecArgs(execArgv) {
  const out = [];
  const list = execArgv || [];
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    const name = String(arg).split('=')[0];
    if (name === '--test-only' || name === '--test-force-exit') {
      out.push(arg);
      continue;
    }
    if (!FORWARD_FLAGS.has(name)) continue;
    out.push(arg);
    if (!String(arg).includes('=') && index + 1 < list.length && !String(list[index + 1]).startsWith('-')) {
      index += 1;
      out.push(list[index]);
    }
  }
  return out;
}

function toRepoRelative(arg, root) {
  if (!arg || String(arg).startsWith('-')) return arg;
  const abs = path.resolve(arg);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return arg;
  return rel;
}

function launchIsolated(repoRoot, args, sourceEnv, extraEnv, prepare) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  try {
    copyRepo(repoRoot, dest);
    if (prepare) prepare(dest);
  } catch (error) {
    removeOwnedTempDir(dest, PREFIX);
    throw error;
  }
  const env = childEnv(sourceEnv || process.env, extraEnv || {});
  env[SANDBOX_FLAG] = '1';
  env.AIWFF_ISOLATED_RUNNER = '1';
  env.AIWFF_CALLER_REPO = repoRoot;
  const child = spawn(process.execPath, args, {
    cwd: dest,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    child,
    dest,
    cleanup() {
      removeOwnedTempDir(dest, PREFIX);
    },
  };
}

function enter() {
  if (process.env[SANDBOX_FLAG] === '1') return;
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  let child = null;
  const remove = () => removeOwnedTempDir(dest, PREFIX);
  const stop = (code) => {
    if (child && child.pid) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        try { child.kill('SIGTERM'); } catch (_) {}
      }
    }
    remove();
    process.exit(code);
  };
  process.on('SIGINT', () => stop(130));
  process.on('SIGTERM', () => stop(143));
  process.on('SIGBREAK', () => stop(149));
  try {
    copyRepo(REPO_ROOT, dest);
  } catch (error) {
    remove();
    throw error;
  }
  const args = [
    ...forwardExecArgs(process.execArgv),
    ...process.argv.slice(1).map((arg) => toRepoRelative(arg, REPO_ROOT)),
  ];
  const env = childEnv(process.env, {
    [SANDBOX_FLAG]: '1',
    AIWFF_ISOLATED_RUNNER: '1',
    AIWFF_CALLER_REPO: REPO_ROOT,
  });
  const result = spawnSync(process.execPath, args, { cwd: dest, env, stdio: 'inherit' });
  remove();
  process.exit(result.status == null ? 1 : result.status);
}

module.exports = {
  enter,
  copyRepo,
  scrubEnv,
  childEnv,
  launchIsolated,
  isSecretName,
  COPY_DIRS,
  COPY_FILES,
  NEVER_COPY,
  SCRUB_KEYS,
  PREFIX,
  SANDBOX_FLAG,
  REPO_ROOT,
};
