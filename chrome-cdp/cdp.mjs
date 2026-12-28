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
 *   node chrome-cdp/cdp.mjs allowed                # is the grant alive? never prompts
 *   node chrome-cdp/cdp.mjs status
 *   node chrome-cdp/cdp.mjs doctor                 # state, recent events, what to do next
 *
 * Every command prints JSON on stdout and exits non-zero on failure — except `ensure`,
 * which exits 0 while Chrome is still showing the Allow dialog, because that is a state to
 * wait in, not a command to repeat.
 *
 * 3.0.0 makes it read-only by default, because the window is theirs: `open`, `close`,
 * `activate`, `shot`, `setFile`, `type` and `drop` refuse unless the caller passes
 * --allow-ui; `eval` must name the tab it reads (--target or --url) and refuses an
 * expression that would navigate or click; `cookies` turns their session into a curl
 * cookie jar, so the work happens outside the browser.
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
  DECLINED,
  ensureHome,
  readState,
  readPid,
  readJson,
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
function spawnDaemon(force) {
  ensureHome();
  const fd = fs.openSync(LOG, 'a');
  const child = spawn(process.execPath, [path.join(HERE, 'cdp-daemon.mjs')], {
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: { ...process.env, CDP_FORCE: force ? '1' : '' },
  });
  child.unref();
  fs.closeSync(fd);
}

/** Write one request into the daemon's queue and read the reply. */
async function call(cmd, args = {}, { waitMs = 60000 } = {}) {
  // No daemon means no reply, and waiting the full deadline for one is the difference
  // between "wrong assumption, one line" and a minute of nothing. Only the pipe knows: files
  // outlive the daemon that wrote them, and a pid gets recycled.
  if (!(await pipeProbe()).alive) {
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
    await sleep(60);
  }
  try {
    fs.unlinkSync(reqFile);
  } catch {}
  return { ok: false, error: `the daemon did not answer "${cmd}" in ${waitMs} ms` };
}

