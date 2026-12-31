require('./helpers/sandbox').enter();
// readBody：中文跨 chunk 不亂碼、上限算 bytes。用假的 req（EventEmitter）餵 Buffer 片段。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');

const { readBody } = require(path.join(__dirname, '..', 'agent', 'index.js'));

function fakeReq() {
  const req = new EventEmitter();
  req.destroyed = false;
  req.destroy = () => {
    req.destroyed = true;
  };
  return req;
}

test('中文字被切在兩個 chunk 中間也能正確解回', async () => {
  const text = '{"message":"中文測試"}';
  const buf = Buffer.from(text, 'utf8');
  const cut = buf.indexOf(Buffer.from('文', 'utf8')) + 1; // 切在「文」的 3 個 bytes 中間
  const req = fakeReq();
  const p = readBody(req);
  req.emit('data', buf.subarray(0, cut));
  req.emit('data', buf.subarray(cut));
  req.emit('end');
  assert.equal(await p, text);
});

test('上限算 bytes：字元數未滿 1MB 但 bytes 超過就拒', async () => {
  const req = fakeReq();
  const p = readBody(req);
  // 400k 個中文字 = 1.2MB bytes，字元數只有 400k
  req.emit('data', Buffer.from('中'.repeat(400 * 1024), 'utf8'));
  await assert.rejects(p, /too large/);
  assert.equal(req.destroyed, true);
});

test('剛好 1MB bytes 不拒', async () => {
  const req = fakeReq();
  const p = readBody(req);
  req.emit('data', Buffer.alloc(1024 * 1024, 0x61));
  req.emit('end');
  assert.equal((await p).length, 1024 * 1024);
});
