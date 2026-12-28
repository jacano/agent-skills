#!/usr/bin/env node
/**
 * chrome-cdp daemon — holds the ONE external Chrome DevTools Protocol connection that
 * Chrome grants, and keeps it for as long as the browser runs.
 *
 * The problem this version fixes is not the protocol, it is the grant. Chrome asks a
 * person to allow remote debugging once per client, and every client that is dropped and
 * re-created is another question. So this daemon:
 *
 *   - is a singleton by construction (a named pipe two processes cannot both create),
 *     not by a pid file that a temp cleaner can delete behind a live daemon;
 *   - never abandons a socket that is still waiting for the Allow click: the client that
 *     opened the dialog is the client that receives the grant, so the click lands even if
 *     it comes a minute later;
 *   - dials only when asked (start/ensure/reconnect). No command, and no retry inside a
 *     command, ever opens a second client — which is what used to make Chrome ask again
 *     and again;
 *   - remembers a no: when the person declines or revokes, that browser run is not asked
 *     again unless the caller passes --force;
 *   - records every state transition in events.jsonl, so "it asked me again" has a
 *     timestamp, a port, a client count and a reason instead of a shrug.
 *
 * Usage:  node chrome-cdp/cdp-daemon.mjs            # discover the port, attach, serve
 *         CDP_PORT=9333 node chrome-cdp/cdp-daemon.mjs
 *         node chrome-cdp/cdp-daemon.mjs --probe    # what discovery finds, then exit
 *
 * Environment:
 *   CDP_PORT                 skip discovery, use this port
 *   CDP_HOME                 state directory (tests)
 *   CDP_ATTACH_WAIT_MS       how long a dial waits before reporting "waiting" (default 1500)
 *   CDP_PROMPT_COOLDOWN_MS   refuse a re-dial this soon after a failed one (default 15000)
 *   CDP_FORCE                1 = ask even if the person declined in this browser run
 *   CDP_IDLE_EXIT_MS         exit after this long disconnected (default 30 min)
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  VERSION,
  HOME,
  QUEUE,
  LOCK,
  DECLINED,
  SCRATCH,
  STATE,
  EVENTS,
  PIPE,
  ensureHome,
  readJson,
} from './cdp-paths.mjs';

const ATTACH_WAIT_MS = Number(process.env.CDP_ATTACH_WAIT_MS || 1500);
const PROMPT_COOLDOWN_MS = Number(process.env.CDP_PROMPT_COOLDOWN_MS || 15000);
const IDLE_EXIT_MS = Number(process.env.CDP_IDLE_EXIT_MS || 30 * 60 * 1000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// State and telemetry
// ---------------------------------------------------------------------------

let state = {
  version: VERSION,
  pid: process.pid,
  phase: 'starting',
  port: null,
  product: null,
  protocol: null,
  clients: 0,
  startedAt: new Date().toISOString(),
  attachedAt: null,
  waitingSince: null,
  lastError: null,
};

function writeState(patch = {}) {
  state = { ...state, ...patch, pid: process.pid, version: VERSION, ts: new Date().toISOString() };
  try {
    fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  } catch {}
}

/** Append one telemetry line. Rotates at 2 MB so a long-running daemon cannot fill a disk. */
function ev(name, detail = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ev: name, pid: process.pid, ...detail }) + '\n';
  try {
    const size = fs.existsSync(EVENTS) ? fs.statSync(EVENTS).size : 0;
    if (size > 2 * 1024 * 1024) fs.renameSync(EVENTS, `${EVENTS}.1`);
    fs.appendFileSync(EVENTS, line);
  } catch {}
}

function publicState() {
  return {
    ok: true,
    version: VERSION,
    pid: process.pid,
    phase: state.phase,
    attached: state.phase === 'attached',
    waiting: state.phase === 'waiting' || state.phase === 'handshaking',
    port: state.port,
    product: state.product,
    protocol: state.protocol,
    clients: state.clients,
    pages: state.pages ?? null,
    startedAt: state.startedAt,
    attachedAt: state.attachedAt,
    waitingSince: state.waitingSince,
    lastError: state.lastError,
    home: HOME,
  };
}

// ---------------------------------------------------------------------------
// Port discovery
// ---------------------------------------------------------------------------

