const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const os = require('os');
const { route: routeConversationMessage, normalizeMode: normalizeChatMode } = require('./chat-router');
const conversationStore = require('./conversation-store');
const botRegistry = require('./bots');
const claudeSettings = require('./claude-settings');
const { removeOwnedTempDir } = require('../scripts/owned-temp');

const ROOT_DIR = path.resolve(__dirname, '..');
loadDotEnv();
const DATA_DIR = path.join(ROOT_DIR, 'data');
const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const ARTIFACTS_DIR = path.join(DATA_DIR, 'artifacts');
const INBOX_DIR = path.join(DATA_DIR, 'inbox');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const WORKSPACES_DIR = path.join(DATA_DIR, 'workspaces');
const MEMORY_DIR = path.join(ROOT_DIR, 'memory');
const PORT = Number(process.env.PORT || 3100);
const RUNTIME_TOKEN_HEADER = 'x-aiwff-runtime-token';
// cookie 只綁 host、不分 port：名稱帶 port，同一台機器開多個 runtime 時才不會互相覆蓋。
function runtimeTokenCookieName(port = PORT) {
  return `aiwff_runtime_token_${port}`;
}
const RUNTIME_TOKEN_COOKIE = runtimeTokenCookieName();
// 寫入授權用的 runtime token：只存在記憶體。
// 有設 AIWFF_RUNTIME_TOKEN 就沿用（固定 token，給腳本 / curl 用）；沒設則啟動時自動產生（Jupyter 模式）。
let runtimeToken = '';
const DEFAULT_WORKER_TIMEOUT_SEC = 600;
const MAX_WORKER_TIMEOUT_SEC = 3600;
const MAX_MEMORY_BYTES = 256 * 1024;
const MAX_LOG_BYTES = 128 * 1024;
const DEFAULT_CLAUDE_DISALLOWED_TOOLS = 'Bash,PowerShell';
let tgOffset = 0;
const tgPendingNotify = {};

function envFlag(name) {
  return process.env[name] === '1' || String(process.env[name]).toLowerCase() === 'true';
}

function envInt(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number.parseInt(process.env[name], 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(Math.max(parsed, min), max);
}

// 「卡住不恢復」與「只是慢」要分得開：無進展時間超過這個門檻才判 stalled，
// 沒超過就只是撞到總預算的 slow。門檻會再被該 task 自己的 timeout_sec 夾住，
// 否則短預算任務（例如 5 秒）永遠達不到門檻，兩種卡法又會被壓回同一個名字。
const WORKER_STALL_IDLE_SEC = envInt('WORKER_STALL_IDLE_SEC', 120, { min: 1, max: 3600 });

// 失敗任務基本 retry：預設重試 2 次（共 3 次嘗試），可用環境變數覆蓋。
const MAX_TASK_RETRIES = envInt('MAX_TASK_RETRIES', 2, { min: 0, max: 10 });
const RETRY_BACKOFF_MS = envInt('RETRY_BACKOFF_MS', 500, { min: 0, max: 60000 });

// Telegram 斷線重連：poll 迴圈用自排程 + 指數退避，單一請求加逾時避免卡死。
const TG_API_BASE_URL = process.env.TG_API_BASE_URL || 'https://api.telegram.org';
const TG_REQUEST_TIMEOUT_MS = envInt('TG_REQUEST_TIMEOUT_MS', 20000, { min: 1000, max: 120000 });
const TG_POLL_BASE_MS = envInt('TG_POLL_BASE_MS', 2000, { min: 200, max: 60000 });
const TG_POLL_MAX_BACKOFF_MS = envInt('TG_POLL_MAX_BACKOFF_MS', 60000, { min: TG_POLL_BASE_MS, max: 600000 });
const TG_MAX_MESSAGE_CHARS = 4000;
// TG 聊天回覆不擋輪詢迴圈；同時在跑的聊天模型呼叫最多幾則，超過就排隊等前面的回完。
const TG_MAX_CONCURRENT_CHATS = 2;
let tgChatsInFlight = 0;

// 聊天模式（AIWFF_MODE）：聊天呼叫唯讀、無工具，逾時預設 30 秒。
// 多輪不靠 CLI session：同一段對話的前文由 runtime 從 data/conversations 讀出來、重播進 prompt。
const CHAT_TIMEOUT_MS = envInt('AIWFF_CHAT_TIMEOUT_SEC', 30, { min: 1, max: 300 }) * 1000;
const MAX_CHAT_INPUT_CHARS = 8000;
const MAX_CHAT_REPLY_CHARS = 16000;
const MOCK_CHAT_REPLY = '（mock）收到你的訊息。這是 MOCK_WORKER 模式的固定回覆；接上真的模型後，這裡會直接回答。';
const CHAT_TASK_HINT = '不是要建任務？下次用 /chat 開頭';
// 重播前文：最近一則距今超過這個時間，段落標題改成「較早的對話」，免得模型當成剛剛說的。
const CONVERSATION_STALE_MS = 6 * 60 * 60 * 1000;
const CONVERSATION_API_LIMIT = 50;

// 崩潰韌性護欄：把裸露例外/rejection 與非同步回呼裡的 fs 寫入導向 stderr，
// 讓單一失敗只留紀錄、不整隻 runtime 崩掉。設計取捨＝韌性優先於嚴格中止。
function logStderr(context, detail) {
  const message = detail && detail.stack ? detail.stack : detail;
  process.stderr.write(`[${nowIso()}] ${context}: ${message}\n`);
}

function installProcessGuards() {
  process.on('uncaughtException', (err) => {
    logStderr('uncaughtException (survived)', err);
  });
  process.on('unhandledRejection', (reason) => {
    logStderr('unhandledRejection (survived)', reason);
  });
}

function loadDotEnv(envPath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envPath)) {
    return;
  }

  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    // 空白值＝未設定：shell 裡留一個空的 X= 不該把 .env 的值蓋掉。
    if (!match || String(process.env[match[1]] ?? '').trim() !== '') {
      continue;
    }
    process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}

// worker 預設只拿核心環境變數，不整包繼承 process.env（.env 讀進來的 TG_BOT_TOKEN、
// AIWFF_RUNTIME_TOKEN 等不該讓 worker 裡跑的命令讀到）。
// AIWFF_WORKER_INHERIT_ENV=all 可整包繼承；AIWFF_WORKER_ENV_PASSTHROUGH=A,B 可另外放行指定鍵。
const WORKER_ENV_CORE_KEYS = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'OS',
  'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER', 'LOGNAME', 'USERDOMAIN',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'LANG', 'LANGUAGE', 'TERM', 'SHELL', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR',
];
const WORKER_ENV_CORE_PREFIXES = ['LC_', 'ANTHROPIC_', 'CLAUDE_CODE_'];

function buildWorkerEnv(sourceEnv = process.env) {
  const mode = String(sourceEnv.AIWFF_WORKER_INHERIT_ENV || 'core').trim().toLowerCase();
  if (mode === 'all') {
    return { ...sourceEnv };
  }
  const allowed = new Set(WORKER_ENV_CORE_KEYS);
  for (const key of String(sourceEnv.AIWFF_WORKER_ENV_PASSTHROUGH || '').split(',')) {
    const trimmed = key.trim().toUpperCase();
    if (trimmed) {
      allowed.add(trimmed);
    }
  }
  const env = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    const upper = key.toUpperCase();
    if (allowed.has(upper) || WORKER_ENV_CORE_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      env[key] = value;
    }
  }
  return env;
}

function ensureDirectories() {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  fs.mkdirSync(INBOX_DIR, { recursive: true });
  fs.mkdirSync(WORKSPACES_DIR, { recursive: true });
}

function nowIso() {
  return new Date().toISOString();
}

function taskPath(taskId) {
  return path.join(TASKS_DIR, `${taskId}.json`);
}

function progressPath(taskId) {
  return path.join(TASKS_DIR, `${taskId}.progress.jsonl`);
}

function inboxPath(taskId, eventName) {
  return path.join(INBOX_DIR, `${taskId}.${eventName}.json`);
}

function isSafeTaskId(taskId) {
  return /^[A-Za-z0-9._-]+$/.test(taskId);
}

function pauseBriefly(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Atomics 不可用時才空轉；只發生在失敗後的短暫重試。
    }
  }
}

function isTransientJsonRead(error) {
  if (!error) return false;
  if (error.name === 'SyntaxError') return true;
  const code = error.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOENT'
    || code === 'UNKNOWN' || code === 'EAGAIN' || code === 'EBADF';
}

function readJsonFile(filePath, options) {
  // 記事本 / PowerShell 5.1 存的 UTF-8 常帶 BOM，JSON.parse 不吃開頭的 U+FEFF。
  // 換檔或直寫進行中會讀到半截。短暫重試；仍壞就丟原本的錯誤，不改成 {} 或空字串。
  // 清單一檔只讀一次：永久壞檔若沿用 8 次，整份清單會被每檔拖住。
  const attempts = options && Number.isInteger(options.attempts) ? options.attempts : 8;
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      return JSON.parse(raw);
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1 || !isTransientJsonRead(error)) throw error;
      pauseBriefly(40);
    }
  }
  throw lastError;
}

// signalIfMissing：記憶檔（facts.md / preferences.md）不在時 worker 照跑，但要留一筆
// memory_empty 到 stderr，不然完全看不出這輪是在沒有記憶的情況下跑的。
function readTextFileIfExists(filePath, options = {}) {
  if (!fs.existsSync(filePath)) {
    if (options.signalIfMissing) {
      logStderr('memory_empty', `${filePath} not found; worker runs without it`);
    }
    return '';
  }
  return fs.readFileSync(filePath, 'utf8').trim();
}

const MEMORY_FILE_NAMES = ['facts.md', 'preferences.md'];

function memoryFilesStatus(memoryDir = MEMORY_DIR) {
  const status = {};
  for (const name of MEMORY_FILE_NAMES) {
    status[name] = fs.existsSync(path.join(memoryDir, name));
  }
  return status;
}

// 直寫目標檔的話，程序在寫到一半被砍（worker timeout kill、當機、Windows 關機）
// 會留下截斷的 JSON，下一次 readJsonFile 直接 parse 失敗，該 task 狀態就此救不回。
// 改成 同目錄 temp → rename 原子換檔：rename 之前目標檔一直是上一份完整內容。
// rename 在目標被別的程序開著時（Windows 常見）可能 EPERM/EBUSY。先短暫重試，
// 仍失敗才退回直寫。最差也只是回到原本的行為，不會比修之前差。
// 字串值裡的孤立代理字元先換成 U+FFFD（原因見 conversation-store.toWellFormedText），存檔讀回仍是嚴格合法的 JSON。
function writeJsonFile(filePath, value) {
  const text = `${JSON.stringify(value, (_key, v) => conversationStore.toWellFormedText(v), 2)}\n`;
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, text);
    let lastError = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 5) pauseBriefly(20);
      }
    }
    throw lastError;
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {
      // temp 沒建成或已被搬走，忽略
    }
    fs.writeFileSync(filePath, text);
  }
}

// schemas/task.schema.json 從 Phase 1 就宣告了 task 的必填欄位與 status 列舉，
// 但在這次之前全 repo 沒有任何一行程式讀它——契約只躺在檔案裡，落檔端想寫什麼都寫得進去。
// 讀取端已經在替壞 row 擦屁股（下面的 isTaskRow / unreadableTaskRow），代價是失敗要等到
// 讀的時候才發現，而那時目標檔早就被那份壞內容覆蓋掉、原本的好內容救不回來。
// 改成存檔當下就對著同一份 schema 驗：驗不過就不換檔，磁碟上留的仍是上一份完整內容，
// 並且吐一個具名 cause（缺哪個欄位／status 是什麼值），不讓讀取端去猜。
// 這裡只實作 task.schema.json 實際用到的關鍵字（required / type / enum / minLength /
// minimum / maximum / additionalProperties），不為了這件事引入 ajv——本 repo 目前零相依。
const TASK_SCHEMA_PATH = path.join(ROOT_DIR, 'schemas', 'task.schema.json');
let taskSchemaCache = null;

function loadTaskSchema() {
  if (!taskSchemaCache) {
    taskSchemaCache = readJsonFile(TASK_SCHEMA_PATH);
  }
  return taskSchemaCache;
}

function typeViolation(key, value, expected) {
  if (expected === 'integer') {
    return Number.isInteger(value) ? null : `type:${key} expected integer got ${typeof value}`;
  }
  if (expected === 'string') {
    return typeof value === 'string' ? null : `type:${key} expected string got ${typeof value}`;
  }
  return null;
}

// 任務來源（從哪段對話、哪個 bot 建的）：只收英數字、底線、連字號，1 到 64 字。
// conversation_id 之後會被拿來當對話檔名、推回 TG chat id，含 ../ 這類字元一律拒絕寫入。
const TASK_SOURCE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_SOURCE_FIELDS = ['conversation_id', 'bot_id'];

// 回傳 null＝這份 task 可以落檔；回傳字串＝具名 cause，呼叫端據此拒絕換檔。
function taskSchemaViolation(value) {
  let schema;
  try {
    schema = loadTaskSchema();
  } catch (error) {
    // 契約本身讀不到就不放行：fail-closed。寧可這一次不換檔，也不要在沒有契約的狀態下亂寫。
    return `schema_unreadable:${error.message}`;
  }
  if (!isTaskRow(value)) {
    return `not_an_object:${unknownRowTypeOf(value)}`;
  }
  for (const key of schema.required || []) {
    if (!(key in value)) {
      return `missing_required:${key}`;
    }
  }
  const properties = schema.properties || {};
  for (const [key, entry] of Object.entries(value)) {
    const rule = properties[key];
    if (!rule) {
      if (schema.additionalProperties === false) {
        return `unknown_property:${key}`;
      }
      continue;
    }
    const mismatch = typeViolation(key, entry, rule.type);
    if (mismatch) {
      return mismatch;
    }
    if (rule.enum && !rule.enum.includes(entry)) {
      return `enum:${key}=${String(entry)}`;
    }
    if (rule.minLength != null && String(entry).length < rule.minLength) {
      return `too_short:${key}`;
    }
    if (rule.minimum != null && entry < rule.minimum) {
      return `below_minimum:${key}=${entry}`;
    }
    if (rule.maximum != null && entry > rule.maximum) {
      return `above_maximum:${key}=${entry}`;
    }
    if (TASK_SOURCE_FIELDS.includes(key) && !TASK_SOURCE_ID_RE.test(entry)) {
      return `invalid_source_id:${key}`;
    }
  }
  return null;
}

// task 檔唯一的落檔口：先驗 schema 再換檔。驗不過回傳 false 並在 stderr 留具名 cause，
// 目標檔維持上一份內容不動——「拒絕寫壞」優先於「一定要寫進去」。
function safeWriteTaskFile(filePath, task) {
  const violation = taskSchemaViolation(task);
  if (violation) {
    logStderr(`task schema violation, write refused (${filePath})`, violation);
    return false;
  }
  return safeWriteJsonFile(filePath, task);
}

// 給非同步回呼（worker close / timeout / 進度管線）用的容錯寫入：
// 寫失敗只導向 stderr 並回傳 false，不讓例外冒泡成 uncaughtException。
function safeWriteJsonFile(filePath, value) {
  try {
    writeJsonFile(filePath, value);
    return true;
  } catch (error) {
    logStderr(`fs write failed (${filePath})`, error);
    return false;
  }
}

function readTask(taskId) {
  const filePath = taskPath(taskId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return readJsonFile(filePath);
}

// readTask 在 JSON 壞掉時是會拋的（只擋 existsSync，不擋 parse）。從 worker 的
// error / close 回呼裡呼叫它，一拋就直接衝去 uncaughtException——那一趟回呼剩下的事
// 全不會發生，連「worker 為什麼掛掉」這張失敗收據都跟著消失，現場只剩一行
// uncaughtException，看不出成因。收據不得消失：讀不動就回 null 並留具名 cause，
// 讓呼叫端自己決定退回哪份 fallback，而不是整趟被吃掉。
function readTaskSafely(taskId, context) {
  try {
    return readTask(taskId);
  } catch (error) {
    logStderr(`task file unreadable (${context}, ${taskId})`, error.message);
    return null;
  }
}

// 任務清單的每一筆都是獨立的 row：一筆讀不動不該讓整份清單消失。
// 原本的 try/catch 只擋得住「parse 失敗」，擋不住「parse 成功但不是預期形狀」的
// row（null／陣列／字串——舊版格式、或別的工具塞進來的檔）。這種 row 會一路流到
// 下面的 sort，String(b.created_at) 對 null 直接 TypeError，一筆未知型別就讓
// GET /api/tasks 與 webui 首頁整條凍結。改成跳該筆、留一個同形的佔位 row。
// 畫面、事件、health 預設一檔只讀一次。啟動清掃與找待答任務傳 8 次：讀失敗一次
// 會漏收 running，或把正在等回答的任務看成不存在。重試仍失敗就留佔位 row，不外拋。
function isTaskRow(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unknownRowTypeOf(value) {
  if (value === null) {
    return 'null';
  }
  return Array.isArray(value) ? 'array' : typeof value;
}

function unreadableTaskRow(name, reason) {
  return {
    id: name.replace(/\.json$/, ''),
    status: 'failed',
    title: '任務檔無法讀取',
    instruction: reason,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
}

function listTasks(options) {
  ensureDirectories();
  const attempts = options && Number.isInteger(options.attempts) ? options.attempts : 1;
  return fs
    .readdirSync(TASKS_DIR)
    .filter((name) => name.endsWith('.json') && !name.endsWith('.progress.json'))
    .map((name) => {
      let row;
      try {
        row = readJsonFile(path.join(TASKS_DIR, name), { attempts });
      } catch (error) {
        return unreadableTaskRow(name, error.message);
      }
      if (!isTaskRow(row)) {
        return unreadableTaskRow(name, `unknown row type: ${unknownRowTypeOf(row)}`);
      }
      return row;
    })
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

// 篩選查詢回 0 筆時，光一個空陣列分不出三件事：庫裡本來就沒東西／有東西但這個
// status 剛好沒人／status 根本拼錯所以這個查詢永遠不可能命中。三種的下一步動作
// 完全不同（去建任務／去等／去改查詢），回裸 0 等於把判斷成本推給呼叫端。
function taskStatusVocabulary() {
  try {
    const rule = loadTaskSchema().properties.status;
    return Array.isArray(rule.enum) ? rule.enum : [];
  } catch (error) {
    // 契約讀不到就不宣稱知道合法值有哪些，寧可少講一個分支也不要編出一份清單。
    return [];
  }
}

function taskQueryZeroReason(status, totalTasks) {
  if (totalTasks === 0) {
    return { code: 'no_tasks_at_all', detail: '任務庫沒有任何 task 檔，不是篩選條件的問題' };
  }
  const vocabulary = taskStatusVocabulary();
  if (vocabulary.length && !vocabulary.includes(status)) {
    return {
      code: 'unsearchable_status',
      detail: `status=${status} 不在合法值內，這個查詢永遠不可能命中；合法值：${vocabulary.join(' / ')}`,
    };
  }
  return { code: 'no_match_for_status', detail: `庫內共 ${totalTasks} 筆，沒有 status=${status} 的` };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // 收 Buffer、結束時一次解 UTF-8：逐片 `body += chunk` 會把跨片段的中文字切成亂碼。
    // 上限算 bytes（1MB），不是字元數。
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

function timingSafeStringEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function getRequestToken(req) {
  const headerToken = req.headers[RUNTIME_TOKEN_HEADER];
  if (Array.isArray(headerToken)) {
    return headerToken[0] || '';
  }
  if (typeof headerToken === 'string' && headerToken) {
    return headerToken;
  }

  const auth = req.headers.authorization || '';
  const match = String(auth).match(/^Bearer\s+(.+)$/i);
  if (match) {
    return match[1];
  }

  // WebUI 用登入連結換到的 HttpOnly cookie（見 handleLoginLink）。
  return readCookie(req, RUNTIME_TOKEN_COOKIE);
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) {
    return '';
  }
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 0 || part.slice(0, index).trim() !== name) {
      continue;
    }
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch (_) {
      return '';
    }
  }
  return '';
}

// 啟動時決定 runtime token；回傳 generated 讓啟動訊息說明 token 來源。
function initRuntimeToken() {
  const configuredToken = process.env.AIWFF_RUNTIME_TOKEN || '';
  runtimeToken = configuredToken || crypto.randomBytes(24).toString('hex');
  return { generated: !configuredToken };
}

function runtimeLoginUrl() {
  return `http://127.0.0.1:${PORT}/?token=${encodeURIComponent(runtimeToken)}`;
}

const LOGIN_URL_FILE = path.join(DATA_DIR, 'webui_login_url.txt');

function maskedRuntimeLoginUrl() {
  return `http://127.0.0.1:${PORT}/?token=${encodeURIComponent(runtimeToken.slice(0, 4))}…`;
}

// 互動終端機照舊印完整登入連結；stdout 被導到檔案（daemon log）時只印遮罩版，
// 完整連結改寫進 data/webui_login_url.txt，免得 token 留在 log 裡。
function startupLoginLines(isTTY) {
  if (isTTY) {
    return [`登入 WebUI：${runtimeLoginUrl()}`];
  }
  return [
    `登入 WebUI（token 已遮罩）：${maskedRuntimeLoginUrl()}`,
    `完整登入連結在：${LOGIN_URL_FILE}`,
  ];
}

function hasValidRuntimeToken(token) {
  return Boolean(runtimeToken) && timingSafeStringEqual(token, runtimeToken);
}

// GET ?token=：正確 → 發 HttpOnly cookie 並 302 到去掉 token 的同一路徑；錯誤 → 401、不發 cookie。
function handleLoginLink(req, res, url) {
  const token = url.searchParams.get('token') || '';
  if (!hasValidRuntimeToken(token)) {
    sendHtml(
      res,
      401,
      '<!doctype html><meta charset="utf-8"><title>登入連結無效</title>' +
        '<p>登入連結無效。runtime 每次重啟（未設固定 AIWFF_RUNTIME_TOKEN 時）都會換新 token，' +
        '請回到跑 <code>npm run web</code> 的終端機，點最新印出的登入連結。</p>',
    );
    return;
  }
  const next = new URLSearchParams(url.searchParams);
  next.delete('token');
  const query = next.toString();
  res.writeHead(302, {
    location: `${url.pathname}${query ? `?${query}` : ''}`,
    'set-cookie': `${RUNTIME_TOKEN_COOKIE}=${encodeURIComponent(runtimeToken)}; HttpOnly; SameSite=Strict; Path=/`,
    'cache-control': 'no-store',
  });
  res.end();
}

function sameOriginWriteRequest(req) {
  const allowed = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
  for (const name of ['origin', 'referer']) {
    const value = req.headers[name];
    if (!value) {
      continue;
    }
    let parsed;
    try {
      parsed = new URL(Array.isArray(value) ? value[0] : value);
    } catch (_) {
      return false;
    }
    if (!allowed.has(parsed.origin)) {
      return false;
    }
  }
  return true;
}

function verifyWriteAccess(req) {
  const configuredToken = runtimeToken;
  if (!configuredToken) {
    return { ok: false, status: 401, error: 'AIWFF_RUNTIME_TOKEN is required for write requests' };
  }
  if (!timingSafeStringEqual(getRequestToken(req), configuredToken)) {
    return { ok: false, status: 401, error: 'Missing or invalid runtime token' };
  }
  if (!sameOriginWriteRequest(req)) {
    return { ok: false, status: 403, error: 'Cross-origin write request rejected' };
  }
  return { ok: true };
}

// 需要 token 的讀取（目前只有任務產出內容）：同 getRequestToken 三種來源；GET 不做 Origin 檢查。
function verifyReadAccess(req) {
  if (!hasValidRuntimeToken(getRequestToken(req))) {
    return { ok: false, status: 401, error: 'Missing or invalid runtime token' };
  }
  return { ok: true };
}

function htmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function taskTimeMs(task) {
  const value = task.updatedAt || task.updated_at || task.startedAt || task.started_at || task.createdAt || task.created_at;
  const ms = typeof value === 'number' ? value : Date.parse(value || '');
  return Number.isFinite(ms) ? ms : 0;
}

function taskSummary(task) {
  if (task.result && typeof task.result.summary === 'string') {
    return task.result.summary;
  }
  if (typeof task.result_summary === 'string') {
    return task.result_summary;
  }
  if (typeof task.summary === 'string') {
    return task.summary;
  }
  const artifactRef = task.artifact_path || task.artifactPath;
  if (typeof artifactRef !== 'string' || !artifactRef) {
    return '';
  }

  const artifactFile = path.resolve(ROOT_DIR, artifactRef);
  const artifactRoot = path.resolve(ARTIFACTS_DIR);
  if (artifactFile !== artifactRoot && !artifactFile.startsWith(`${artifactRoot}${path.sep}`)) {
    return '';
  }

  try {
    const artifact = readJsonFile(artifactFile);
    return typeof artifact.summary === 'string' ? artifact.summary : '';
  } catch (_) {
    return '';
  }
}

function taskEventSummary(task) {
  if (task.status === 'blocked') {
    if (task.env_hint) {
      return `卡住（環境問題）：${task.env_hint}`;
    }
    return task.blocked_reason ? `卡住：${task.blocked_reason}` : '卡住';
  }
  if (task.status === 'done') {
    return taskSummary(task) || task.artifact_path || '完成';
  }
  return taskSummary(task) || task.error || task.instruction || '';
}

function writeInboxEvent(task, eventName) {
  if (!task || !isSafeTaskId(task.id) || !isSafeTaskId(eventName)) {
    return;
  }
  ensureDirectories();
  const event = {
    task_id: task.id,
    event: eventName,
    status: task.status,
    title: task.title || task.id,
    timestamp: nowIso(),
    ts: Date.now(),
    summary: taskEventSummary(task),
  };
  safeWriteJsonFile(inboxPath(task.id, eventName), event);
}

// 凡因上限而被砍掉的資料，都要能講出「被砍幾筆、因為哪個上限」。
// total 拿不到時 dropped 回 null（由畫面顯示「截斷筆數不可得」），不准填 0 充數。
function truncationInfo(total, returned, limitName, limit, reason) {
  if (!Number.isInteger(total)) {
    return {
      truncated: returned >= limit ? null : false,
      dropped: null,
      total: null,
      limit,
      limit_name: limitName,
      reason,
    };
  }
  const dropped = Math.max(0, total - returned);
  return { truncated: dropped > 0, dropped, total, limit, limit_name: limitName, reason };
}

const INBOX_LIST_CAP = 100;
const EVENT_LIST_CAP = 50;

function collectInboxEvents() {
  ensureDirectories();
  return fs
    .readdirSync(INBOX_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try {
        const event = readJsonFile(path.join(INBOX_DIR, name), { attempts: 1 });
        return { ...event, file: name };
      } catch (error) {
        return {
          file: name,
          event: 'unreadable',
          status: 'blocked',
          title: '收件匣事件無法讀取',
          timestamp: nowIso(),
          ts: Date.now(),
          summary: error.message,
        };
      }
    })
    .sort((a, b) => {
      const left = Number(a.ts) || Date.parse(a.timestamp || '') || 0;
      const right = Number(b.ts) || Date.parse(b.timestamp || '') || 0;
      return right - left;
    });
}

function listInboxEvents() {
  return collectInboxEvents().slice(0, INBOX_LIST_CAP);
}

function parseProgressLine(line) {
  try {
    const value = JSON.parse(line);
    if (typeof value === 'string') {
      return value;
    }
    if (value && typeof value === 'object') {
      if (value.message != null) {
        return String(value.message);
      }
      if (value.text != null) {
        return String(value.text);
      }
      if (value.raw != null) {
        return String(value.raw);
      }
      return JSON.stringify(value);
    }
    return String(value);
  } catch (_) {
    return line;
  }
}

function readProgressLines(taskId, limit = 30) {
  if (!isSafeTaskId(taskId)) {
    return null;
  }
  const filePath = progressPath(taskId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-limit)
    .map(parseProgressLine);
}

// 進度行的時間戳本來就寫在檔裡（appendProgressText 寫 ts、mock worker 寫 at），
// 是 parseProgressLine 只取文字把它丟掉的。trace timeline 要畫時間軸就得拿回來。
// 這是純讀取端解析：寫入端格式一字未動，既有 lines 回傳也一字未動（加性相容）。
function parseProgressTs(line) {
  try {
    const value = JSON.parse(line);
    if (!value || typeof value !== 'object') {
      return null;
    }
    if (Number.isFinite(value.ts)) {
      return Number(value.ts);
    }
    if (typeof value.at === 'string') {
      const parsed = Date.parse(value.at);
      return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
  } catch (_) {
    return null;
  }
}

function readProgressEntries(taskId, limit = 30) {
  if (!isSafeTaskId(taskId)) {
    return null;
  }
  const filePath = progressPath(taskId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-limit)
    .map((line) => ({ ts: parseProgressTs(line), text: parseProgressLine(line) }));
}

// 截斷筆數要是實際計數，不是估計：這裡數的是同一份檔案裡真正的非空行數。
// 讀不到就回 null，讓上層誠實顯示「截斷筆數不可得」。
function countProgressLines(taskId) {
  if (!isSafeTaskId(taskId)) {
    return null;
  }
  const filePath = progressPath(taskId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean).length;
  } catch (_) {
    return null;
  }
}

function normalizeProgressLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return 30;
  }
  return Math.min(parsed, 500);
}

