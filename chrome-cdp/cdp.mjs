#!/usr/bin/env node
/**
 * chrome-cdp client: read pages with the person's own Chrome, in the background.
 * Prints JSON; exits 1 on failure. It talks to the daemon and never to Chrome.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { HOME, LOG, PIPE } from './cdp-paths.mjs';

const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cdp-daemon.mjs');

const USAGE = [
  'ensure [--force]           connect to Chrome; the only command that can show the Allow dialog',
  'status                     connected, and whether Chrome is listening; never asks the person',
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

/** A TCP connect to the DevTools port: no client, no dialog, so it can never ask them anything. */
function probe() {
  const r = spawnSync(process.execPath, [DAEMON, '--probe'], { encoding: 'utf8', timeout: 5000 });
  try {
    return JSON.parse(String(r.stdout).trim().split('\n').pop());
  } catch {
    return null;
  }
}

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
    const p = probe();
    // Nothing is listening, so a daemon could only fail: say what is missing instead of asking
    // them to check a box they may already have checked.
    if (p && !p.endpoint) {
      return {
        ok: false,
        attached: false,
        phase: 'failed',
        listening: false,
        next: SETUP,
        error: p.ports.length ? `port ${p.ports[0]} is written but not listening` : 'Chrome is not listening for DevTools',
      };
    }
    fs.mkdirSync(HOME, { recursive: true });
    const log = fs.openSync(LOG, 'w');
    spawn(process.execPath, [DAEMON], { detached: true, stdio: ['ignore', log, log], windowsHide: true }).unref();
    for (let i = 0; i < 50 && !(await call('status')); i++) await sleep(100);
  }
  let r = await call('ensure', { force });
  for (let i = 0; i < 50 && r?.result?.phase === 'waiting'; i++) {
    await sleep(200);
    r = await call('status');
  }
  return describe(r);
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

const SETUP =
  'ask them once to tick "Allow remote debugging for this browser instance" in chrome://inspect/#remote-debugging';

const NEXT = {
  waiting: 'Chrome is showing the Allow dialog. Tell the person once and wait; the click connects by itself',
  declined: 'the person said no. Ask them; only on a yes, run ensure --force',
  failed: `Chrome is not listening for DevTools. ${SETUP}`,
};

function describe(r) {
  if (!r) {
    const p = probe();
    const listening = !!p?.endpoint;
    return {
      ok: false,
      attached: false,
      phase: 'no-daemon',
      listening,
      port: p?.endpoint?.port ?? null,
      next: listening
        ? `Chrome is listening on port ${p.endpoint.port}: run ensure. The Allow click is the only question left`
        : `Chrome is not listening for DevTools. ${SETUP}`,
    };
  }
  if (!r.ok) return r;
  const { attached, phase } = r.result;
  const out = { ok: attached, ...r.result, ...(attached ? {} : { next: NEXT[phase] ?? 'run ensure' }) };
  // The two states that make a caller ask about the checkbox: say whether Chrome is listening
  // before they ask, because a port that answers means the box is already ticked.
  if (!attached && ['failed', 'disconnected'].includes(phase)) {
    const p = probe();
    if (p) {
      out.listening = !!p.endpoint;
      out.port = p.endpoint?.port ?? p.ports[0] ?? null;
    }
  }
  return out;
}

const argv = process.argv.slice(2);
const force = argv.includes('--force');
let timeoutMs;
const at = argv.indexOf('--timeout');
if (at >= 0) timeoutMs = Number(argv.splice(at, 2)[1]) || undefined;
const [cmd, where, ...rest] = argv.filter((a) => a !== '--force');

let out;
if (cmd === 'ensure') out = await ensure(force);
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