/** Every TCP port a chrome process is listening on. Slow on Windows; last resort. */
function chromeListenPorts() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          'Get-NetTCPConnection -State Listen | ' +
            'Where-Object { $_.OwningProcess -in (Get-Process chrome -ErrorAction SilentlyContinue).Id } | ' +
            'Select-Object -ExpandProperty LocalPort -Unique',
        ],
        { encoding: 'utf8', timeout: 20000 },
      );
      return out.split(/\s+/).filter(Boolean).map(Number);
    }
    const out = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 20000 });
    return [
      ...new Set(
        out
          .split('\n')
          .filter((line) => /[Cc]hrome/.test(line))
          .map((line) => line.split(/\s+/)[8] || '')
          .map((addr) => Number((addr.match(/:(\d+)$/) || [])[1]))
          .filter(Boolean),
      ),
    ];
  } catch {
    return [];
  }
}

/**
 * The port Chrome wrote down itself, in the profile's DevToolsActivePort file, and the
 * browser path that goes with it (line 2, e.g. /devtools/browser/<guid>). Reading it costs
 * nothing; a scan guesses and every guess that lands on the DevTools port spends the grant,
 * so these come first.
 */
function declaredEntries() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const files = [];
  if (process.env.CDP_ACTIVE_PORT_FILE) {
    // Tests, and a browser whose profile lives somewhere this function does not know.
    files.push(process.env.CDP_ACTIVE_PORT_FILE);
  } else if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      files.push(path.join(local, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'));
      files.push(path.join(local, 'Chromium', 'User Data', 'DevToolsActivePort'));
      files.push(path.join(local, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'));
    }
  } else if (process.platform === 'darwin') {
    files.push(path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort'));
  } else {
    files.push(path.join(home, '.config', 'google-chrome', 'DevToolsActivePort'));
    files.push(path.join(home, '.config', 'chromium', 'DevToolsActivePort'));
  }
  const entries = [];
  const seen = new Set();
  for (const file of files) {
    try {
      const [first, second] = fs.readFileSync(file, 'utf8').split('\n');
      const portNumber = Number((first || '').trim());
      if (!(portNumber > 0) || seen.has(portNumber)) continue;
      seen.add(portNumber);
      const wsPath = (second || '').trim();
      entries.push({ port: portNumber, path: wsPath.startsWith('/') ? wsPath : null });
    } catch {}
  }
  return entries;
}

function declaredPorts() {
  return declaredEntries().map((e) => e.port);
}

/** The browser run a websocket URL belongs to; Chrome mints a new GUID every time it starts. */
function browserRun(url) {
  return (url.match(/\/devtools\/browser\/([^/?#]+)/) || [])[1] ?? null;
}

/** Is something listening there? A TCP connect spends nothing; a DevTools connect spends the grant. */
function tcpOpen(p) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: p });
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      resolve(value);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    setTimeout(() => done(false), 1200);
  });
}

/**
 * Two shapes of endpoint serve the same protocol:
 *   - a launched --remote-debugging-port answers HTTP /json/version with a websocket URL
 *     that carries a GUID; connect to exactly that URL.
 *   - the chrome://inspect box answers 404 to every HTTP path, so the URL comes from the
 *     DevToolsActivePort file Chrome wrote (line 2), or, when that is missing, the bare
 *     ws://host:port/devtools/browser.
 */
async function browserWsUrl(p, pathHint = null) {
  try {
    const r = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) {
      const body = await r.json();
      if (body && typeof body.webSocketDebuggerUrl === 'string') return body.webSocketDebuggerUrl;
    }
  } catch {}
  if (pathHint) return `ws://127.0.0.1:${p}${pathHint}`;
  return `ws://127.0.0.1:${p}/devtools/browser`;
}

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

let ws = null;
let port = null;
let product = null;
let protocol = null;
let attached = false;
let seq = 0;
let clients = 0;
let lastClientAt = 0;
let lastFailure = null;
let lastFailureKind = null;
let lastFailureAt = 0;
let lastCommandAt = Date.now();
/** Settles once the last closed socket has been classified: declined, or Chrome gone. */
let classified = Promise.resolve();
const pending = new Map();

function waitingHint() {
  return (
    'Chrome is waiting for the person to allow remote debugging. The daemon is holding that ' +
    'socket open, so the click will land on it: do not run start again, and do not open a ' +
    'second client.'
  );
}

/**
 * Node's websocket gives up on an unanswered handshake after 300 s. Chrome does not answer the
 * handshake until the person clicks, so that limit drops the socket their click belongs to.
 * Node does not export undici's Agent, but the global dispatcher is one (or subclasses it).
 */
function patientOptions() {
  try {
    const Agent = globalThis[Symbol.for('undici.globalDispatcher.1')].constructor;
    return { dispatcher: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) };
  } catch {
    ev('dial.impatient', { node: process.version });
    return undefined;
  }
}

