#!/usr/bin/env node
/**
 * chrome-cdp daemon: holds the one DevTools connection to the person's Chrome.
 *
 * Chrome shows an Allow dialog for every new connection, so this process opens one and keeps
 * it. Only `ensure` dials. A connection that waits for the click is never dropped, because the
 * grant goes to the connection that asked.
 *
 * Started by `cdp.mjs ensure`. CDP_PORT skips discovery.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { VERSION, HOME, DECLINED, PIPE } from './cdp-paths.mjs';

const DIAL_WAIT_MS = 1500;
const IDLE_EXIT_MS = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (text) => console.error(`${new Date().toISOString()} ${text}`);

/** phase: idle | waiting | attached | declined | failed | disconnected */
const state = { phase: 'idle', product: null, dialogs: 0, error: null };
let ws = null;
let seq = 0;
let lastUsed = Date.now();
const pending = new Map();
/** Session id -> who wants its events. Only `traffic` does. */
const listeners = new Map();
/** Tabs this daemon opened: the only ones it may change or close. */
const ours = new Set();

// --- Finding Chrome ---------------------------------------------------------

/** Chrome writes its debugging port and path in the profile. Guessing ports would cost dialogs. */
function endpoints() {
  if (process.env.CDP_PORT) return [{ port: Number(process.env.CDP_PORT), path: null }];
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const dirs = {
    win32: [path.join(local, 'Google', 'Chrome', 'User Data')],
    darwin: [path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')],
  }[process.platform] ?? [path.join(home, '.config', 'google-chrome'), path.join(home, '.config', 'chromium')];
  const found = [];
  for (const dir of dirs) {
    try {
      const [port, wsPath] = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n');
      if (Number(port) > 0) found.push({ port: Number(port), path: wsPath?.trim() || null });
    } catch {}
  }
  return found;
}

/** A TCP connect shows no dialog; a DevTools connect does. */
function listening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => (sock.destroy(), resolve(v));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(1200, () => done(false));
  });
}

async function socketUrl({ port, path: wsPath }) {
  if (wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) return (await r.json()).webSocketDebuggerUrl;
  } catch {}
  return `ws://127.0.0.1:${port}/devtools/browser`;
}

/** Node drops an unanswered handshake after 300 s, and with it the click. Wait for ever. */
function patient() {
  try {
    const Agent = globalThis[Symbol.for('undici.globalDispatcher.1')].constructor;
    return { dispatcher: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) };
  } catch {
    return undefined;
  }
}

// --- The connection ---------------------------------------------------------

function set(phase, error = null) {
  Object.assign(state, { phase, error });
  log(phase + (error ? `: ${error}` : ''));
}

function declinedRun() {
  try {
    return JSON.parse(fs.readFileSync(DECLINED, 'utf8')).run;
  } catch {
    return null;
  }
}

const NO = 'the person declined or took back remote debugging in this Chrome run';

let dialling = null;
/** Attach, once. Callers that arrive together share one dial, so they share one dialog. */
function ensure({ force = false } = {}) {
  if (ws) return Promise.resolve();
  dialling ??= dial(force).finally(() => (dialling = null));
  return dialling;
}

async function dial(force) {
  const found = endpoints();
  let target = null;
  for (const e of found) if (!target && (await listening(e.port))) target = e;
  if (!target) {
    return set(
      'failed',
      found.length
        ? `port ${found[0].port} is in DevToolsActivePort but nothing listens there: Chrome was closed or restarted`
        : 'no DevToolsActivePort: Chrome is not running, or remote debugging is off for this browser instance',
    );
  }

  const url = await socketUrl(target);
  // Chrome mints a new id each time it starts, so a no lasts exactly one run.
  const run = url.split('/devtools/browser/')[1] || `port-${target.port}`;
  if (!force && declinedRun() === run) return set('declined', NO);

  const sock = new WebSocket(url, patient());
  ws = sock;
  state.dialogs += 1;
  set('waiting');

  await new Promise((settle) => {
    setTimeout(settle, DIAL_WAIT_MS);
    sock.onopen = () => sock.send(JSON.stringify({ id: 0, method: 'Browser.getVersion' }));
    sock.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id === 0 && d.result) {
        state.product = d.result.product;
        fs.rmSync(DECLINED, { force: true });
        set('attached');
        settle();
      }
      if (d.method) return listeners.get(d.sessionId)?.(d.method, d.params);
      const call = pending.get(d.id);
      if (!call) return;
      pending.delete(d.id);
      clearTimeout(call.timer);
      if (d.error) call.reject(new Error(d.error.message));
      else call.resolve(d.result);
    };
    sock.onclose = async () => {
      ws = null;
      ours.clear();
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error('Chrome closed the connection'));
      }
      pending.clear();
      set('disconnected', 'Chrome closed the connection');
      // Still listening means a person closed it (Cancel, or permission taken back). A Chrome
      // that quit stops listening.
      await sleep(400);
      if (!ws && (await listening(target.port))) {
        fs.writeFileSync(DECLINED, JSON.stringify({ run }));
        set('declined', NO);
      }
      settle();
    };
  });
}