function collectTaskEvents(sinceMs) {
  return listTasks()
    .map((task) => {
      const ts = taskTimeMs(task);
      if (!ts || ts <= sinceMs) {
        return null;
      }
      return {
        ts,
        type: 'task_update',
        id: task.id,
        title: task.title || task.id,
        status: task.status || 'unknown',
        summary: taskSummary(task),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.ts - b.ts);
}

function listTaskEvents(sinceMs) {
  return collectTaskEvents(sinceMs).slice(-EVENT_LIST_CAP);
}

function isSafeMarkdownFileName(name) {
  return /^[A-Za-z0-9._-]+\.md$/i.test(name);
}

function isSafeLogFileName(name) {
  return /^[A-Za-z0-9._-]+\.(log|txt|jsonl|md)$/i.test(name);
}

// UTF-8 續接位元組固定是 0b10xxxxxx。切在位元組數上會把繁中／emoji 從中間剖開，
// 讀出來是 U+FFFD 亂碼。以下兩個 helper 把切點退／進到最近的 code point 邊界。
function utf8SafeEnd(buffer, maxBytes) {
  if (buffer.length <= maxBytes) {
    return buffer.length;
  }
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return end;
}

function utf8SafeStart(buffer) {
  let start = 0;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return start;
}

function readUtf8WithinLimit(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  const raw = fs.readFileSync(filePath);
  const sliced = raw.subarray(0, utf8SafeEnd(raw, maxBytes));
  return {
    text: sliced.toString('utf8'),
    size_bytes: stat.size,
    truncated: raw.length > maxBytes,
  };
}

function readUtf8Tail(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  // 檔尾這一段的開頭可能落在某個字的中間，往後推到下一個字的起頭再解碼。
  const aligned = start > 0 ? buffer.subarray(utf8SafeStart(buffer)) : buffer;
  return {
    text: aligned.toString('utf8'),
    size_bytes: stat.size,
    truncated: start > 0,
  };
}

function splitFrontmatter(rawText) {
  const match = rawText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) {
    return { frontmatter: '', content: rawText };
  }
  return {
    frontmatter: match[1],
    content: rawText.slice(match[0].length),
  };
}

function readMemoryDocument(name) {
  if (!isSafeMarkdownFileName(name)) {
    return null;
  }
  const filePath = path.resolve(MEMORY_DIR, name);
  const memoryRoot = path.resolve(MEMORY_DIR);
  if (filePath !== memoryRoot && !filePath.startsWith(`${memoryRoot}${path.sep}`)) {
    return null;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return null;
  }
  const limited = readUtf8WithinLimit(filePath, MAX_MEMORY_BYTES);
  const parts = splitFrontmatter(limited.text);
  return {
    file: name,
    size_bytes: limited.size_bytes,
    truncated: limited.truncated,
    updated_at: fs.statSync(filePath).mtime.toISOString(),
    frontmatter: parts.frontmatter,
    content: parts.content,
  };
}

function listMemoryDocuments() {
  if (!fs.existsSync(MEMORY_DIR)) {
    return [];
  }
  return fs
    .readdirSync(MEMORY_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isSafeMarkdownFileName(entry.name))
    .map((entry) => readMemoryDocument(entry.name))
    .filter(Boolean)
    .sort((a, b) => a.file.localeCompare(b.file));
}

function listLogFiles() {
  if (!fs.existsSync(LOGS_DIR)) {
    return [];
  }
  return fs
    .readdirSync(LOGS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isSafeLogFileName(entry.name))
    .map((entry) => {
      const filePath = path.join(LOGS_DIR, entry.name);
      const tail = readUtf8Tail(filePath, MAX_LOG_BYTES);
      return {
        file: entry.name,
        size_bytes: tail.size_bytes,
        truncated: tail.truncated,
        tail: tail.text,
        updated_at: fs.statSync(filePath).mtime.toISOString(),
      };
    })
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
}

function listProgressLogLines() {
  return listTasks()
    .slice(0, 20)
    .flatMap((task) => {
      const lines = readProgressLines(task.id, 10) || [];
      return lines.map((line) => ({
        task_id: task.id,
        title: task.title || task.id,
        status: task.status || 'unknown',
        text: line,
      }));
    });
}

function countTasksByStatus(tasks) {
  const counts = {
    total: tasks.length,
    pending: 0,
    running: 0,
    done: 0,
    blocked: 0,
    failed: 0,
    unknown: 0,
  };
  for (const task of tasks) {
    if (Object.prototype.hasOwnProperty.call(counts, task.status)) {
      counts[task.status] += 1;
    } else {
      counts.unknown += 1;
    }
  }
  return counts;
}

function runtimeWorkerMode() {
  if (shouldUseOpenAICompatibleWorker()) {
    return 'openai_compatible';
  }
  return shouldUseMockWorker() ? 'mock' : 'claude';
}

function getHudSnapshot() {
  const tasks = listTasks();
  return {
    ok: true,
    port: PORT,
    uptime_sec: Math.round(process.uptime()),
    worker_mode: runtimeWorkerMode(),
    task_counts: countTasksByStatus(tasks),
    inbox_count: listInboxEvents().length,
    memory_count: listMemoryDocuments().length,
    latest_tasks: tasks.slice(0, 5).map(publicTaskView),
    latest_events: listTaskEvents(0).slice(-5),
  };
}

// health 只回「活著」時，failed 的任務沉在底下沒人看見。這裡數出還停在 failed
// 的任務數與最舊一筆的時間；不參與 ok 判定（ok 仍是 liveness 語意）。
function failedTaskBacklog(tasks) {
  const failed = tasks.filter((task) => task.status === 'failed');
  let oldestAt = null;
  for (const task of failed) {
    const at = String(task.updated_at || task.created_at || '');
    if (at && (oldestAt === null || at < oldestAt)) {
      oldestAt = at;
    }
  }
  return { count: failed.length, oldest_at: oldestAt };
}

// health 帶上 package.json 的 version，重開回訪時看得出跑的是哪一版；讀不到回 null，不讓 health 失敗。
function readRuntimeVersion(filePath = path.join(ROOT_DIR, 'package.json')) {
  try {
    const version = readJsonFile(filePath).version;
    return typeof version === 'string' && version ? version : null;
  } catch {
    return null;
  }
}

function checkPathReadable(id, dirPath) {
  try {
    fs.accessSync(dirPath, fs.constants.R_OK);
    return { id, ok: true, detail: `${path.relative(ROOT_DIR, dirPath) || '.'} 可讀取` };
  } catch (error) {
    return { id, ok: false, detail: error.message };
  }
}

// doctor 的 bots：幾個 bot、預設是誰；有略過的檔或不合法的 model 時標 ok:false 並列出警告。
function botsDoctorCheck() {
  const catalog = botRegistry.loadBots();
  const summary =
    catalog.source === 'builtin'
      ? `1 個（只有內建助理 ${catalog.defaultBot.id}，沒有可用的 bot 檔）`
      : `${catalog.bots.length} 個，預設 ${catalog.defaultBot.id}`;
  if (!catalog.warnings.length) {
    return { ok: true, detail: summary };
  }
  return { ok: false, detail: `${summary}；警告：${catalog.warnings.join('；')}`, warnings: catalog.warnings };
}

function getDoctorReport() {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const checks = [
    { id: 'node_version', ok: nodeMajor >= 18, detail: `${process.version} ${nodeMajor >= 18 ? '>=' : '<'} 18` },
    checkPathReadable('tasks_dir', TASKS_DIR),
    checkPathReadable('inbox_dir', INBOX_DIR),
    checkPathReadable('memory_dir', MEMORY_DIR),
    { id: 'worker_mode', ok: true, detail: runtimeWorkerMode() },
    { id: 'chat_mode', ...chatModeCheck() },
    { id: 'telegram', ...telegramDoctorCheck() },
    { id: 'bots', ...botsDoctorCheck() },
    { id: 'port', ok: true, detail: String(PORT) },
  ];
  return {
    ok: checks.every((check) => check.ok),
    checks,
    next_actions: checks.filter((check) => !check.ok).map((check) => `修正 ${check.id}: ${check.detail}`),
  };
}

function botsSettingsSnapshot() {
  const catalog = botRegistry.loadBots();
  return { count: catalog.bots.length, default_bot_id: catalog.defaultBot.id, warnings: catalog.warnings };
}

function getSettingsSnapshot() {
  return {
    ok: true,
    port: PORT,
    worker_mode: runtimeWorkerMode(),
    chat_mode: runtimeChatMode(),
    // WebUI 用這個判斷聊天框要不要先停用：unsupported＝這個 provider 沒有聊天路徑。
    chat_backend: chatBackend(),
    confirm_auto_task: confirmAutoTaskEnabled(),
    bots: botsSettingsSnapshot(),
    default_worker_timeout_sec: DEFAULT_WORKER_TIMEOUT_SEC,
    max_worker_timeout_sec: MAX_WORKER_TIMEOUT_SEC,
    memory_source: 'memory/*.md',
    writable_data_dirs: ['data/tasks', 'data/artifacts', 'data/inbox'],
    endpoints: [
      { name: 'HUD', route: 'GET /api/hud + GET /api/health' },
      { name: '對話 / 新任務', route: 'POST /api/chat, POST /api/chat/confirm, POST /api/tasks, GET /api/tasks/:id/result, GET /api/conversations/:id' },
      { name: 'bot 清單', route: 'GET /api/bots' },
      { name: '任務', route: 'GET /api/tasks, GET /api/tasks/:id' },
      { name: '進度 / 事件', route: 'GET /api/events, GET /api/tasks/:id/progress' },
      { name: '收件匣 / 卡住', route: 'GET /api/inbox, GET /api/tasks?status=blocked' },
      { name: '記憶', route: 'GET /api/memory, GET /api/memory/:file' },
      { name: '紀錄', route: 'GET /api/logs' },
      { name: '診斷 / 設定', route: 'GET /api/doctor, GET /api/settings' },
    ],
  };
}

function renderHome() {
  return fs.readFileSync(path.join(__dirname, 'webui.html'), 'utf8');
}

function spawnMockWorker(task) {
  const taskId = task.id;
  const timeoutMs = normalizeWorkerTimeoutSec(task) * 1000;
  let timedOut = false;
  const phaseTracker = createWorkerPhaseTracker('spawn');
  const child = spawn('node', ['examples/mock-worker/worker.js', taskId], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: 'ignore',
    env: buildWorkerEnv(),
  });
  trackWorker(taskId, child);
  // stdio 是 ignore，沒有輸出可以再細分；只能誠實說「已 detach、之後看不見」。
  phaseTracker.enter('detached_no_stdio');
  const timer = setTimeout(() => {
    timedOut = true;
    markTaskBlockedByTimeout(taskId, task, phaseTracker);
    // mock worker 是直接 spawn 的 node、自己不再開子行程，child.kill() 就是整棵樹；
    // 不走 taskkill 是為了讓它當場結束，續跑時不必等外部指令收尾。
    child.kill();
  }, timeoutMs);

  child.on('error', (error) => {
    clearTimeout(timer);
    // 先留收據再談落檔：task 檔可能已經不見或壞掉，那時下面整段都做不成，
    // 但「worker 起不來、成因是什麼」這件事不該跟著一起消失。
    logStderr(`mock worker spawn failed (${taskId})`, error.message);
    const task = readTaskSafely(taskId, 'mock worker spawn error');
    if (!task) {
      return;
    }
    task.status = 'failed';
    task.error = error.message;
    task.updated_at = nowIso();
    safeWriteTaskFile(taskPath(taskId), task);
  });

  child.on('close', (code, signal) => {
    clearTimeout(timer);
    if (timedOut) {
      return;
    }
    const latestTask = readTaskSafely(taskId, 'mock worker close');
    if (!latestTask) {
      return;
    }
    if (latestTask.status === 'done' || latestTask.status === 'blocked') {
      writeInboxEvent(latestTask, latestTask.status);
      onTaskSettled(latestTask);
      return;
    }
    // worker 沒寫完結狀態就退出（例如一啟動就掛）：當場具名標 failed，不讓任務停在 running 等逾時。
    if (latestTask.status !== 'failed') {
      const exitReason = code === null ? `signal ${signal || 'unknown'}` : `code ${code}`;
      const failedTask = updateTaskStatus(latestTask, 'failed', {
        error: `Mock worker exited with ${exitReason} before finishing (status was ${latestTask.status})`,
      });
      onTaskSettled(failedTask);
    }
  });

  child.unref();
}

function artifactResultPath(taskId) {
  return path.join(ARTIFACTS_DIR, `${taskId}.result.md`);
}

function artifactResultRef(taskId) {
  return path.relative(ROOT_DIR, artifactResultPath(taskId)).replaceAll(path.sep, '/');
}

function workspaceResultFile(taskId) {
  return path.join(taskWorkspacePath(taskId), `${taskId}.result.md`);
}

// 續跑前把工作資料夾裡上一棒的半成品先送進成果區，讓既有的「改名放到旁邊」接得住。
// 成果區已經有檔時，工作資料夾那份不能留著：下一棒若安靜結束，會被誤判成做完。
function parkWorkspaceResult(taskId) {
  const from = workspaceResultFile(taskId);
  let stat = null;
  try {
    stat = fs.lstatSync(from);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return;
  const to = artifactResultPath(taskId);
  if (!fs.existsSync(to)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    return;
  }
  // 兩邊都有檔時改名留著，不刪：看不出哪一份比較完整，刪了就找不回來。
  for (let index = 1; index <= 100; index += 1) {
    const kept = path.join(taskWorkspacePath(taskId), `${taskId}.result.kept-resume-${index}.md`);
    if (fs.existsSync(kept)) continue;
    fs.renameSync(from, kept);
    appendProgressText(taskId, `Previous result kept in workspace: ${kept}`);
    return;
  }
  throw new Error('too many kept resume results');
}

// 真 Claude 在工作資料夾裡寫得出檔；成果先落在 cwd，這裡搬進 data/artifacts。
// 連結或已經在成果區的檔不動。搬失敗就當沒有成果，讓任務走原本的失敗路徑。
function workspaceResultAdopted(taskId) {
  const from = workspaceResultFile(taskId);
  const to = artifactResultPath(taskId);
  try {
    if (!fs.existsSync(to)) {
      let stat = null;
      try {
        stat = fs.lstatSync(from);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (stat && stat.isFile() && !stat.isSymbolicLink()) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
      }
    }
  } catch (error) {
    logStderr('adopt workspace result', error.message);
    return false;
  }
  return fs.existsSync(to);
}

// 讀取任務產出給 WebUI 對話分頁顯示。task id 必須是 UUID（createTask 用 crypto.randomUUID）；
// 路徑只由程式組出 data/artifacts/<id>.result.md 或 .result.json，不接受使用者給的路徑。
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RESULT_CONTENT_BYTES = 64 * 1024;

function isUuidTaskId(taskId) {
  return TASK_ID_PATTERN.test(String(taskId));
}

// 依 UTF-8 位元組截斷，切點退到字元開頭，避免切出半個中文字。
function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(String(text), 'utf8');
  if (buffer.length <= maxBytes) {
    return { content: buffer.toString('utf8'), truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return { content: buffer.subarray(0, end).toString('utf8'), truncated: true };
}

function readTaskResult(taskId) {
  const artifactRoot = path.resolve(ARTIFACTS_DIR);
  const candidates = [
    { format: 'md', file: path.resolve(ARTIFACTS_DIR, `${taskId}.result.md`) },
    { format: 'json', file: path.resolve(ARTIFACTS_DIR, `${taskId}.result.json`) },
  ];
  for (const candidate of candidates) {
    // 防路徑穿越的第二道：組出來的檔案必須直接落在 data/artifacts 底下。
    if (path.dirname(candidate.file) !== artifactRoot || !fs.existsSync(candidate.file)) {
      continue;
    }
    const raw = fs.readFileSync(candidate.file, 'utf8');
    if (candidate.format === 'md') {
      return { format: 'md', ...truncateUtf8(raw, MAX_RESULT_CONTENT_BYTES) };
    }
    let text = raw;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.summary === 'string') {
        text = parsed.summary;
      }
    } catch (_) {
      // JSON 壞掉就回原文字串。
    }
    return { format: 'json', ...truncateUtf8(text, MAX_RESULT_CONTENT_BYTES) };
  }
  return null;
}

function handleTaskResult(req, res, rawId) {
  const readAccess = verifyReadAccess(req);
  if (!readAccess.ok) {
    sendJson(res, readAccess.status, { ok: false, error: readAccess.error });
    return;
  }
  if (!isUuidTaskId(rawId)) {
    sendJson(res, 400, { ok: false, error: 'invalid task id' });
    return;
  }
  const task = readTask(rawId);
  if (!task) {
    sendJson(res, 404, { ok: false, error: '找不到任務' });
    return;
  }
  const result = task.status === 'done' ? readTaskResult(rawId) : null;
  if (!result) {
    sendJson(res, 404, { ok: false, error: 'result not ready' });
    return;
  }
  sendJson(res, 200, {
    ok: true,
    task_id: task.id || rawId,
    status: task.status,
    format: result.format,
    content: result.content,
    truncated: result.truncated,
  });
}

// 不用 token 的任務端點（GET /api/tasks、GET /api/tasks/:id、HUD 的最近任務）：拿掉提問與回答的內文，
// 只回一個布林 has_question。內文從要 token 的 GET /api/tasks/:id/question 拿。
const PRIVATE_TASK_FIELDS = ['question', 'resume_answer', 'resume_question'];

function publicTaskView(task) {
  if (!task || typeof task !== 'object') {
    return task;
  }
  const view = { ...task };
  for (const field of PRIVATE_TASK_FIELDS) {
    delete view[field];
  }
  view.has_question = typeof task.question === 'string' && task.question.length > 0;
  return view;
}

function handleTaskQuestion(req, res, rawId) {
  const readAccess = verifyReadAccess(req);
  if (!readAccess.ok) {
    sendJson(res, readAccess.status, { ok: false, error: readAccess.error });
    return;
  }
  if (!isUuidTaskId(rawId)) {
    sendJson(res, 400, { ok: false, error: 'invalid task id' });
    return;
  }
  let task;
  try {
    task = readTask(rawId);
  } catch (error) {
    sendJson(res, 409, { ok: false, error: `任務檔讀不動：${error.message}` });
    return;
  }
  if (!task) {
    sendJson(res, 404, { ok: false, error: '找不到任務' });
    return;
  }
  sendJson(res, 200, {
    ok: true,
    task_id: task.id || rawId,
    status: task.status,
    blocked_reason: task.blocked_reason || null,
    waiting_for_answer: isQuestionTask(task),
    question: typeof task.question === 'string' ? task.question : null,
    resume_question: typeof task.resume_question === 'string' ? task.resume_question : null,
    resume_answer: typeof task.resume_answer === 'string' ? task.resume_answer : null,
  });
}

function appendProgressText(taskId, line) {
  // 進度是 best-effort：寫失敗（如磁碟滿）只記 stderr，不炸掉 stdout 事件回呼。
  try {
    fs.appendFileSync(progressPath(taskId), `${JSON.stringify({ ts: Date.now(), text: line })}\n`);
  } catch (error) {
    logStderr(`progress append failed (${taskId})`, error);
  }
}

function normalizeWorkerTimeoutSec(task) {
  const value = Number(task && task.timeout_sec);
  if (!Number.isInteger(value) || value <= 0) {
    return DEFAULT_WORKER_TIMEOUT_SEC;
  }
  return Math.min(value, MAX_WORKER_TIMEOUT_SEC);
}

function normalizeOptionalTimeoutSec(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }
  return Math.min(parsed, MAX_WORKER_TIMEOUT_SEC);
}

// 逾時只吐一個聚合總時長時，「根本沒起來」「起來了一個位元組都沒回」「講到一半停住」
// 三種卡法在帳上長得一模一樣，下一棒只能整支重跑一次才知道要修哪段。
// 追蹤器記住「現在在哪個 phase、在這個 phase 待了多久」，讓逾時收據點得出名字。
// stuck_sec 是「進這個 phase 多久了」，一路穩定吐字的 worker 也會一直長大；
// 要分「卡住不恢復」和「只是慢」得另外記最後一次有進展的時刻（idle_sec）。
//
// 但只記「當下這個 phase」時，它之前那幾段在帳上等於不存在：收據寫
// phase=streaming stuck=540s、預算 600s，中間那 60s 花在 spawn 還是 prompt_sent
// 讀不出來——時間軸有洞，而洞的大小剛好是「還沒被點名的那幾段」。
// 改成記 span：每次換 phase 就把上一段收起來，讓 tracker 起點到 now 這條線
// 被連續切完，沒有任何一秒沒有歸屬（相鄰兩段共用同一個時間點）。
function createWorkerPhaseTracker(initialPhase) {
  const startedAt = Date.now();
  // phases[i] 是第 i 段的名字，boundaries[i] 是它的起點；第 i 段的終點就是
  // boundaries[i+1]（最後一段的終點是 snapshot 當下的 now）。邊界只存一份，
  // 「上一段結束 === 下一段開始」就不是靠事後對帳維持的，而是資料結構本身。
  const phases = [initialPhase];
  const boundaries = [startedAt];
  let lastProgressAt = startedAt;
  return {
    enter(nextPhase) {
      // 每次呼叫都算一次進展（stdout/stderr 每個 chunk 都會打進來），
      // 相同 phase 時只更新 lastProgressAt，邊界留給「這個 phase 待多久」。
      lastProgressAt = Date.now();
      if (phases[phases.length - 1] === nextPhase) {
        return;
      }
      phases.push(nextPhase);
      boundaries.push(lastProgressAt);
    },
    snapshot() {
      const now = Date.now();
      const since = boundaries[boundaries.length - 1];
      // 每個邊界只換算一次秒數再由前後兩段共用：各自 round 的話，同一個時間點
      // 會被算出兩個值，湊出 1 秒的假空隙或假重疊——無 gap 就又變成近似的。
      const edgeSec = [...boundaries, now].map((ms) => Math.round((ms - startedAt) / 1000));
      return {
        phase: phases[phases.length - 1],
        stuck_sec: Math.round((now - since) / 1000),
        idle_sec: Math.round((now - lastProgressAt) / 1000),
        // 相對 tracker 起點的秒數；span[i].end_sec === span[i+1].start_sec。
        phase_spans: phases.map((name, i) => ({
          phase: name,
          start_sec: edgeSec[i],
          end_sec: edgeSec[i + 1],
        })),
      };
    },
  };
}

// 收據上的時間軸：`spawn 0-3s > prompt_sent 3-5s > streaming 5-600s`。
// 落檔只留這個字串而不是 span 陣列——task.schema.json 的驗證器（見上面
// taskSchemaViolation）只實作 string / integer 的 type 檢查，塞一個 array 欄位進去
// 會是「schema 宣告了、驗證器不管」的空頭契約，反而多開一個沒人擋的落檔面。
function formatPhaseSpans(spans) {
  if (!Array.isArray(spans) || spans.length === 0) {
    return null;
  }
  return spans.map((span) => `${span.phase} ${span.start_sec}-${span.end_sec}s`).join(' > ');
}

// 逾時的兩種具名判定（第三種是誠實的「看不到」）：
//   stalled — 無進展時間超標，是真的卡住不恢復
//   slow    — 一直有進展，只是總時長撞到預算
//   unknown — 這條路沒有進展管道（stdio ignore / 沒帶追蹤器），觀測不到就不准硬判
// 沒有 idle 訊號時判 stalled 等於拿「我沒看」當「它卡住」，那是偽造而不是判定。
function classifyTimeout(phase, idleSec, timeoutSec) {
  if (phase === 'unknown' || phase === 'detached_no_stdio' || !Number.isFinite(idleSec)) {
    return 'unknown';
  }
  const threshold = Math.min(WORKER_STALL_IDLE_SEC, timeoutSec);
  return idleSec >= threshold ? 'stalled' : 'slow';
}

