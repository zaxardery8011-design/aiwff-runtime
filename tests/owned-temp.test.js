'use strict';
require('./helpers/sandbox').enter();
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { removeOwnedTempDir } = require('../scripts/owned-temp');

function assertPreseededUserFileSurvives(argv, expectOutput) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-user-keep-'));
  const userFile = path.join(parent, 'aiwff-chat-KEEPME', 'user_important.txt');
  fs.mkdirSync(path.dirname(userFile));
  fs.writeFileSync(userFile, 'user-important\n');
  const env = {
    ...process.env,
    TEMP: parent,
    TMP: parent,
    TMPDIR: parent,
    AIWFF_TEST_SANDBOX: '1',
    AIWFF_OWNED_TEMP_INNER: '1',
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  const result = spawnSync(process.execPath, argv, {
    cwd: process.cwd(),
    env,
    encoding: 'utf8',
    timeout: 90000,
  });
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  try {
    assert.match(output, expectOutput, `inner suite did not run\nstatus=${result.status}\n${output}`);
    assert.equal(fs.existsSync(userFile), true, `user file deleted\nstatus=${result.status}\n${output}`);
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'user-important\n');
    assert.equal(result.status, 0, output);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

if (process.env.AIWFF_OWNED_TEMP_INNER !== '1') {
  test('pre-seeded user file survives owned-temp fixtures', () => {
    assertPreseededUserFileSurvives([
      '--test',
      '--test-name-pattern',
      'removeOwnedTempDir',
      path.join('tests', 'owned-temp.test.js'),
    ], /^(?:ℹ|#) pass 2$/m);
  });

  test('pre-seeded user file survives the chat-mode sibling fixture', () => {
    assertPreseededUserFileSurvives([
      '--test',
      '--test-name-pattern',
      'spare a sibling',
      path.join('tests', 'chat-mode.test.js'),
    ], /^(?:ℹ|#) pass 1$/m);
  });
}

function chatNames() {
  return fs.readdirSync(os.tmpdir()).filter((name) => /^aiwff-chat-[A-Za-z0-9]{6}$/.test(name));
}

test('removeOwnedTempDir deletes only the named directory under temp', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-owned-temp-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-chat-'));
  const rejected = path.join(os.tmpdir(), `aiwff-chat-no-${path.basename(parent).slice(-6)}`);
  let rejectedOwned = false;
  try {
    fs.writeFileSync(path.join(dir, 'note.txt'), 'x\n');
    const sibling = path.join(parent, 'aiwff-chat-KEEPME');
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'keep\n');
    const outsideName = path.join(parent, 'aiwff-chat-no');
    fs.mkdirSync(outsideName);
    fs.mkdirSync(rejected);
    rejectedOwned = true;
    removeOwnedTempDir(dir, 'aiwff-chat-');
    removeOwnedTempDir(outsideName, 'aiwff-chat-');
    removeOwnedTempDir(rejected, 'aiwff-chat-');
    removeOwnedTempDir(path.dirname(os.tmpdir()), 'aiwff-chat-');
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'keep\n');
    assert.equal(fs.existsSync(outsideName), true);
    assert.equal(fs.existsSync(rejected), true);
    assert.equal(fs.existsSync(path.dirname(os.tmpdir())), true);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    if (rejectedOwned) fs.rmSync(rejected, { recursive: true, force: true });
  }
});

test('removeOwnedTempDir does not follow a directory junction', () => {
  if (process.platform !== 'win32') {
    return;
  }
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-owned-temp-'));
  const target = path.join(parent, 'link-target');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
  const link = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwff-chat-'));
  const linkName = path.basename(link);
  fs.rmSync(link, { recursive: true, force: true });
  let linked = false;
  try {
    fs.symlinkSync(target, link, 'junction');
    linked = true;
  } catch (error) {
    fs.rmSync(parent, { recursive: true, force: true });
    assert.fail(`junction not created: ${error.message}`);
  }
  try {
    removeOwnedTempDir(link, 'aiwff-chat-');
    assert.equal(fs.existsSync(link), true, 'junction must stay');
    assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep\n');
    assert.ok(chatNames().includes(linkName));
  } finally {
    if (linked) fs.unlinkSync(link);
    fs.rmSync(parent, { recursive: true, force: true });
  }
  assert.ok(!chatNames().includes(linkName));
});