/**
 * Dial one port and find out what it is, without giving up on a socket that is merely
 * unanswered. An open socket that has not answered Browser.getVersion yet is Chrome showing
 * its Allow dialog; closing it there would throw away the grant the click is about to give.
 */
const DECLINED_TEXT =
  'the person declined or revoked remote debugging in this Chrome run, so it was not asked again';

async function dial(p, pathHint = null, force = false) {
  if (ws) return { ok: false, reason: 'waiting', port: p };

  const url = await browserWsUrl(p, pathHint);
  const run = browserRun(url);
  if (run && !force && readJson(DECLINED)?.run === run) {
    ev('dial.withheld', { port: p, run });
    return { ok: false, reason: 'declined', detail: DECLINED_TEXT };
  }
  let sock;
  try {
    sock = new WebSocket(url, patientOptions());
  } catch (e) {
    return { ok: false, reason: 'refused', detail: e?.message || 'could not open a websocket' };
  }

  ws = sock;
  clients += 1;
  lastClientAt = Date.now();
  ev('ws.connect', { port: p, clients, url });
  writeState({ phase: 'connecting', port: p, clients, waitingSince: null, lastError: null });

  const started = Date.now();

  const outcome = await new Promise((resolve) => {
    let settled = false;
    const settle = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };

    sock.addEventListener('open', () => {
      if (ws !== sock) return;
      ev('ws.open', { port: p, ms: Date.now() - started });
      writeState({ phase: 'handshaking', port: p });
      try {
        sock.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
      } catch {}
    });

    sock.addEventListener('message', (m) => {
      if (ws !== sock) return;
      let d;
      try {
        d = JSON.parse(m.data);
      } catch {
        return;
      }
      if (!attached) {
        if (d.id !== 1 || !d.result) return;
        attached = true;
        port = p;
        product = d.result.product ?? null;
        protocol = d.result.protocolVersion ?? null;
        lastFailure = null;
        fs.rmSync(DECLINED, { force: true });
        writeState({
          phase: 'attached',
          port,
          product,
          protocol,
          clients,
          attachedAt: new Date().toISOString(),
          waitingSince: null,
          lastError: null,
        });
        ev('attach.ok', { port, product, protocol, totalMs: Date.now() - started, clients });
        settle({ ok: true, port, product });
        return;
      }
      if (!d.id) return;
      const entry = pending.get(d.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(d.id);
      if (d.error) entry.reject(new Error(JSON.stringify(d.error)));
      else entry.resolve(d.result);
    });

    sock.addEventListener('error', () => {
      if (ws !== sock || attached) return;
      ev('ws.error', { port: p }); // `close` always follows, and settles
    });

    sock.addEventListener('close', (e) => {
      if (ws !== sock) return;
      const wasAttached = attached;
      onSocketClosed(e, p, wasAttached, run);
      settle({
        ok: false,
        reason: wasAttached ? 'closed' : 'refused',
        detail: `closed ${e?.code ?? '?'}${e?.reason ? ' ' + e.reason : ''}`,
      });
    });

    setTimeout(() => {
      if (settled || attached || ws !== sock) return;
      // Chrome is showing its dialog and nobody has answered yet. Keep the socket: this is
      // the client the grant will be handed to. Merely report the wait upward.
      writeState({ phase: 'waiting', port: p, waitingSince: new Date().toISOString() });
      ev('attach.waiting', { port: p, waitedMs: Date.now() - started });
      settle({ ok: false, reason: 'waiting', port: p });
    }, ATTACH_WAIT_MS);
  });

  if (outcome.ok || outcome.reason === 'waiting') return outcome;

  if (ws === sock) {
    ws = null;
    attached = false;
    try {
      sock.close();
    } catch {}
  }
  return outcome;
}

/** The socket closed, before or after a successful attach. Say so once, and stop. */
function onSocketClosed(e, p, wasAttached, run) {
  ev('ws.close', { port: p, code: e?.code ?? null, reason: e?.reason || '', wasAttached, clients });
  ws = null;
  attached = false;
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error('the connection to Chrome closed'));
  }
  pending.clear();
  lastFailure = wasAttached
    ? `Chrome closed the debugging connection (code ${e?.code ?? '?'}) — it normally means Chrome restarted or the person took the permission back`
    : `the connection was closed before Chrome answered (code ${e?.code ?? '?'})`;
  lastFailureKind = wasAttached ? 'closed' : 'refused';
  lastFailureAt = Date.now();
  writeState({ phase: 'disconnected', lastError: lastFailure });
  classified = classifyClose(p, run, wasAttached);
  if (wasAttached) {
    console.error(
      '\n[chrome-cdp] Chrome closed the debugging connection. In the browser open\n' +
        'chrome://inspect/#remote-debugging, uncheck "Allow remote debugging for this browser\n' +
        'instance", wait a second, check it again, then run: node chrome-cdp/cdp.mjs ensure\n',
    );
  }
}