function markTaskBlockedByTimeout(taskId, fallbackTask, phaseTracker, stopNote) {
  // 這裡是「worker 被砍」那條路：從 setTimeout 進來，一拋就沒人接，
  // 連 blocked_reason=timeout 這張收據都不會產生。讀不動就退回 fallbackTask。
  const currentTask = readTaskSafely(taskId, 'worker timeout kill') || fallbackTask;
  if (!currentTask || currentTask.status === 'done' || currentTask.status === 'blocked') {
    return currentTask;
  }
  // 沒帶追蹤器的呼叫端寧可標 unknown，也不要讓帳上看起來像是查過了才沒寫。
  const { phase, stuck_sec: stuckSec, idle_sec: idleSec, phase_spans: phaseSpans } = phaseTracker
    ? phaseTracker.snapshot()
    : { phase: 'unknown', stuck_sec: null, idle_sec: null, phase_spans: null };
  const timeoutSec = normalizeWorkerTimeoutSec(currentTask);
  const kind = classifyTimeout(phase, idleSec, timeoutSec);
  const stuckDetail = stuckSec == null ? '' : `, stuck ${stuckSec}s`;
  const idleDetail = kind === 'unknown' ? '' : `, idle ${idleSec}s`;
  const timeline = formatPhaseSpans(phaseSpans);
  const timelineDetail = timeline ? `, timeline ${timeline}` : '';
  const stopDetail = stopNote ? `; ${stopNote}` : '';
  const timeoutText = `Worker timed out after ${timeoutSec} seconds (kind=${kind}, phase=${phase}${stuckDetail}${idleDetail}${timelineDetail})${stopDetail}`;
  appendProgressText(taskId, timeoutText);
  // blocked_reason 維持 'timeout'（收件匣摘要與既有契約照舊），phase / kind 走新欄位另外具名。
  // stuck 秒數量不到時整個欄位不寫：task.schema.json 的 integer 欄位不收 null，
  // 硬塞會讓落檔驗不過、連 blocked 收據都寫不進去。idle 秒同理。
  // last_error 換成這一次逾時的說明：不寫的話，續跑過的任務帳上還會掛著上一棒的原因。
  const patch = { blocked_reason: 'timeout', timeout_phase: phase, timeout_kind: kind, last_error: timeoutText };
  if (stuckSec != null) {
    patch.timeout_phase_stuck_sec = stuckSec;
  }
  // 沒帶追蹤器的呼叫端量不到 span，整個欄位不寫——空字串會讓「沒量到」
  // 看起來像「量到了一條空的時間軸」。
  if (timeline) {
    patch.timeout_phase_timeline = timeline;
  }
  if (kind !== 'unknown') {
    patch.timeout_idle_sec = idleSec;
  }
  return updateTaskStatus(currentTask, 'blocked', patch);
}

function pipeStdoutProgress(taskId, stream) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      if (line) {
        appendProgressText(taskId, line);
      }
    }
  });
  stream.on('end', () => {
    if (buffer) {
      appendProgressText(taskId, buffer);
    }
  });
}

// 完成通知直接帶產出內容（前 1500 字），讀不到產出才退回顯示路徑；整則仍守 4000 字上限。
const TG_TASK_RESULT_PREVIEW_CHARS = 1500;

function telegramTaskDoneText(task) {
  const header = `✅ 任務完成：${task.title}`;
  let result = null;
  try {
    result = isUuidTaskId(task.id) ? readTaskResult(task.id) : null;
  } catch (error) {
    logStderr('telegram-task-result', error);
  }
  const content = result && typeof result.content === 'string' ? result.content.trim() : '';
  let text;
  if (!content) {
    text = `${header}\n結果：${task.artifact_path}`;
  } else {
    const more = content.length > TG_TASK_RESULT_PREVIEW_CHARS || result.truncated;
    text = `${header}\n\n${content.slice(0, TG_TASK_RESULT_PREVIEW_CHARS)}${more ? '\n…（完整內容請看 WebUI 或產出檔）' : ''}`;
  }
  return text.length > TG_MAX_MESSAGE_CHARS ? `${text.slice(0, TG_MAX_MESSAGE_CHARS - 1)}…` : text;
}

// 卡住、失敗的原因：只取第一行、最多 500 字，不把堆疊帶給使用者。
function taskSettledReason(task) {
  let reason;
  if (task.status === 'blocked') {
    reason = task.env_hint ? `環境問題，${task.env_hint}` : task.blocked_reason || '未知';
  } else {
    reason = task.error || '未知';
  }
  const firstLine = String(reason).split(/\r?\n/)[0].trim() || '未知';
  return firstLine.length > 500 ? `${firstLine.slice(0, 500)}…` : firstLine;
}

// 任務問問題時給人看的問題本文：一行、最多 1000 字（worker 端已截過，這裡再保險一次）。
function taskQuestionText(task) {
  const question = Array.from(String(task.question || '').trim()).slice(0, MAX_TASK_QUESTION_CHARS).join('');
  return question || '（worker 沒有留下問題內容）';
}

const TG_QUESTION_HEADER = '❓ 任務需要你回答：';

function telegramTaskSettledText(task) {
  if (task.status === 'done') {
    return telegramTaskDoneText(task);
  }
  if (isQuestionTask(task)) {
    const text = `${TG_QUESTION_HEADER}${task.title}\n${taskQuestionText(task)}\n直接回覆這則訊息，或用 /answer <答案>`;
    return text.length > TG_MAX_MESSAGE_CHARS ? `${text.slice(0, TG_MAX_MESSAGE_CHARS - 1)}…` : text;
  }
  if (task.status === 'blocked') {
    return `⚠️ 任務卡住：${task.title}\n原因：${taskSettledReason(task)}`;
  }
  return `❌ 任務失敗：${task.title}\n原因：${taskSettledReason(task)}`;
}

// 舊路徑：沒有 conversation_id 的任務（加對話來源之前建的）才用記憶體裡的 tgPendingNotify。
function notifyTelegramTaskDone(task) {
  const chatId = tgPendingNotify[task.id];
  if (!chatId || !process.env.TG_BOT_TOKEN) {
    return;
  }
  tgRequest(process.env.TG_BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: telegramTaskSettledText(task) })
    .then((data) => rememberTelegramQuestionMessage(task, chatId, data))
    .catch(() => {});
  delete tgPendingNotify[task.id];
}

// 提問訊息 → 任務 id 的對照表（「直接回覆這則訊息」用）。只放記憶體：runtime 重啟後就沒了，那時請使用者改用 /answer。
const MAX_TG_QUESTION_MESSAGES = 200;
const tgQuestionMessages = new Map();

function telegramQuestionMessageKey(chatId, messageId) {
  return `${chatId}:${messageId}`;
}

function rememberTelegramQuestionMessage(task, chatId, data) {
  if (!isQuestionTask(task) || !data || data.ok === false || !data.result || data.result.message_id === undefined) {
    return;
  }
  tgQuestionMessages.set(telegramQuestionMessageKey(chatId, data.result.message_id), task.id);
  while (tgQuestionMessages.size > MAX_TG_QUESTION_MESSAGES) {
    tgQuestionMessages.delete(tgQuestionMessages.keys().next().value);
  }
}

// 寫進對話紀錄的任務結果：done 帶產出前 1500 字；blocked、failed 只寫原因。
function taskResultConversationText(task) {
  if (task.status === 'done') {
    let result = null;
    try {
      result = isUuidTaskId(task.id) ? readTaskResult(task.id) : null;
    } catch (error) {
      logStderr('conversation-task-result', error);
    }
    const content = result && typeof result.content === 'string' ? result.content.trim() : '';
    if (!content) {
      return `任務完成：${task.title}\n結果：${task.artifact_path || '（沒有產出）'}`;
    }
    const more = content.length > TG_TASK_RESULT_PREVIEW_CHARS || result.truncated;
    return `任務完成：${task.title}\n\n${content.slice(0, TG_TASK_RESULT_PREVIEW_CHARS)}${more ? '\n…（完整內容請看 WebUI 或產出檔）' : ''}`;
  }
  if (isQuestionTask(task)) {
    return `任務需要你回答：${task.title}\n${taskQuestionText(task)}`;
  }
  if (task.status === 'blocked') {
    return `任務卡住：${task.title}\n原因：${taskSettledReason(task)}`;
  }
  return `任務失敗：${task.title}\n原因：${taskSettledReason(task)}`;
}

// tg-<chat id>（非預設 bot 再加 -<botId>）推回 chat id：先去掉 bot 後綴，開頭的 m 換回負號。推不回來回 null。
function telegramChatIdFromConversationId(conversationId, botId) {
  let base = String(conversationId || '');
  if (botId && base.endsWith(`-${botId}`)) {
    let defaultBotId = null;
    try {
      defaultBotId = botRegistry.loadBots().defaultBot.id;
    } catch (error) {
      logStderr('task-settled bots', error);
    }
    if (botId !== defaultBotId) {
      base = base.slice(0, -(botId.length + 1));
    }
  }
  const match = base.match(/^tg-(m?)(\d{1,32})$/);
  if (!match) {
    return null;
  }
  return `${match[1] ? '-' : ''}${match[2]}`;
}

// 任務結果送回 TG：推回的 chat id 一定要等於 ADMIN_TG_CHAT_ID 才送，不等只寫 stderr。
function notifyTelegramConversationTask(task) {
  const token = process.env.TG_BOT_TOKEN;
  const adminId = process.env.ADMIN_TG_CHAT_ID;
  const chatId = telegramChatIdFromConversationId(task.conversation_id, task.bot_id);
  if (!chatId) {
    logStderr('task-settled telegram', `task ${task.id}: cannot derive a chat id from conversation ${task.conversation_id}, not sent`);
    return;
  }
  if (!adminId || String(chatId) !== String(adminId)) {
    logStderr('task-settled telegram', `task ${task.id}: chat ${chatId} is not ADMIN_TG_CHAT_ID, not sent`);
    return;
  }
  if (!token) {
    return;
  }
  tgRequest(token, 'sendMessage', { chat_id: chatId, text: telegramTaskSettledText(task) })
    .then((data) => {
      if (data && data.ok === false) {
        logStderr('task-settled telegram', data.description || 'sendMessage returned ok:false');
        return;
      }
      rememberTelegramQuestionMessage(task, chatId, data);
    })
    .catch((error) => logStderr('task-settled telegram', error));
}

// 同一個任務、同一個狀態只處理一次（續跑算新的一棒，用 resume_count 分開）。
const TASK_SETTLED_STATUSES = new Set(['done', 'blocked', 'failed']);
const settledTaskKeys = new Set();

// 任務進入 done、blocked、failed 時唯一的出口：有 conversation_id 就把結果寫回那段對話，
// tg- 開頭的對話再送一則 TG；沒有 conversation_id 的舊任務退回 tgPendingNotify。重試中的 running 不會走到這裡。
function onTaskSettled(task) {
  if (!task || !TASK_SETTLED_STATUSES.has(task.status)) {
    return;
  }
  const key = `${task.id}:${task.status}:${task.resume_count || 0}`;
  if (settledTaskKeys.has(key)) {
    return;
  }
  settledTaskKeys.add(key);
  if (!task.conversation_id) {
    notifyTelegramTaskDone(task);
    return;
  }
  delete tgPendingNotify[task.id];
  if (!conversationStore.isValidConversationId(task.conversation_id)) {
    logStderr('task-settled', `task ${task.id}: invalid conversation_id, result not recorded`);
    return;
  }
  try {
    appendConversation(task.conversation_id, { role: 'system', kind: 'task_result', text: taskResultConversationText(task) });
  } catch (error) {
    logStderr('task-settled conversation', error);
  }
  if (/^tg-/.test(task.conversation_id)) {
    notifyTelegramConversationTask(task);
  }
}

// askQuestions：只有 Claude worker 會判讀 BLOCKED: 問題，agy 那條不教它問（問了也接不住，只會變成沒產出的失敗）。
function buildClaudePrompt(task, { askQuestions = true } = {}) {
  const systemPrompt = readTextFileIfExists(path.join(ROOT_DIR, 'CLAUDE.md'));
  const facts = readTextFileIfExists(path.join(MEMORY_DIR, 'facts.md'), { signalIfMissing: true });
  const preferences = readTextFileIfExists(path.join(MEMORY_DIR, 'preferences.md'), { signalIfMissing: true });

  return `${systemPrompt}

## 記憶
${facts}
${preferences}

## 任務
標題: ${task.title}
指令: ${task.instruction}
任務ID: ${task.id}

${buildCheckpointPromptSection(task)}

結果請寫到: ${path.join(taskWorkspacePath(task.id), `${task.id}.result.md`)}
最後一行必須寫: DONE: <一句話說你完成了什麼>
${askQuestions ? QUESTION_PROMPT_SECTION : ''}`;
}

const QUESTION_PROMPT_SECTION = `
## 缺資訊時問使用者
缺少關鍵資訊、又不能合理假設時，不要亂猜：最後一行寫 BLOCKED: <一個要問使用者的具體問題>，然後結束；這時不用寫結果檔。
`;

// 任務問問題：Claude worker exit 0、沒有結果檔、stdout 最後一個非空行以 BLOCKED: 開頭時，
// 任務停成 blocked（blocked_reason=question），問題存在 question，等使用者回答後帶著答案續跑。
const WORKER_QUESTION_PREFIX = 'BLOCKED:';
const MAX_TASK_QUESTION_CHARS = 1000;
const MAX_TASK_ANSWER_CHARS = 2000;

// 回傳問題文字（最多 1000 字）；最後一個非空行不是 BLOCKED: 開頭、或冒號後面是空的就回 null。
function workerQuestionFromStdout(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line) {
      continue;
    }
    if (!line.startsWith(WORKER_QUESTION_PREFIX)) {
      return null;
    }
    const question = Array.from(line.slice(WORKER_QUESTION_PREFIX.length).trim());
    return question.length ? question.slice(0, MAX_TASK_QUESTION_CHARS).join('') : null;
  }
  return null;
}

function isQuestionTask(task) {
  return Boolean(task) && task.status === 'blocked' && task.blocked_reason === 'question';
}

function updateTaskStatus(task, status, extra = {}) {
  const previousStatus = task.status;
  const nextTask = {
    ...task,
    ...extra,
    status,
    updated_at: nowIso(),
  };
  safeWriteTaskFile(taskPath(task.id), nextTask);
  if ((status === 'done' || status === 'blocked') && previousStatus !== status) {
    writeInboxEvent(nextTask, status);
  }
  return nextTask;
}

function quoteWindowsCommand(command) {
  const value = String(command).trim();
  if (!value || (value.startsWith('"') && value.endsWith('"')) || !/\s/.test(value)) {
    return value || '""';
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

function taskWorkspacePath(taskId) {
  return path.join(WORKSPACES_DIR, taskId);
}

// 斷點續傳：worker 每做完一步，就在自己 workspace 的 CHECKPOINT.txt 追加一行步驟名稱。
// 放在 workspace（worker 的 cwd）是因為 Claude worker 本來就能寫那裡，不用多開目錄權限；
// 一行一步、只追加：被砍在寫到一半時最多壞最後一行，前面已記下的步驟都還在。
// 任務中斷後用 POST /api/tasks/<id>/resume 重跑，同一個 workspace 的這份檔會被帶進下一棒。
const CHECKPOINT_FILENAME = 'CHECKPOINT.txt';

function checkpointPath(taskId) {
  return path.join(taskWorkspacePath(taskId), CHECKPOINT_FILENAME);
}

// 讀 checkpoint：回傳 { steps, rejected, partial }。
// - steps：已完成的步驟（去重、保留先後）；檔不在就是空陣列，等於從頭做。
// - 只採用「以換行結尾」的行：最後一行沒換行，代表上一棒寫到一半被砍，那一步不算做完（partial 記下它）。
// - 檔裡有 NUL 或 UTF-16 BOM（PS5.1 的 >>、Out-File 預設就會寫成這樣）時整份不採用，rejected 寫具名原因；
//   硬讀會讀出夾 \u0000 的亂碼，被當成「已完成步驟」交給下一棒。UTF-8 BOM 照常去掉。
function readCheckpoint(taskId) {
  const empty = { steps: [], rejected: null, partial: null };
  if (!isSafeTaskId(taskId)) {
    return empty;
  }
  let buffer;
  try {
    buffer = fs.readFileSync(checkpointPath(taskId));
  } catch (_) {
    return empty;
  }
  if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) {
    return { ...empty, rejected: 'utf16_encoding' };
  }
  if (buffer.includes(0)) {
    return { ...empty, rejected: 'nul_bytes' };
  }
  const lines = buffer.toString('utf8').replace(/^﻿/, '').split(/\r?\n/);
  const tail = lines.pop().trim();
  const steps = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line && !line.startsWith('#') && !steps.includes(line)) {
      steps.push(line);
    }
  }
  return { steps, rejected: null, partial: tail || null };
}

function readCheckpointSteps(taskId) {
  return readCheckpoint(taskId).steps;
}

// 續跑時把上一棒留下的產出改名放旁邊：done 的判定只看結果檔在不在，
// 舊的半成品留在原位的話，下一棒什麼都沒做、exit 0 也會被當成完成。
const PREVIOUS_ARTIFACT_SUFFIXES = [
  ['.result.md', '.result.prev.md'],
  ['.result.json', '.result.prev.json'],
];

function previousArtifactPath(taskId, prevSuffix = '.result.prev.md') {
  return path.join(ARTIFACTS_DIR, `${taskId}${prevSuffix}`);
}

function setAsidePreviousArtifacts(taskId) {
  parkWorkspaceResult(taskId);
  const moved = [];
  for (const [suffix, prevSuffix] of PREVIOUS_ARTIFACT_SUFFIXES) {
    const current = path.join(ARTIFACTS_DIR, `${taskId}${suffix}`);
    if (!fs.existsSync(current)) {
      continue;
    }
    const previous = previousArtifactPath(taskId, prevSuffix);
    fs.renameSync(current, previous);
    moved.push(previous);
  }
  return moved;
}

function buildCheckpointPromptSection(task) {
  const lines = [
    '## 斷點續傳',
    `每做完一個步驟，就在 ${checkpointPath(task.id)} 追加一行，寫那個步驟的名稱（一行一步，每行結尾要換行，不要改舊的行）。`,
  ];
  const steps = readCheckpointSteps(task.id);
  if (steps.length) {
    lines.push('這是中斷後接續的一棒。下面這些步驟上一棒已經做完，不要重做，從還沒做的地方接著做：');
    for (const step of steps) {
      lines.push(`- ${step}`);
    }
  }
  const previous = previousArtifactPath(task.id);
  if (fs.existsSync(previous)) {
    lines.push(`上一棒留下的結果檔（可能沒寫完）已改名為 ${previous}，可以參考；這一棒要把完整結果重新寫到下面的結果路徑。`);
  }
  if (typeof task.resume_answer === 'string' && task.resume_answer) {
    lines.push('', '## 你上一棒問的問題與使用者的回答');
    lines.push(`問：${typeof task.resume_question === 'string' && task.resume_question ? task.resume_question : '（上一棒沒有留下問題）'}`);
    lines.push('答：（下面縮排的內容是使用者的回答，照它往下做）');
    for (const line of task.resume_answer.split(/\r?\n/)) {
      lines.push(`  ${line}`);
    }
  }
  return lines.join('\n');
}

// worker 失敗時先判斷是不是「環境」的問題：登入過期、找不到 worker 程式、權限不足、網路不通。
// 這幾種重跑同一棒也不會好（網路除外），而且要人去修的是機器，不是任務本身；
// 跟任務自己做錯混在 failed 裡，看帳的人會去改任務內容，白忙一場。
// 只看 worker 非 0 退出（或根本起不來）時的輸出；exit 0 沒產出那條不判，那是任務層的事。
//
// 規則一律錨在「行首」的錯誤形狀（CLI／系統自己印的錯誤開頭），不做整段字串的任意比對：
// worker 的輸出裡常有任務本身的內容（agy 的 stdout 就是模型的回答），
// 「the deploy script fails with 'permission denied'」這種句子不能被當成機器的權限問題。
// 判定時逐行看，第一個「像錯誤的行」說了算：先出現的是一般程式錯誤（TypeError、RangeError…），
// 就不是環境問題，照一般失敗流程走；見 classifyEnvFailure。
const ENV_FAILURE_RULES = [
  {
    cause: 'missing_tool',
    retryable: false,
    hint: '找不到 worker 程式：確認 CLI 已安裝、在 PATH 上，或把 CLAUDE_CMD／AGY_CMD 設成完整路徑',
    pattern: /^'[^']+' is not recognized as an internal or external command|^'[^']+' 不是內部或外部命令|: command not found$|^The system cannot find the path specified\.?$|not found in PATH\.?$/i,
  },
  {
    cause: 'auth',
    retryable: false,
    hint: '登入過期或金鑰無效：重新登入 worker CLI（例如在終端機跑 claude 再 /login）或更新金鑰，再續跑這個任務',
    pattern: /^(?:Error: )?Failed to authenticate\b|^API Error: 401\b|^API Error: .*authentication_error|^(?:Error: )?Invalid[ _-]?(?:x-)?api[ _-]?key\b|^(?:Error: )?(?:OAuth token (?:has )?expired|token has expired)|^(?:Error: )?not logged in\b/i,
  },
  {
    cause: 'permission',
    retryable: false,
    hint: '權限不足：worker 讀寫檔案或執行時被系統擋下，檢查資料夾權限或防毒／安全軟體設定',
    pattern: /^(?:Error: )?(?:EACCES|EPERM)\b|^(?:Error: )?(?:spawn \S+ )?(?:EACCES|EPERM)$|^Access is denied\.?$|: permission denied$|^存取被拒/i,
  },
  {
    cause: 'network',
    retryable: true,
    hint: '網路不通：worker 連不到服務端，檢查網路、代理或防火牆設定',
    pattern: /^(?:\w*Error: )?(?:connect |read |write |getaddrinfo )?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b|^API Error: Connection error\b|^(?:TypeError: )?fetch failed$|^(?:Error: )?socket hang up$|^(?:Error: )?network is unreachable\b|^curl: \(\d+\) Could not resolve host\b/i,
  },
];

// 「像錯誤的行」：Node／JS 的錯誤標頭（TypeError: …、Error: …、xxxException）與常見 CLI 的 fatal／error 開頭。
// 第一個出現的錯誤行若不是環境規則認得的，整次失敗就不算環境問題。
const ERROR_HEADER_PATTERN = /^(?:[A-Z][A-Za-z]*)?(?:Error|Exception)\b|^API Error:|^(?:fatal|panic|error)\b[:\s]/;
// stdout 只看最後這幾行：CLI 自己的錯誤訊息在最後，前面多半是任務內容。
const ENV_STDOUT_TAIL_LINES = 20;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function envFailureOf(cause) {
  const rule = ENV_FAILURE_RULES.find((entry) => entry.cause === cause);
  return { cause: rule.cause, retryable: rule.retryable, hint: rule.hint };
}

// 回傳 { cause, retryable, hint } 或 null（null＝不是環境問題，照原本的失敗流程走）。
// output 可以是字串（整段當 stderr 看），或 { stderr, stdout }：stderr 整段看、stdout 只看最後幾行，
// 而且 stderr 的行排在前面——worker 自己的崩潰訊息優先於它印出來的任務內容。
function classifyEnvFailure(output, { spawnError = null, command = '' } = {}) {
  const errorCode = spawnError && spawnError.code;
  if (errorCode === 'ENOENT') {
    return envFailureOf('missing_tool');
  }
  if (errorCode === 'EACCES' || errorCode === 'EPERM') {
    return envFailureOf('permission');
  }
  const streams = output && typeof output === 'object' ? output : { stderr: output, stdout: '' };
  const stdoutTail = String(streams.stdout || '').split(/\r?\n/).filter((line) => line.trim()).slice(-ENV_STDOUT_TAIL_LINES);
  const lines = [
    ...(spawnError ? String(spawnError.message).split(/\r?\n/) : []),
    ...String(streams.stderr || '').split(/\r?\n/),
    ...stdoutTail,
  ]
    .map((line) => line.trim())
    .filter(Boolean);
  // Windows 的 cmd 找不到指令時，訊息跟著系統語系走（中文版在管道裡還會是亂碼），
  // 但開頭一定是用單引號包起來的指令名稱，這個形狀不受語系影響。
  const commandShape = command ? new RegExp(`^'${escapeRegExp(String(command).replace(/^"|"$/g, ''))}' `) : null;
  for (const line of lines) {
    if (commandShape && commandShape.test(line)) {
      return envFailureOf('missing_tool');
    }
    const rule = ENV_FAILURE_RULES.find((entry) => entry.pattern.test(line));
    if (rule) {
      return envFailureOf(rule.cause);
    }
    if (ERROR_HEADER_PATTERN.test(line)) {
      return null;
    }
  }
  return null;
}

