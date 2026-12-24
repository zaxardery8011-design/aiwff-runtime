'use strict';
require('./helpers/sandbox').enter();
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { removeOwnedTempDir } = require('../scripts/owned-temp');

function chatNames() {
  return fs.readdirSync(os.tmpdir()).filter((name) => /^aiwff-chat-[A-Za-z0-9]{6}$/.test(name));
}

test('removeOwnedTempDir deletes only the named directory under temp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-chat-'));
  fs.writeFileSync(path.join(dir, 'note.txt'), 'x\n');
  const sibling = path.join(os.tmpdir(), 'aiwff-chat-KEEPME');
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, 'keep.txt'), 'keep\n');
  const outsideName = path.join(os.tmpdir(), 'aiwff-chat-no');
  fs.mkdirSync(outsideName, { recursive: true });
  removeOwnedTempDir(dir, 'aiwff-chat-');
  removeOwnedTempDir(outsideName, 'aiwff-chat-');
  removeOwnedTempDir(path.dirname(os.tmpdir()), 'aiwff-chat-');
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(fs.existsSync(outsideName), true);
  assert.equal(fs.existsSync(path.dirname(os.tmpdir())), true);
  fs.rmSync(outsideName, { recursive: true, force: true });
  fs.rmSync(sibling, { recursive: true, force: true });
});

test('removeOwnedTempDir does not follow a directory junction', () => {
  if (process.platform !== 'win32') {
    return;
  }
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-link-target-'));
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
  const link = path.join(os.tmpdir(), 'aiwff-chat-LINK01');
  try {
    fs.symlinkSync(target, link, 'junction');
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    assert.fail(`junction not created: ${error.message}`);
  }
  removeOwnedTempDir(link, 'aiwff-chat-');
  assert.equal(fs.existsSync(link), true, 'junction must stay');
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep\n');
  fs.unlinkSync(link);
  fs.rmSync(target, { recursive: true, force: true });
  assert.ok(chatNames().every((name) => name !== 'aiwff-chat-LINK01'));
});