function send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
  if (state.phase !== 'attached') {
    const why = state.phase === 'waiting' ? 'waiting for the person to click Allow in Chrome' : state.error || state.phase;
    return Promise.reject(new Error(`not attached: ${why}`));
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => (pending.delete(id), reject(new Error(`timeout: ${method}`))), timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

// --- Reading ----------------------------------------------------------------

/**
 * Run an expression in a tab. In a tab that is not ours, throwOnSideEffect makes Chrome itself
 * stop anything that could change the page. No tab gets a user gesture, so none opens a popup.
 */
async function evaluate(id, expression, timeoutMs = 30000) {
  const { sessionId } = await send('Target.attachToTarget', { targetId: id, flatten: true });
  try {
    const params = { expression, returnByValue: true, awaitPromise: true, throwOnSideEffect: !ours.has(id) };
    const { result, exceptionDetails: bad } = await send('Runtime.evaluate', params, sessionId, timeoutMs);
    if (!bad) return result?.value ?? null;
    const text = bad.exception?.description || bad.text;
    if (/side.effect/i.test(text)) throw new Error('that is their tab, so it is read-only: open the page with "open <url>" and work there');
    throw new Error(text);
  } finally {
    send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

const PAGE = `({ title: document.title, url: location.href, ready: document.readyState === 'complete',
  text: document.body ? document.body.innerText : '' })`;

/** Open a tab behind the one they are using. */
async function openTab(url) {
  const { targetId } = await send('Target.createTarget', { url, background: true });
  ours.add(targetId);
  return targetId;
}

async function closeTab(id) {
  await send('Target.closeTarget', { targetId: id });
  ours.delete(id);
}

/** Loaded, and the text has stopped changing. At the deadline, whatever is there. */
async function settled(id, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last = null;
  let error = null;
  while (Date.now() < end) {
    try {
      const page = await evaluate(id, PAGE, Math.max(end - Date.now(), 1000));
      if (page.ready && page.text && page.text === last?.text) return { ...page, ready: true };
      last = page;
    } catch (e) {
      error = e; // the page navigated under the read
    }
    await sleep(500);
  }
  if (!last) throw error ?? new Error('the page did not load');
  return { ...last, ready: false };
}

const commands = {
  /** Is Chrome listening? A TCP connect only: no client, no dialog, nothing to click. */
  async probe() {
    const found = endpoints();
    let live = null;
    for (const e of found) if (!live && (await listening(e.port))) live = e;
    return {
      endpoint: live ? { port: live.port, source: process.env.CDP_PORT ? 'CDP_PORT' : 'DevToolsActivePort' } : null,
      ports: found.map((e) => e.port),
    };
  },

  async status() {
    const live = state.phase === 'attached' && (await send('Browser.getVersion', {}, undefined, 1000).then(() => true, () => false));
    return { ...state, attached: live, version: VERSION };
  },

  async ensure(args) {
    await ensure(args);
    return commands.status();
  },

  async tabs() {
    const { targetInfos } = await send('Target.getTargets');
    return targetInfos
      .filter((t) => t.type === 'page')
      .map((t) => ({ id: t.targetId, title: t.title, url: t.url, ours: ours.has(t.targetId) }));
  },

  async read({ where, timeoutMs = 20000 }) {
    if (!isUrl(where)) return evaluate(where, PAGE, timeoutMs);
    const id = await openTab(where);
    try {
      return await settled(id, timeoutMs);
    } finally {
      await closeTab(id).catch(() => {});
    }
  },

  async open({ where, timeoutMs = 20000 }) {
    if (!isUrl(where)) throw new Error('open needs a full url: https://…');
    const id = await openTab(where);
    const { title, url, ready } = await settled(id, timeoutMs).catch(() => ({ ready: false }));
    return { id, title, url, ready };
  },

  async eval({ where, expression, timeoutMs }) {
    return evaluate(where, expression, timeoutMs);
  },

  /** The cookies Chrome would send to a host. */
  async cookies({ where }) {
    const host = new URL(isUrl(where) ? where : `https://${where}`).hostname;
    const { cookies } = await send('Storage.getCookies');
    return cookies.filter((c) => c.domain === host || (c.domain.startsWith('.') && `.${host}`.endsWith(c.domain)));
  },

  /** Load a page in a background tab and record the API calls (fetch and XHR) it makes. */
  async traffic({ where, timeoutMs = 20000 }) {
    if (!isUrl(where)) throw new Error('traffic needs a full url: https://…');
    const id = await openTab('about:blank');
    const calls = new Map();
    let sessionId;
    try {
      ({ sessionId } = await send('Target.attachToTarget', { targetId: id, flatten: true }));
      listeners.set(sessionId, (method, p) => {
        if (method === 'Network.requestWillBeSent' && ['XHR', 'Fetch'].includes(p.type)) {
          const { url, method: verb, headers, postData } = p.request;
          calls.set(p.requestId, { method: verb, url, requestHeaders: headers, requestBody: postData });
        }
        const call = calls.get(p.requestId);
        if (call && method === 'Network.responseReceived') {
          Object.assign(call, { status: p.response.status, type: p.response.mimeType, responseHeaders: p.response.headers });
        }
      });
      await send('Network.enable', {}, sessionId);
      await send('Page.navigate', { url: where }, sessionId, timeoutMs);
      const { title, url, ready } = await settled(id, timeoutMs);
      await Promise.all(
        [...calls].map(async ([requestId, call]) => {
          const r = await send('Network.getResponseBody', { requestId }, sessionId).catch(() => null);
          if (r) call.responseBody = r.base64Encoded ? `base64:${r.body}` : r.body;
        }),
      );
      return { title, url, ready, calls: [...calls.values()] };
    } finally {
      listeners.delete(sessionId);
      await closeTab(id).catch(() => {});
    }
  },

  async close({ where }) {
    if (!ours.has(where)) throw new Error('not a tab this skill opened, so it stays open');
    await closeTab(where);
    return { closed: where };
  },

  async stop() {
    await Promise.all([...ours].map((id) => closeTab(id).catch(() => {})));
    setTimeout(() => process.exit(0), 100);
    return { stopped: true };
  },
};

function isUrl(where) {
  return /^[a-z]+:/i.test(where || '');
}

// --- The pipe: one JSON line in, one JSON line out ----------------------------

const server = net.createServer({ allowHalfOpen: true }, (sock) => {
  let text = '';
  sock.on('error', () => {}); // a caller that hung up must not take the grant with it
  sock.on('data', async (chunk) => {
    text += chunk;
    if (!text.endsWith('\n')) return;
    lastUsed = Date.now();
    let reply;
    try {
      const { cmd, args } = JSON.parse(text);
      reply = { ok: true, result: await commands[cmd](args ?? {}) };
    } catch (e) {
      reply = { ok: false, error: e.message };
    }
    sock.end(JSON.stringify(reply) + '\n');
  });
});

process.on('uncaughtException', (e) => log(e.stack));
process.on('unhandledRejection', (e) => log(e?.stack || String(e)));

// `cdp.mjs status` asks before anything starts a daemon: answering must not outlive the question.
if (process.argv.includes('--probe')) {
  console.log(JSON.stringify(await commands.probe()));
  process.exit(0);
}

fs.mkdirSync(HOME, { recursive: true });
server.once('error', () => process.exit(0)); // another daemon owns the pipe
if (process.platform !== 'win32') {
  // A unix socket is a file that outlives its owner: remove it only when nobody answers.
  const alive = await new Promise((r) => net.connect(PIPE).once('connect', () => r(true)).once('error', () => r(false)));
  if (alive) process.exit(0);
  fs.rmSync(PIPE, { force: true });
}
server.listen(PIPE);

setInterval(() => {
  if (!ws && Date.now() - lastUsed > IDLE_EXIT_MS) process.exit(0);
}, 60000);