// spawn 前先確認 worker 指令找得到。CLAUDE_CMD 設成打錯的完整路徑時，Windows 的 cmd.exe
// 回的是跟著語系走的錯誤字（中文版在管道裡是亂碼、含空白的路徑還會被切斷），靠錯誤字判不出來；
// 所以含路徑分隔符的就直接看檔案在不在，裸指令名就照 cmd／shell 的規則在 PATH（Windows 再加 PATHEXT 與 cwd）上找。
// 只回答「找不找得到」；找得到但跑不起來的，照舊交給 spawn 的錯誤與 classifyEnvFailure。
function workerCommandExists(command, cwd = ROOT_DIR) {
  const name = String(command || '').trim().replace(/^"(.*)"$/, '$1');
  if (!name) {
    return false;
  }
  const isWindows = process.platform === 'win32';
  const extensions = isWindows
    ? ['', ...String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
    : [''];
  const isFile = (candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch (_) {
      return false;
    }
  };
  const existsWithExtensions = (base) => extensions.some((ext) => isFile(`${base}${ext}`));
  if (/[\\/]/.test(name) || path.isAbsolute(name)) {
    return existsWithExtensions(path.resolve(cwd, name));
  }
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (isWindows) {
    dirs.unshift(cwd);
  }
  return dirs.some((dir) => existsWithExtensions(path.join(dir, name)));
}

// 環境問題的收尾：能重試的（網路）先交回一般 retry；其餘直接停成 blocked，
// 不燒重試額度、不算任務失敗。回傳 true＝已經處理掉，呼叫端不要再往下走。
function settleEnvFailure(currentTask, failureReason, envFailure, attempt) {
  if (!envFailure || (envFailure.retryable && attempt <= MAX_TASK_RETRIES)) {
    return false;
  }
  appendProgressText(currentTask.id, `Environment problem (${envFailure.cause}): ${envFailure.hint}`);
  const blockedTask = updateTaskStatus(currentTask, 'blocked', {
    blocked_reason: 'environment',
    env_cause: envFailure.cause,
    env_hint: envFailure.hint,
    last_error: failureReason,
    retry_count: attempt - 1,
  });
  onTaskSettled(blockedTask);
  return true;
}

function shouldUseDangerousClaudeBypass() {
  return envFlag('CLAUDE_BYPASS_APPROVALS') && envFlag('AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS');
}

const CLAUDE_BOUNDARY_MIN = [2, 1, 317];
const CLAUDE_BOUNDARY_SETTINGS = path.join(ROOT_DIR, '.aiwff', 'claude-boundary.json');
const CLAUDE_VERSION_TIMEOUT_MS = 20000;
const claudeVersionCache = new Map();
const claudeVersionInflight = new Map();
const claudeLaunchTokens = new Map();
const liveVersionProbes = new Set();
let claudeSpawnsOpen = true;

// 一張任務同時只有一個啟動擁有者。名額在寫 running 之前拿。
// 上一輪還在等版本、工人還沒開：新的一輪接手，並立刻清掉舊的開工前計時器。
// 工人還活著才拿不到名額。判斷要跟續跑用同一把尺（liveWorkerPid）：工人已退出、但它留下的
// 子行程還握著輸出管道時 close 不會來，續跑已回 202，這裡再擋，任務就永遠停在 pending。
function holdClaudeLaunch(taskId) {
  if (liveWorkerPid(taskId)) return null;
  const current = claudeLaunchTokens.get(taskId);
  if (current && current.timer) clearTimeout(current.timer);
  const token = Symbol('claude-launch');
  claudeLaunchTokens.set(taskId, { token, timer: null, started: false });
  return token;
}

function claudeLaunchOwner(taskId, token) {
  const current = claudeLaunchTokens.get(taskId);
  return current && current.token === token ? current : null;
}

function releaseClaudeLaunch(taskId, token) {
  const current = claudeLaunchOwner(taskId, token);
  if (!current) return;
  if (current.timer) clearTimeout(current.timer);
  claudeLaunchTokens.delete(taskId);
}

function rememberClaudeLaunchTimer(taskId, token, timer) {
  const current = claudeLaunchOwner(taskId, token);
  if (current) current.timer = timer;
}

function markClaudeLaunchStarted(taskId, token) {
  const current = claudeLaunchOwner(taskId, token);
  if (current) current.started = true;
}

function parseClaudeVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function claudeVersionAllowsBoundary(version) {
  if (!version) return false;
  for (let index = 0; index < CLAUDE_BOUNDARY_MIN.length; index += 1) {
    const got = version[index] || 0;
    const need = CLAUDE_BOUNDARY_MIN[index];
    if (got !== need) return got > need;
  }
  return true;
}

function ensureClaudeBoundarySettings() {
  const body = `${JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true } }, null, 2)}\n`;
  fs.mkdirSync(path.dirname(CLAUDE_BOUNDARY_SETTINGS), { recursive: true });
  const current = fs.existsSync(CLAUDE_BOUNDARY_SETTINGS) ? fs.readFileSync(CLAUDE_BOUNDARY_SETTINGS, 'utf8') : '';
  if (current !== body) {
    fs.writeFileSync(CLAUDE_BOUNDARY_SETTINGS, body, { encoding: 'utf8', mode: 0o600 });
  }
  return CLAUDE_BOUNDARY_SETTINGS;
}

function spawnClaudeVersionProbe(cmd) {
  if (process.platform === 'win32') {
    const commandLine = [quoteWindowsCommand(cmd), quoteWindowsCommand('--version')].join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return spawn(cmd, ['--version'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function reapVersionProbe(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  if (process.platform === 'win32') {
    try { await killProcessTree(child); } catch (_) {}
  } else {
    try { child.kill('SIGKILL'); } catch (_) {}
  }
  if (child.exitCode == null && child.signalCode == null) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function readClaudeVersionText(cmd) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnClaudeVersionProbe(cmd);
    } catch (error) {
      resolve({ error, status: null, stdout: '', stderr: '' });
      return;
    }
    liveVersionProbes.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let probeTimedOut = false;
    let timer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      liveVersionProbes.delete(child);
      resolve(payload);
    };
    timer = setTimeout(() => {
      probeTimedOut = true;
      const error = new Error('claude --version timed out');
      error.code = 'ETIMEDOUT';
      reapVersionProbe(child).finally(() => {
        finish({ error, status: null, stdout, stderr });
      });
    }, CLAUDE_VERSION_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ error, status: null, stdout, stderr }));
    child.on('close', (status) => {
      if (probeTimedOut) return;
      finish({ error: null, status, stdout, stderr });
    });
  });
}

function verdictFromVersionRun(ran) {
  const version = parseClaudeVersion(`${ran.stdout || ''}\n${ran.stderr || ''}`);
  if (ran.error || ran.status !== 0 || !version) {
    const code = ran.error ? (ran.error.code || ran.error.message) : ran.status;
    return {
      ok: false,
      version,
      message: `不開啟真 worker：讀不到 claude --version（結束碼 ${code}）。需要 Claude Code 2.1.317 或更新，才擋得住工作資料夾以外的寫入。`,
    };
  }
  if (!claudeVersionAllowsBoundary(version)) {
    return {
      ok: false,
      version,
      message: `不開啟真 worker：Claude Code 版本是 ${version.join('.')}，需要 2.1.317 或更新，才擋得住工作資料夾以外的寫入。請先升級 Claude Code。`,
    };
  }
  return { ok: true, version, message: '' };
}

function inspectClaudeVersion(cmd) {
  if (claudeVersionCache.has(cmd)) return Promise.resolve(claudeVersionCache.get(cmd));
  const existing = claudeVersionInflight.get(cmd);
  if (existing) return existing;
  const pending = (async () => {
    let result;
    try {
      result = verdictFromVersionRun(await readClaudeVersionText(cmd));
    } catch (error) {
      result = {
        ok: false,
        version: null,
        message: `不開啟真 worker：讀不到 claude --version（${error && error.code ? error.code : 'error'}）。需要 Claude Code 2.1.317 或更新。`,
      };
    }
    // 只記過關的結果。沒過的不記：使用者升級後，下一張任務或續跑就要重新檢查，不用重開 runtime。
    if (result.ok) claudeVersionCache.set(cmd, result);
    return result;
  })();
  // 同一個指令同時來的探測共用這一個 promise；記帳發生在第一次 await 之前。
  claudeVersionInflight.set(cmd, pending);
  pending.finally(() => {
    if (claudeVersionInflight.get(cmd) === pending) claudeVersionInflight.delete(cmd);
  });
  return pending;
}

function stopClaudeVersionProbes() {
  claudeSpawnsOpen = false;
  for (const child of liveVersionProbes) {
    if (!child || !child.pid) continue;
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch (_) {}
    } else {
      try { child.kill('SIGKILL'); } catch (_) {}
    }
  }
}

function installClaudeShutdownGate() {
  const shutdown = (code) => {
    stopClaudeVersionProbes();
    process.exit(code);
  };
  process.on('SIGTERM', () => shutdown(143));
  process.on('SIGINT', () => shutdown(130));
}

function appendClaudeBoundaryArgs(args) {
  // 設定檔放在工作資料夾與 data/artifacts 外面，worker 的 Write/Edit 碰不到。
  args.push('--settings', ensureClaudeBoundarySettings());
  args.push('--add-dir', ARTIFACTS_DIR, ...claudeSettings.sourceArgs());

  const allowedTools = String(process.env.AIWFF_CLAUDE_ALLOWED_TOOLS || '').trim();
  if (allowedTools) {
    // 使用者點名的工具直接放行。Write 就是結果檔要的那個工具。
    args.push('--allowedTools', allowedTools);
  } else if (!shouldUseDangerousClaudeBypass()) {
    // 沒有另外點名時，接受任務工作資料夾裡的寫入，結果檔才寫得出來。
    args.push('--permission-mode', 'acceptEdits');
  }

  const disallowedTools = String(process.env.AIWFF_CLAUDE_DISALLOWED_TOOLS || DEFAULT_CLAUDE_DISALLOWED_TOOLS).trim();
  if (disallowedTools) {
    args.push('--disallowedTools', disallowedTools);
  }
}

function spawnClaudeProcess(claudeCmd, args, optionsOverride = {}) {
  if (process.platform === 'win32') {
    void ensureWinKillTree();
  }
  const options = {
    cwd: optionsOverride.cwd || ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    // 聊天、Telegram、任務都走這裡：不讀自動記憶。登入用的變數另外帶，其餘全域設定不進環境。
    env: {
      ...buildWorkerEnv(),
      ...claudeSettings.loginEnv(),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    },
  };
  if (process.platform !== 'win32') {
    return spawn(claudeCmd, args, options);
  }

  const commandLine = [quoteWindowsCommand(claudeCmd), ...args.map(quoteWindowsCommand)].join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

async function spawnClaudeWorker(task, attempt = 1) {
  try {
    if (process.platform === 'win32') await ensureWinKillTree();
  } catch (error) {
    logStderr('win-kill-tree warmup failed', error);
  }
  // 自動重試前，上一棒寫到一半的成果先改名留在工作資料夾。
  // 不移開的話，這一棒安靜結束也會被當成做完，交出去的是上一棒的半成品。
  if (attempt > 1) {
    let parked = null;
    try {
      parked = parkAgyLeftoverResult(task.id, attempt - 1);
    } catch (error) {
      failAgyBeforeSpawn(
        task,
        attempt,
        `claude could not set aside the previous result before retry (${(error && (error.code || error.message)) || 'unknown'}); full text remains at ${workspaceResultFile(task.id)}`,
      );
      return;
    }
    if (parked.errors.length) {
      const { from, error } = parked.errors[0];
      failAgyBeforeSpawn(
        task,
        attempt,
        `claude could not set aside the previous result before retry (${(error && (error.code || error.message)) || 'unknown'}); full text remains at ${from}`,
      );
      return;
    }
    for (const kept of parked.kept) {
      appendProgressText(task.id, `Previous result kept in workspace: ${kept}`);
    }
  }
  ensureDirectories();
  const claudeCmd = process.env.CLAUDE_CMD || 'claude';
  const launchToken = holdClaudeLaunch(task.id);
  if (!launchToken) return;
  // 名額已在手上、close 還沒掛上。這段任何丟錯：仍是擁有者且任務還在 running 才結案；
  // 否則只清自己的計時器與名額。工人已開就先停掉，名額等它結束才放。
  let child = null;
  let launched = false;
  let closeBound = false;
  let spawnError = null;
  let stderr = '';
  let stdout = '';
  let timedOut = false;
  let timer = null;
  let runningTask = null;
  let startupFailed = null;
  let startupSettled = false;
  const phaseTracker = createWorkerPhaseTracker('spawn');
  const clearOwnTimer = () => {
    clearTimeout(timer);
    timer = null;
    const current = claudeLaunchOwner(task.id, launchToken);
    if (current && current.timer) {
      clearTimeout(current.timer);
      current.timer = null;
    }
  };
  const releaseOwnSlot = () => {
    clearOwnTimer();
    releaseClaudeLaunch(task.id, launchToken);
  };
  const settleStartupFailure = (reason) => {
    if (startupSettled) return;
    const owner = claudeLaunchOwner(task.id, launchToken);
    const current = owner ? (readTaskSafely(task.id, 'claude launch abort') || runningTask) : null;
    if (!owner || !current || current.status !== 'running') return;
    startupSettled = true;
    failAgyBeforeSpawn(current, attempt, reason);
  };
  const stopStartedWorker = () => {
    if (!child) return;
    if (!closeBound) {
      closeBound = true;
      try {
        child.on('close', () => {
          settleStartupFailure(startupFailed);
          releaseClaudeLaunch(task.id, launchToken);
          clearTimeout(timer);
        });
      } catch (error) {
        logStderr('claude launch abort close bind failed', error);
        releaseClaudeLaunch(task.id, launchToken);
        clearTimeout(timer);
      }
    }
    if (process.platform === 'win32') {
      killProcessTree(child).catch((error) => {
        logStderr('claude launch abort kill failed', error);
        try { child.kill(); } catch (_) {}
      });
      return;
    }
    try { child.kill(); } catch (error) {
      logStderr('claude launch abort kill failed', error);
    }
  };
  const abortLaunch = (error) => {
    const detail = error && error.message ? error.message : ((error && error.code) || 'unknown');
    const reason = `claude could not finish starting the worker: ${detail}`;
    startupFailed = reason;
    try {
      if (launched && child) {
        clearOwnTimer();
        stopStartedWorker();
        settleStartupFailure(reason);
        return;
      }
      const owner = claudeLaunchOwner(task.id, launchToken);
      if (!owner) {
        clearOwnTimer();
        return;
      }
      const current = readTaskSafely(task.id, 'claude launch abort') || runningTask;
      if (!current || current.status !== 'running') {
        releaseOwnSlot();
        return;
      }
      try {
        settleStartupFailure(reason);
      } finally {
        releaseOwnSlot();
      }
    } catch (settleError) {
      logStderr('claude launch abort settle failed', settleError);
    }
  };
  try {
  runningTask = updateTaskStatus(task, 'running');
  const timeoutMs = normalizeWorkerTimeoutSec(task) * 1000;
  const workerCwd = taskWorkspacePath(task.id);
  fs.mkdirSync(workerCwd, { recursive: true });
  const args = ['--print'];
  appendClaudeBoundaryArgs(args);
  if (shouldUseDangerousClaudeBypass()) {
    args.unshift('--dangerously-skip-permissions');
    const warning =
      'SECURITY WARNING: Claude worker is running with --dangerously-skip-permissions because both CLAUDE_BYPASS_APPROVALS and AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS are enabled.';
    logStderr(warning, `task=${task.id}`);
    appendProgressText(task.id, warning);
  } else if (envFlag('CLAUDE_BYPASS_APPROVALS')) {
    const warning =
      'SECURITY WARNING: CLAUDE_BYPASS_APPROVALS ignored; set AIWFF_ALLOW_DANGEROUS_CLAUDE_BYPASS=1 to explicitly opt in.';
    logStderr(warning, `task=${task.id}`);
    appendProgressText(task.id, warning);
  }
  if (!workerCommandExists(claudeCmd, workerCwd)) {
    releaseClaudeLaunch(task.id, launchToken);
    settleEnvFailure(runningTask, `worker command not found: ${claudeCmd}`, envFailureOf('missing_tool'), attempt);
    return;
  }
  const armTimer = () => {
    if (!claudeLaunchOwner(task.id, launchToken)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // 先核對還是不是這一輪，再看任務狀態。被接手的那次只離開，不改任務、不放掉新名額。
      if (!claudeLaunchOwner(task.id, launchToken)) return;
      if (!launched) {
        const current = readTaskSafely(task.id, 'claude pre-launch timeout');
        if (!current || current.status !== 'running') {
          releaseClaudeLaunch(task.id, launchToken);
          return;
        }
        timedOut = true;
        const blockedTask = markTaskBlockedByTimeout(task.id, runningTask, phaseTracker);
        if (blockedTask) onTaskSettled(blockedTask);
        return;
      }
      // 先停整棵行程再記帳。慢的 taskkill 會讓下一個 1.2 秒步驟在空檔寫進 checkpoint。
      // 身分綁定逾時會丟錯；這裡接住，帳照樣記逾時，停不掉就寫明，狀態離開 running。
      timedOut = true;
      settleWorkerTimeout(child, task.id, runningTask, phaseTracker).catch((error) => {
        logStderr('timeout settle failed', error);
      });
    }, timeoutMs);
    rememberClaudeLaunchTimer(task.id, launchToken, timer);
  };
  const abandonLaunch = () => {
    if (!launched) releaseClaudeLaunch(task.id, launchToken);
  };
  // 等版本這段也算進任務逾時。過關後才把工人的逾時整段重新計，探測本身不吃掉工作時間。
  armTimer();
  const versionGate = await inspectClaudeVersion(claudeCmd);
  if (!claudeLaunchOwner(task.id, launchToken)) {
    clearTimeout(timer);
    return;
  }
  const latestTask = readTaskSafely(task.id, 'claude version gate');
  const dropped = timedOut || !claudeSpawnsOpen || !latestTask || latestTask.status !== 'running';
  if (dropped) {
    if (!timedOut) clearTimeout(timer);
    abandonLaunch();
    return;
  }
  if (!versionGate.ok) {
    if (!claudeLaunchOwner(task.id, launchToken)) {
      clearTimeout(timer);
      return;
    }
    const fresh = readTaskSafely(task.id, 'claude version refusal');
    if (!fresh || fresh.status !== 'running') {
      clearTimeout(timer);
      abandonLaunch();
      return;
    }
    clearTimeout(timer);
    abandonLaunch();
    logStderr('claude version refused', versionGate.message);
    settleEnvFailure(fresh, versionGate.message, {
      cause: 'claude_version',
      retryable: false,
      hint: versionGate.message,
    }, attempt);
    return;
  }
  if (!claudeLaunchOwner(task.id, launchToken)) {
    clearTimeout(timer);
    return;
  }
  const spawnTask = readTaskSafely(task.id, 'claude spawn');
  if (!spawnTask || spawnTask.status !== 'running') {
    clearTimeout(timer);
    abandonLaunch();
    return;
  }
  // 用 await 之後讀回的這一輪任務組 prompt，續跑的回答與 resume_count 才不會是上一輪的。
  // 讀檔失敗發生在開工人之前，不會留下已啟動的名額。
  const prompt = buildClaudePrompt(spawnTask);
  armTimer();
  appendProgressText(task.id, `Claude spawn args=${JSON.stringify(args)} cwd=${workerCwd}`);
  child = spawnClaudeProcess(claudeCmd, args, { cwd: workerCwd });
  launched = true;
  markClaudeLaunchStarted(task.id, launchToken);
  rememberWinIdentity(child);
  trackWorker(task.id, child);

  pipeStdoutProgress(task.id, child.stdout);
  // headless 棒「內部錯誤後無輸出地掛住」時，stdout/stderr 兩邊都是空的；
  // 不留 stdout 就無法把「全程沒講過話」跟「講了話但沒寫產物」分成兩個具名 cause。
  child.stdout.on('data', (chunk) => {
    // 收到第一個位元組就換 phase：之後再逾時，就是「講過話但停住」而不是「從沒講過話」。
    phaseTracker.enter('streaming');
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    phaseTracker.enter('streaming');
    stderr += chunk;
  });

  child.on('error', (error) => {
    spawnError = error;
  });

  child.stdin.on('error', (error) => {
    stderr += `\nstdin error: ${error.message}`;
  });
  child.stdin.end(prompt);
  // prompt 已交出去：卡在這裡代表對面收了題目但一個字都還沒回。
  phaseTracker.enter('prompt_sent');

  child.on('close', (code, signal) => {
    if (startupFailed) {
      settleStartupFailure(startupFailed);
      releaseClaudeLaunch(task.id, launchToken);
      clearTimeout(timer);
      return;
    }
    releaseClaudeLaunch(task.id, launchToken);
    clearTimeout(timer);
    if (timedOut) {
      return;
    }
    // `|| runningTask` 原本只接得住「檔不見了」；檔還在但壞掉時 readTask 是拋的，
    // 整條失敗判定（含 retry 與 failed 收據）會被那一拋整段跳過。
    const currentTask = readTaskSafely(task.id, 'claude worker close') || runningTask;

    let failureReason = null;
    if (spawnError) {
      failureReason = spawnError.message;
    } else if (code !== 0) {
      const exitReason = code === null ? `signal ${signal || 'unknown'}` : `code ${code}`;
      // stderr 空的時候，光一句 `exited with code 1` 不算具名；先退 stdout 尾巴，
      // 兩邊都空就明講「兩條管道都沒輸出」，別讓帳上只剩一個數字。
      const tail = stderr.trim().slice(-1000) || stdout.trim().slice(-1000);
      failureReason = `Claude exited with ${exitReason}: ${tail || 'no stderr or stdout output'}`;
    } else if (!workspaceResultAdopted(task.id)) {
      // worker 問問題：不算失敗、不重試，停成 blocked 等人回答。
      const question = workerQuestionFromStdout(stdout);
      if (question) {
        appendProgressText(task.id, `Worker asked a question (attempt ${attempt}); task blocked until someone answers`);
        const questionTask = updateTaskStatus(currentTask, 'blocked', { blocked_reason: 'question', question });
        onTaskSettled(questionTask);
        return;
      }
      failureReason = stdout.trim()
        ? 'no artifact produced'
        : 'headless worker exited 0 with no output and no artifact (silent internal error)';
    }

    if (!failureReason) {
      const doneTask = updateTaskStatus(currentTask, 'done', { artifact_path: artifactResultRef(task.id) });
      onTaskSettled(doneTask);
      return;
    }

    // 環境問題（登入、找不到程式、權限、網路）先分出來：不算任務失敗，停成 blocked 讓人去修機器。
    const envFailure =
      spawnError || code !== 0
        ? classifyEnvFailure({ stderr: stderr.slice(-4000), stdout: stdout.slice(-4000) }, { spawnError, command: claudeCmd })
        : null;
    if (settleEnvFailure(currentTask, failureReason, envFailure, attempt)) {
      return;
    }

    // 失敗任務基本 retry：還沒用完重試額度就退避後重跑，用完才標 failed。
    if (attempt <= MAX_TASK_RETRIES) {
      appendProgressText(
        task.id,
        `Worker attempt ${attempt} failed (${failureReason}); retrying (${attempt}/${MAX_TASK_RETRIES}) in ${RETRY_BACKOFF_MS}ms`,
      );
      updateTaskStatus(currentTask, 'running', { retry_count: attempt, last_error: failureReason });
      setTimeout(() => {
        spawnClaudeWorker(readTaskSafely(task.id, 'retry respawn') || currentTask, attempt + 1);
      }, RETRY_BACKOFF_MS);
      return;
    }

    const failedTask = updateTaskStatus(currentTask, 'failed', {
      error: failureReason,
      retry_count: attempt - 1,
    });
    onTaskSettled(failedTask);
  });
  closeBound = true;
  } catch (error) {
    abortLaunch(error);
  }
}

function shouldUseMockWorker() {
  return envFlag('MOCK_WORKER') || !envFlag('ENABLE_REAL_CLAUDE_WORKER');
}

// Antigravity CLI（agy）插槽：預設關閉，AIWFF_WORKER_PROVIDER=agy 才啟用（ENABLE_AGY_WORKER=1 為舊名相容）。
function shouldUseAgyWorker() {
  if (envFlag('MOCK_WORKER')) {
    return false;
  }
  const provider = String(process.env.AIWFF_WORKER_PROVIDER || '').trim().toLowerCase();
  return provider === 'agy' || envFlag('ENABLE_AGY_WORKER');
}

const AGY_PROMPT_FILENAME = 'AGY_PROMPT.md';

// 完整 prompt（CLAUDE.md＋記憶＋任務）可能超過 Windows 命令列 32767 字上限，
// 所以整段寫進 workspace 的檔案，-p 只放一句「讀這個檔照做」。
function buildAgyArgs(promptFilePath) {
  const args = [];
  if (envFlag('AGY_SKIP_PERMISSIONS')) {
    args.push('--dangerously-skip-permissions');
  }
  const model = String(process.env.AGY_MODEL || '').trim();
  if (model) {
    args.push('--model', model);
  }
  args.push('--add-dir', ARTIFACTS_DIR);
  args.push(
    '-p',
    `Read the file ${promptFilePath} and carry out the instructions in it exactly. Its contents are the full task.`,
  );
  return args;
}

function writeAgyPromptFile(task, workerCwd) {
  const promptFilePath = path.join(workerCwd, AGY_PROMPT_FILENAME);
  fs.writeFileSync(promptFilePath, buildClaudePrompt(task, { askQuestions: false }), 'utf8');
  return promptFilePath;
}

// 每個任務目前還活著的 worker 行程。逾時只是把帳標成 blocked，行程本身要等 close（stdio 全關）才算真的結束；
// 續跑前看這張表和 workspace 裡的 WORKER.pid，上一棒還沒結束就不放下一棒，
// 免得兩棒在同一個 workspace 並行、把已記進 CHECKPOINT 的步驟再做一次。
// WORKER.pid 是給「runtime 重啟過、記憶體裡的表已經沒了」那種情況用的：舊 runtime 的 worker 可能還活著。
const liveWorkers = new Map();
const WORKER_PID_FILENAME = 'WORKER.pid';

function workerPidPath(taskId) {
  return path.join(taskWorkspacePath(taskId), WORKER_PID_FILENAME);
}

function trackWorker(taskId, child) {
  if (!child || !child.pid) {
    return;
  }
  liveWorkers.set(taskId, child);
  try {
    fs.mkdirSync(taskWorkspacePath(taskId), { recursive: true });
    fs.writeFileSync(workerPidPath(taskId), `${child.pid}\n`);
  } catch (error) {
    logStderr(`worker pid file write failed (${taskId})`, error);
  }
  child.once('close', () => {
    if (liveWorkers.get(taskId) !== child) {
      return;
    }
    liveWorkers.delete(taskId);
    try {
      fs.rmSync(workerPidPath(taskId), { force: true });
    } catch (error) {
      logStderr(`worker pid file remove failed (${taskId})`, error);
    }
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// 回傳上一棒還活著的 pid；沒有就回 null。
function liveWorkerPid(taskId) {
  const child = liveWorkers.get(taskId);
  // close 還沒送到時，已退出的行程不能再擋住續跑。
  if (child && child.exitCode == null && child.signalCode == null && isPidAlive(child.pid)) {
    return child.pid;
  }
  let raw;
  try {
    raw = fs.readFileSync(workerPidPath(taskId), 'utf8');
  } catch (_) {
    return null;
  }
  const pid = Number.parseInt(raw, 10);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return null;
  }
  return isPidAlive(pid) ? pid : null;
}

// child.kill() 在 Windows 只殺最上層行程。cmd.exe 包住的 node 會繼續寫檔，
// 而每次重新啟動 taskkill 或小程式常要一秒以上，2 秒逾時擋不住下一個 1.2 秒步驟。
// 小程式在 worker 啟動前就常駐。啟動當下綁住行程的建立時間，殺之前再核對；對不上就不殺。
const WIN_KILL_SOURCE = path.join(ROOT_DIR, 'scripts', 'win-kill-tree.cs');
let winKillSocket = null;
let winKillFailed = false;
let winKillReason = '';
let winKillStart = null;
let winKillServer = null;
let pipeChain = Promise.resolve();

function findCsc() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((candidate) => {
    try {
      return fs.existsSync(candidate);
    } catch (_) {
      return false;
    }
  }) || null;
}

// fs.read 在 Windows 命名管道上會卡住主執行緒，期限計時器也就不會響。
// 改走 net.Socket 的 data 事件，主迴圈不用停下來等。
function readPipeLine(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let text = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('end', onEnd);
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      text += chunk.toString('utf8');
      if (text.includes('\n') || text.length >= 1024) finish(null, text);
    };
    const onError = (error) => finish(error);
    const onEnd = () => finish(null, text);
    const timer = setTimeout(() => {
      finish(new Error('pipe read deadline'));
      // 晚到的那一行若留在這條 socket 上，下一個指令的 read 會把它當成自己的回覆。
      socket.on('error', () => {});
      try { socket.destroy(); } catch (_) {}
    }, timeoutMs);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('end', onEnd);
  });
}

