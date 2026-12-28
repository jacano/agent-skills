#!/usr/bin/env node
/**
 * chrome-cdp client: read pages with the person's own Chrome, in the background.
 * Prints JSON; exits 1 on failure. It talks to the daemon and never to Chrome.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { HOME, LOG, PIPE } from './cdp-paths.mjs';

const USAGE = [
  'ensure [--force]           connect to Chrome; the only command that can show the Allow dialog',
  'status                     is it connected? never asks the person',
  'read <url|tab id>          title, url and text; a url is opened in the background and closed again',
  'tabs                       the open tabs, with their ids',
  'open <url>                 a background tab that stays, for pages that need more than one step',
  'eval <tab id> <expression> run JavaScript; read-only unless "open" created the tab',
  'cookies <host> <file>      save the cookies of a site as a curl jar; prints names, not values',
  'traffic <url> <file>       load a page and save the API calls it makes; prints a summary',
  'close <tab id>             close a tab that "open" created',
  'stop                       disconnect; connecting again costs the person another click',
  '--timeout <ms>             for read, open, eval and traffic',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request to the daemon. Null when there is no daemon. */
function call(cmd, args = {}) {
  return new Promise((resolve) => {
    let text = '';
    const sock = net.connect(PIPE, () => sock.write(JSON.stringify({ cmd, args }) + '\n'));
    sock.on('data', (c) => (text += c));
    sock.on('error', () => resolve(null));
    sock.on('close', () => {
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve({ ok: false, error: 'the daemon stopped before it answered' });
      }
    });
  });
}

async function ensure(force) {
  if (!(await call('status'))) {
    fs.mkdirSync(HOME, { recursive: true });
    const log = fs.openSync(LOG, 'w');
    const daemon = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cdp-daemon.mjs');
    spawn(process.execPath, [daemon], { detached: true, stdio: ['ignore', log, log], windowsHide: true }).unref();
    for (let i = 0; i < 50 && !(await call('status')); i++) await sleep(100);
  }
  let r = await call('ensure', { force });
  for (let i = 0; i < 50 && r?.result?.phase === 'waiting'; i++) {
    await sleep(200);
    r = await call('status');
  }
  return r;
}

/** Cookies and API calls are secrets: they go to a file, and only an outline is printed. */
function save(cmd, file, r) {
  if (!r?.ok) return r;
  const target = path.resolve(file);
  let text;
  let outline;
  if (cmd === 'cookies') {
    const row = (c) =>
      [(c.httpOnly ? '#HttpOnly_' : '') + c.domain, c.domain.startsWith('.') ? 'TRUE' : 'FALSE', c.path,
        c.secure ? 'TRUE' : 'FALSE', Math.max(0, Math.floor(c.expires)), c.name, c.value].join('\t');
    text = ['# Netscape HTTP Cookie File', ...r.result.map(row), ''].join('\n');
    outline = { names: r.result.map((c) => c.name) };
  } else {
    text = JSON.stringify(r.result, null, 2);
    // Query values can be tokens, so the outline leaves the query out.
    const calls = r.result.calls.map((c) => `${c.method} ${c.url.split('?')[0]} ${c.status ?? 'no response'}`);
    outline = { ready: r.result.ready, calls };
  }
  fs.writeFileSync(target, text, { mode: 0o600 });
  return { ok: true, file: target, ...outline };
}

const NEXT = {
  waiting: 'Chrome is showing the Allow dialog. Tell the person once and wait; the click connects by itself',
  declined: 'the person said no. Ask them; only on a yes, run ensure --force',
  failed: 'Chrome must be running, with the box in chrome://inspect/#remote-debugging checked',
};

function describe(r) {
  if (!r) return { ok: false, attached: false, phase: 'no-daemon', next: 'run ensure' };
  if (!r.ok) return r;
  const { attached, phase } = r.result;
  return { ok: attached, ...r.result, ...(attached ? {} : { next: NEXT[phase] ?? 'run ensure' }) };
}

const argv = process.argv.slice(2);
const force = argv.includes('--force');
let timeoutMs;
const at = argv.indexOf('--timeout');
if (at >= 0) timeoutMs = Number(argv.splice(at, 2)[1]) || undefined;
const [cmd, where, ...rest] = argv.filter((a) => a !== '--force');

let out;
if (cmd === 'ensure') out = describe(await ensure(force));
else if (cmd === 'status') out = describe(await call('status'));
else if (['tabs', 'stop'].includes(cmd)) out = await call(cmd);
else if (['read', 'open', 'close', 'eval'].includes(cmd)) {
  if (!where || (cmd === 'eval' && !rest.length)) out = { ok: false, error: `usage: ${USAGE.find((u) => u.startsWith(cmd))}` };
  else out = await call(cmd, { where, expression: rest.join(' '), timeoutMs });
} else if (['cookies', 'traffic'].includes(cmd)) {
  if (!where || !rest.length) out = { ok: false, error: `usage: ${USAGE.find((u) => u.startsWith(cmd))}` };
  else out = save(cmd, rest[0], await call(cmd, { where, timeoutMs }));
} else out = { ok: !cmd || cmd === 'help', usage: USAGE };

out ??= { ok: false, error: 'not connected to Chrome; run ensure' };
console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 1);
