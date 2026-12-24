'use strict';
require('./helpers/sandbox').enter();

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { buildWorkerEnv } = require('../agent/index.js');

const SOURCE = {
  PATH: '/usr/bin',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\x',
  TEMP: 'C:\\Temp',
  ANTHROPIC_API_KEY: 'k',
  LC_ALL: 'C.UTF-8',
  TG_BOT_TOKEN: 'secret-tg',
  AIWFF_RUNTIME_TOKEN: 'secret-runtime',
  ADMIN_TG_CHAT_ID: '1',
  SOME_PROJECT_KEY: 'x',
};

test('core mode drops tokens and keeps core keys', () => {
  const env = buildWorkerEnv(SOURCE);
  for (const key of ['TG_BOT_TOKEN', 'AIWFF_RUNTIME_TOKEN', 'ADMIN_TG_CHAT_ID', 'SOME_PROJECT_KEY']) {
    assert.equal(key in env, false, `${key} should not reach worker`);
  }
  for (const key of ['PATH', 'SystemRoot', 'USERPROFILE', 'TEMP', 'ANTHROPIC_API_KEY', 'LC_ALL']) {
    assert.equal(env[key], SOURCE[key], `${key} should reach worker`);
  }
});

test('passthrough list adds named keys only', () => {
  const env = buildWorkerEnv({ ...SOURCE, AIWFF_WORKER_ENV_PASSTHROUGH: ' some_project_key ,' });
  assert.equal(env.SOME_PROJECT_KEY, 'x');
  assert.equal('TG_BOT_TOKEN' in env, false);
});

test('all mode inherits everything', () => {
  const env = buildWorkerEnv({ ...SOURCE, AIWFF_WORKER_INHERIT_ENV: 'all' });
  assert.equal(env.TG_BOT_TOKEN, 'secret-tg');
});

test('a real child started with core env still runs and cannot see the token', () => {
  const env = buildWorkerEnv({ ...process.env, TG_BOT_TOKEN: 'secret-tg' });
  const result = spawnSync(process.execPath, ['-e', 'process.stdout.write(Object.keys(process.env).join(","))'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.split(',').includes('TG_BOT_TOKEN'), false);
});