function writePipeLine(socket, line) {
  return new Promise((resolve, reject) => {
    socket.write(line, (error) => (error ? reject(error) : resolve()));
  });
}

function dropWinKillPipe() {
  const socket = winKillSocket;
  winKillSocket = null;
  winKillStart = null;
  if (socket) {
    try { socket.destroy(); } catch (_) {}
  }
  if (winKillServer && winKillServer.exitCode == null) {
    try { winKillServer.kill(); } catch (_) {}
  }
  winKillServer = null;
}

function ensureWinKillTree() {
  if (process.platform !== 'win32') return Promise.resolve(0);
  if (winKillSocket) return Promise.resolve(winKillSocket);
  if (winKillFailed) return Promise.resolve(0);
  if (!winKillStart) winKillStart = openWinKillTree();
  return winKillStart;
}

async function openWinKillTree() {
  try {
    const source = fs.readFileSync(WIN_KILL_SOURCE);
    const hash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
    const dir = path.join(os.tmpdir(), 'aiwff-win-kill-tree', hash);
    const exe = path.join(dir, 'WinKillTree.exe');
    if (!fs.existsSync(exe)) {
      const csc = findCsc();
      if (!csc) {
        winKillFailed = true;
        winKillReason = 'no-csc';
        logStderr('win-kill-tree path=taskkill', 'reason=no-csc');
        return 0;
      }
      fs.mkdirSync(dir, { recursive: true });
      const sourcePath = path.join(dir, 'win-kill-tree.cs');
      fs.writeFileSync(sourcePath, source);
      const compiled = spawnSync(csc, ['/nologo', '/optimize+', '/r:System.Core.dll', '/target:exe', `/out:${exe}`, sourcePath], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 60000,
      });
      if (compiled.status !== 0 || !fs.existsSync(exe)) {
        logStderr('win-kill-tree compile failed', `status=${compiled.status}`);
        winKillFailed = true;
        winKillReason = 'compile';
        return 0;
      }
    }
    const pipeName = `aiwff-win-kill-${process.pid}-${Date.now()}`;
    const server = spawn(exe, ['serve', pipeName], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    winKillServer = server;
    // 測試行程沒有別的 handle 時，這個常駐小程式不該把 node 掛住。
    server.unref();
    if (server.stdout) server.stdout.unref();
    server.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) logStderr('win-kill-tree helper', text);
    });
    if (server.stderr) server.stderr.unref();
    const pipePath = `\\\\.\\pipe\\${pipeName}`;
    const deadline = Date.now() + 8000;
    let socket = null;
    let lastError = null;
    while (!socket && Date.now() < deadline && server.exitCode === null) {
      try {
        socket = await new Promise((resolve, reject) => {
          const client = net.connect(pipePath);
          const timer = setTimeout(() => {
            client.destroy();
            reject(new Error('pipe connect deadline'));
          }, 300);
          client.once('connect', () => {
            clearTimeout(timer);
            resolve(client);
          });
          client.once('error', (error) => {
            clearTimeout(timer);
            client.destroy();
            reject(error);
          });
        });
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    if (!socket) {
      logStderr('win-kill-tree pipe failed', lastError || 'server exited');
      winKillFailed = true;
      winKillReason = 'pipe';
      return 0;
    }
    let ready = '';
    try {
      ready = await readPipeLine(socket, 1000);
    } catch (error) {
      logStderr('win-kill-tree pipe not ready', error.message);
      try { socket.destroy(); } catch (_) {}
      winKillFailed = true;
      winKillReason = 'pipe-deadline';
      return 0;
    }
    if (ready.indexOf('ready') !== 0) {
      logStderr('win-kill-tree pipe not ready', ready);
      try { socket.destroy(); } catch (_) {}
      winKillFailed = true;
      winKillReason = 'protocol';
      return 0;
    }
    winKillSocket = socket;
    socket.unref();
    winKillReason = '';
    return socket;
  } catch (error) {
    logStderr('win-kill-tree unavailable', error);
    winKillFailed = true;
    winKillReason = 'unavailable';
    return 0;
  }
}

function withWinKillPipe(fn) {
  const run = pipeChain.then(() => ensureWinKillTree()).then((fd) => fn(fd));
  pipeChain = run.then(() => {}, () => {});
  return run;
}

process.on('exit', () => {
  if (!winKillSocket) return;
  try { winKillSocket.destroy(); } catch (_) {}
});

function rememberWinIdentity(child) {
  if (!child || process.platform !== 'win32') return;
  child.aiwffIdentity = bindWinIdentity(child.pid);
}

function bindWinIdentity(pid) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve(null);
  return withWinKillPipe(async (socket) => {
    if (!socket) return null;
    const pending = readPipeLine(socket, 1000);
    try {
      await writePipeLine(socket, `bind ${pid}\n`);
      const line = (await pending).trim();
      const match = /^bound (\d+)$/.exec(line);
      if (!match) {
        logStderr('win-kill-tree identity unbound', `pid=${pid} reply=${line}`);
        return null;
      }
      return match[1];
    } catch (error) {
      pending.catch(() => {});
      logStderr('win-kill-tree identity unbound', `pid=${pid} ${error.message}`);
      if (String(error && error.message || '').includes('deadline')) {
        winKillReason = 'pipe-deadline';
      }
      // readPipeLine 逾時已關掉 socket。這裡再拆掉共用管道，下一個指令會重開，讀不到這次回覆。
      dropWinKillPipe();
      return null;
    }
  });
}

function taskkillFallback(child, reason) {
  const record = `win-kill-tree path=taskkill reason=${reason}`;
  logStderr('win-kill-tree path=taskkill', `reason=${reason}`);
  return new Promise((resolve) => {
    let killer;
    try {
      killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      try { child.kill(); } catch (_) {}
      resolve({ path: 'taskkill', record: `${record} spawn-failed` });
      return;
    }
    const timer = setTimeout(() => {
      try { killer.kill(); } catch (_) {}
      try { child.kill(); } catch (_) {}
      resolve({ path: 'taskkill', record: `${record} timeout` });
    }, 15000);
    const done = () => {
      clearTimeout(timer);
      resolve({ path: 'taskkill', record });
    };
    killer.on('error', () => {
      try { child.kill(); } catch (_) {}
      done();
    });
    killer.on('close', done);
  });
}

async function killProcessTree(child) {
  if (!child || !child.pid) {
    return { path: 'none', record: 'win-kill-tree path=none reason=no-pid' };
  }
  if (process.platform !== 'win32') {
    try { child.kill(); } catch (_) {}
    const record = `win-kill-tree path=signal pid=${child.pid}`;
    logStderr('win-kill-tree path=signal', `pid=${child.pid}`);
    return { path: 'signal', record };
  }
  let creation = null;
  let identityFault = null;
  try {
    creation = child.aiwffIdentity ? await child.aiwffIdentity : await bindWinIdentity(child.pid);
  } catch (error) {
    identityFault = error;
    logStderr('win-kill-tree identity unbound', error && error.message ? error.message : error);
    // 拒絕的那個 promise 若是綁定逾時，晚到的回覆還在舊管道上。拆掉，避免下一個指令讀走。
    dropWinKillPipe();
  }
  if (!creation) {
    if (!isPidAlive(child.pid)) {
      const record = 'win-kill-tree path=none reason=already-exited';
      logStderr('win-kill-tree path=none', 'reason=already-exited');
      return { path: 'none', record };
    }
    let reason = winKillReason === 'no-csc' ? 'no-csc' : (winKillReason || 'unbound');
    if (identityFault && String(identityFault.message || '').includes('deadline')) {
      reason = 'pipe-deadline';
    }
    return taskkillFallback(child, reason);
  }
  return withWinKillPipe(async (socket) => {
    if (!socket) return taskkillFallback(child, winKillReason === 'no-csc' ? 'no-csc' : (winKillReason || 'no-helper'));
    const pending = readPipeLine(socket, 1000);
    try {
      await writePipeLine(socket, `kill ${child.pid} ${creation}\n`);
    } catch (error) {
      logStderr('win-kill-tree pipe kill failed', error.message);
      dropWinKillPipe();
      return taskkillFallback(child, 'pipe-deadline');
    }
    let line = '';
    try {
      line = (await pending).trim();
    } catch (error) {
      logStderr('win-kill-tree pipe kill failed', error.message);
      dropWinKillPipe();
      return taskkillFallback(child, 'pipe-deadline');
    }
    const record = `win-kill-tree path=helper ${line}`;
    logStderr('win-kill-tree path=helper', line);
    if (/reason=creation/.test(line)) {
      return { path: 'helper', record };
    }
    const killed = Number((line.match(/^ok (\d+)/) || [])[1]);
    if (line.indexOf('ok') === 0 && (killed > 0 || !isPidAlive(child.pid))) {
      return { path: 'helper', record };
    }
    return taskkillFallback(child, 'helper-missed');
  });
}

function settleWorkerTimeout(child, taskId, runningTask, phaseTracker) {
  const apply = (result, error) => {
    const stillAlive = Boolean(child && child.pid && isPidAlive(child.pid));
    let stopNote = '';
    if (error) {
      stopNote = `停不掉：逾時後停行程失敗（${error.message}）`;
    } else if (stillAlive) {
      const record = result && result.record ? ` ${result.record}` : '';
      stopNote = `停不掉：逾時後行程還在 pid=${child.pid}${record}`;
    }
    if (stopNote) {
      logStderr('timeout kill', stopNote);
    }
    const blockedTask = markTaskBlockedByTimeout(taskId, runningTask, phaseTracker, stopNote);
    if (blockedTask) {
      onTaskSettled(blockedTask);
    }
    return blockedTask;
  };
  return killProcessTree(child).then(
    (result) => apply(result, null),
    (error) => {
      try {
        if (child && typeof child.kill === 'function') child.kill();
      } catch (_) {}
      return apply(null, error);
    },
  );
}

const AGY_RESULT_MOVE_ATTEMPTS = 6;
const AGY_RESULT_MOVE_PAUSE_MS = 20;

function agyRegularResultFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function renameWithBriefRetry(from, to) {
  let lastError = null;
  for (let tryIndex = 0; tryIndex < AGY_RESULT_MOVE_ATTEMPTS; tryIndex += 1) {
    try {
      fs.renameSync(from, to);
      return null;
    } catch (error) {
      lastError = error;
      if (tryIndex < AGY_RESULT_MOVE_ATTEMPTS - 1) pauseBriefly(AGY_RESULT_MOVE_PAUSE_MS);
    }
  }
  return lastError;
}

function agyKeptResultPath(taskId, attempt, index) {
  const suffix = index === 0 ? '' : `-${index}`;
  return path.join(taskWorkspacePath(taskId), `${taskId}.result.kept-attempt-${attempt}${suffix}.md`);
}

// 重試前把上一棒留在成果路徑上的一般檔移進這次工作資料夾，改名後就不是這一棒的成果。不刪。
function parkAgyLeftoverResult(taskId, attempt) {
  fs.mkdirSync(taskWorkspacePath(taskId), { recursive: true });
  const sources = [workspaceResultFile(taskId), artifactResultPath(taskId)];
  const kept = [];
  const errors = [];
  let index = 0;
  for (const from of sources) {
    let stat = null;
    try {
      stat = agyRegularResultFile(from);
    } catch (error) {
      errors.push({ from, error });
      continue;
    }
    if (!stat) continue;
    let dest = null;
    while (index <= 100) {
      const candidate = agyKeptResultPath(taskId, attempt, index);
      index += 1;
      if (!fs.existsSync(candidate) && path.resolve(candidate) !== path.resolve(from)) {
        dest = candidate;
        break;
      }
    }
    if (!dest) {
      const error = new Error('too many kept agy result names');
      error.code = 'EEXIST';
      errors.push({ from, error });
      continue;
    }
    const error = renameWithBriefRetry(from, dest);
    if (error) errors.push({ from, error });
    else kept.push(dest);
  }
  return { kept, errors };
}

// 這一棒有寫工作資料夾的成果檔，才搬進 data/artifacts。沒寫檔與搬失敗分開回。
function adoptAgyWorkspaceResult(taskId) {
  const from = workspaceResultFile(taskId);
  const to = artifactResultPath(taskId);
  let stat = null;
  try {
    stat = agyRegularResultFile(from);
  } catch (error) {
    return { wroteFile: true, moved: false, keptAt: from, error };
  }
  if (!stat) return { wroteFile: false, moved: false, keptAt: null, error: null };
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
  } catch (error) {
    return { wroteFile: true, moved: false, keptAt: from, error };
  }
  const error = renameWithBriefRetry(from, to);
  if (error) return { wroteFile: true, moved: false, keptAt: from, error };
  return { wroteFile: true, moved: true, keptAt: to, error: null };
}

function agyMoveFailureReason(error, keptAt) {
  const code = error && (error.code || error.message) ? (error.code || error.message) : 'unknown';
  return `agy result file could not be moved into artifacts (${code}); full text remains at ${keptAt}`;
}

function failAgyBeforeSpawn(task, attempt, reason) {
  appendProgressText(task.id, reason);
  const failedTask = updateTaskStatus(task, 'failed', {
    error: reason,
    retry_count: Math.max(0, attempt - 1),
  });
  onTaskSettled(failedTask);
}

async function spawnAgyWorker(task, attempt = 1) {
  try {
    if (process.platform === 'win32') await ensureWinKillTree();
  } catch (error) {
    logStderr('win-kill-tree warmup failed', error);
  }
  if (attempt > 1) {
    let parked = null;
    try {
      parked = parkAgyLeftoverResult(task.id, attempt - 1);
    } catch (error) {
      failAgyBeforeSpawn(
        task,
        attempt,
        `agy could not set aside the previous result before retry (${error.code || error.message}); full text remains at ${workspaceResultFile(task.id)}`,
      );
      return;
    }
    if (parked.errors.length) {
      const sample = parked.errors[0].error;
      const where = parked.errors.map((item) => item.from).join('; ');
      failAgyBeforeSpawn(
        task,
        attempt,
        `agy could not set aside the previous result before retry (${sample && (sample.code || sample.message) || 'unknown'}); full text remains at ${where}`,
      );
      return;
    }
    for (const kept of parked.kept) {
      appendProgressText(task.id, `AGY previous result kept in workspace: ${kept}`);
    }
  }
  ensureDirectories();
  const agyCmd = process.env.AGY_CMD || 'agy';
  const runningTask = updateTaskStatus(task, 'running');
  const timeoutMs = normalizeWorkerTimeoutSec(task) * 1000;
  const workerCwd = taskWorkspacePath(task.id);
  fs.mkdirSync(workerCwd, { recursive: true });
  const args = buildAgyArgs(writeAgyPromptFile(task, workerCwd));
  if (envFlag('AGY_SKIP_PERMISSIONS')) {
    const warning = 'SECURITY WARNING: agy worker is running with --dangerously-skip-permissions (AGY_SKIP_PERMISSIONS=1).';
    logStderr(warning, `task=${task.id}`);
    appendProgressText(task.id, warning);
  }

  if (!workerCommandExists(agyCmd, workerCwd)) {
    settleEnvFailure(runningTask, `worker command not found: ${agyCmd}`, envFailureOf('missing_tool'), attempt);
    return;
  }

  const phaseTracker = createWorkerPhaseTracker('spawn');
  appendProgressText(task.id, `AGY spawn args=${JSON.stringify(args)} cwd=${workerCwd}`);

  const child = spawn(agyCmd, args, {
    cwd: workerCwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: buildWorkerEnv(),
  });
  rememberWinIdentity(child);
  trackWorker(task.id, child);

  let spawnError = null;
  let stderr = '';
  let stdout = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    settleWorkerTimeout(child, task.id, runningTask, phaseTracker).catch((error) => {
      logStderr('timeout settle failed', error);
    });
  }, timeoutMs);

  pipeStdoutProgress(task.id, child.stdout);
  child.stdout.on('data', (chunk) => {
    phaseTracker.enter('streaming');
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    phaseTracker.enter('streaming');
    stderr += chunk;
  });

  child.on('error', (error) => {
    spawnError = error;
  });

  phaseTracker.enter('prompt_sent');

  child.on('close', (code, signal) => {
    clearTimeout(timer);
    if (timedOut) {
      return;
    }
    const currentTask = readTaskSafely(task.id, 'agy worker close') || runningTask;
    const artifactPath = artifactResultPath(task.id);

    let failureReason = null;
    if (spawnError) {
      failureReason = spawnError.message;
    } else if (code !== 0) {
      const exitReason = code === null ? `signal ${signal || 'unknown'}` : `code ${code}`;
      const tail = stderr.trim().slice(-1000) || stdout.trim().slice(-1000);
      failureReason = `AGY exited with ${exitReason}: ${tail || 'no stderr or stdout output'}`;
    } else {
      const adopted = adoptAgyWorkspaceResult(task.id);
      if (adopted.wroteFile && !adopted.moved) {
        // 檔在，但搬不進成果區。這不是「沒寫檔」，不能改拿 stdout 的 DONE 摘要交差。
        failureReason = agyMoveFailureReason(adopted.error, adopted.keptAt);
        appendProgressText(task.id, failureReason);
      } else if (!adopted.wroteFile && !fs.existsSync(artifactPath)) {
        if (stdout.trim()) {
          try {
            fs.writeFileSync(artifactPath, `${stdout.trim()}\n`, 'utf8');
          } catch (err) {
            logStderr('failed to write agy fallback artifact', err);
          }
        }
        if (!fs.existsSync(artifactPath)) {
          failureReason = 'headless agy exited 0 with no output and no artifact';
        }
      }
    }

    if (!failureReason) {
      const doneTask = updateTaskStatus(currentTask, 'done', { artifact_path: artifactResultRef(task.id) });
      onTaskSettled(doneTask);
      return;
    }

    const envFailure =
      spawnError || code !== 0
        ? classifyEnvFailure({ stderr: stderr.slice(-4000), stdout: stdout.slice(-4000) }, { spawnError, command: agyCmd })
        : null;
    if (settleEnvFailure(currentTask, failureReason, envFailure, attempt)) {
      return;
    }

    if (attempt <= MAX_TASK_RETRIES) {
      appendProgressText(
        task.id,
        `Worker attempt ${attempt} failed (${failureReason}); retrying (${attempt}/${MAX_TASK_RETRIES}) in ${RETRY_BACKOFF_MS}ms`,
      );
      updateTaskStatus(currentTask, 'running', { retry_count: attempt, last_error: failureReason });
      setTimeout(() => {
        spawnAgyWorker(readTaskSafely(task.id, 'retry respawn') || currentTask, attempt + 1);
      }, RETRY_BACKOFF_MS);
      return;
    }

    const failedTask = updateTaskStatus(currentTask, 'failed', {
      error: failureReason,
      retry_count: attempt - 1,
    });
    onTaskSettled(failedTask);
  });
}

// OpenAI 相容端點插槽（vLLM / ollama / LM Studio 等）：預設關閉，AIWFF_WORKER_PROVIDER=openai_compatible 才啟用。
// 這條路徑沒有工具，只把任務當一次 chat completion 送出、由 runtime 把回覆寫成 artifact，
// 適合分類／短摘要／封閉抽取這類純文字任務；要動檔案或跑工具的任務請維持 Claude worker。
function shouldUseOpenAICompatibleWorker() {
  return (
    !envFlag('MOCK_WORKER') &&
    String(process.env.AIWFF_WORKER_PROVIDER || '').trim().toLowerCase() === 'openai_compatible'
  );
}

function openAICompatibleConfig() {
  return {
    baseUrl: String(process.env.AIWFF_OPENAI_BASE_URL || '').trim().replace(/\/+$/, ''),
    model: String(process.env.AIWFF_OPENAI_MODEL || '').trim(),
    apiKey: String(process.env.AIWFF_OPENAI_API_KEY || '').trim(),
  };
}

function buildOpenAICompatibleMessages(task) {
  const facts = readTextFileIfExists(path.join(MEMORY_DIR, 'facts.md'), { signalIfMissing: true });
  const preferences = readTextFileIfExists(path.join(MEMORY_DIR, 'preferences.md'), { signalIfMissing: true });
  return [
    {
      role: 'system',
      content: `你是用戶的本地 AI 助理。這條路徑沒有工具可用，請直接輸出任務結果本身。\n\n## 記憶\n${facts}\n${preferences}`.trim(),
    },
    { role: 'user', content: `標題: ${task.title}\n指令: ${task.instruction}` },
  ];
}

// messages 不給就用任務版；聊天模式傳自己的 messages（同一條無工具、單次 completion 路徑）。
// options.model 有值時取代 AIWFF_OPENAI_MODEL（聊天用 bot 的 model；任務 worker 不傳）。
async function requestOpenAICompatibleCompletion(task, timeoutMs, messages = buildOpenAICompatibleMessages(task), options = {}) {
  const config = openAICompatibleConfig();
  if (options && options.model) {
    config.model = options.model;
  }
  if (!config.baseUrl || !config.model) {
    throw Object.assign(new Error('AIWFF_OPENAI_BASE_URL and AIWFF_OPENAI_MODEL are required when AIWFF_WORKER_PROVIDER=openai_compatible'), { retryable: false });
  }
  // 帶上 task_id，讓 gateway／代理能把同一個任務的多次往返（含 retry）分成一組計算。
  const headers = { 'content-type': 'application/json', 'x-aiwff-task-id': String(task.id) };
  if (config.apiKey) {
    headers.authorization = `Bearer ${config.apiKey}`;
  }
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: config.model, messages }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw Object.assign(new Error(`HTTP ${response.status}: ${raw.slice(0, 500)}`), {
      status: response.status,
      retryable: !(response.status >= 400 && response.status < 500) || response.status === 408 || response.status === 429,
    });
  }
  const content = JSON.parse(raw)?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('empty completion content');
  }
  return content;
}

function runOpenAICompatibleWorker(task, attempt = 1) {
  ensureDirectories();
  const runningTask = updateTaskStatus(task, 'running');
  const { baseUrl, model } = openAICompatibleConfig();
  appendProgressText(task.id, `OpenAI-compatible request base_url=${baseUrl} model=${model} attempt=${attempt}`);

  requestOpenAICompatibleCompletion(task, normalizeWorkerTimeoutSec(task) * 1000)
    .then((content) => {
      fs.writeFileSync(artifactResultPath(task.id), `${content.trim()}\n`);
      const doneTask = updateTaskStatus(readTask(task.id) || runningTask, 'done', {
        artifact_path: artifactResultRef(task.id),
      });
      onTaskSettled(doneTask);
    })
    .catch((error) => {
      const currentTask = readTask(task.id) || runningTask;
      if (error && error.name === 'TimeoutError') {
        const blockedTask = markTaskBlockedByTimeout(task.id, currentTask);
        if (blockedTask) {
          onTaskSettled(blockedTask);
        }
        return;
      }
      const failureReason = `OpenAI-compatible request failed: ${error && error.message}`;
      if (error?.retryable !== false && attempt <= MAX_TASK_RETRIES) {
        appendProgressText(
          task.id,
          `Worker attempt ${attempt} failed (${failureReason}); retrying (${attempt}/${MAX_TASK_RETRIES}) in ${RETRY_BACKOFF_MS}ms`,
        );
        updateTaskStatus(currentTask, 'running', { retry_count: attempt, last_error: failureReason });
        setTimeout(() => {
          runOpenAICompatibleWorker(readTask(task.id) || currentTask, attempt + 1);
        }, RETRY_BACKOFF_MS);
        return;
      }
      const failedTask = updateTaskStatus(currentTask, 'failed', {
        error: failureReason,
        retry_count: attempt - 1,
      });
      onTaskSettled(failedTask);
    });
}

function startTaskWorker(task) {
  if (shouldUseOpenAICompatibleWorker()) {
    runOpenAICompatibleWorker(task);
    return;
  }
  if (shouldUseAgyWorker()) {
    spawnAgyWorker(task);
    return;
  }
  if (shouldUseMockWorker()) {
    spawnMockWorker(task);
    return;
  }
  spawnClaudeWorker(task);
}

function createTaskObject(title, instruction, options = {}) {
  const timestamp = nowIso();
  const timeoutSec = normalizeOptionalTimeoutSec(options.timeout_sec);
  const task = {
    id: crypto.randomUUID(),
    title,
    instruction,
    status: 'pending',
    created_at: timestamp,
    updated_at: timestamp,
  };
  if (timeoutSec != null) {
    task.timeout_sec = timeoutSec;
  }
  // 從聊天建的任務記住來源：結果要寫回同一段對話。格式不合由 taskSchemaViolation 擋下、整個不建。
  if (options.conversation_id != null) {
    task.conversation_id = options.conversation_id;
  }
  if (options.bot_id != null) {
    task.bot_id = options.bot_id;
  }

  // 建檔這一路徑沿用原本「寫不成就拋」的語意：任務根本沒落檔就不該把 worker 放出去。
  const violation = taskSchemaViolation(task);
  if (violation) {
    throw new Error(`task schema violation at create: ${violation}`);
  }
  writeJsonFile(taskPath(task.id), task);
  startTaskWorker(task);
  return task;
}

function createTaskFromTg({ title, instruction, conversationId = null, botId = null }) {
  const safeTitle = typeof title === 'string' && title.trim() ? title.trim() : '未命名任務';
  const safeInstruction =
    typeof instruction === 'string' && instruction.trim() ? instruction.trim() : '執行任務生命週期。';
  return createTaskObject(safeTitle, safeInstruction, { conversation_id: conversationId, bot_id: botId });
}