/**
 * A socket closed by a Chrome that is still listening was closed by the person: Cancel on the
 * dialog, or the permission taken back. A Chrome that quit stops listening, and comes back
 * under another GUID, so mistaking one for the other cannot block the next run.
 */
async function classifyClose(p, run, wasAttached) {
  await sleep(400);
  if (!(await tcpOpen(p))) {
    lastFailureKind = 'closed';
    return;
  }
  if (!run) return;
  lastFailure = DECLINED_TEXT;
  lastFailureKind = 'declined';
  try {
    fs.writeFileSync(DECLINED, JSON.stringify({ run, at: new Date().toISOString(), wasAttached }));
  } catch {}
  ev('attach.declined', { port: p, run, wasAttached });
  if (!ws) writeState({ phase: 'declined', lastError: lastFailure });
}

async function attach({ force = false } = {}) {
  await classified;
  if (attached) return { ok: true, already: true, port, product };
  if (ws) return { ok: false, reason: 'waiting', port: state.port };

  const forced = Number(process.env.CDP_PORT || 0);
  let entries = forced ? [{ port: forced, path: null }] : declaredEntries();
  let fromScan = false;
  if (!entries.length) {
    entries = chromeListenPorts().map((p) => ({ port: p, path: null }));
    fromScan = true;
  }
  if (!entries.length) {
    lastFailure = 'no Chrome process is listening on any TCP port';
    lastFailureKind = 'refused';
    writeState({ phase: 'failed', lastError: lastFailure });
    ev('attach.fail', { reason: 'no-port' });
    return { ok: false, reason: 'no-port', detail: lastFailure };
  }

  ev('attach.begin', { candidates: entries.map((e) => e.port), fromScan, forced: !!forced });
  writeState({ phase: 'connecting', candidates: entries.map((e) => e.port) });

  const failures = [];
  let dialled = false;
  for (const entry of entries) {
    // A port file outlives its Chrome. Nothing listening means no dialog, and no client.
    if (!(await tcpOpen(entry.port))) {
      failures.push(`${entry.port}: nothing listening`);
      continue;
    }
    const r = await dial(entry.port, entry.path, force);
    if (r.ok || r.reason === 'waiting') return r;
    await classified;
    if (r.reason === 'declined' || lastFailureKind === 'declined') {
      lastFailureKind = 'declined';
      lastFailure = DECLINED_TEXT;
      writeState({ phase: 'declined', port: entry.port, lastError: lastFailure });
      return { ok: false, reason: 'declined', detail: lastFailure };
    }
    dialled = true;
    failures.push(`${entry.port}: ${r.detail || r.reason}`);
  }

  lastFailure =
    'No listener on these ports speaks the DevTools protocol: ' + failures.join('; ');
  lastFailureKind = dialled ? 'refused' : 'closed';
  lastFailureAt = Date.now();
  writeState({ phase: 'failed', lastError: lastFailure });
  ev('attach.fail', { reason: 'refused', failures });
  return { ok: false, reason: 'refused', detail: lastFailure };
}

/** A re-dial is a new client and therefore a new Allow dialog; make the caller mean it. */
async function reconnect({ force = false } = {}) {
  await classified;
  if (attached) return { ok: true, already: true, port, product };
  if (ws) return { ok: false, reason: 'waiting', port: state.port };
  // Chrome closing an established socket is a restart, not a mistake: redial at once. A
  // refused dial is different — repeating it in a loop is the behaviour that made Chrome
  // ask again and again, so that one waits out the cooldown.
  const since = lastFailureAt ? Date.now() - lastFailureAt : Infinity;
  if (!force && lastFailureKind === 'refused' && since < PROMPT_COOLDOWN_MS) {
    return { ok: false, reason: 'cooldown', retryInMs: PROMPT_COOLDOWN_MS - since, detail: lastFailure };
  }
  ev('reconnect', { force, lastFailureKind });
  return attach({ force });
}

// ---------------------------------------------------------------------------
// Protocol helpers
// ---------------------------------------------------------------------------

function send(method, params = {}, sessionId, timeoutMs = 30000) {
  if (!attached || !ws) return Promise.reject(new Error(notAttached()));
  const id = ++seq;
  const msg = { id, method, params };
  if (sessionId) msg.sessionId = sessionId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, method });
    ws.send(JSON.stringify(msg));
  });
}

