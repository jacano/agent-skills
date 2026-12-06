#!/usr/bin/env node
/**
 * chrome-cdp client — the fast path to the person's own Chrome, already signed in.
 *
 * It never opens the DevTools websocket itself; it writes a request into the daemon's
 * queue and reads the reply. That is deliberate: Chrome arms remote debugging for one
 * external client, so the socket belongs to the daemon and to nothing else.
 *
 * This version also never *dials* — only `ensure` and `reconnect` ask the daemon to open a
 * client, because every client is a fresh Allow dialog. `eval`, `open`, `shot` and the rest
 * merely use whichever client is already attached, and fail with a clear reason when none
 * is. A loop that repeats them therefore cannot turn into a loop of Chrome dialogs.
 *
 *   node chrome-cdp/cdp.mjs ensure                 # attach once (idempotent)
 *   node chrome-cdp/cdp.mjs eval --url example.com "document.title"
 *   node chrome-cdp/cdp.mjs status
 *   node chrome-cdp/cdp.mjs doctor                 # state, recent events, what to do next
 *
 * Every command prints JSON on stdout and exits non-zero on failure — except `ensure`,
 * which exits 0 while Chrome is still showing the Allow dialog, because that is a state to
 * wait in, not a command to repeat.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  VERSION,
  HOME,
  QUEUE,
  LOCK,
  PIPE,
  LOG,
  ensureHome,
  readState,
  readPid,
  alive,
  heartbeatAge,
  tailEvents,
} from './cdp-paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask the daemon's pipe for its state. Its existence is the daemon's existence. */
function pipeProbe(timeoutMs = 1200) {
  return new Promise((resolve) => {
    let sock;
    try {
      sock = net.connect(PIPE);
    } catch {
      return resolve({ alive: false, state: null });
    }
    let data = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.on('data', (c) => (data += c));
    sock.on('end', () => {
      let st = null;
      try {
        st = JSON.parse(data);
      } catch {}
      finish({ alive: true, state: st });
    });
    sock.on('timeout', () => finish({ alive: true, state: null })); // alive, but wedged
    sock.on('error', () => finish({ alive: false, state: null }));
  });
}