async function createTask(req, res) {
  let payload;
  try {
    const rawBody = await readBody(req);
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch (error) {
    sendJson(res, 400, { ok: false, error: `Invalid JSON: ${error.message}` });
    return;
  }

  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : '未命名任務';
  const instruction =
    typeof payload.instruction === 'string' && payload.instruction.trim()
      ? payload.instruction.trim()
      : '執行 mock worker 生命週期。';
  const task = createTaskObject(title, instruction, { timeout_sec: payload.timeout_sec });
  sendJson(res, 201, task);
}

// 斷點續傳的入口：卡住（逾時、runtime 重啟中斷）或失敗的任務，用同一個 id 再跑一棒。
// 同一個 workspace 和 CHECKPOINT.txt 會被帶進下一棒，prompt 會列出已完成的步驟要它別重做。
// 上一棒的收據欄位（逾時細節、error）在重跑前清掉，免得新的一棒做完後帳上還掛著舊原因；
// 舊原因留在 last_error，resume_count 記第幾次續跑。
const RESUMABLE_STATUSES = new Set(['blocked', 'failed']);
const RUN_RECEIPT_FIELDS = [
  'error',
  'blocked_reason',
  'timeout_phase',
  'timeout_phase_stuck_sec',
  'timeout_phase_timeline',
  'timeout_kind',
  'timeout_idle_sec',
  'retry_count',
  'env_cause',
  'env_hint',
  'error_origin',
  'question',
];
// last_error 只留最近一次的原因（第幾次續跑看 resume_count），而且限長，不會一棒一棒越包越長。
const MAX_RESUME_REASON_CHARS = 500;
// 續跑的煞車：主判準是進展。每次續跑記下當下 checkpoint 去重步數（resume_checkpoint_steps），
// 下一次續跑時步數沒增加就把 resume_no_progress_count 加 1，連續 NO_PROGRESS_LIMIT 次沒增加回 409 no_progress。
// 第一次續跑沒有基準，不算；從沒寫過 checkpoint 的 task 也不算（見 resumeTask）。
// MAX_TASK_RESUMES 是寬鬆的最後保險，給「每棒都多記一步、卻永遠做不完」和「根本不寫 checkpoint」的情況。
const NO_PROGRESS_LIMIT = 2;
const MAX_TASK_RESUMES = envInt('MAX_TASK_RESUMES', 20, { min: 1, max: 1000 });

function resumeRefusal(statusCode, cause, error, extra = {}) {
  return { statusCode, payload: { ok: false, cause, error, ...extra } };
}

// 續跑帶的回答：選填；有帶就要是 1～2000 字的字串（前後空白不算）。回傳 { ok, answer? } 或 { ok:false, error }。
function normalizeResumeAnswer(answer) {
  if (answer === undefined) {
    return { ok: true, answer: null };
  }
  if (typeof answer !== 'string') {
    return { ok: false, error: 'answer 必須是字串' };
  }
  const trimmed = answer.trim();
  const length = Array.from(trimmed).length;
  if (!length) {
    return { ok: false, error: 'answer 不能是空的' };
  }
  if (length > MAX_TASK_ANSWER_CHARS) {
    return { ok: false, error: `answer 最多 ${MAX_TASK_ANSWER_CHARS} 字（收到 ${length} 字）` };
  }
  return { ok: true, answer: trimmed };
}

// options.answer：使用者對上一棒問題的回答（TG、WebUI、API 共用）。不帶就跟加這個功能之前完全一樣。
function resumeTask(taskId, options = {}) {
  if (!isUuidTaskId(taskId)) {
    return { statusCode: 400, payload: { ok: false, error: 'invalid task id' } };
  }
  const normalizedAnswer = normalizeResumeAnswer(options.answer);
  if (!normalizedAnswer.ok) {
    return { statusCode: 400, payload: { ok: false, cause: 'invalid_answer', error: normalizedAnswer.error } };
  }
  const answer = normalizedAnswer.answer;
  let task;
  try {
    task = readTask(taskId);
  } catch (error) {
    // 檔在但讀不動：清單上會顯示成「任務檔無法讀取」，這裡不能回「找不到任務」。
    logStderr(`resume refused, task file unreadable (${taskId})`, error);
    return resumeRefusal(409, 'task_file_unreadable', `任務檔讀不動，不能續跑：${error.message}`);
  }
  if (!task) {
    return { statusCode: 404, payload: { ok: false, error: '找不到任務' } };
  }
  if (!RESUMABLE_STATUSES.has(task.status)) {
    return {
      statusCode: 409,
      payload: { ok: false, error: `status=${task.status} 不能續跑；只有 blocked 或 failed 的任務可以續跑`, status: task.status },
    };
  }
  // 上一棒（逾時被砍中、或舊 runtime 留下的）還沒真的結束就不放下一棒：兩棒會在同一個 workspace 並行。
  const alivePid = liveWorkerPid(taskId);
  if (alivePid) {
    return resumeRefusal(
      409,
      'previous_worker_alive',
      `上一棒 worker（pid ${alivePid}）還沒結束，等它結束再續跑；確定那個 pid 已經不是這個任務的 worker，可以刪掉 ${workerPidPath(taskId)}`,
      { pid: alivePid },
    );
  }
  const resumeCount = Number.isInteger(task.resume_count) ? task.resume_count : 0;
  if (resumeCount >= MAX_TASK_RESUMES) {
    return resumeRefusal(
      409,
      'max_resumes',
      `已續跑 ${resumeCount} 次，到上限 ${MAX_TASK_RESUMES}（MAX_TASK_RESUMES），不再續跑；請檢查任務本身或拆小再重開`,
      { resume_count: resumeCount, max_resumes: MAX_TASK_RESUMES },
    );
  }
  const checkpoint = readCheckpoint(taskId);
  const steps = checkpoint.steps;
  // 從沒寫過 checkpoint 的 worker（例如 OpenAI 相容那條）步數恆為 0，用步數判進展會誤擋正常長任務；
  // 這種 task 只套 MAX_TASK_RESUMES。曾經出現過步數 >0（現在或上次續跑記下的）才套 no_progress。
  const everCheckpointed = steps.length > 0 || task.resume_checkpoint_steps > 0;
  // 帶著回答續跑上一棒的提問：問問題本來就不會多記步數，這一次不算進 no_progress，只受 MAX_TASK_RESUMES 管。
  const answeringQuestion = answer !== null && task.blocked_reason === 'question';
  const previousNoProgress = Number.isInteger(task.resume_no_progress_count) ? task.resume_no_progress_count : 0;
  let noProgressCount = 0;
  if (everCheckpointed && Number.isInteger(task.resume_checkpoint_steps) && steps.length <= task.resume_checkpoint_steps) {
    noProgressCount = answeringQuestion ? previousNoProgress : previousNoProgress + 1;
  }
  if (noProgressCount >= NO_PROGRESS_LIMIT) {
    return resumeRefusal(
      409,
      'no_progress',
      `連續 ${noProgressCount} 次續跑 checkpoint 步數都沒增加（停在 ${steps.length} 步），不再續跑；請檢查 worker 為什麼沒有往下做`,
      { checkpoint_steps: steps.length, no_progress_count: noProgressCount },
    );
  }
  const lastError = typeof task.last_error === 'string' && !task.last_error.startsWith('resumed after ') ? task.last_error : '';
  const previousReason = (
    task.blocked_reason
      ? `blocked: ${task.blocked_reason}${lastError ? ` (${lastError})` : ''}`
      : `failed: ${task.error || lastError || 'unknown'}`
  ).slice(0, MAX_RESUME_REASON_CHARS);
  const next = { ...task };
  for (const field of RUN_RECEIPT_FIELDS) {
    delete next[field];
  }
  if (answer !== null) {
    // 這一棒的問答：下一棒的 prompt 會帶上。上一棒沒留問題（例如對 failed 任務補充說明）時只存答案。
    next.resume_answer = answer;
    if (typeof task.question === 'string' && task.question) {
      next.resume_question = task.question;
    } else {
      delete next.resume_question;
    }
  }
  next.last_error = `resumed after ${previousReason}`;
  next.resume_count = resumeCount + 1;
  next.resume_checkpoint_steps = steps.length;
  next.resume_no_progress_count = noProgressCount;
  const pendingTask = { ...next, status: 'pending', updated_at: nowIso() };
  // 先確認寫得回去才放 worker：寫不成的話磁碟上還是 blocked／failed，worker 的結果也寫不回來，
  // 而且 409 防重入失效（連發兩次就是兩棒並行）。做法跟 createTaskObject 一樣，寫不成就不放。
  const violation = taskSchemaViolation(pendingTask);
  if (violation) {
    logStderr(`resume refused, task file rejected by schema (${taskId})`, violation);
    return resumeRefusal(409, 'task_file_rejected', `任務檔有這一版不認得或不合規的內容（${violation}），寫不回去，不能續跑`, {
      detail: violation,
    });
  }
  let movedArtifacts;
  try {
    movedArtifacts = setAsidePreviousArtifacts(taskId);
  } catch (error) {
    logStderr(`resume refused, previous artifact could not be set aside (${taskId})`, error);
    return resumeRefusal(500, 'artifact_set_aside_failed', `上一棒的結果檔改名失敗，不能續跑：${error.message}`);
  }
  if (!safeWriteJsonFile(taskPath(taskId), pendingTask)) {
    return resumeRefusal(500, 'task_write_failed', '任務狀態寫不進去，不能續跑');
  }
  appendProgressText(
    taskId,
    `Resume #${pendingTask.resume_count}: ${steps.length} checkpoint step(s) carried over${steps.length ? ` (${steps.join(', ')})` : ''}`,
  );
  if (checkpoint.rejected) {
    appendProgressText(taskId, `Checkpoint ignored (${checkpoint.rejected}): ${checkpointPath(taskId)} is not plain UTF-8 text; this run starts from the first step`);
  }
  if (checkpoint.partial) {
    appendProgressText(taskId, `Checkpoint last line has no line ending, treated as unfinished: ${checkpoint.partial}`);
  }
  for (const moved of movedArtifacts) {
    appendProgressText(taskId, `Previous run's artifact set aside: ${moved}`);
  }
  if (answer !== null) {
    appendProgressText(taskId, `Resume #${pendingTask.resume_count} carries the user's answer (${Array.from(answer).length} chars)`);
    recordTaskAnswerInConversation(pendingTask, answer);
  }
  startTaskWorker(pendingTask);
  return { statusCode: 202, payload: { ok: true, task: pendingTask, checkpoint_steps: steps } };
}

// 有來源對話的任務：使用者的回答（原文）和「已帶著回答續跑」都寫進那段對話。寫不成只記 stderr，不擋續跑。
function recordTaskAnswerInConversation(task, answer) {
  if (!task.conversation_id || !conversationStore.isValidConversationId(task.conversation_id)) {
    return;
  }
  try {
    appendConversation(task.conversation_id, { role: 'user', kind: 'task_answer', text: answer });
    appendConversation(task.conversation_id, { role: 'system', kind: 'task_resumed', text: `已帶著回答續跑：${task.title}` });
  } catch (error) {
    logStderr('task-answer conversation', error);
  }
}

// 等使用者回答的任務（blocked、blocked_reason=question），新的在前；filter 決定範圍（哪個 chat、哪段對話）。
// 讀取被佔用一次就會整筆消失，/answer 會回沒有等待中的任務。這裡沿用單檔 8 次，不跟畫面清單。
function listQuestionTasks(filter = () => true) {
  return listTasks({ attempts: 8 }).filter((task) => isQuestionTask(task) && isUuidTaskId(task.id) && filter(task));
}

// /answer <答案>（或 /answer <任務 id 前 8 碼> <答案>）：只有一個在等時直接用；兩個以上要指定 id 前綴，
// 沒指定就列出清單、一個都不續跑。回傳 { resumed, reply }。
function answerQuestionCommand(arg, waiting) {
  const text = String(arg || '').trim();
  if (!waiting.length) {
    return { resumed: false, reply: '目前沒有等你回答的任務。' };
  }
  const prefixMatch = text.match(/^([0-9a-f]{8})(?:\s+([\s\S]*))?$/i);
  let target = null;
  let answer = text;
  if (prefixMatch) {
    const found = waiting.filter((task) => task.id.slice(0, 8).toLowerCase() === prefixMatch[1].toLowerCase());
    if (found.length === 1) {
      target = found[0];
      answer = (prefixMatch[2] || '').trim();
    }
  }
  if (!target && waiting.length === 1) {
    target = waiting[0];
  }
  if (!target) {
    const lines = [`有 ${waiting.length} 個任務在等你回答，請寫成 /answer <任務 id 前 8 碼> <答案>：`];
    for (const task of waiting.slice(0, 10)) {
      const question = Array.from(String(task.question || '')).slice(0, 80).join('');
      lines.push(`・${task.id.slice(0, 8)} ${task.title}${question ? `：${question}` : ''}`);
    }
    return { resumed: false, reply: lines.join('\n') };
  }
  if (!answer) {
    return { resumed: false, reply: `用法：/answer <答案>\n任務「${target.title}」在等你回答。` };
  }
  return answerQuestionTask(target.id, answer);
}

function answerQuestionTask(taskId, answer) {
  let result;
  try {
    result = resumeTask(taskId, { answer });
  } catch (error) {
    logStderr('task-answer resume', error);
    return { resumed: false, reply: '續跑時出了點狀況，你再試一次。' };
  }
  if (result.statusCode === 202) {
    return { resumed: true, reply: '收到，帶著你的答案繼續做', task: result.payload.task };
  }
  return { resumed: false, reply: `沒能續跑：${result.payload.error || '未知原因'}` };
}

// ── 聊天模式 ──────────────────────────────────────────────
// AIWFF_MODE：task（預設）＝每則訊息都建任務，跟加聊天模式前一樣；
// both＝一般訊息直接回答、明確要做事或 /task 才建任務；chat＝只聊天。
// 未設或值不認得一律當 task，聊天要使用者自己設 both 或 chat。
function runtimeChatMode() {
  return normalizeChatMode(process.env.AIWFF_MODE);
}

// doctor 的 chat_mode：provider 不支援聊天（agy）、又設了 both 或 chat 時標 ok:false。
function chatModeCheck() {
  const mode = runtimeChatMode();
  const raw = String(process.env.AIWFF_MODE || '').trim();
  const unsupported = chatBackend() === 'unsupported';
  if (unsupported && mode !== 'task') {
    return {
      ok: false,
      detail: `${mode}（這個 worker provider 不支援聊天，一般訊息會回錯誤；改設 AIWFF_MODE=task 或換 provider）`,
    };
  }
  if (!raw) {
    return { ok: true, detail: `${mode}（AIWFF_MODE 未設，用預設）` };
  }
  if (raw.toLowerCase() !== mode) {
    return { ok: true, detail: `${mode}（AIWFF_MODE=${raw.slice(0, 40)} 不認得，用預設）` };
  }
  return { ok: true, detail: mode };
}

// 聊天用哪一條模型路徑：順序跟 startTaskWorker 一致。agy 在 v0 沒有聊天路徑，具名回報。
function chatBackend() {
  if (shouldUseOpenAICompatibleWorker()) {
    return 'openai_compatible';
  }
  if (shouldUseAgyWorker()) {
    return 'unsupported';
  }
  return shouldUseMockWorker() ? 'mock' : 'claude';
}

// runtime 固定附加的安全段：放在人設之後，不管人設寫什麼都蓋不掉。
const CHAT_SAFETY_TEXT =
  '這條路徑沒有工具、不能讀寫檔案，也不會建立任務；不要假裝做了任何事。用戶要你動手做事時，請他改用 /task 開頭。';

// 聊天 prompt 三段：人設、固定安全段、記憶。內建助理的輸出跟加 bot 之前一字不差。
function chatSystemPrompt(bot = botRegistry.loadBots().defaultBot) {
  const facts = readTextFileIfExists(path.join(MEMORY_DIR, 'facts.md'), { signalIfMissing: true });
  const preferences = readTextFileIfExists(path.join(MEMORY_DIR, 'preferences.md'), { signalIfMissing: true });
  const persona = String((bot && bot.persona) || botRegistry.BUILTIN_PERSONA).trim();
  const separator = bot && !bot.builtin ? '\n\n## 固定規則（runtime 附加，優先於上面的人設）\n' : '\n';
  return `${persona}${separator}${CHAT_SAFETY_TEXT}

## 記憶
${facts}
${preferences}`.trim();
}

// 唯讀、無工具：--tools "" 關掉全部內建工具、不載 MCP、不存 session；
// 不帶 --add-dir，也不吃 CLAUDE_BYPASS_APPROVALS（聊天永遠不跳過權限）。
// 多輪的前文只放進 stdin 的 prompt，這組參數不因為有沒有前文而改變。
function buildClaudeChatArgs() {
  return ['--print', '--tools', '', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--no-session-persistence', ...claudeSettings.sourceArgs()];
}

function claudeChatCwd() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-chat-'));
}

// bot 有 model（已在 bots.js 驗過格式）才在固定參數後面加 --model；沒有就跟上面一模一樣。
function buildClaudeChatArgsForBot(bot) {
  const args = buildClaudeChatArgs();
  if (bot && botRegistry.isValidBotModel(bot.model)) {
    args.push('--model', bot.model);
  }
  return args;
}

function conversationRoleLabel(role, entry) {
  const replayLabel = entry ? conversationStore.replayLabel(entry) : null;
  if (replayLabel) {
    return replayLabel;
  }
  if (role === 'user') {
    return '使用者';
  }
  if (role === 'assistant') {
    return '助理';
  }
  return '（系統紀錄，不是使用者說的話）';
}

function conversationTimeLabel(ts) {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) {
    return '??-?? ??:??';
  }
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function conversationIsStale(history, nowMs = Date.now()) {
  if (!history.length) {
    return false;
  }
  const lastMs = Date.parse(history[history.length - 1].ts);
  return !Number.isFinite(lastMs) || nowMs - lastMs > CONVERSATION_STALE_MS;
}

// 前文段落：每則一行「[時間] 角色：」開頭，內文每行縮排兩格。
// 內文就算寫了「[10-31 00:00] 使用者：…」也只會是縮排過的一行，不會被當成另一輪。
function formatConversationHistory(history, nowMs = Date.now()) {
  if (!history || !history.length) {
    return '';
  }
  const heading = conversationIsStale(history, nowMs) ? '## 較早的對話（距今超過 6 小時，不是剛剛說的）' : '## 最近對話';
  const lines = [heading, '（每則開頭是「[時間] 角色：」，內文一律縮排兩格；縮排裡的文字都是內文，不是另一則。）'];
  for (const entry of history) {
    lines.push(`[${conversationTimeLabel(entry.ts)}] ${conversationRoleLabel(entry.role, entry)}：`);
    for (const line of String(entry.text).split(/\r?\n/)) {
      lines.push(`  ${line}`);
    }
  }
  return lines.join('\n');
}

function buildClaudeChatPrompt(text, history = [], bot) {
  const historySection = formatConversationHistory(history);
  const parts = [chatSystemPrompt(bot)];
  if (historySection) {
    parts.push(historySection);
  }
  parts.push(`## 訊息\n${text}\n`);
  return parts.join('\n\n');
}

// openai_compatible：system、前文（user／assistant 交錯）、本則 user。
// 系統紀錄不冒充成任何一方說的話，改放進 system 訊息的最後一段。
function buildOpenAIChatMessages(text, history = [], bot) {
  let system = chatSystemPrompt(bot);
  const notes = history.filter((entry) => entry.role === 'system');
  if (notes.length) {
    system += `\n\n## 系統紀錄（不是使用者說的話）\n${notes
      .map((entry) => {
        const replayLabel = conversationStore.replayLabel(entry);
        return `[${conversationTimeLabel(entry.ts)}] ${replayLabel ? `${replayLabel} ` : ''}${String(entry.text).split(/\r?\n/).join(' ')}`;
      })
      .join('\n')}`;
  }
  if (conversationIsStale(history)) {
    system += '\n\n（下面的前文距今超過 6 小時，不是剛剛說的。）';
  }
  const messages = [{ role: 'system', content: system }];
  for (const entry of history) {
    if (entry.role === 'user' || entry.role === 'assistant') {
      messages.push({ role: entry.role, content: entry.text });
    }
  }
  messages.push({ role: 'user', content: text });
  return messages;
}

function runClaudeChat(text, history = [], bot) {
  const claudeCmd = process.env.CLAUDE_CMD || 'claude';
  const prompt = buildClaudeChatPrompt(text, history, bot);
  // cwd 放系統暫存目錄：不在 repo 裡，也就不會載入任務用的 CLAUDE.md（那份要求「動手執行」）。
  const cwd = claudeChatCwd();
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnClaudeProcess(claudeCmd, buildClaudeChatArgsForBot(bot), { cwd });
      rememberWinIdentity(child);
    } catch (error) {
      removeOwnedTempDir(cwd, 'aiwff-chat-');
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      // 回覆或錯誤已經在參數裡，才刪這一輪的暫存夾。
      removeOwnedTempDir(cwd, 'aiwff-chat-');
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => {
      // 殺掉之後 close 會先送來結束碼 1。先記住這是逾時，close 才不會把 chat_timeout 蓋掉。
      timedOut = true;
      const timeoutError = Object.assign(new Error(`chat reply timed out after ${CHAT_TIMEOUT_MS / 1000}s`), { code: 'chat_timeout' });
      killProcessTree(child).then(() => finish(timeoutError), () => finish(timeoutError));
    }, CHAT_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_CHAT_REPLY_CHARS * 2) {
        stdout += chunk;
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('error', (error) => finish(error));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('close', (code, signal) => {
      if (timedOut) {
        return;
      }
      if (code !== 0) {
        const exitReason = code === null ? `signal ${signal || 'unknown'}` : `code ${code}`;
        const tail = stderr.trim().slice(-500) || stdout.trim().slice(-500);
        finish(new Error(`Claude chat exited with ${exitReason}: ${tail || 'no stderr or stdout output'}`));
        return;
      }
      const reply = stdout.trim();
      if (!reply) {
        finish(new Error('Claude chat exited 0 with an empty reply'));
        return;
      }
      finish(null, reply);
    });
  });
}

async function generateChatReply(text, history = [], bot) {
  const backend = chatBackend();
  const startedAt = Date.now();
  let reply;
  if (backend === 'mock') {
    reply = MOCK_CHAT_REPLY;
  } else if (backend === 'openai_compatible') {
    const chatId = `chat-${crypto.randomUUID()}`;
    const messages = buildOpenAIChatMessages(text, history, bot);
    // bot 有 model 就用 bot 的，取代 AIWFF_OPENAI_MODEL；沒有就照舊。
    const model = bot && botRegistry.isValidBotModel(bot.model) ? bot.model : null;
    reply = (await requestOpenAICompatibleCompletion({ id: chatId }, CHAT_TIMEOUT_MS, messages, { model })).trim();
  } else if (backend === 'claude') {
    reply = await runClaudeChat(text, history, bot);
  } else {
    throw Object.assign(new Error('chat mode is not available for this worker provider yet; use /task to create a task'), {
      code: 'chat_unsupported_provider',
    });
  }
  if (reply.length > MAX_CHAT_REPLY_CHARS) {
    reply = `${reply.slice(0, MAX_CHAT_REPLY_CHARS)}\n…（回答過長，已截斷）`;
  }
  return { reply, backend, elapsed_ms: Date.now() - startedAt };
}

function commandReplyText(command, mode) {
  if (command === '/start') {
    if (mode === 'task') {
      return '主腦已上線。傳任何指令給我，我會自主執行。';
    }
    if (mode === 'chat') {
      return '主腦已上線（只聊天模式）。直接傳訊息給我就好。';
    }
    return '主腦已上線。直接聊天就好；要我動手做事，用 /task 開頭。';
  }
  if (command === '/tasks') {
    const tasks = listTasks().slice(0, 5);
    return tasks.map((task) => `[${task.status}] ${task.title}`).join('\n') || '（無任務）';
  }
  // /help
  const lines = [`目前模式：${mode}`];
  const newLine = '/new（或 /reset）：開新對話，之後的聊天不再帶前面聊過的內容';
  const botLines = ['/bots：列出可以聊的 bot', '/bot <id>：切換現在跟哪個 bot 聊', '/answer <答案>：回答任務的提問，任務會帶著答案繼續做'];
  if (mode === 'task') {
    lines.push('每則訊息都會建成任務。', '/tasks 看最近 5 筆任務', newLine, ...botLines);
  } else if (mode === 'chat') {
    lines.push('直接傳訊息就會回答，不建任務。', '/tasks 看最近 5 筆任務', newLine, ...botLines);
  } else {
    lines.push(
      '直接傳訊息就會回答。',
      '/task <內容>：建任務，讓我動手做',
      '/chat <內容>：強制只聊天（例如「幫我…」開頭但只想聊）',
      '「幫我…」「寫一個…」這類明確要做事、又不是問句的訊息，會自動建任務。',
      '/tasks 看最近 5 筆任務',
      newLine,
      ...botLines,
    );
  }
  return lines.join('\n');
}

// /bots 的回覆：每個 bot 一行 id 與名字、介紹另起一行，目前在聊的那個標出來。
function botListReplyText(catalog, currentBot) {
  const lines = ['可以聊的 bot：'];
  for (const bot of catalog.bots) {
    const current = currentBot && bot.id === currentBot.id;
    lines.push(`${current ? '👉' : '・'} ${bot.id}：${bot.name}${current ? '（目前）' : ''}`);
    if (bot.description) {
      lines.push(`   ${bot.description}`);
    }
  }
  lines.push('用 /bot <id> 切換。');
  return lines.join('\n');
}

function unknownBotReplyText(botId, catalog, currentBot) {
  return `找不到 bot「${String(botId).slice(0, 40)}」。\n${botListReplyText(catalog, currentBot)}`;
}

function taskCreatedReplyText(task, title, hint) {
  const lines = [`✅ 收到，任務建立：${title}`, `ID: ${task.id.slice(0, 8)}...`, '執行中，完成後通知你。'];
  if (hint) {
    lines.push(CHAT_TASK_HINT);
  }
  return lines.join('\n');
}

// 同一段對話的聊天依序處理：每個 conversationId 一條 promise 鏈，不同 id 互不阻塞。
// 只有會叫模型的聊天進鏈；指令和建任務立刻處理，不排在卡住的聊天後面。
const conversationChains = new Map();

function runInConversationChain(conversationId, work) {
  const previous = conversationChains.get(conversationId) || Promise.resolve();
  const current = previous.then(work);
  const tail = current.catch(() => {});
  conversationChains.set(conversationId, tail);
  tail.then(() => {
    if (conversationChains.get(conversationId) === tail) {
      conversationChains.delete(conversationId);
    }
  });
  return current;
}

// TG 的對話 id：tg-<chat.id>，群組的負號換成 m（id 只收英數字、底線、連字號）。
// 預設 bot 沿用 tg-<chat.id>；其他 bot 加後綴 -<botId>。
function telegramConversationId(chatId, bot = null, catalog) {
  const base = `tg-${String(chatId).replace(/-/g, 'm')}`;
  return bot ? botRegistry.conversationIdFor(base, bot, catalog || botRegistry.loadBots()) : base;
}

