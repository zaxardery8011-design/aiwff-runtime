'use strict';
// 叫 Claude 時，預設不載入使用者自己的全域設定（--setting-sources ''）：
// CLAUDE.md、hook、人設、外掛、自動記憶都不會進請求。
// 登入要用的環境變數仍挑出來給子程序，否則會連不上。
// 使用者要整份設定時，另設 AIWFF_CLAUDE_USER_SETTINGS=1。
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOGIN_ENV_RE = /^(?:ANTHROPIC_|AWS_|GOOGLE_|CLOUD_ML_|VERTEX_REGION_|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_\w+_AUTH$|CLAUDE_CODE_OAUTH_|CLAUDE_CODE_API_KEY_|CLAUDE_CODE_CLIENT_|(?:HTTPS?|ALL|NO)_PROXY$|NODE_EXTRA_CA_CERTS$|SSL_CERT_(?:FILE|DIR)$)/i;
const QUIET_ENV_RE = /^(?:DISABLE_TELEMETRY|DISABLE_ERROR_REPORTING|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|DO_NOT_TRACK)$/i;

function wanted() {
  return ['1', 'true'].includes(String(process.env.AIWFF_CLAUDE_USER_SETTINGS || '').trim().toLowerCase());
}

function configDir() {
  const explicit = String(process.env.CLAUDE_CONFIG_DIR || '').trim();
  return path.resolve(explicit || path.join(os.homedir(), '.claude'));
}

function loadSettings() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(configDir(), 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch (_) {
    return {};
  }
}

function sourceArgs() {
  return ['--setting-sources', wanted() ? 'user' : ''];
}

function loginEnv() {
  if (wanted()) return {};
  const source = loadSettings().env;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (!['string', 'number', 'boolean'].includes(typeof value)) continue;
    if (LOGIN_ENV_RE.test(key) || QUIET_ENV_RE.test(key)) out[key] = String(value);
  }
  return out;
}

module.exports = { sourceArgs, loginEnv, configDir, wanted };