function notAttached() {
  if (ws) return waitingHint();
  if (state.phase === 'declined') return DECLINED_TEXT;
  return `not attached to Chrome (${state.phase}); run ensure once`;
}

/** Ask Chrome something over the held socket: the only proof that the grant still stands. */
async function isLive() {
  if (!attached) return false;
  return send('Browser.getVersion', {}, undefined, 500).then(() => true, () => false);
}

async function pages() {
  const { targetInfos } = await send('Target.getTargets');
  return targetInfos.filter((t) => t.type === 'page');
}

async function pickTarget({ targetId, url } = {}) {
  if (targetId) return targetId;
  const list = await pages();
  if (!list.length) throw new Error('no page targets');
  if (url) {
    const hit = list.find((t) => (t.url || '').includes(url) || (t.title || '').includes(url));
    if (!hit) throw new Error(`no page matching "${url}"; open: ${list.map((t) => t.url).join(', ')}`);
    return hit.targetId;
  }
  return list[0].targetId;
}

/** Attach to a page, run fn with its session, detach. Attaching is cheap and idempotent. */
async function withSession(targetId, fn) {
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  try {
    return await fn(sessionId);
  } finally {
    await send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Scratch tabs: theirs are read, these are worked in — and closed
// ---------------------------------------------------------------------------

/**
 * Expressions that do not read: the ways an eval changes the page under the person. A
 * guardrail, not a sandbox — eval runs arbitrary JS — but it catches the reflex to "just
 * click it" or "just navigate there" while the tab belongs to them.
 */
const WRITE_PATTERNS = [
  [/\blocation\s*\.\s*(?:href|search|hash|pathname)\s*=(?!=)/, 'change the address'],
  [/\blocation\s*=(?!=)/, 'change the address'],
  [/\blocation\s*\.\s*(?:assign|replace)\s*\(/, 'navigate'],
  [/\bwindow\s*\.\s*open\s*\(/, 'open a window'],
  [/\bhistory\s*\.\s*(?:pushState|replaceState|back|forward|go)\s*\(/, 'change the history'],
  [/\bdocument\s*\.\s*write(?:ln)?\s*\(/, 'rewrite the document'],
  [/\.\s*submit\s*\(/, 'submit a form'],
  [/\.\s*click\s*\(/, 'click an element'],
  [/\bmethod\s*:\s*['"`](?:post|put|patch|delete)\b/i, 'send a write request'],
  [/\.\s*open\s*\(\s*['"`](?:POST|PUT|PATCH|DELETE)\b/, 'send a write request'],
];

function looksLikeWrite(expression) {
  for (const [pattern, what] of WRITE_PATTERNS) if (pattern.test(expression)) return what;
  return null;
}

/** The tabs this skill opened: the only ones a write may touch and a close may end. */
function scratchIds() {
  return new Set(Object.keys(readJson(SCRATCH, { ids: {} })?.ids || {}));
}

function markScratch(targetId, open) {
  const ids = readJson(SCRATCH, { ids: {} })?.ids || {};
  if (open) ids[targetId] = new Date().toISOString();
  else delete ids[targetId];
  try {
    fs.writeFileSync(SCRATCH, JSON.stringify({ ids }, null, 2));
  } catch {}
}

/** A closed tab keeps its id in the file; only a live page target counts as scratch. */
async function isScratch(targetId) {
  if (!scratchIds().has(targetId)) return false;
  const live = new Set((await pages()).map((t) => t.targetId));
  if (live.has(targetId)) return true;
  markScratch(targetId, false);
  return false;
}

async function requireScratch({ targetId, url, allowUi, doing }) {
  const id = await pickTarget({ targetId, url });
  if (!allowUi && !(await isScratch(id))) {
    throw new Error(
      `refusing to ${doing} in ${id}: that tab is theirs and stays as it is. Do the work in a ` +
        'scratch tab ("open <url>"), and read this one with eval',
    );
  }
  return id;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const commands = {
  async status() {
    return publicState();
  },

  async ping() {
    if (!attached) return { ...publicState(), ok: false, hint: notAttached() };
    const v = await send('Browser.getVersion');
    const list = await pages();
    state.pages = list.length;
    return { port, product: v.product, protocol: v.protocolVersion, pages: list.length, phase: state.phase, clients };
  },

  async targets() {
    const ids = scratchIds();
    return (await pages()).map((t) => ({
      id: t.targetId,
      title: t.title,
      url: t.url,
      scratch: ids.has(t.targetId),
    }));
  },

  /**
   * The session as data: Chrome's own cookie store for the site of a tab they already have
   * open, so the caller can replay the API with curl instead of driving the page. Reading
   * cookies touches no tab and moves no focus; the jar, scoped to that host and its parent
   * domains, is the credential the rest of the task needs.
   */
  async cookies({ targetId, url } = {}) {
    const id = await pickTarget({ targetId, url });
    const page = (await pages()).find((t) => t.targetId === id);
    let host;
    try {
      host = new URL(page?.url || '').hostname.toLowerCase();
    } catch {}
    if (!host) throw new Error(`cannot tell which site that tab is on (${page?.url || id})`);
    const { cookies: all } = await send('Storage.getCookies');
    const hit = (all || []).filter((c) => {
      const domain = String(c.domain || '').replace(/^\./, '').toLowerCase();
      return domain && (host === domain || host.endsWith('.' + domain));
    });
    return {
      site: host,
      targetId: id,
      cookies: hit.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        expires: typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : 0,
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
      })),
    };
  },

  async ensure() {
    return reconnect({ force: false });
  },

  async reconnect(args = {}) {
    return reconnect({ force: !!args.force });
  },

  async open({ url, background = true, allowUi = false }) {
    if (!url) throw new Error('open needs a url');
    // A scratch tab is background by definition: the person's focus is not a resource this
    // skill spends. Only --allow-ui can ask for a foreground tab, because they asked.
    const { targetId } = await send('Target.createTarget', { url, background: allowUi ? background : true });
    markScratch(targetId, true);
    return { targetId, url, scratch: true, activated: false };
  },

  async close({ targetId, allowUi = false }) {
    if (!targetId) throw new Error('close needs a targetId');
    const id = await requireScratch({ targetId, allowUi, doing: 'close a tab' });
    await send('Target.closeTarget', { targetId: id });
    markScratch(id, false);
    return { closed: id };
  },

  async activate({ targetId }) {
    if (!targetId) throw new Error('activate needs a targetId');
    await send('Target.activateTarget', { targetId });
    return { activated: targetId };
  },

  async eval({ expression, targetId, url, wait = false, timeoutMs = 30000, allowUi = false }) {
    if (!expression) throw new Error('eval needs an expression');
    // No fallback to pages[0]: an expression runs where it is written, and the first tab is
    // rarely the one meant. The caller names the target it read.
    if (!targetId && !url) {
      throw new Error('eval needs the tab to read: --target <id> or --url <substring>');
    }
    const id = await pickTarget({ targetId, url });
    if (!allowUi) {
      const what = looksLikeWrite(expression);
      if (what && !(await isScratch(id))) {
        throw new Error(
          `refusing to ${what} in ${id}: that tab is theirs and stays as it is. Read it, or ` +
            'do the work in a scratch tab ("open <url>")',
        );
      }
    }
    return withSession(id, async (sessionId) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const r = await send(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true, userGesture: true },
          sessionId,
          // A page expression can legitimately outlive the default: the caller's own
          // deadline is the one that should decide, not an inner 30 s cap that turns a
          // slow-but-correct script into a timeout.
          Math.max(timeoutMs, 30000) + 5000,
        );
        if (r.exceptionDetails) {
          const d = r.exceptionDetails;
          throw new Error(d.exception?.description || d.text || 'evaluation failed');
        }
        const value = r.result?.value;
        if (!wait || value) return value;
        if (Date.now() > deadline) return value ?? null;
        await sleep(300);
      }
    });
  },

  /**
   * Point a file input at local files with DOM.setFileInputFiles — the protocol's own
   * way of filling a picker, so a page that blocks fetches to the local host (CSP,
   * Private Network Access) can still be handed a file without a native dialog.
   */
  async setFile({ targetId, url, selector, files, allowUi = false }) {
    if (!selector) throw new Error('setFile needs a selector');
    const list = (Array.isArray(files) ? files : [files]).filter(Boolean);
    if (!list.length) throw new Error('setFile needs at least one file path');
    const id = await requireScratch({ targetId, url, allowUi, doing: 'set a file input' });
    return withSession(id, async (sessionId) => {
      await send('DOM.enable', {}, sessionId);
      const doc = await send('DOM.getDocument', { depth: -1, pierce: true }, sessionId);
      const found = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector }, sessionId);
      if (!found?.nodeId) throw new Error(`no element matches ${selector}`);
      await send('DOM.setFileInputFiles', { nodeId: found.nodeId, files: list }, sessionId);
      return { nodeId: found.nodeId, selector, files: list };
    });
  },

  /**
   * Type into a field the way a person does — focus it, select what is there, then
   * Input.insertText. Social/media editors (YouTube Studio's title and description)
   * ignore text assigned to the DOM or delivered with execCommand/paste events; they
   * listen on the real input pipeline, which is what this goes through.
   */
  async type({ targetId, url, selector, text, clear = true, allowUi = false }) {
    if (!selector) throw new Error('type needs a selector');
    if (typeof text !== 'string') throw new Error('type needs text');
    const id = await requireScratch({ targetId, url, allowUi, doing: 'type into a field' });
    return withSession(id, async (sessionId) => {
      const focus = `(function(){const el=document.querySelector(${JSON.stringify(selector)});
        if(!el) return 'missing'; el.focus();
        ${clear ? `const r=document.createRange(); r.selectNodeContents(el);
        const s=getSelection(); s.removeAllRanges(); s.addRange(r);` : ''}
        return 'ok';})()`;
      const r = await send('Runtime.evaluate', { expression: focus, returnByValue: true }, sessionId);
      const state = r.result?.value;
      if (state !== 'ok') throw new Error(`no element matches ${selector}`);
      await send('Input.insertText', { text }, sessionId);
      return { selector, inserted: text.length };
    });
  },

  /**
   * Drop real local files on a point, the way a person drags them in. Chrome's own
   * Input.dispatchDragEvent carries the paths, so the page receives a genuine drop
   * with a real File — unlike a File built in JS, which cannot hold local bytes.
   */
  async drop({ targetId, url, x = 0, y = 0, files, allowUi = false }) {
    const list = (Array.isArray(files) ? files : [files]).filter(Boolean);
    if (!list.length) throw new Error('drop needs at least one file path');
    const id = await requireScratch({ targetId, url, allowUi, doing: 'drop files' });
    return withSession(id, async (sessionId) => {
      const data = { items: [], files: list, dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await send('Input.dispatchDragEvent', { type, x, y, data }, sessionId);
      }
      return { files: list, x, y };
    });
  },

  async screenshot({ targetId, url, path: file, format = 'png' }) {
    if (!file) throw new Error('screenshot needs a path');
    const id = await pickTarget({ targetId, url });
    return withSession(id, async (sessionId) => {
      // A background tab is not being rasterised, so the capture never completes. Bringing
      // the tab to the front is the fix; say so, because it takes the person's focus.
      await send('Target.activateTarget', { targetId: id }).catch(() => {});
      await send('Page.enable', {}, sessionId).catch(() => {});
      await send('Page.bringToFront', {}, sessionId).catch(() => {});
      await sleep(400);
      let data;
      try {
        ({ data } = await send('Page.captureScreenshot', { format }, sessionId, 15000));
      } catch {
        await sleep(1000);
        ({ data } = await send('Page.captureScreenshot', { format }, sessionId, 15000));
      }
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return { path: path.resolve(file), bytes: fs.statSync(file).size, broughtToFront: true };
    });
  },

  async shutdown() {
    setTimeout(() => {
      ev('daemon.stop', { reason: 'shutdown command' });
      process.exit(0);
    }, 150);
    return { stopping: true, pid: process.pid };
  },
};

// ---------------------------------------------------------------------------
// The singleton, and the queue
// ---------------------------------------------------------------------------

async function listenPipe() {
  // A unix socket is a file: unlinking it under a live daemon would let a second one start.
  if (process.platform !== 'win32') {
    const owned = await new Promise((resolve) => {
      const sock = net.connect(PIPE);
      sock.once('connect', () => resolve(true));
      sock.once('error', () => resolve(false));
      sock.once('connect', () => sock.destroy());
    });
    if (owned) return { ok: false, code: 'EADDRINUSE', detail: 'another daemon answers on the socket' };
  }
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      try {
        fs.unlinkSync(PIPE);
      } catch {}
    }
    const server = net.createServer(async (sock) => {
      sock.on('error', () => {}); // a caller that hung up must not take the grant with it
      const live = await isLive();
      sock.end(JSON.stringify({ ...publicState(), live }) + '\n');
    });
    server.once('error', (e) => resolve({ ok: false, code: e.code, detail: e.message }));
    server.listen(PIPE, () => resolve({ ok: true, server }));
  });
}

function cleanup() {
  try {
    if (fs.existsSync(LOCK) && readJson(LOCK, {})?.pid === process.pid) fs.unlinkSync(LOCK);
  } catch {}
  try {
    if (process.platform !== 'win32') fs.unlinkSync(PIPE);
  } catch {}
}

async function serve() {
  for (;;) {
    let files = [];
    try {
      files = fs.readdirSync(QUEUE).filter((f) => f.endsWith('.req.json')).sort();
    } catch {}

    for (const name of files) {
      const reqFile = path.join(QUEUE, name);
      let req;
      try {
        req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
      } catch {
        continue; // half-written; the client will not be waiting on it yet
      }
      try {
        fs.unlinkSync(reqFile);
      } catch {}

      lastCommandAt = Date.now();
      const reply = { id: req.id, ok: false };
      try {
        const fn = commands[req.cmd];
        if (!fn) throw new Error(`unknown command "${req.cmd}"; known: ${Object.keys(commands).join(', ')}`);
        reply.result = await fn(req.args || {});
        reply.ok = true;
        ev('cmd', { cmd: req.cmd });
      } catch (e) {
        reply.error = e?.message || String(e);
        if (req.cmd !== 'eval') ev('cmd.fail', { cmd: req.cmd, error: reply.error });
      }
      try {
        fs.writeFileSync(path.join(QUEUE, `${req.id}.res.json`), JSON.stringify(reply, null, 2));
      } catch {}
    }

    // Nothing to drive and Chrome is gone: do not sit here as a zombie that blocks the next
    // start with a live pipe. Exit and let the next ensure spawn a fresh daemon. A socket
    // that is still waiting for the click is not nothing: leaving would waste the dialog.
    if (!attached && !ws && Date.now() - lastCommandAt > IDLE_EXIT_MS) {
      ev('daemon.stop', { reason: 'idle' });
      break;
    }

    await sleep(100);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  // A missing global is the one failure that looks like a Chrome problem and is not.
  if (typeof WebSocket !== 'function') {
    console.error(
      `[chrome-cdp] this Node is ${process.version}, and it has no WebSocket global.\n` +
        'The daemon speaks the DevTools protocol over WebSocket, which Node has from 22 on.\n' +
        'Install a current Node, or start the daemon with one first on the path.',
    );
    process.exit(2);
  }

  const probeOnly = process.argv.includes('--probe');
  const declared = process.env.CDP_PORT ? [] : declaredPorts();
  const ports = process.env.CDP_PORT ? [Number(process.env.CDP_PORT)] : [...new Set([...declared, ...chromeListenPorts()])];

  if (probeOnly) {
    console.log(JSON.stringify({ ports, home: HOME }, null, 2));
    if (!ports.length) {
      console.log('  no port: no chrome process is listening, or discovery cannot see it');
      return;
    }
    // A DevTools probe is a client, and that spends the one grant the daemon needs. When
    // Chrome named its port, check only that the port is up and leave the grant alone.
    if (declared.length) {
      for (const p of declared) {
        const open = await tcpOpen(p);
        console.log(
          `  ${p}: named by Chrome in DevToolsActivePort, ${open ? 'listening' : 'not listening'}` +
            ' (not a DevTools probe: that spends the grant)',
        );
      }
      return;
    }
    for (const p of ports) {
      console.log(`  ${p}: listening=${await tcpOpen(p)} (a DevTools probe here would be a client)`);
    }
    return;
  }

  ensureHome();

  // The process is the grant: an unexpected error is a line in the log, not a new dialog.
  process.on('uncaughtException', (e) => ev('daemon.error', { error: e?.stack || String(e) }));
  process.on('unhandledRejection', (e) => ev('daemon.error', { error: e?.stack || String(e) }));

  const pipe = await listenPipe();
  if (!pipe.ok) {
    // Another daemon owns the pipe. Never a second client.
    console.error(`[chrome-cdp] another daemon is already running (${pipe.code}); not starting a second one`);
    process.exit(0);
  }

  fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, version: VERSION, startedAt: new Date().toISOString() }));
  writeState({ phase: 'starting' });
  ev('daemon.start', { version: VERSION, node: process.version });

  const r = await attach({ force: process.env.CDP_FORCE === '1' });
  if (r.ok) {
    console.log(`[chrome-cdp] attached on port ${r.port}: ${r.product ?? '?'}`);
  } else if (r.reason === 'waiting') {
    console.log('[chrome-cdp] Chrome is asking the person to allow remote debugging; holding the socket open');
  } else {
    console.error(`[chrome-cdp] attach failed (${r.reason}): ${r.detail}`);
    if (r.reason === 'refused') {
      console.error(
        '[chrome-cdp] Check, once, in the browser: chrome://inspect/#remote-debugging →\n' +
          '"Allow remote debugging for this browser instance". Then run ensure again.',
      );
    }
  }

  setInterval(() => writeState({}), 2000);

  const bye = () => {
    ev('daemon.stop', { reason: 'signal' });
    cleanup();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  process.on('exit', cleanup);

  await serve();
  cleanup();
  process.exit(0);
}

main().catch((e) => {
  console.error('[chrome-cdp] fatal: ' + (e?.stack || e?.message || e));
  process.exit(1);
});