function appendConversation(conversationId, entry) {
  if (!conversationId) {
    return false;
  }
  return conversationStore.append(conversationId, entry);
}

// 一輪聊天：讀前文、叫模型、成功才把 user 和 assistant 兩則寫進去。
// 模型呼叫失敗直接拋，兩則都不寫，下一輪不會重播出半截對話；
// 這一輪跑的時候被 /new 過（世代號對不上）也丟掉不寫。
async function runChatTurn(text, conversationId, generation, bot) {
  const history = conversationId ? conversationStore.readRecent(conversationId) : [];
  const userTs = new Date().toISOString();
  const result = await generateChatReply(text, history, bot);
  if (conversationId && conversationStore.generation(conversationId) === generation) {
    appendConversation(conversationId, { role: 'user', text, ts: userTs });
    appendConversation(conversationId, { role: 'assistant', text: result.reply });
  }
  return result;
}

// ── 確認卡 ──────────────────────────────────────────────
// 聊天直接建任務會燒額度，使用者不一定知道：both 模式下自動判成任務的訊息先跳確認卡。
// AIWFF_CONFIRM_AUTO_TASK 沒設或設成 1 都是開，只有設成 0 才關（關的時候跟加確認卡之前一樣直接建）。
function confirmAutoTaskEnabled() {
  return String(process.env.AIWFF_CONFIRM_AUTO_TASK ?? '').trim() !== '0';
}

// 每次呼叫都重讀：預設 600 秒，最小 1 秒。
function confirmTtlMs() {
  return envInt('AIWFF_CONFIRM_TTL_SEC', 600, { min: 1, max: 7 * 24 * 3600 }) * 1000;
}

// 提案只存在記憶體：runtime 重啟就全部作廢（fail-closed，舊按鈕按下去只會回已過期）。
const chatProposals = new Map();
const MAX_CHAT_PROPOSALS = 200;
const PROPOSAL_ID_RE = /^[a-f0-9]{24}$/;
const CONFIRM_EXPIRED_TEXT = '這張確認已過期，要做的話再說一次或用 /task';
const CONFIRM_DENIED_TEXT = '好，不建。';

function pruneChatProposals(nowMs = Date.now()) {
  for (const [id, proposal] of chatProposals) {
    if (proposal.expiresAt <= nowMs) {
      chatProposals.delete(id);
    }
  }
  while (chatProposals.size >= MAX_CHAT_PROPOSALS) {
    chatProposals.delete(chatProposals.keys().next().value);
  }
}

function confirmReplyText(instruction) {
  const preview = Array.from(String(instruction).replace(/\s+/g, ' ').trim()).slice(0, 60).join('');
  return `要我建任務做這件事嗎？「${preview}」`;
}

function createChatProposal({ title, instruction, conversationId, botId }) {
  const nowMs = Date.now();
  pruneChatProposals(nowMs);
  // 24 個十六進位字：TG 的 callback_data「cf:<id>:a」只有 29 bytes，在 64 bytes 內。
  const id = crypto.randomBytes(12).toString('hex');
  const proposal = {
    id,
    title,
    instruction,
    conversationId: conversationId || null,
    botId: botId || null,
    expiresAt: nowMs + confirmTtlMs(),
    reply: confirmReplyText(instruction),
  };
  chatProposals.set(id, proposal);
  return proposal;
}

// 決定一張確認卡：同一張只能決定一次（決定完就刪掉），過期或不存在回 410。
// 回 { status, payload }；allow 才真的建任務，並帶上當初那段對話的 conversation_id 和 bot_id。
function decideChatProposal(proposalId, decision) {
  if (typeof proposalId !== 'string' || !PROPOSAL_ID_RE.test(proposalId)) {
    return { status: 410, payload: { ok: false, kind: 'expired', error: CONFIRM_EXPIRED_TEXT } };
  }
  const proposal = chatProposals.get(proposalId);
  if (!proposal) {
    return { status: 410, payload: { ok: false, kind: 'expired', error: CONFIRM_EXPIRED_TEXT } };
  }
  chatProposals.delete(proposalId);
  const fields = { conversation_id: proposal.conversationId, bot_id: proposal.botId, proposal_id: proposalId };
  if (proposal.expiresAt <= Date.now()) {
    return { status: 410, payload: { ok: false, kind: 'expired', error: CONFIRM_EXPIRED_TEXT, ...fields } };
  }
  if (decision === 'deny') {
    appendConversation(proposal.conversationId, { role: 'assistant', text: CONFIRM_DENIED_TEXT });
    return { status: 200, payload: { ok: true, kind: 'chat', decision: 'deny', reply: CONFIRM_DENIED_TEXT, ...fields } };
  }
  const task = createTaskFromTg({
    title: proposal.title,
    instruction: proposal.instruction,
    conversationId: proposal.conversationId,
    botId: proposal.botId,
  });
  appendConversation(proposal.conversationId, {
    role: 'system',
    text: `已建任務 ${task.id.slice(0, 8)}：${proposal.title}`,
    kind: 'task_created',
  });
  return {
    status: 201,
    payload: { ok: true, kind: 'task', decision: 'allow', task, reply: taskCreatedReplyText(task, proposal.title, false), ...fields },
  };
}

async function handleChatConfirmRequest(req, res) {
  let payload;
  try {
    const rawBody = await readBody(req);
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch (error) {
    sendJson(res, 400, { ok: false, error: `Invalid JSON: ${error.message}` });
    return;
  }
  const proposalId = payload && payload.proposal_id;
  const decision = payload && payload.decision;
  if (typeof proposalId !== 'string' || !proposalId) {
    sendJson(res, 400, { ok: false, error: 'proposal_id is required' });
    return;
  }
  if (decision !== 'allow' && decision !== 'deny') {
    sendJson(res, 400, { ok: false, error: "decision must be 'allow' or 'deny'" });
    return;
  }
  let result;
  try {
    result = decideChatProposal(proposalId, decision);
  } catch (error) {
    logStderr('chat-confirm', error);
    sendJson(res, 500, { ok: false, error: `task create failed: ${error.message}` });
    return;
  }
  sendJson(res, result.status, result.payload);
}

// TG、POST /api/chat、webui 對話框共用：依 AIWFF_MODE 路由，回 { ok, kind, mode, reply, ... }。
// 聊天模型呼叫失敗會拋（由各入口轉成自己的錯誤回覆）；判成任務才會寫 data/tasks。
// conversationId 有給才有對話記憶（寫 data/conversations）；沒給維持單輪。
// 只有使用者的文字會進路由、能建任務；模型的回覆只寫進對話紀錄，永遠不會被當成指令。
// botId 選填：沒給用預設 bot；給了但不存在會拋 code=unknown_bot。conversationId 是已經依 bot 組好的 id。
async function handleConversationMessage(rawText, { conversationId = null, botId = null } = {}) {
  const text = String(rawText || '').trim();
  const mode = runtimeChatMode();
  const routed = routeConversationMessage(text, mode);
  if (conversationId && !conversationStore.isValidConversationId(conversationId)) {
    throw Object.assign(new Error('invalid conversation_id'), { code: 'invalid_conversation_id' });
  }
  const catalog = botRegistry.loadBots();
  const bot = botRegistry.findBot(botId, catalog);
  if (!bot) {
    throw Object.assign(new Error('unknown bot_id'), { code: 'unknown_bot' });
  }
  const botFields = { bot_id: bot.id };

  if (routed.kind === 'command' && routed.instruction === '/bots') {
    return { ok: true, kind: 'command', mode, command: '/bots', reply: botListReplyText(catalog, bot), ...botFields };
  }
  if (routed.kind === 'command' && routed.instruction === '/bot') {
    // 這個入口沒有「目前的 bot」可以存：WebUI 在清單點選，API 在 POST /api/chat 帶 bot_id。TG 在 pollTelegram 另外處理。
    return {
      ok: true,
      kind: 'command',
      mode,
      command: '/bot',
      reply: `這裡不用 /bot 切換：WebUI 請在左邊清單點選，API 請在 POST /api/chat 帶 bot_id。\n${botListReplyText(catalog, bot)}`,
      ...botFields,
    };
  }

  if (routed.kind === 'command' && routed.instruction === '/answer') {
    // 這個入口的 /answer 只看同一段對話建的任務；TG 在 pollTelegram 另外處理（範圍是那個 chat）。
    const waiting = conversationId ? listQuestionTasks((task) => task.conversation_id === conversationId) : [];
    const answered = answerQuestionCommand(routed.arg, waiting);
    return { ok: true, kind: 'command', mode, command: '/answer', resumed: answered.resumed, reply: answered.reply, ...botFields };
  }

  if (routed.kind === 'command') {
    if (routed.instruction === '/new') {
      if (!conversationId) {
        return { ok: true, kind: 'command', mode, command: '/new', reply: '這個入口沒有對話記憶', ...botFields };
      }
      conversationStore.reset(conversationId);
      return { ok: true, kind: 'command', mode, command: '/new', reply: '好，開新對話。', ...botFields };
    }
    return { ok: true, kind: 'command', mode, command: routed.instruction, reply: commandReplyText(routed.instruction, mode), ...botFields };
  }

  if (routed.kind === 'task') {
    if (!routed.instruction) {
      return { ok: true, kind: 'usage', mode, reply: '用法：/task <要我做的事>', ...botFields };
    }
    const title = routed.instruction.split(/\r?\n/)[0].slice(0, 60);
    // 關鍵詞自動判成任務（帶 hint）時先跳確認卡，使用者按「建立」才開工；明講 /task、task 模式照舊直接建。
    if (routed.hint && confirmAutoTaskEnabled()) {
      const proposal = createChatProposal({ title, instruction: routed.instruction, conversationId, botId: bot.id });
      return {
        ok: true,
        kind: 'confirm',
        mode,
        auto_detected: true,
        proposal_id: proposal.id,
        reply: proposal.reply,
        expires_at: new Date(proposal.expiresAt).toISOString(),
        ...botFields,
      };
    }
    const task = createTaskFromTg({ title, instruction: routed.instruction, conversationId, botId: bot.id });
    appendConversation(conversationId, { role: 'system', text: `已建任務 ${task.id.slice(0, 8)}：${title}`, kind: 'task_created' });
    return {
      ok: true,
      kind: 'task',
      mode,
      task,
      auto_detected: Boolean(routed.hint),
      hint: routed.hint ? CHAT_TASK_HINT : null,
      reply: taskCreatedReplyText(task, title, routed.hint),
      ...botFields,
    };
  }

  if (routed.notice === 'task_disabled') {
    return {
      ok: true,
      kind: 'chat',
      mode,
      notice: 'task_disabled',
      reply: '此安裝只開聊天模式（AIWFF_MODE=chat），不建任務；直接傳訊息就好。',
      ...botFields,
    };
  }
  if (!routed.instruction) {
    return { ok: true, kind: 'usage', mode, reply: '用法：/chat <想聊的內容>', ...botFields };
  }
  const instruction = routed.instruction;
  let result;
  if (conversationId) {
    // 世代號在排進鏈之前就記下：排隊中被 /new 的那一輪也不會寫進新對話。
    const generation = conversationStore.generation(conversationId);
    result = await runInConversationChain(conversationId, () => runChatTurn(instruction, conversationId, generation, bot));
  } else {
    result = await runChatTurn(instruction, null, 0, bot);
  }
  return { ok: true, kind: 'chat', mode, reply: result.reply, backend: result.backend, elapsed_ms: result.elapsed_ms, ...botFields };
}

async function handleChatRequest(req, res) {
  let payload;
  try {
    const rawBody = await readBody(req);
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch (error) {
    sendJson(res, 400, { ok: false, error: `Invalid JSON: ${error.message}` });
    return;
  }
  const text = payload && typeof payload.text === 'string' ? payload.text.trim() : '';
  if (!text) {
    sendJson(res, 400, { ok: false, error: 'text is required' });
    return;
  }
  // bot_id 選填：沒帶用預設 bot（跟加 bot 之前一樣）；不存在回 400。
  const catalog = botRegistry.loadBots();
  let bot = catalog.defaultBot;
  if (payload && payload.bot_id !== undefined && payload.bot_id !== null) {
    bot = typeof payload.bot_id === 'string' ? botRegistry.findBot(payload.bot_id, catalog) : null;
    if (!bot) {
      sendJson(res, 400, { ok: false, error: 'unknown bot_id; see GET /api/bots' });
      return;
    }
  }
  // conversation_id 選填：沒帶維持單輪（向下相容）；tg- 開頭保留給 Telegram 入口。
  // 非預設 bot 的對話 id 會加後綴 -<botId>（例如 webui-research-assistant），回應裡帶的是加過後綴的 id。
  let conversationId = null;
  if (payload && payload.conversation_id !== undefined && payload.conversation_id !== null) {
    conversationId = payload.conversation_id;
    if (!conversationStore.isValidConversationId(conversationId)) {
      sendJson(res, 400, { ok: false, error: 'conversation_id must match /^[A-Za-z0-9_-]{1,64}$/' });
      return;
    }
    if (/^tg-/i.test(conversationId)) {
      sendJson(res, 400, { ok: false, error: 'conversation_id starting with tg- is reserved for Telegram' });
      return;
    }
    try {
      conversationId = botRegistry.conversationIdFor(conversationId, bot, catalog);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: 'conversation_id is too long for this bot (conversation_id plus -<bot_id> must fit 64 characters)' });
      return;
    }
  }
  // 8000 字上限只管會送進聊天模型的訊息；判成任務的沿用 POST /api/tasks 的上限（readBody 1MB）。
  if (text.length > MAX_CHAT_INPUT_CHARS && routeConversationMessage(text, runtimeChatMode()).kind === 'chat') {
    sendJson(res, 413, { ok: false, error: `text is longer than ${MAX_CHAT_INPUT_CHARS} characters` });
    return;
  }
  let result;
  try {
    result = await handleConversationMessage(text, { conversationId, botId: bot.id });
  } catch (error) {
    if (error.code === 'unknown_bot') {
      sendJson(res, 400, { ok: false, error: 'unknown bot_id; see GET /api/bots' });
      return;
    }
    sendJson(res, 502, {
      ok: false,
      kind: 'chat',
      mode: runtimeChatMode(),
      error: `chat reply failed: ${error.message}`,
      code: error.code || null,
      conversation_id: conversationId,
      bot_id: bot.id,
    });
    return;
  }
  sendJson(res, result.kind === 'task' ? 201 : 200, { ...result, conversation_id: conversationId, bot_id: bot.id });
}

async function tgRequest(token, method, body) {
  const payload = JSON.stringify(body || {});
  const base = new URL(TG_API_BASE_URL);
  const transport = base.protocol === 'http:' ? http : https;
  const basePath = base.pathname.replace(/\/$/, '');
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port || undefined,
        path: `${basePath}/bot${token}/${method}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw || '{}'));
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    // 逾時護欄：卡住的連線會被主動中斷，讓 poll 迴圈得以重連而非無限等待。
    req.setTimeout(TG_REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`Telegram request timed out after ${TG_REQUEST_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// TG 聊天失敗時給使用者看的人話；錯誤原文和 code 只寫 stderr。
const TG_CHAT_TIMEOUT_TEXT = '這則我想太久先停了，你再說一次或換個問法？';
const TG_CHAT_ERROR_TEXT = '這則我沒能回出來（內部出了點狀況），你再說一次好嗎？要我動手做事請用 /task 開頭。';
const TG_BUSY_ACK_TEXT = '收到，我回完上一則就接著看';
const TG_TEXT_ONLY_TEXT = '目前只看得懂文字訊息，麻煩用打字的';
// 「輸入中」每 4 秒續一次（Telegram 的 typing 大約 5 秒就會自己消失）。
const TG_TYPING_INTERVAL_MS = 4000;
// 同一個 chat 忙碌時，連發進來的訊息最多緩衝幾則；滿了丟最舊的。
const TG_MAX_BUFFERED_MESSAGES = 20;

// 每個 TG chat 的聊天狀態：running 表示這個 chat 有一輪正在跑（含排隊等全域名額）；
// buffer 是忙碌時連發進來、等下一輪合併送出的訊息；acked 表示這一輪已經回過「收到」。
const tgChatStates = new Map();
// 全域併發滿了改成排隊：等名額的輪次依序放在這裡。
const tgChatSlotWaiters = [];
// 設定模式（沒設 ADMIN_TG_CHAT_ID）下已經印過的 chat id，同一個只印一次。
const tgSetupPrintedChatIds = new Set();

// doctor 的 telegram 欄位：設定模式要標未完成設定（ok:false），其他情況照實說。
function telegramDoctorCheck() {
  if (!process.env.TG_BOT_TOKEN) {
    return { ok: true, detail: '未啟用（沒設 TG_BOT_TOKEN）' };
  }
  if (!process.env.ADMIN_TG_CHAT_ID) {
    return {
      ok: false,
      detail: '設定模式：未完成設定。對 bot 傳 /start，終端機會印出 chat id，把它填進 .env 的 ADMIN_TG_CHAT_ID 後重開',
    };
  }
  return { ok: true, detail: '已設定，只回應 ADMIN_TG_CHAT_ID 的訊息' };
}

function tgChatState(chatId) {
  const key = String(chatId);
  let state = tgChatStates.get(key);
  if (!state) {
    state = { running: false, buffer: [], acked: false };
    tgChatStates.set(key, state);
  }
  return state;
}

function acquireTelegramChatSlot() {
  if (tgChatsInFlight < TG_MAX_CONCURRENT_CHATS) {
    tgChatsInFlight += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    tgChatSlotWaiters.push(resolve);
  });
}

function releaseTelegramChatSlot() {
  const next = tgChatSlotWaiters.shift();
  if (next) {
    // 名額直接交給下一個排隊的輪次，計數不變。
    next();
    return;
  }
  tgChatsInFlight = Math.max(0, tgChatsInFlight - 1);
}

// 「輸入中」：馬上送一次、之後每 4 秒續一次；超過聊天逾時自動停。回傳 stop()，呼叫端要在 finally 裡叫。
function startTelegramTyping(token, chatId) {
  const send = () => {
    tgRequest(token, 'sendChatAction', { chat_id: chatId, action: 'typing' })
      .then((data) => {
        if (data && data.ok === false) {
          logStderr('telegram-typing', data.description || 'sendChatAction returned ok:false');
        }
      })
      .catch((error) => logStderr('telegram-typing', error));
  };
  send();
  const interval = setInterval(send, TG_TYPING_INTERVAL_MS);
  const limit = setTimeout(() => clearInterval(interval), CHAT_TIMEOUT_MS);
  for (const timer of [interval, limit]) {
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }
  return function stop() {
    clearInterval(interval);
    clearTimeout(limit);
  };
}

function telegramChatErrorText(error) {
  return error && error.code === 'chat_timeout' ? TG_CHAT_TIMEOUT_TEXT : TG_CHAT_ERROR_TEXT;
}

function telegramReplyText(reply) {
  return reply.length > TG_MAX_MESSAGE_CHARS ? `${reply.slice(0, TG_MAX_MESSAGE_CHARS)}\n…（已截斷）` : reply;
}

// 緩衝的連發訊息合成一則：1 則原樣；2 則以上編號，最前面加一行說明。
function combineTelegramBuffer(texts) {
  if (texts.length === 1) {
    return texts[0];
  }
  const lines = [`（使用者連發了 ${texts.length} 則，請逐則回應）`];
  texts.forEach((text, index) => {
    lines.push(`${index + 1}. ${text}`);
  });
  return lines.join('\n');
}

// TG 一輪會叫模型的聊天：送進模型、寫進對話紀錄的 user 那一則，就是這裡的 text（合併後的也一樣）。
// 不再經過路由：每則訊息進緩衝之前都已經判定是聊天，合併後的文字不會被誤判成任務或指令。
async function runTelegramChatTurn(text, conversationId, bot) {
  const generation = conversationStore.generation(conversationId);
  return runInConversationChain(conversationId, () => runChatTurn(text, conversationId, generation, bot));
}

// 收到一則要叫模型的聊天：這個 chat 正在跑就放緩衝，閒著就開一輪。
function enqueueTelegramChat(token, chatId, text) {
  const state = tgChatState(chatId);
  if (!state.running) {
    state.running = true;
    state.acked = false;
    runTelegramChatRounds(token, chatId, text).catch((error) => logStderr('telegram-chat-round', error));
    return;
  }
  state.buffer.push(text);
  if (state.buffer.length > TG_MAX_BUFFERED_MESSAGES) {
    state.buffer.shift();
    logStderr('telegram-chat-buffer', `chat ${chatId} buffer full (${TG_MAX_BUFFERED_MESSAGES}), dropped the oldest message`);
  }
  if (!state.acked) {
    state.acked = true;
    tgRequest(token, 'sendMessage', { chat_id: chatId, text: TG_BUSY_ACK_TEXT }).catch((error) =>
      logStderr('telegram-chat-ack', error),
    );
  }
}

// 一輪接一輪跑：這輪結束後，緩衝裡有東西就合成一則接著跑下一輪，直到緩衝清空。
async function runTelegramChatRounds(token, chatId, firstText) {
  const state = tgChatState(chatId);
  let text = firstText;
  try {
    while (text) {
      await replyTelegramChatRound(token, chatId, text);
      state.acked = false;
      if (!state.buffer.length) {
        break;
      }
      text = combineTelegramBuffer(state.buffer.splice(0));
    }
  } finally {
    state.running = false;
    state.acked = false;
    if (!state.buffer.length) {
      tgChatStates.delete(String(chatId));
    }
  }
}

async function replyTelegramChatRound(token, chatId, text) {
  await acquireTelegramChatSlot();
  let replyText;
  const stopTyping = startTelegramTyping(token, chatId);
  try {
    // 這一輪開跑時才讀這個 chat 目前的 bot；切換 bot 時緩衝已經清掉，緩衝裡的都是切換之後送的。
    const catalog = botRegistry.loadBots();
    const bot = botRegistry.telegramBot(chatId, catalog);
    const result = await runTelegramChatTurn(text, telegramConversationId(chatId, bot, catalog), bot);
    replyText = telegramReplyText(result.reply);
  } catch (error) {
    logStderr('telegram-chat', `${error.code ? `[${error.code}] ` : ''}${error.message}`);
    replyText = telegramChatErrorText(error);
  } finally {
    // 先停「輸入中」再送回覆，任何結束路徑都會清掉計時器。
    stopTyping();
    releaseTelegramChatSlot();
  }
  try {
    await tgRequest(token, 'sendMessage', { chat_id: chatId, text: replyText });
  } catch (error) {
    logStderr('telegram-chat-send', error);
  }
}

// 設定模式：照常 poll，但對任何訊息都不回覆、不叫模型、不建任務；第一次收到 /start 時在終端機印出 chat id。
function handleTelegramSetupMessage(msg) {
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!/^\/start(?:@\w+)?(?:\s|$)/i.test(text) || !msg.chat || msg.chat.id === undefined) {
    return;
  }
  const chatId = String(msg.chat.id);
  if (tgSetupPrintedChatIds.has(chatId)) {
    return;
  }
  tgSetupPrintedChatIds.add(chatId);
  console.log(`[Telegram 設定模式] 收到 /start，chat id = ${chatId}。把它填進 .env 的 ADMIN_TG_CHAT_ID 後重開。`);
}

async function pollTelegram() {
  const token = process.env.TG_BOT_TOKEN;
  const adminId = process.env.ADMIN_TG_CHAT_ID;
  if (!token) {
    return;
  }

  const data = await tgRequest(token, 'getUpdates', { offset: tgOffset, timeout: 1, limit: 10 });
  if (!data.ok || !Array.isArray(data.result) || !data.result.length) {
    return;
  }

  for (const update of data.result) {
    tgOffset = update.update_id + 1;
    // 確認卡的按鈕：設定模式（沒設 ADMIN_TG_CHAT_ID）下一律忽略。
    if (update.callback_query) {
      await handleTelegramCallbackQuery(token, adminId, update.callback_query);
      continue;
    }
    const msg = update.message;
    if (!msg || !msg.chat) {
      continue;
    }
    if (!adminId) {
      handleTelegramSetupMessage(msg);
      continue;
    }
    if (String(msg.chat.id) !== String(adminId)) {
      continue;
    }
    // 照片、檔案、語音、貼圖這類沒有文字的訊息：回一句請用打字的，不叫模型、不建任務。
    if (typeof msg.text !== 'string' || !msg.text.trim()) {
      await tgRequest(token, 'sendMessage', { chat_id: msg.chat.id, text: TG_TEXT_ONLY_TEXT });
      continue;
    }

    // 回答任務的提問（回覆提問訊息、/answer）：要在連發緩衝和路由之前攔下來，
    // 不然 task 模式會被建成新任務、both 模式會被當成聊天送進模型。
    if (await handleTelegramAnswerMessage(token, msg)) {
      continue;
    }

    // 路由依 AIWFF_MODE：指令照舊；task（預設）每則建任務；both 時 /task 或明確要做事才建任務、其他直接聊天回答。
    // 會叫模型的聊天不 await：輪詢迴圈不被聊天卡住，後面的 /tasks、/task 馬上處理。
    // 同一個 chat 正在回答時又進來的聊天放進緩衝，這輪結束後合成一則接著回；全域名額滿了就排隊。
    const routed = routeConversationMessage(String(msg.text).trim(), runtimeChatMode());
    const callsModel = routed.kind === 'chat' && !routed.notice && Boolean(routed.instruction);
    if (!callsModel) {
      if (routed.kind === 'command' && (routed.instruction === '/bots' || routed.instruction === '/bot')) {
        await replyTelegramBotCommand(token, msg.chat.id, routed);
        continue;
      }
      if (routed.kind === 'command' && routed.instruction === '/new') {
        clearTelegramChatBuffer(msg.chat.id);
      }
      await replyTelegramConversation(token, msg.chat.id, msg.text);
      continue;
    }
    enqueueTelegramChat(token, msg.chat.id, routed.instruction);
  }
}

// 這個 chat 在等回答的任務：conversation_id 推回的 chat id 等於這個 chat（不分 bot）；
// 沒有 conversation_id 的舊任務，只認對照表裡記得是送到這個 chat 的。
function telegramQuestionTasks(chatId) {
  const legacy = new Set();
  for (const [key, taskId] of tgQuestionMessages) {
    if (key.startsWith(`${chatId}:`)) {
      legacy.add(taskId);
    }
  }
  return listQuestionTasks((task) => {
    if (task.conversation_id) {
      return String(telegramChatIdFromConversationId(task.conversation_id, task.bot_id)) === String(chatId);
    }
    return legacy.has(task.id);
  });
}