/** Start the daemon if it is not running. Detached, so it outlives this command. */
function spawnDaemon() {
  ensureHome();
  const fd = fs.openSync(LOG, 'a');
  const child = spawn(process.execPath, [path.join(HERE, 'cdp-daemon.mjs')], {
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(fd);
}

/** Write one request into the daemon's queue and read the reply. */
function call(cmd, args = {}, { waitMs = 60000 } = {}) {
  // No daemon means no reply, and waiting the full deadline for one is the difference
  // between "wrong assumption, one line" and a minute of nothing. The pid and the
  // heartbeat are both on disk, so the answer costs one read, not a probe.
  const rec = readPid();
  if (!rec || !alive(rec.pid) || heartbeatAge() > 15000) {
    return {
      ok: false,
      error: 'no daemon is attached to Chrome; run: node chrome-cdp/cdp.mjs ensure',
      attached: false,
    };
  }
  fs.mkdirSync(QUEUE, { recursive: true });
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const reqFile = path.join(QUEUE, `${id}.req.json`);
  const resFile = path.join(QUEUE, `${id}.res.json`);
  try {
    fs.writeFileSync(reqFile, JSON.stringify({ id, cmd, args }));
  } catch (e) {
    return { ok: false, error: `cannot write to the daemon queue (${HOME}): ${e.message}` };
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(resFile)) {
      let out;
      try {
        out = JSON.parse(fs.readFileSync(resFile, 'utf8'));
      } catch {
        out = { ok: false, error: 'unreadable reply from the daemon' };
      }
      try {
        fs.unlinkSync(resFile);
      } catch {}
      return out;
    }
    execSleep(120);
  }
  try {
    fs.unlinkSync(reqFile);
  } catch {}
  return { ok: false, error: `the daemon did not answer "${cmd}" in ${waitMs} ms` };
}

function execSleep(ms) {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

function tailLog(lines = 12) {
  try {
    return fs.readFileSync(LOG, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// ensure — the only command that may create a client
// ---------------------------------------------------------------------------

async function ensure(waitMs = 12000) {
  const started = Date.now();
  const probe = await pipeProbe(800);

  if (!probe.alive) {
    spawnDaemon();
  } else if (probe.state && ['disconnected', 'failed'].includes(probe.state.phase)) {
    // The daemon survived, the socket did not. Ask it to dial: that is one new client, and
    // therefore possibly one Allow dialog — which is the correct price for a new connection.
    call('reconnect', {}, { waitMs: 8000 });
  }

  let announced = false;
  let last = null;
  const deadline = Date.now() + waitMs;

  while (Date.now() < deadline) {
    const st = readState();
    if (st && st.phase !== last) last = st.phase;
    if (st) {
      if (st.phase === 'attached') {
        return {
          ok: true,
          attached: true,
          waiting: false,
          port: st.port,
          product: st.product,
          protocol: st.protocol,
          clients: st.clients,
          waitedMs: Date.now() - started,
          home: HOME,
        };
      }
      if (st.phase === 'waiting' || st.phase === 'handshaking') {
        if (!announced) {
          announced = true;
          process.stderr.write(
            '[chrome-cdp] Chrome is asking to allow remote debugging. Click "Allow" once:\n' +
              '[chrome-cdp] the daemon is holding that socket open, so the click lands on it. Do not run this again.\n',
          );
        }
      }
      if (st.phase === 'failed') {
        return {
          ok: false,
          attached: false,
          waiting: false,
          phase: st.phase,
          error: st.lastError,
          next:
            'check that Chrome is running and that chrome://inspect/#remote-debugging has ' +
            '"Allow remote debugging for this browser instance" checked',
          home: HOME,
        };
      }
    }
    await sleep(120);
  }

  const st = readState();
  if (st && st.phase === 'attached') {
    return {
      ok: true,
      attached: true,
      waiting: false,
      port: st.port,
      product: st.product,
      protocol: st.protocol,
      clients: st.clients,
      waitedMs: Date.now() - started,
      home: HOME,
    };
  }
  if (st && (st.phase === 'waiting' || st.phase === 'handshaking')) {
    return {
      ok: true,
      attached: false,
      waiting: true,
      phase: st.phase,
      since: st.waitingSince,
      hint:
        'Chrome is still showing the Allow dialog. The daemon keeps that socket open: the ' +
        'click attaches it, with no command to repeat. Tell the person once and move on.',
      home: HOME,
    };
  }
  return {
    ok: false,
    attached: false,
    waiting: false,
    phase: st?.phase ?? 'unknown',
    error: st?.lastError || 'the daemon did not reach an attached state',
    log: tailLog(),
    home: HOME,
  };
}

function stop() {
  const probe = pipeProbe(800);
  return probe.then(async (p) => {
    if (!p.alive) {
      try {
        fs.unlinkSync(LOCK);
      } catch {}
      return { ok: true, stopped: false, note: 'no daemon running' };
    }
    const r = call('shutdown', {}, { waitMs: 4000 });
    await sleep(300);
    const after = await pipeProbe(500);
    if (!after.alive) return { ok: true, stopped: true, reply: r };
    const rec = readPid();
    if (rec && rec.pid) {
      try {
        process.kill(rec.pid);
      } catch {}
      await sleep(300);
      const final = await pipeProbe(400);
      return { ok: true, stopped: !final.alive, killed: true, pid: rec.pid };
    }
    return { ok: false, stopped: false, error: 'the daemon would not stop and no pid was recorded' };
  });
}

// ---------------------------------------------------------------------------
// Arguments: flags anywhere, the rest positional.
// ---------------------------------------------------------------------------

function parse(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      rest.push(a);
      continue;
    }
    const name = a.slice(2);
    if (['wait', 'foreground', 'force'].includes(name)) flags[name] = true;
    else flags[name] = argv[++i];
  }
  return { flags, rest };
}

function verdict(st, running) {
  if (!running) {
    return (
      'no daemon is running. `ensure` starts one and dials Chrome — that dial is what can ' +
      'show the Allow dialog, once.'
    );
  }
  switch (st?.phase) {
    case 'attached':
      return `attached on port ${st.port} since ${st.attachedAt}. ${st.clients} client(s) dialled in total, one Allow dialog each; the current one is held open.`;
    case 'waiting':
    case 'handshaking':
      return `Chrome has been showing the Allow dialog since ${st.waitingSince}. The socket is held open: click Allow and it attaches by itself.`;
    case 'connecting':
      return 'dialling Chrome now.';
    case 'disconnected':
      return `Chrome closed the connection: ${st.lastError}. \`ensure\` re-dials once, which may show one new Allow dialog.`;
    case 'failed':
      return `attach failed: ${st.lastError}`;
    case 'starting':
      return 'the daemon is starting.';
    default:
      return `the daemon is ${st?.phase ?? 'in an unknown state'}.`;
  }
}

async function doctor() {
  const probe = await pipeProbe(1000);
  const st = probe.state ?? readState();
  const events = tailEvents(14);
  return {
    ok: !!probe.alive,
    running: probe.alive,
    attached: !!st?.attached,
    phase: st?.phase ?? null,
    port: st?.port ?? null,
    clients: st?.clients ?? null,
    state: st,
    verdict: verdict(st, probe.alive),
    recentEvents: events,
    files: { home: HOME, state: readState() ? 'state.json' : 'missing', events: events.length },
    log: tailLog(6),
  };
}

// ---------------------------------------------------------------------------

const { flags, rest } = parse(process.argv.slice(2));
const cmd = rest[0];
let out;

switch (cmd) {
  case undefined:
  case 'help':
    out = {
      ok: true,
      usage: [
        'ensure [--timeout ms]              attach once (idempotent); the only command that dials',
        'status                             the daemon\'s own state',
        'doctor                             state, recent events, and what to do next',
        'logs [n]                           the last n telemetry events (default 20)',
        'ping                               {port, product, protocol, pages}',
        'targets                            every page target: {id, title, url}',
        'eval [--url substr] [--target id] [--wait] [--timeout ms] <expression>',
        'open <url> [--foreground]          background tab by default',
        'close <targetId>',
        'activate <targetId>                brings a tab to the front',
        'shot <file> [--url substr] [--target id]',
        'reconnect [--force]                re-dial after Chrome closed the socket',
        'stop                               close the daemon deliberately',
        'probe                              what discovery sees, without spending the grant',
      ],
      version: VERSION,
    };
    break;

  case 'start':
  case 'ensure':
    out = await ensure(Number(flags.timeout || 12000));
    break;

  case 'status': {
    const probe = await pipeProbe(1000);
    const st = probe.state ?? readState();
    out = probe.alive
      ? { ok: true, running: true, ...st, verdict: verdict(st, true) }
      : { ok: false, running: false, state: st, verdict: verdict(st, false) };
    break;
  }

  case 'doctor':
    out = await doctor();
    break;

  case 'logs': {
    const n = Number(rest[1] || 20);
    out = { ok: true, events: tailEvents(Number.isFinite(n) ? n : 20) };
    break;
  }

  case 'ping':
    out = call('ping', {}, { waitMs: 6000 });
    break;

  case 'targets':
    out = call('targets');
    break;

  case 'reconnect':
    out = call('reconnect', { force: !!flags.force }, { waitMs: 8000 });
    break;

  case 'eval': {
    const expression = rest.slice(1).join(' ');
    if (!expression) {
      out = { ok: false, error: 'eval needs an expression' };
      break;
    }
    out = call('eval', {
      expression,
      url: flags.url,
      targetId: flags.target,
      wait: !!flags.wait,
      timeoutMs: Number(flags.timeout || 30000),
    });
    break;
  }

  case 'open':
    out = call('open', { url: rest[1], background: !flags.foreground });
    break;

  case 'close':
    out = call('close', { targetId: rest[1] });
    break;

  case 'activate':
    out = call('activate', { targetId: rest[1] });
    break;

  case 'shot':
    out = call('screenshot', { path: rest[1], url: flags.url, targetId: flags.target }, { waitMs: 120000 });
    break;

  case 'stop':
    out = await stop();
    break;

  case 'probe': {
    const r = spawnSync(process.execPath, [path.join(HERE, 'cdp-daemon.mjs'), '--probe'], { encoding: 'utf8' });
    out = { ok: r.status === 0, probe: (r.stdout || '').trim(), error: (r.stderr || '').trim() || undefined };
    break;
  }

  default:
    out = { ok: false, error: `unknown command "${cmd}"` };
}

if (out && out.ok) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}
console.log(JSON.stringify(out || { ok: false, error: 'no output' }, null, 2));
process.exit(1);
