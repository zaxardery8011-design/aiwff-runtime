'use strict';
// 只刪「系統暫存夾底下、名稱符合這次前綴加 6 個亂碼」的那一個資料夾。
// 不解析連結、不刪連結本身、不刪巢狀路徑。刪不掉就印出路徑。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function removeOwnedTempDir(dir, prefix) {
  const label = String(dir || '');
  const report = (reason) => {
    process.stderr.write(`temp dir not removed (${reason}): ${label}\n`);
  };
  try {
    if (!label || label.includes('\0')) {
      return report('empty');
    }
    if (label.startsWith('\\\\') || label.includes('\\\\?\\') || label.includes('\\\\.\\')) {
      return report('special');
    }
    const resolved = path.resolve(label);
    if (resolved.startsWith('\\\\')) {
      return report('special');
    }
    const root = path.parse(resolved).root;
    if (!root || resolved === root) {
      return report('root');
    }
    const tmpRoot = path.resolve(os.tmpdir());
    const rel = path.relative(tmpRoot, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
      return report('outside');
    }
    const escaped = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`^${escaped}[A-Za-z0-9]{6}$`).test(rel)) {
      return report('name');
    }
    let cursor = tmpRoot;
    for (;;) {
      const ancestor = fs.lstatSync(cursor);
      if (ancestor.isSymbolicLink()) {
        return report('link');
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      cursor = parent;
    }
    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return;
      }
      return report(error && error.code ? error.code : 'stat');
    }
    if (stat.isSymbolicLink()) {
      return report('link');
    }
    if (!stat.isDirectory()) {
      return report('not-dir');
    }
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (error) {
    report(error && error.code ? error.code : 'error');
  }
}

module.exports = { removeOwnedTempDir };