// 回 true 表示這則訊息是在回答任務的提問、已經處理完（不要再進路由）。只會被管理員 chat 的文字訊息呼叫。
// - /answer：交給 answerQuestionCommand（一個在等直接用、兩個以上要 id 前綴）。
// - 回覆提問訊息：用 reply_to_message.message_id 對照；對照表沒有（runtime 重啟過）但看得出是提問訊息時，請使用者改用 /answer。
async function handleTelegramAnswerMessage(token, msg) {
  const chatId = msg.chat.id;
  const text = String(msg.text).trim();
  const routed = routeConversationMessage(text, runtimeChatMode());
  let replyText = null;
  if (routed.kind === 'command' && routed.instruction === '/answer') {
    replyText = answerQuestionCommand(routed.arg, telegramQuestionTasks(chatId)).reply;
  } else if (msg.reply_to_message && msg.reply_to_message.message_id !== undefined) {
    const taskId = tgQuestionMessages.get(telegramQuestionMessageKey(chatId, msg.reply_to_message.message_id));
    if (taskId) {
      let task = null;
      try {
        task = readTask(taskId);
      } catch (error) {
        logStderr('telegram-answer', error);
      }
      if (isQuestionTask(task)) {
        replyText = answerQuestionTask(taskId, text).reply;
      } else {
        replyText = `這題已經不用回答了（任務「${task ? task.title : taskId.slice(0, 8)}」現在是 ${task ? task.status : '找不到'}）。`;
      }
    } else if (String(msg.reply_to_message.text || '').startsWith(TG_QUESTION_HEADER)) {
      replyText = '我對不上這則提問是哪個任務（runtime 重啟過，記憶體裡的對照表沒了），請改用 /answer <答案>。';
    }
  }
  if (replyText === null) {
    return false;
  }
  await tgRequest(token, 'sendMessage', { chat_id: chatId, text: telegramReplyText(replyText) });
  return true;
}

// 清掉這個 chat 還沒送出的連發緩衝（/new 與 /bot 切換時用）。
function clearTelegramChatBuffer(chatId) {
  const state = tgChatStates.get(String(chatId));
  if (state) {
    state.buffer.length = 0;
    state.acked = false;
  }
}

// /bots、/bot <id>：跟其他指令一樣立刻回，不進聊天的依序處理鏈。選擇存在 data/chat_state.json。
async function replyTelegramBotCommand(token, chatId, routed) {
  const catalog = botRegistry.loadBots();
  const current = botRegistry.telegramBot(chatId, catalog);
  let replyText;
  if (routed.instruction === '/bots') {
    replyText = botListReplyText(catalog, current);
  } else {
    const target = routed.arg && botRegistry.isValidBotId(routed.arg) ? botRegistry.findBot(routed.arg, catalog) : null;
    if (!target) {
      replyText = routed.arg ? unknownBotReplyText(routed.arg, catalog, current) : `用法：/bot <id>\n${botListReplyText(catalog, current)}`;
    } else {
      clearTelegramChatBuffer(chatId);
      if (!botRegistry.setTelegramBot(chatId, target.id)) {
        logStderr('telegram-bot-switch', `chat ${chatId}: could not save the selection, it will not survive a restart`);
      }
      replyText = `現在跟 ${target.name} 聊。`;
    }
  }
  await tgRequest(token, 'sendMessage', { chat_id: chatId, text: telegramReplyText(replyText) });
}

// 不叫模型的訊息（指令、建任務、用法說明）：立刻處理、立刻回。
async function replyTelegramConversation(token, chatId, text) {
  let result;
  try {
    const catalog = botRegistry.loadBots();
    const bot = botRegistry.telegramBot(chatId, catalog);
    result = await handleConversationMessage(text, { conversationId: telegramConversationId(chatId, bot, catalog), botId: bot.id });
  } catch (error) {
    logStderr('telegram-chat', `${error.code ? `[${error.code}] ` : ''}${error.message}`);
    await tgRequest(token, 'sendMessage', { chat_id: chatId, text: telegramChatErrorText(error) });
    return;
  }
  if (result.kind === 'task') {
    // 任務檔已經帶 conversation_id，完成通知靠它推回 chat id；這行只是給舊路徑相容，重啟後不見也沒關係。
    tgPendingNotify[result.task.id] = chatId;
  }
  if (result.kind === 'confirm') {
    await tgRequest(token, 'sendMessage', {
      chat_id: chatId,
      text: telegramReplyText(result.reply),
      reply_markup: telegramConfirmKeyboard(result.proposal_id),
    });
    return;
  }
  await tgRequest(token, 'sendMessage', { chat_id: chatId, text: telegramReplyText(result.reply) });
}

// 確認卡的兩個按鈕；callback_data 是 cf:<proposal_id>:a 或 :d（29 bytes）。不帶 parse_mode。
function telegramConfirmKeyboard(proposalId) {
  return {
    inline_keyboard: [
      [
        { text: '建立任務', callback_data: `cf:${proposalId}:a` },
        { text: '取消', callback_data: `cf:${proposalId}:d` },
      ],
    ],
  };
}

const TG_CONFIRM_CALLBACK_RE = /^cf:([a-f0-9]{24}):([ad])$/;

// 按下確認卡的按鈕：只接受 chat 和按的人都是 ADMIN_TG_CHAT_ID 的，其他一律忽略、不建任務。
async function handleTelegramCallbackQuery(token, adminId, query) {
  if (!adminId || !query || !query.message || !query.message.chat || !query.from) {
    return;
  }
  const chatId = query.message.chat.id;
  if (String(chatId) !== String(adminId) || String(query.from.id) !== String(adminId)) {
    return;
  }
  const match = TG_CONFIRM_CALLBACK_RE.exec(String(query.data || ''));
  let label;
  let detail;
  if (!match) {
    label = '已過期';
    detail = CONFIRM_EXPIRED_TEXT;
  } else {
    let result;
    try {
      result = decideChatProposal(match[1], match[2] === 'a' ? 'allow' : 'deny');
    } catch (error) {
      logStderr('telegram-confirm', error);
      result = { status: 500, payload: { ok: false } };
    }
    if (result.status === 201) {
      label = '已建立';
      detail = `任務 ${result.payload.task.id.slice(0, 8)}... 執行中，完成後通知你。`;
    } else if (result.status === 200) {
      label = '已取消';
      detail = CONFIRM_DENIED_TEXT;
    } else if (result.status === 410) {
      label = '已過期';
      detail = CONFIRM_EXPIRED_TEXT;
    } else {
      label = '沒建成';
      detail = '建任務時出了點狀況，你再說一次或用 /task 開頭。';
    }
  }
  const call = (method, body) =>
    tgRequest(token, method, body)
      .then((data) => {
        if (data && data.ok === false) {
          logStderr(`telegram-confirm ${method}`, data.description || 'returned ok:false');
        }
      })
      .catch((error) => logStderr(`telegram-confirm ${method}`, error));
  await call('answerCallbackQuery', { callback_query_id: query.id, text: label });
  const messageId = query.message.message_id;
  if (messageId === undefined) {
    return;
  }
  await call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
  const original = typeof query.message.text === 'string' ? query.message.text : '';
  await call('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: telegramReplyText(`${original ? `${original}\n\n` : ''}${label}：${detail}`),
  });
}

// Telegram 斷線重連迴圈：以 setTimeout 自排程（不重疊請求），
// 連續失敗時指數退避並記 stderr；成功一次即重置退避。回傳 stop() 供關閉。
// initialDelayMs 大於 0 時，第一次 poll 延後這麼久才送（設定模式用）。
function startTelegramPolling({ initialDelayMs = 0 } = {}) {
  let failures = 0;
  let stopped = false;
  let timer = null;

  const scheduleNext = () => {
    if (stopped) {
      return;
    }
    const delay = failures === 0 ? TG_POLL_BASE_MS : Math.min(TG_POLL_BASE_MS * 2 ** failures, TG_POLL_MAX_BACKOFF_MS);
    timer = setTimeout(tick, delay);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  async function tick() {
    if (stopped) {
      return;
    }
    try {
      await pollTelegram();
      if (failures > 0) {
        logStderr('telegram-polling', `recovered after ${failures} failed attempt(s)`);
      }
      failures = 0;
    } catch (error) {
      failures += 1;
      logStderr('telegram-polling', `error (reconnecting, attempt ${failures}): ${error.message}`);
    }
    scheduleNext();
  }

  if (initialDelayMs > 0) {
    timer = setTimeout(tick, initialDelayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  } else {
    tick();
  }

  return function stop() {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
    }
  };
}

// Host 白名單（防 DNS rebinding）：server 只綁 127.0.0.1，但惡意網域把自己解析到 127.0.0.1 時，
// 瀏覽器送來的 Host 會是那個網域。只接受本機三種寫法、且 port 要等於這條連線實際連到的 port。
const ALLOWED_LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

function isAllowedHostHeader(hostHeader, localPort) {
  if (typeof hostHeader !== 'string' || !hostHeader) {
    return false;
  }
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(hostHeader.trim().toLowerCase());
  if (!match) {
    return false;
  }
  return ALLOWED_LOOPBACK_HOSTNAMES.has(match[1]) && Number(match[2]) === Number(localPort);
}

async function handleRequest(req, res) {
  const localPort = req.socket && req.socket.localPort ? req.socket.localPort : PORT;
  if (!isAllowedHostHeader(req.headers.host, localPort)) {
    logStderr('host-check', `rejected ${req.method} ${String(req.url).split('?')[0]} host=${JSON.stringify(req.headers.host || null)}`);
    sendJson(res, 421, { ok: false, error: 'Host 標頭不在允許清單（只接受 127.0.0.1／localhost／[::1] 加本服務 port）' });
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.searchParams.has('token')) {
    handleLoginLink(req, res, url);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/session') {
    sendJson(res, 200, { ok: true, loggedIn: hasValidRuntimeToken(readCookie(req, RUNTIME_TOKEN_COOKIE)) });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/') {
    sendHtml(res, 200, renderHome());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    // 積壓數讀不到（任務目錄壞掉）也不能讓 health 失敗：回 null 加原因，ok 不變。
    let failedBacklog;
    try {
      failedBacklog = failedTaskBacklog(listTasks());
    } catch (error) {
      failedBacklog = { count: null, oldest_at: null, error: error.message };
    }
    sendJson(res, 200, {
      ok: true,
      version: readRuntimeVersion(),
      pid: process.pid,
      uptime: process.uptime(),
      failed_backlog: failedBacklog,
      memory_files: memoryFilesStatus(),
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/hud') {
    sendJson(res, 200, getHudSnapshot());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/settings') {
    sendJson(res, 200, getSettingsSnapshot());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/doctor') {
    sendJson(res, 200, getDoctorReport());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/memory') {
    sendJson(res, 200, { ok: true, source: 'memory/*.md', documents: listMemoryDocuments() });
    return;
  }

  const memoryMatch = url.pathname.match(/^\/api\/memory\/([^/]+)$/);
  if (req.method === 'GET' && memoryMatch) {
    const document = readMemoryDocument(decodeURIComponent(memoryMatch[1]));
    if (!document) {
      sendJson(res, 404, { ok: false, error: '找不到記憶文件' });
      return;
    }
    sendJson(res, 200, { ok: true, document });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/logs') {
    sendJson(res, 200, { ok: true, files: listLogFiles(), task_progress: listProgressLogLines() });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/tasks') {
    const status = url.searchParams.get('status');
    const allTasks = listTasks();
    const tasks = (status ? allTasks.filter((task) => task.status === status) : allTasks).map(publicTaskView);
    const payload = { ok: true, tasks };
    if (tasks.length === 0) {
      payload.zero_reason = taskQueryZeroReason(status, allTasks.length);
    }
    sendJson(res, 200, payload);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    const rawSince = url.searchParams.get('since');
    const parsedSince = rawSince == null ? NaN : Number(rawSince);
    const sinceMs = Number.isFinite(parsedSince) ? parsedSince : Date.now() - 30 * 60 * 1000;
    const allEvents = collectTaskEvents(sinceMs);
    const events = allEvents.slice(-EVENT_LIST_CAP);
    sendJson(res, 200, {
      ok: true,
      events,
      truncation: truncationInfo(
        allEvents.length,
        events.length,
        'events_list_cap',
        EVENT_LIST_CAP,
        '事件清單上限 ' + EVENT_LIST_CAP + ' 筆'
      ),
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/inbox') {
    const allEvents = collectInboxEvents();
    const events = allEvents.slice(0, INBOX_LIST_CAP);
    sendJson(res, 200, {
      ok: true,
      unread: events.length,
      events,
      truncation: truncationInfo(
        allEvents.length,
        events.length,
        'inbox_list_cap',
        INBOX_LIST_CAP,
        '收件匣清單上限 ' + INBOX_LIST_CAP + ' 筆'
      ),
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/tasks') {
    const writeAccess = verifyWriteAccess(req);
    if (!writeAccess.ok) {
      sendJson(res, writeAccess.status, { ok: false, error: writeAccess.error });
      return;
    }
    await createTask(req, res);
    return;
  }

  const resumeMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/resume$/);
  if (req.method === 'POST' && resumeMatch) {
    const writeAccess = verifyWriteAccess(req);
    if (!writeAccess.ok) {
      sendJson(res, writeAccess.status, { ok: false, error: writeAccess.error });
      return;
    }
    // body 選填：{ answer }。不帶 body（或帶空的）就跟以前一樣只用 id 續跑。
    let resumeOptions = {};
    try {
      const rawBody = await readBody(req);
      const parsed = rawBody.trim() ? JSON.parse(rawBody) : null;
      if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
        sendJson(res, 400, { ok: false, error: 'body 必須是 JSON 物件，例如 {"answer":"..."}' });
        return;
      }
      if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'answer')) {
        resumeOptions = { answer: parsed.answer };
      }
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `Invalid JSON: ${error.message}` });
      return;
    }
    const { statusCode, payload } = resumeTask(resumeMatch[1], resumeOptions);
    sendJson(res, statusCode, payload);
    return;
  }

  // 聊天入口：跟 TG 同一套路由。會花模型呼叫、也可能建任務，所以跟 POST /api/tasks 一樣要寫入授權。
  if (req.method === 'POST' && url.pathname === '/api/chat') {
    const writeAccess = verifyWriteAccess(req);
    if (!writeAccess.ok) {
      sendJson(res, writeAccess.status, { ok: false, error: writeAccess.error });
      return;
    }
    await handleChatRequest(req, res);
    return;
  }

  // 確認卡的決定：allow 才建任務，所以跟 POST /api/chat 一樣要寫入授權。
  if (req.method === 'POST' && url.pathname === '/api/chat/confirm') {
    const writeAccess = verifyWriteAccess(req);
    if (!writeAccess.ok) {
      sendJson(res, writeAccess.status, { ok: false, error: writeAccess.error });
      return;
    }
    await handleChatConfirmRequest(req, res);
    return;
  }

  // bot 清單：只回公開欄位，不回人設內文。清單會透露你設了哪些人設，跟對話紀錄同一級要 runtime token。
  if (req.method === 'GET' && url.pathname === '/api/bots') {
    const readAccess = verifyReadAccess(req);
    if (!readAccess.ok) {
      sendJson(res, readAccess.status, { ok: false, error: readAccess.error });
      return;
    }
    const catalog = botRegistry.loadBots();
    sendJson(res, 200, {
      ok: true,
      default_bot_id: catalog.defaultBot.id,
      bots: catalog.bots.map((bot) => botRegistry.publicBot(bot, catalog)),
    });
    return;
  }

  // 對話紀錄：reset 之後最近 50 則。全文是私人內容，跟任務產出同一級要 runtime token。
  // 不 decode：%2F、%2E 之類原樣進格式驗證被擋成 400。
  const conversationMatch = url.pathname.match(/^\/api\/conversations\/([^/]*)$/);
  if (req.method === 'GET' && conversationMatch) {
    const readAccess = verifyReadAccess(req);
    if (!readAccess.ok) {
      sendJson(res, readAccess.status, { ok: false, error: readAccess.error });
      return;
    }
    const conversationId = conversationMatch[1];
    if (!conversationStore.isValidConversationId(conversationId)) {
      sendJson(res, 400, { ok: false, error: 'invalid conversation id' });
      return;
    }
    const messages = conversationStore.readRecent(conversationId, { maxMessages: CONVERSATION_API_LIMIT, maxChars: Infinity });
    sendJson(res, 200, { ok: true, conversation_id: conversationId, messages });
    return;
  }

  // 不 decode：合法 id 是 UUID，不會含編碼字元；%2F 之類原樣進格式驗證被擋成 400。
  // 任務的提問與回答：內容可能是私人的，跟任務產出同一級要 runtime token。
  const questionMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/question$/);
  if (req.method === 'GET' && questionMatch) {
    handleTaskQuestion(req, res, questionMatch[1]);
    return;
  }

  const resultMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/result$/);
  if (req.method === 'GET' && resultMatch) {
    handleTaskResult(req, res, resultMatch[1]);
    return;
  }

  const progressMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/progress$/);
  if (req.method === 'GET' && progressMatch) {
    const id = decodeURIComponent(progressMatch[1]);
    const limit = normalizeProgressLimit(url.searchParams.get('limit'));
    const lines = readProgressLines(id, limit);
    if (!lines) {
      sendJson(res, 404, { ok: false, error: '找不到進度紀錄' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      id,
      lines,
      entries: readProgressEntries(id, limit) || [],
      truncation: truncationInfo(
        countProgressLines(id),
        lines.length,
        'progress_load_cap',
        limit,
        '進度載入上限 limit=' + limit
      ),
    });
    return;
  }

  const taskMatch = url.pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})$/i);
  if (req.method === 'GET' && taskMatch) {
    const task = readTask(taskMatch[1]);
    if (!task) {
      sendJson(res, 404, { ok: false, error: '找不到任務' });
      return;
    }
    sendJson(res, 200, { ok: true, task: publicTaskView(task) });
    return;
  }

  sendJson(res, 404, { ok: false, error: '找不到路徑' });
}

function createRuntimeServer() {
  return http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      sendJson(res, 500, { ok: false, error: error.message });
    });
  });
}

// 上一個 process 留下的 running 任務已沒有 worker 在跑：啟動時改成 blocked，不自動重跑。
// 不收的話它會永遠掛在 running，帳上看起來像還有人在做。
function sweepOrphanRunningTasks() {
  const swept = [];
  // 讀取被佔用一次時，佔位列的 status 是 failed，running 不會被收成 blocked，要等下次重啟。
  // 重試到上限仍讀不動就跳過該筆：不改寫、不刪那個檔，例外留在 listTasks 裡面，這裡不外拋。
  for (const task of listTasks({ attempts: 8 })) {
    if (task.status !== 'running' || !isSafeTaskId(task.id)) {
      continue;
    }
    updateTaskStatus(task, 'blocked', {
      blocked_reason: 'interrupted',
      last_error: `runtime restarted while task was running; not retried automatically (resume with POST /api/tasks/${task.id}/resume)`,
    });
    swept.push(task.id);
  }
  if (swept.length) {
    logStderr('startup-sweep', `marked ${swept.length} interrupted running task(s) as blocked: ${swept.join(', ')}`);
  }
  return swept;
}

// 啟動時的 Telegram 設定檢查：沒設 TG_BOT_TOKEN 不啟用；設了但沒設 ADMIN_TG_CHAT_ID 進設定模式
// （照常 poll、不回任何訊息，只在終端機印出傳 /start 的 chat id）；兩個都設了照常運作。
function startTelegramIfConfigured() {
  if (!process.env.TG_BOT_TOKEN) {
    return null;
  }
  if (!process.env.ADMIN_TG_CHAT_ID) {
    // 啟動提示走 stderr，開頭保留舊的「Refusing Telegram polling」字樣：設定模式確實拒絕回覆任何訊息，舊的監看規則也還對得上。
    console.error(
      'Refusing Telegram polling replies: ADMIN_TG_CHAT_ID is not set, running in setup mode. ' +
        'Telegram 設定模式：對你的 bot 傳 /start，終端機會印出 chat id；設定模式下 bot 不回任何訊息、不叫模型、不建任務。',
    );
  }
  // 設定模式等一個輪詢間隔才開始 poll：使用者還要去 Telegram 傳 /start，不差這一下；
  // 啟動後馬上被關掉的情況（例如只是看一下啟動訊息）也就不會對外送出請求。
  return startTelegramPolling({ initialDelayMs: process.env.ADMIN_TG_CHAT_ID ? 0 : TG_POLL_BASE_MS });
}

function main() {
  installProcessGuards();
  installClaudeShutdownGate();
  ensureDirectories();
  const { generated } = initRuntimeToken();
  const server = createRuntimeServer();

  server.once('error', (err) => {
    logStderr(
      'server-listen',
      `failed to bind http://127.0.0.1:${PORT}: ${err.code || err.message}. Set PORT to a free port and retry.`,
    );
    if (err.code === 'EADDRINUSE') {
      process.stderr.write('  PowerShell: $env:PORT=3200; npm run web\n');
      process.stderr.write('  bash / macOS / Linux: PORT=3200 npm run web\n');
    }
    process.exit(1);
  });

  server.listen(PORT, '127.0.0.1', () => {
    // 綁定成功才收殘留任務：同一資料夾誤開第二個 runtime 時，它會先撞 EADDRINUSE 結束，
    // 不會把第一個實例正在跑的任務誤標成中斷。listening callback 在處理任何連線之前執行。
    sweepOrphanRunningTasks();
    console.log(`AIWFF Runtime listening on http://127.0.0.1:${PORT}`);
    const isTTY = Boolean(process.stdout.isTTY);
    if (!isTTY) {
      try {
        fs.writeFileSync(LOGIN_URL_FILE, `${runtimeLoginUrl()}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch (err) {
        logStderr('failed to write login url file', err.message);
      }
    }
    for (const line of startupLoginLines(isTTY)) {
      console.log(line);
    }
    if (generated) {
      console.log('（AIWFF_RUNTIME_TOKEN 未設：token 為本次啟動自動產生、只存在記憶體，重啟後會換新連結。）');
    }

    startTelegramIfConfigured();
  });
}

if (require.main === module) {
  main();
}

// 測試用曝面：僅在被 require 時提供純函式，不改變 daemon 執行行為。
module.exports = {
  readTextFileIfExists,
  memoryFilesStatus,
  isAllowedHostHeader,
  readBody,
  readUtf8WithinLimit,
  readUtf8Tail,
  loadDotEnv,
  buildWorkerEnv,
  safeWriteJsonFile,
  readJsonFile,
  writeJsonFile,
  // 存檔當下驗 schema 這一包：violation 是純函式（好驗具名 cause），
  // safeWriteTaskFile 是實際的落檔口（好驗「拒絕時目標檔不被動到」）。
  taskSchemaViolation,
  safeWriteTaskFile,
  readTaskSafely,
  appendProgressText,
  listTasks,
  // 啟動清掃與待答清單在讀取被佔用一次時仍要做對。開出入口才驗得到；daemon 直接執行不經過這裡。
  listQuestionTasks,
  sweepOrphanRunningTasks,
  failedTaskBacklog,
  readRuntimeVersion,
  // 0 筆的具名理由是純函式，開出入口才驗得到「三種 0 分得開」。
  taskQueryZeroReason,
  installProcessGuards,
  startTelegramPolling,
  startTelegramIfConfigured,
  tgRequest,
  envInt,
  // 「卡住不恢復 vs 只是慢」這一包：追蹤器負責量 idle，classifyTimeout 是純函式判定。
  // 兩個都開出入口，才驗得到「一路吐字的 worker 不會被判 stalled」。
  createWorkerPhaseTracker,
  classifyTimeout,
  // 收據上那條無 gap 的時間軸怎麼被算出來的，要驗得到。
  formatPhaseSpans,
  WORKER_STALL_IDLE_SEC,
  // 截斷揭露 + 進度時間戳這一包：collect* 是「未截斷的全量」，list* 是「切過上限的畫面用量」，
  // 兩者要分得開才講得出 dropped。這些函式在既有 tests 裡一條都沒有覆蓋，先開出入口。
  truncationInfo,
  collectInboxEvents,
  collectTaskEvents,
  parseProgressTs,
  readProgressEntries,
  countProgressLines,
  normalizeProgressLimit,
  INBOX_LIST_CAP,
  EVENT_LIST_CAP,
  ensureDirectories,
  initRuntimeToken,
  runtimeLoginUrl,
  startupLoginLines,
  LOGIN_URL_FILE,
  // agy provider：args 組裝與 prompt 落檔都開出入口，才驗得到旗標開關與「長 prompt 不進命令列」。
  shouldUseAgyWorker,
  buildAgyArgs,
  writeAgyPromptFile,
  killProcessTree,
  bindWinIdentity,
  settleWorkerTimeout,
  readPipeLine,
  parseClaudeVersion,
  claudeVersionAllowsBoundary,
  ensureClaudeBoundarySettings,
  appendClaudeBoundaryArgs,
  CLAUDE_BOUNDARY_SETTINGS,
  createRuntimeServer,
  // 聊天模式：模式讀法與 Claude 聊天參數開出入口，才驗得到「無工具、不吃 bypass」。
  runtimeChatMode,
  buildClaudeChatArgs,
  buildClaudeChatArgsForBot,
  chatSystemPrompt,
  // 對話記憶：前文段落的格式與 TG 的 id 換算開出入口，才驗得到「內文不會被當成另一輪」。
  formatConversationHistory,
  buildOpenAIChatMessages,
  telegramConversationId,
  handleConversationMessage,
  CHAT_TASK_HINT,
  // 聊天接任務（J4）：任務來源、結果回對話、確認卡開出入口，才驗得到「重啟後照樣送回同一個 chat」。
  tgPendingNotify,
  onTaskSettled,
  telegramChatIdFromConversationId,
  confirmAutoTaskEnabled,
  decideChatProposal,
  RUNTIME_TOKEN_COOKIE,
  runtimeTokenCookieName,
  // 斷點續傳：checkpoint 讀取與 prompt 段落開出入口，才驗得到「已完成的步驟被帶進下一棒」。
  readCheckpointSteps,
  readCheckpoint,
  checkpointPath,
  buildClaudePrompt,
  workerQuestionFromStdout,
  // worker 失敗的環境判定是純函式：四類環境原因加「不是環境問題」都要驗得到。
  classifyEnvFailure,
  workerCommandExists,
  taskEventSummary,
  MAX_TASK_RETRIES,
  RETRY_BACKOFF_MS,
  TG_API_BASE_URL,
  TG_POLL_BASE_MS,
  TG_POLL_MAX_BACKOFF_MS,
};
