// Two promises: the person sees one Allow dialog, and their tabs are left alone. Each websocket
// the fake Chrome accepts is one dialog.
//
//   node --test chrome-cdp/test/chrome-cdp.test.mjs
//   CDP_SLOW=1 adds a dialog that stays open past Node's own 300 s handshake limit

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
  const file = path.join(home, 'fake.log');
  const run = (...args) =>
    new Promise((resolve) => {
      const env = { ...process.env, CDP_HOME: home, CDP_PORT: String(port) };
      const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      child.on('close', (code) => resolve({ code, ...JSON.parse(out) }));
    });
  cleanups.push(async () => {
    await run('stop');
    await sleep(200);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const chrome = async (mode, guid = 'run-1') => {
    const child = spawn(process.execPath, [path.join(HERE, 'fake-cdp.mjs'), port, mode, file, guid]);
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
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const dialogs = () => lines().filter((l) => l.ev === 'connect').length;
  const sent = (method) => lines().filter((l) => l.method === method).map((l) => l.params);
  const until = async (phase, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if ((await run('status')).phase === phase) return;
    assert.fail(`never ${phase}: ${JSON.stringify(await run('status'))}`);
  };
  return { home, run, chrome, dialogs, sent, until };
}

test('only ensure connects, and one dialog serves everything after it', async () => {
  const t = await setup();
  await t.chrome('fast');
  assert.equal((await t.run('status')).phase, 'no-daemon');
  assert.equal((await t.run('status')).listening, true);
  assert.match((await t.run('tabs')).error, /run ensure/);
  assert.equal(t.dialogs(), 0);
  for (let i = 0; i < 3; i++) {
    assert.equal((await t.run('ensure')).attached, true);
    assert.equal((await t.run('status')).attached, true);
    assert.equal((await t.run('tabs')).result.length, 2);
  }
  assert.equal(t.dialogs(), 1);
});

test('concurrent ensures share one dialog, and a late click lands on it', async () => {
  const t = await setup();
  await t.chrome('hold:4000');
  const all = Promise.all([1, 2, 3, 4].map(() => t.run('ensure')));
  await t.until('waiting');
  assert.match((await t.run('tabs')).error, /click Allow/);
  assert.ok((await all).every((r) => r.attached));
  assert.equal(t.dialogs(), 1);
});

test('a no is remembered, across daemons, until --force or a new Chrome run', async () => {
  const t = await setup();
  const quit = await t.chrome('deny:600');
  await t.run('ensure');
  await t.until('declined');
  assert.equal((await t.run('ensure')).phase, 'declined');
  await t.run('stop');
  await sleep(300);
  assert.equal((await t.run('ensure')).phase, 'declined');
  assert.equal(t.dialogs(), 1);
  await t.run('ensure', '--force');
  await t.until('declined');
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
  await t.until('declined');
  assert.equal((await t.run('ensure')).attached, false);
  assert.equal(t.dialogs(), 1);
});

test('a Chrome restart asks once, and a closed Chrome not at all', async () => {
  const t = await setup();
  const quit = await t.chrome('fast');
  await t.run('ensure');
  await quit();
  await t.until('disconnected');
  const closed = await t.run('ensure');
  assert.equal(closed.phase, 'failed');
  assert.equal(closed.listening, false);
  await t.chrome('fast', 'run-2');
  assert.equal((await t.run('ensure')).attached, true);
  assert.equal(t.dialogs(), 2);
});

test('status probes the port, so the checkbox is only mentioned when it is really off', async () => {
  const t = await setup();
  const quit = await t.chrome('fast');

  const before = await t.run('status');
  assert.equal(before.phase, 'no-daemon');
  assert.equal(before.listening, true);
  assert.match(before.next, /listening on port/);
  assert.equal(t.dialogs(), 0); // a TCP connect is not a client, so it spends no dialog

  await quit();
  await sleep(400);
  const after = await t.run('status');
  assert.equal(after.listening, false);
  assert.match(after.next, /chrome:\/\/inspect/);

  const failed = await t.run('ensure');
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.listening, false);
  assert.equal(t.dialogs(), 0); // nothing to click when nothing listens
});

test('read opens a background tab, returns the page and closes the tab', async () => {
  const t = await setup();
  await t.chrome('fast');
  await t.run('ensure');
  const r = await t.run('read', 'https://example.com/');
  assert.equal(r.result.text, 'Hello');
  assert.equal(t.sent('Target.createTarget')[0].background, true);
  assert.equal(t.sent('Target.closeTarget').length, 1);
  assert.equal((await t.run('tabs')).result.length, 2);
  assert.equal((await t.run('read', 'PAGE-1')).result.text, 'Hello');
});

test('their tabs are read-only and stay open; ours can be worked in, and stop closes them', async () => {
  const t = await setup();
  await t.chrome('fast');
  await t.run('ensure');
  assert.equal((await t.run('eval', 'PAGE-1', 'document.title')).ok, true);
  assert.match((await t.run('eval', 'PAGE-1', 'a.click()')).error, /their tab/);
  assert.match((await t.run('close', 'PAGE-1')).error, /stays open/);
  const { id } = (await t.run('open', 'https://example.com/a')).result;
  assert.equal((await t.run('eval', id, 'a.click()')).ok, true);
  assert.equal((await t.run('close', id)).ok, true);
  const left = (await t.run('open', 'https://example.com/b')).result.id;
  await t.run('stop');
  assert.deepEqual(t.sent('Target.closeTarget').map((p) => p.targetId), [id, left]);
});

test('cookies and traffic go to a file, and no secret is printed', async () => {
  const t = await setup();
  await t.chrome('fast');
  await t.run('ensure');

  const jar = path.join(t.home, 'jar.txt');
  const c = await t.run('cookies', 'app.example.com', jar);
  assert.deepEqual(c.names, ['sid', 'here']);
  assert.match(fs.readFileSync(jar, 'utf8'), /^#HttpOnly_\.example\.com\tTRUE\t\/\tTRUE\t2000000000\tsid\tS3CRET$/m);

  const file = path.join(t.home, 'calls.json');
  const r = await t.run('traffic', 'https://example.com/', file);
  assert.deepEqual(r.calls, ['GET https://api.example.com/v1/items 200']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).calls[0].responseBody, '{"total":7}');
  assert.doesNotMatch(JSON.stringify([c, r]), /S3CRET/);
  assert.equal(t.sent('Target.closeTarget').length, 1);
});

test('a dialog open for 320 s still gets its click', { skip: !process.env.CDP_SLOW }, async () => {
  const t = await setup();
  await t.chrome('hold:320000');
  assert.equal((await t.run('ensure')).phase, 'waiting');
  await sleep(305000);
  assert.equal((await t.run('status')).phase, 'waiting');
  await t.until('attached', 20000);
  assert.equal(t.dialogs(), 1);
});
