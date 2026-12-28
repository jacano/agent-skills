/**
 * Where chrome-cdp keeps its state, on each platform, and the small helpers both the
 * daemon and the CLI need so they cannot disagree about it.
 *
 * The state used to live in the system temp directory. That was the bug behind the
 * recurring Allow dialog: a cleaner (or a reboot, or Storage Sense) can delete the pid
 * file while the daemon is still holding Chrome's one client slot, and the next `start`
 * then spawns a second daemon, which connects as a second client, and Chrome asks the
 * person to allow remote debugging again. State now lives where per-user state belongs:
 * it survives temp cleaning, so one daemon stays the only daemon.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '3.0.0';

/** Per-user state directory. CDP_HOME overrides it, for tests. */
export function stateHome() {
  if (process.env.CDP_HOME) return path.resolve(process.env.CDP_HOME);
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'chrome-cdp');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'chrome-cdp');
  }
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'chrome-cdp');
}

export const HOME = stateHome();
export const QUEUE = path.join(HOME, 'queue');
export const LOCK = path.join(HOME, 'daemon.pid');
export const STATE = path.join(HOME, 'state.json');
/** The browser run whose person said no, so that nothing asks them again by accident. */
export const DECLINED = path.join(HOME, 'declined.json');
/** The tabs this skill opened, by target id: the only ones a write may touch or a close may end. */
export const SCRATCH = path.join(HOME, 'scratch.json');
export const EVENTS = path.join(HOME, 'events.jsonl');
export const LOG = path.join(HOME, 'daemon.log');

/**
 * The singleton. A named pipe cannot be created twice by two processes, so its mere
 * existence is proof that a daemon is alive — unlike a pid file, which can be deleted
 * or point at a recycled pid. The client also reads the daemon's own state from it.
 */
export const PIPE =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\chrome-cdp-${crypto.createHash('sha1').update(HOME.toLowerCase()).digest('hex').slice(0, 10)}`
    : path.join(HOME, 'daemon.sock');

export function ensureHome() {
  fs.mkdirSync(QUEUE, { recursive: true });
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * The daemon's last published state, or null when it never got that far. It outlives the
 * daemon — after a power cut it still says `attached` — so it is history, never proof of a
 * grant. Proof comes from the pipe.
 */
export function readState() {
  return readJson(STATE, null);
}

/** The pid the daemon recorded, whether or not it is still alive. */
export function readPid() {
  const v = readJson(LOCK, null);
  return v && typeof v.pid === 'number' ? v : null;
}

/** The last `n` telemetry events, newest last. */
export function tailEvents(n = 20) {
  try {
    const lines = fs.readFileSync(EVENTS, 'utf8').trimEnd().split('\n');
    return lines.slice(-n).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { ev: 'unparsed', raw: line };
      }
    });
  } catch {
    return [];
  }
}