function tailLog(lines = 12) {
  try {
    return fs.readFileSync(LOG, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Their tabs are read; work happens in a tab this skill opened, in the background
// ---------------------------------------------------------------------------

/**
 * The two commands that take the person's screen: `activate` switches to a tab, and `shot`
 * brings one forward so Chrome will rasterise it. Nothing that reads an API needs either, so
 * they refuse unless the caller passes --allow-ui — the person asked for their window.
 */
const FOCUS_COMMANDS = new Set(['activate', 'shot']);

/**
 * The gate every command passes before the switch can touch anything. Returns a refusal to
 * print, or null to go ahead. Writing is not decided here: the daemon refuses a write in any
 * tab that is not a scratch tab, because only the daemon remembers which tabs it opened.
 */
function refuse(cmd, flags, allowUi) {
  if (FOCUS_COMMANDS.has(cmd) && !allowUi) {
    return {
      ok: false,
      error: `"${cmd}" takes the person's screen; this skill never does that on its own`,
      next:
        'read the page with "eval --target <id>" (no focus), or do the work in a scratch tab ' +
        'with "open <url>". Only with --allow-ui, when they asked for their window.',
    };
  }

  if (cmd === 'open' && flags.foreground && !allowUi) {
    return {
      ok: false,
      error: '"open --foreground" would switch to a new tab; a scratch tab stays in the background',
      next: 'open it without --foreground, work there with "eval --target <id>", then close it',
    };
  }

  if (cmd !== 'eval') return null;

  // Never "the first tab": that is how an expression lands on a page the caller never meant.
  if (!flags.url && !flags.target) {
    return {
      ok: false,
      error: 'eval must name the tab it reads: --target <id> or --url <substring>',
      next: 'run "targets" to see the pages they have open; the tab stays where it is',
    };
  }

  return null;
}

/** Keep a value out of the transcript: write it, print where it went. */
function saveValue(file, reply) {
  const target = path.resolve(file);
  const value = reply.result;
  const text =
    value === undefined
      ? 'undefined'
      : typeof value === 'string'
        ? value
        : JSON.stringify(value, null, 2);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, { mode: 0o600 });
  return {
    ok: true,
    out: target,
    bytes: Buffer.byteLength(text),
    type: Array.isArray(value) ? 'array' : typeof value,
    note: 'value written to the file, not printed',
  };
}

/** A curl cookie jar for one site: the session moves to curl, the tab stays put. */
function writeJar(file, cookies, site) {
  const target = path.resolve(file);
  const lines = [
    '# Netscape HTTP Cookie File',
    `# ${site}, written by chrome-cdp; replay with: curl -b ${target}`,
    '',
    ...cookies.map((c) => {
      const domain = (c.httpOnly ? '#HttpOnly_' : '') + c.domain;
      const subdomains = c.domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const expires = c.expires > 0 ? c.expires : 0;
      return [domain, subdomains, c.path || '/', c.secure ? 'TRUE' : 'FALSE', expires, c.name, c.value].join('\t');
    }),
  ];
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, lines.join('\n') + '\n', { mode: 0o600 });
  return target;
}

// ---------------------------------------------------------------------------
// ensure — the only command that may create a client
// ---------------------------------------------------------------------------

async function ensure(waitMs = 12000, force = false) {
  const started = Date.now();
  const probe = await pipeProbe();

  if (!probe.alive) {
    spawnDaemon(force);
  } else if (probe.state && ['disconnected', 'failed', 'declined'].includes(probe.state.phase)) {
    // The daemon survived, the socket did not. Ask it to dial: that is one new client, and
    // therefore possibly one Allow dialog — which is the correct price for a new connection.
    await call('reconnect', { force }, { waitMs: 8000 });
  }

  let announced = false;
  const deadline = Date.now() + waitMs;

  while (Date.now() < deadline) {
    // From the pipe, never from state.json: the file still says what a dead daemon last said.
    const st = (await pipeProbe()).state;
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
      if (st.phase === 'declined') {
        return {
          ok: false,
          attached: false,
          waiting: false,
          phase: st.phase,
          error: st.lastError,
          next: 'do not retry. Ask the person; if they want it, run ensure --force once (one new dialog)',
          home: HOME,
        };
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

  const st = (await pipeProbe()).state;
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

/**
 * Is remote debugging allowed right now? Chrome has no query for it and grants per socket, so
 * the answer is a round trip over the socket the daemon already holds. It never dials.
 */
async function allowed() {
  const { alive, state: st } = await pipeProbe();
  const phase = alive ? (st?.phase ?? 'busy') : 'no-daemon';
  if (phase === 'attached' && st.live) {
    return { ok: true, allowed: true, phase, port: st.port, since: st.attachedAt, next: 'work; no ensure needed' };
  }
  const waiting = phase === 'waiting' || phase === 'handshaking';
  const declined = phase === 'declined' || (!alive && !!readJson(DECLINED));
  let next = 'run ensure once; Chrome will ask the person';
  if (waiting) next = 'Chrome is showing the dialog. Tell the person once; do not run ensure';
  else if (declined) next = 'the person said no. Ask them before running ensure --force; plain ensure only asks a new Chrome run';
  else if (['attached', 'busy', 'starting', 'connecting'].includes(phase)) next = 'no answer yet; run allowed again in a moment, not ensure';
  return { ok: false, allowed: false, waiting, declined, phase, next };
}

function stop(force) {
  const probe = pipeProbe();
  return probe.then(async (p) => {
    if (!p.alive) {
      try {
        fs.unlinkSync(LOCK);
      } catch {}
      return { ok: true, stopped: false, note: 'no daemon running' };
    }
    if (!force && (p.state?.attached || p.state?.waiting)) {
      return {
        ok: false,
        stopped: false,
        error: 'the daemon holds the grant, and stopping it means another Allow dialog; stop --force if that is intended',
      };
    }
    const r = await call('shutdown', {}, { waitMs: 4000 });
    await sleep(300);
    const after = await pipeProbe();
    if (!after.alive) return { ok: true, stopped: true, reply: r };
    const rec = readPid();
    if (rec && rec.pid) {
      try {
        process.kill(rec.pid);
      } catch {}
      await sleep(300);
      const final = await pipeProbe();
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
    if (['wait', 'foreground', 'force', 'allow-ui', 'show-values'].includes(name)) flags[name] = true;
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
    case 'declined':
      return `${st.lastError}. Ask them; \`ensure --force\` shows one new dialog.`;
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
    attached: probe.alive && !!st?.attached,
    live: !!probe.state?.live,
    phase: probe.alive ? (st?.phase ?? null) : 'no-daemon',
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
const allowUi = flags['allow-ui'] === true || process.env.CDP_ALLOW_UI === '1';
let out;

const refusal = refuse(cmd, flags, allowUi);
if (refusal) out = refusal;
else switch (cmd) {
  case undefined:
  case 'help':
    out = {
      ok: true,
      usage: [
        'allowed                            is the grant alive? checked with Chrome, never prompts',
        'ensure [--timeout ms] [--force]    attach once (idempotent); --force asks again after a no',
        'status                             the daemon\'s own state',
        'doctor                             state, recent events, and what to do next',
        'logs [n]                           the last n telemetry events (default 20)',
        'ping                               {port, product, protocol, pages}',
        'targets                            every page target: {id, title, url, scratch}',
        'eval [--target id | --url substr] [--wait] [--timeout ms] [--out file] <expression>',
        '                                   reads anywhere; a writing expression only in a scratch tab',
        'cookies --url substr [--target id] [--out jar] [--show-values]',
        '                                   curl cookie jar for a site they already have open',
        'open <url>                         a scratch tab in the background; never takes the focus',
        'close <targetId>                   a scratch tab this skill opened, and nothing else',
        'setFile --selector "css" <file...>  scratch tab only: point a file input at local files',
        'type --selector "css" <text>       scratch tab only: type into a field',
        'drop <file...> [--x n --y n]       scratch tab only: drop local files on the page',
        'activate <targetId>                TAKES THE SCREEN (--allow-ui): bring a tab to the front',
        'shot <file> [--url substr]         TAKES THE SCREEN (--allow-ui): forces a tab forward to render',
        'reconnect [--force]                re-dial after Chrome closed the socket',
        'stop [--force]                     close the daemon; --force when it holds a grant',
        'probe                              what discovery sees, without spending the grant',
      ],
      version: VERSION,
    };
    break;

  case 'start':
  case 'ensure':
    out = await ensure(Number(flags.timeout || 12000), !!flags.force);
    break;

  case 'allowed':
    out = await allowed();
    break;

  case 'status': {
    const probe = await pipeProbe(1000);
    const st = probe.state ?? readState();
    out = probe.alive
      ? { ok: true, running: true, ...st, verdict: verdict(st, true) }
      : { ok: false, running: false, lastState: st, verdict: verdict(st, false) };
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
    out = await call('ping', {}, { waitMs: 6000 });
    break;

  case 'targets':
    out = await call('targets');
    break;

  case 'cookies': {
    if (!flags.url && !flags.target) {
      out = {
        ok: false,
        error: 'cookies needs --url <site> or --target <id>: the jar is scoped to a tab they already have open',
        next: 'run "targets" to see which sites are open',
      };
      break;
    }
    const r = await call('cookies', { url: flags.url, targetId: flags.target });
    if (!r.ok) {
      out = r;
      break;
    }
    const jar = writeJar(flags.out || path.join(HOME, 'jar.txt'), r.result.cookies, r.result.site);
    out = {
      ok: true,
      site: r.result.site,
      jar,
      count: r.result.cookies.length,
      names: r.result.cookies.map((c) => c.name),
      note: 'values are in the jar, not in this output; replay with: curl -b <jar>',
    };
    if (flags['show-values']) {
      out.cookies = r.result.cookies;
      out.note = 'values printed because --show-values: this output now holds a live session';
    }
    break;
  }

  case 'reconnect':
    out = await call('reconnect', { force: !!flags.force }, { waitMs: 8000 });
    break;

  case 'eval': {
    const expression = rest.slice(1).join(' ');
    if (!expression) {
      out = { ok: false, error: 'eval needs an expression' };
      break;
    }
    out = await call('eval', {
      expression,
      url: flags.url,
      targetId: flags.target,
      wait: !!flags.wait,
      timeoutMs: Number(flags.timeout || 30000),
      allowUi,
    });
    if (out && out.ok && flags.out) out = saveValue(flags.out, out);
    break;
  }

  case 'open':
    out = await call('open', { url: rest[1], background: !flags.foreground, allowUi });
    break;

  case 'setFile': {
    const selector = flags.selector;
    const files = rest.slice(1);
    if (!selector || !files.length) {
      out = { ok: false, error: 'setFile needs --selector "css" and one or more file paths' };
      break;
    }
    out = await call('setFile', {
      selector,
      files,
      url: flags.url,
      targetId: flags.target,
      allowUi,
    });
    break;
  }

  case 'type': {
    const selector = flags.selector;
    const text = rest.slice(1).join(' ');
    if (!selector || !text) {
      out = { ok: false, error: 'type needs --selector "css" and the text to type' };
      break;
    }
    out = await call('type', {
      selector,
      text,
      clear: !flags.append,
      url: flags.url,
      targetId: flags.target,
      allowUi,
    });
    break;
  }

  case 'drop': {
    const files = rest.slice(1);
    if (!files.length) {
      out = { ok: false, error: 'drop needs one or more file paths' };
      break;
    }
    out = await call('drop', {
      files,
      x: Number(flags.x || 0),
      y: Number(flags.y || 0),
      url: flags.url,
      targetId: flags.target,
      allowUi,
    });
    break;
  }

  case 'close':
    out = await call('close', { targetId: rest[1], allowUi });
    break;

  case 'activate':
    out = await call('activate', { targetId: rest[1] });
    break;

  case 'shot':
    out = await call('screenshot', { path: rest[1], url: flags.url, targetId: flags.target }, { waitMs: 120000 });
    break;

  case 'stop':
    out = await stop(!!flags.force);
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
