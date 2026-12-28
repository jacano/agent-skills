/** What the client and the daemon must agree on: where state lives, and the pipe they talk over. */

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '4.0.0';

function stateHome() {
  if (process.env.CDP_HOME) return path.resolve(process.env.CDP_HOME); // tests
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'chrome-cdp');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'chrome-cdp');
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'chrome-cdp');
}

export const HOME = stateHome();
export const LOG = path.join(HOME, 'daemon.log');
/** The Chrome run whose person said no, so nothing asks them again by accident. */
export const DECLINED = path.join(HOME, 'declined.json');

/** Two processes cannot own one pipe, so there is never a second daemon, or a second dialog. */
export const PIPE =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\chrome-cdp-${crypto.createHash('sha1').update(HOME.toLowerCase()).digest('hex').slice(0, 10)}`
    : path.join(HOME, 'daemon.sock');
