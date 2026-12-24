// How many Allow dialogs would the person have seen? Each websocket the fake Chrome accepts is
// one, so every test here ends by counting them.
//
//   node --test chrome-cdp/test/single-allow.test.mjs
//   CDP_SLOW=1 adds the dialog that stays open past Node's own 300 s handshake limit

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'cdp.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cleanups = [];

afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
});

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-cdp-test-'));
  const port = await freePort();
  const log = path.join(home, 'fake.log');
  const run = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        env: { ...process.env, CDP_HOME: home, CDP_PORT: String(port), CDP_ATTACH_WAIT_MS: '300' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      child.on('close', (code) => resolve({ code, ...JSON.parse(out) }));
    });
  cleanups.push(async () => {
    await run('stop', '--force');
    await sleep(200);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const chrome = async (mode, guid = 'run-1') => {
    const child = spawn(process.execPath, [path.join(HERE, 'fake-cdp.mjs'), port, mode, log, guid]);
    await new Promise((r) => child.stdout.once('data', r));
    const quit = () =>
      new Promise((r) => {
        if (child.exitCode !== null || child.signalCode) return r();
        child.once('exit', r);
        child.kill();
      });
    cleanups.push(quit);
    return quit;
  };
  const dialogs = () =>
    fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"ev":"connect"')).length : 0;
  const until = async (fn, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const v = await run('allowed');
      if (fn(v)) return v;
    }
    assert.fail(`timed out; last: ${JSON.stringify(await run('allowed'))}`);
  };
  return { home, run, chrome, dialogs, until };
}

test('allowed never dials, and one grant serves every later command', async () => {
  const t = await setup();
  await t.chrome('fast');
  const before = await t.run('allowed');
  assert.equal(before.allowed, false);
  assert.equal(before.code, 1);
  assert.equal(t.dialogs(), 0);

  assert.equal((await t.run('ensure')).attached, true);
  for (let i = 0; i < 3; i++) {
    assert.equal((await t.run('ensure')).attached, true);
    assert.equal((await t.run('allowed')).allowed, true);
    assert.equal((await t.run('eval', '1')).ok, true);
  }
  assert.equal(t.dialogs(), 1);
});

test('concurrent ensures open one dialog, and the click lands on it', async () => {
  const t = await setup();
  await t.chrome('hold:3000');
  const all = await Promise.all([1, 2, 3, 4].map(() => t.run('ensure', '--timeout', '1500')));
  assert.ok(all.every((r) => r.waiting && !r.attached), JSON.stringify(all));
  assert.equal((await t.run('allowed')).waiting, true);
  const early = await t.run('eval', '1');
  assert.match(early.error, /waiting for the person/);
  await t.until((v) => v.allowed);
  assert.equal(t.dialogs(), 1);
});

test('a state file left by a dead daemon is not a grant', async () => {
  const t = await setup();
  fs.writeFileSync(path.join(t.home, 'state.json'), JSON.stringify({ phase: 'attached', port: 1, clients: 1 }));
  await t.chrome('never');
  assert.equal((await t.run('allowed')).allowed, false);
  assert.equal((await t.run('doctor')).attached, false);
  const r = await t.run('ensure', '--timeout', '1500');
  assert.equal(r.attached, false);
  assert.equal(r.waiting, true);
});

test('a no is remembered, across daemons, until --force or a new Chrome run', async () => {
  const t = await setup();
  const quit = await t.chrome('deny:600');
  await t.run('ensure', '--timeout', '3000');
  await t.until((v) => v.declined);
  assert.equal((await t.run('ensure')).phase, 'declined');
  assert.equal((await t.run('reconnect')).result.reason, 'declined');
  assert.match((await t.run('eval', '1')).error, /declined/);
  assert.equal(t.dialogs(), 1);

  await t.run('stop'); // it holds nothing, so no --force needed
  assert.equal((await t.run('allowed')).declined, true);
  assert.equal((await t.run('ensure')).phase, 'declined');
  assert.equal(t.dialogs(), 1);

  await t.run('ensure', '--force', '--timeout', '1000');
  await t.until((v) => v.declined);
  assert.equal(t.dialogs(), 2);

  await quit();
  await t.chrome('fast', 'run-2');
  assert.equal((await t.run('ensure')).attached, true);
  assert.equal(t.dialogs(), 3);
});

test('a permission taken back is not asked for again', async () => {
  const t = await setup();
  await t.chrome('revoke:1500');
  assert.equal((await t.run('ensure')).attached, true);
  await t.until((v) => v.declined);
  assert.equal((await t.run('ensure')).attached, false);
  assert.equal(t.dialogs(), 1);
});

test('a Chrome restart is a new run: ensure asks once', async () => {
  const t = await setup();
  const quit = await t.chrome('fast');
  await t.run('ensure');
  await quit();
  await sleep(700);
  assert.equal((await t.run('ensure')).attached, false); // Chrome is closed: no dial at all
  await t.chrome('fast', 'run-2');
  assert.equal((await t.run('ensure')).attached, true);
  assert.equal(t.dialogs(), 2);
});

test('stop refuses to throw a grant away unless told to', async () => {
  const t = await setup();
  await t.chrome('fast');
  await t.run('ensure');
  assert.equal((await t.run('stop')).stopped, false);
  assert.equal((await t.run('allowed')).allowed, true);
  assert.equal((await t.run('stop', '--force')).stopped, true);
});

test('allowed answers while a long eval is running', async () => {
  const t = await setup();
  await t.chrome('delay:300');
  await t.run('ensure');
  await t.until((v) => v.allowed);
  const slow = t.run('eval', '1'); // three round trips of 300 ms, one after another
  assert.equal((await t.run('allowed')).allowed, true);
  assert.equal((await slow).ok, true);
});

test('a dialog open for 320 s still gets its click', { skip: !process.env.CDP_SLOW }, async () => {
  const t = await setup();
  await t.chrome('hold:320000');
  assert.equal((await t.run('ensure', '--timeout', '1000')).waiting, true);
  await sleep(315000);
  assert.equal((await t.run('allowed')).waiting, true);
  await t.until((v) => v.allowed, 15000);
  assert.equal(t.dialogs(), 1);
});
