---
name: chrome-cdp
description: Drive the person's own Chrome — already signed in — over the DevTools protocol, and keep that one connection alive. Use when a task needs a page that only exists logged in in their browser, a tab they already have open, or a site that blocks a fresh automated browser.
version: 2.1.0
---

# chrome-cdp

This skill drives the person's *own* Chrome — the one with their session, cookies and tabs —
so a page that needs a login can be read, and a site does not challenge it the way it
challenges a fresh automated browser.

Three scripts — [`cdp-daemon.mjs`](cdp-daemon.mjs), [`cdp.mjs`](cdp.mjs) and their shared
[`cdp-paths.mjs`](cdp-paths.mjs) — and this file. Nothing to install: Node 22 or later, for
the global `WebSocket`.

## Why Chrome asked again, and what changed

Chrome grants remote debugging to **one external client at a time, and asks a person once
per client**. Every dropped socket that is re-created is another Allow dialog. Version 1.3
kept a daemon for exactly that reason, but three things still produced new clients:

- its state lived in the system temp directory, which a cleaner can delete under a running
  daemon — the next `start` then saw no pid file, spawned a second daemon, and Chrome asked
  again;
- it gave up on a dial after 6 s, which is less than a person takes to notice and click, so
  the client that had opened the dialog was gone before the click landed;
- `start` could run twice (two shells, an agent retry) before the first daemon wrote its pid
  file, and both dialled.

Version 2.0.0 fixes all three: state lives in the per-user state directory and is never
cleaned; the singleton is a named pipe, which two processes cannot both create, so a second
daemon exits instead of dialling; and a dial that has not been answered yet is **kept open**,
not abandoned, so the click lands on the socket that asked for it.

Version 2.1.0 closes what was left:

- `ensure` believed `state.json`, which still says `attached` after a power cut; it now asks
  the live daemon;
- a dialog the person cancelled was shown again by the next `ensure`; a no is now remembered
  for that Chrome run;
- Node drops an unanswered handshake after 300 s, and the click with it; the daemon now waits
  as long as the dialog is open;
- `stop` threw a live grant away without a word; it now needs `--force` to do that.

Version 2.0.1 is the first thing a real workload found: `eval --timeout` was a promise the
protocol call did not keep, because the inner `Runtime.evaluate` kept its own 30 s cap. A
script that paged 7,760 records of a signed-in console timed out with the answer half built.

## Check before you ask

```bash
node chrome-cdp/cdp.mjs allowed
```

Start every task with this. Chrome has no API that says whether debugging is allowed, and it
grants per socket, so the check is a round trip over the socket the daemon already holds. It
never dials, so it can never show a dialog. Exit 0 means allowed: go to work, no `ensure`.
Otherwise `next` says what to do:

| Answer | Do |
| --- | --- |
| `allowed: true` | Work. |
| `waiting: true` | The dialog is open. Tell the person once; do not run `ensure`. |
| `declined: true` | They said no. Ask in chat; only on a yes, `ensure --force`. |
| `phase: no-daemon`, `disconnected`, `failed` | `ensure`, once. |

## The one rule

**The daemon holds the only client, and only `ensure` may create one.** `eval`, `open`,
`shot` and the rest use whatever client is attached and fail with a reason when none is —
they never dial, so repeating them cannot become a loop of Chrome dialogs.

When `ensure` says `waiting`, Chrome is showing its dialog and the daemon is holding that
socket open. **Do not run `ensure` again.** The click attaches it by itself. Tell the person
once, in one line, and get on with something else; `eval` will start working when they click.

## A new machine, from nothing

**1. Node 22 or newer.**

```bash
node --version                             # v22.x or later; written on v24
node -e "console.log(typeof WebSocket)"    # must print: function
```

**2. Chrome, running, with remote debugging allowed — once.** Open `chrome://inspect` →
**Remote debugging** → check **Allow remote debugging for this browser instance**. That page
prints `Server running at: 127.0.0.1:<port>`: the port is random, and the daemon reads it
from the profile's `DevToolsActivePort` file rather than guessing.

**3. This directory.** A clone is enough; state lives in the per-user state directory

```bash
git clone https://github.com/jacano/agent-skills
cd agent-skills
```

Check the machine before blaming the skill:

```bash
node chrome-cdp/cdp.mjs doctor              # state, recent events, verdict
node chrome-cdp/cdp.mjs ensure              # the one dial; click Allow if asked
node chrome-cdp/cdp.mjs eval "location.href"
```

That must print a URL. If it does, the machine is ready.

## Commands

| Command | Returns |
| --- | --- |
| `allowed` | is the grant alive, checked with Chrome; never prompts. Exit 0 only when it is |
| `ensure [--timeout ms] [--force]` | attach (idempotent). `--force` asks again after a no |
| `status` | the daemon's own state: phase, port, clients, last error |
| `doctor` | state, last 14 events, a verdict, and what to do next |
| `logs [n]` | the last n telemetry events |
| `ping` | `{port, product, protocol, pages}` |
| `targets` | every page target: `{id, title, url}` |
| `open <url> [--foreground]` | `{targetId}`; background by default, focus untouched |
| `eval [--url substr] [--target id] [--wait] [--timeout ms] <expr>` | the expression's value |
| `setFile --selector "css" [--url substr] [--target id] <file...>` | point a file input at local files (`DOM.setFileInputFiles`); `{nodeId, selector, files}` |
| `close <targetId>` | `{closed}` |
| `activate <targetId>` | bring a tab to the front (their screen) |
| `shot <file> [--url substr]` | `{path, bytes}`; brings the tab forward to render it |
| `reconnect [--force]` | re-dial after Chrome closed the socket |
| `stop [--force]` | close the daemon; `--force` when it holds a grant (costs one click to come back) |
| `probe` | what discovery sees, without spending the grant |

`ensure` exits **0** while Chrome is still waiting for the click: that is a state to wait in,
not a command to repeat.

`eval` is the whole DOM API and returns objects as JSON. `--wait` polls every 300 ms until the
value is truthy, which is how a page is allowed to settle. `--timeout` is the caller's own
deadline, and the protocol call now waits as long as it says instead of topping out at 30 s.
Every command fails in about 40 ms when no daemon is attached, so a wrong assumption costs a
line, not a timeout.

## What the person sees, and when

| Moment | Dialogs |
| --- | --- |
| First `ensure` of a Chrome run | one Allow dialog |
| Every later `ensure` while that Chrome runs | none — the socket is already attached |
| `ensure` while the dialog is still open | none — the daemon keeps the socket; the click lands on it |
| `ensure` after Chrome closed the connection (restart, update) | one — a new browser is a new grant |
| `ensure` after Cancel, or after the permission was taken back | none, until `--force` or a new Chrome run |
| The daemon died (reboot, killed) while that Chrome kept running | one — the grant belonged to its socket, and Chrome does not let it be resumed |
| `allowed`, and repeated `eval`, `open`, `shot` | none, ever |
| `ensure` when Chrome is not listening or the box is unchecked | none — it fails with a reason instead of dialling blind |

## Instrumentation

State is in the per-user state directory — `%LOCALAPPDATA%\chrome-cdp` on Windows,
`~/Library/Application Support/chrome-cdp` on macOS, `~/.local/state/chrome-cdp` on Linux;
`CDP_HOME` overrides it.

| File | Holds |
| --- | --- |
| `state.json` | the live phase, port, product, client count, timestamps |
| `events.jsonl` | one line per transition: `daemon.start`, `attach.begin`, `ws.connect`, `ws.open`, `attach.waiting`, `attach.ok`, `ws.close`, `attach.declined`, `dial.withheld`, `daemon.error`, `cmd`, `cmd.fail`, `reconnect`, `daemon.stop` |
| `declined.json` | the Chrome run whose person said no |
| `daemon.pid` | the daemon's pid and version |
| `daemon.log` | its stderr |

`clients` is the number of websockets this daemon has opened — that is, **the number of Allow
dialogs Chrome has shown for it**. `doctor` prints it, so "it asked me again" becomes a
timestamp and a count instead of a memory:

```bash
node chrome-cdp/cdp.mjs doctor
node chrome-cdp/cdp.mjs logs 50        # pipe to jq: .[] | select(.ev=="ws.connect")
```

## Recipes

```bash
# hand a file to an upload form without a native dialog
node chrome-cdp/cdp.mjs setFile --url studio.youtube.com \
  --selector 'input[type=file]' "/abs/path/video.mp4"
```

`setFile` is the only way local bytes reach a page on a site that blocks the local
host: it makes Chrome itself read the file, so no fetch, no CORS, no Private Network
Access preflight. It fires no `change` event — dispatch one if the page's own handler
is what starts the upload:

```bash
node chrome-cdp/cdp.mjs eval --url studio.youtube.com \
  "(el => el.dispatchEvent(new Event('change', {bubbles: true})))(document.querySelector('input[type=file]'))"
```

Then read `input.files.length` to confirm Chrome took it; a picker that re-renders
replaces the node, so re-select before checking.

```bash
# read a page they are already signed in to
node chrome-cdp/cdp.mjs ensure
node chrome-cdp/cdp.mjs open "https://example.com/dashboard"
node chrome-cdp/cdp.mjs eval --url example.com --wait "document.querySelector('.row')?.innerText"

# set a field the way a framework notices, click, then wait for the result
node chrome-cdp/cdp.mjs eval --url example.com "(el => { el.value = 'x'; el.dispatchEvent(new Event('input', {bubbles:true})); })(document.querySelector('#name'))"
node chrome-cdp/cdp.mjs eval --url example.com "(el => { el.scrollIntoView(); el.click(); })(document.querySelector('button[type=submit]'))"
node chrome-cdp/cdp.mjs eval --url example.com --wait --timeout 60000 "!!document.querySelector('.confirmation')"

# close what you opened
node chrome-cdp/cdp.mjs close <targetId>
```

## Reading what the page itself fetches

A console or dashboard renders numbers it got as JSON, and that endpoint is better than the
DOM: no pagination clicks, no formatting, every field. Call it from the page, so the session
cookies ride along.

What you cannot do from that page is fetch **your own machine**. A page on a real site is
blocked from `http://127.0.0.1` by its CSP `connect-src` and by Private Network Access, and
the block is silent: `fetch()` neither resolves nor rejects, so an `eval` that awaits it
burns its whole deadline and reports a timeout. Adding CORS headers to a local server does
not change it. When the task is "give this page a file", use `setFile`; a local HTTP server
is only worth it for something the page cannot otherwise reach.

A background tab is not being laid out, so `innerText` on it is `""` while `textContent` is
correct. A scrape that comes back empty is usually this, not a missing element.

```bash
# the endpoint the page already called — list it, do not guess it
node chrome-cdp/cdp.mjs eval --url example.com \
  "JSON.stringify(performance.getEntriesByType('resource').map(e=>e.name).filter(n=>/api|graphql/i.test(n)))"

# same-origin, or the API host the page calls: credentials travel with the request
node chrome-cdp/cdp.mjs eval --url example.com \
  "fetch('/api/v1/thing?limit=100',{credentials:'include'}).then(r=>r.json())"
```

Keep the answer small: aggregate in the page and return the aggregate. A list of thousands of
rows will not survive the return trip, and a loop that pages through them will outlive one
`eval` — keep the cursor and the running total on `window`, give each `eval` a time budget,
and call it until it reports done.

```bash
# one eval = one time-boxed slice; window.__c survives between evals in the same tab
node chrome-cdp/cdp.mjs eval "const until=Date.now()+15000; while(window.__c && Date.now()<until){ /* page, accumulate */ }"
```

## When it goes wrong

| The symptom | The cause | Do |
| --- | --- | --- |
| `node: command not found`, or `typeof WebSocket` is `undefined` | No Node, or an old one | Install Node 22 or newer. |
| `{ "ports": [] }` from `probe` | No Chrome listening, or discovery cannot see it | Start Chrome. Pass `CDP_PORT=<port>` from `chrome://inspect` if the profile is elsewhere. |
| `phase: failed`, `refused` | Nothing on those ports speaks DevTools: Chrome closed, or the box is unchecked | Check the box in `chrome://inspect/#remote-debugging`, then `ensure` once. |
| `waiting` and it never attaches | The dialog is behind another window, or was dismissed | Bring Chrome forward. |
| `declined` | The person pressed Cancel or took the permission back | Ask them; on a yes, `ensure --force` once. |
| `disconnected` in `status` | Chrome closed the socket: restart or update | `ensure` once — a new browser needs one new grant. |
| `another daemon is already running` in the log | A second daemon tried to start | Nothing: the singleton did its job. |
| Asked to Allow once per step | Something other than the daemon is opening sockets (a hand-written CDP client, a second state directory) | `doctor`, then remove that client: one daemon, one socket. |
| The box cannot be checked | The browser is managed, and a policy forbids remote debugging (`RemoteDebuggingAllowed`) | Only a separate Chrome with `--remote-debugging-port` and its own `--user-data-dir` gets round it, and it will not carry their session. |
| No **Remote debugging** page at all | An older Chrome | `--remote-debugging-port=9222` works, but it means closing Chrome and losing the running session. |
| They browse in Edge, Brave or Chromium | Discovery reads Chrome's profile paths | Create a `DevToolsActivePort`-shaped file, or read the port from their own `edge://inspect` and pass `CDP_PORT=<port>`. |
| A `fetch()` to `127.0.0.1` from the page never settles | CSP `connect-src` / Private Network Access, blocked silently | Not a network bug: use `setFile` for files, or return the data another way. |
| `innerText` is `""` on a tab you opened | Background tabs are not laid out | Use `textContent`, or `shot` (which brings it forward). |

## What not to reach for

Four dead ends, each costing an afternoon: `--remote-debugging-port` on the default profile
(Chrome no longer offers it), `chromium.connectOverCDP` (it calls HTTP `/json/version` first,
and the inspect endpoint answers 404 to every HTTP path), copying the profile's `Cookies`
while Chrome runs (SQLite keeps an exclusive lock), and writing a CDP client of your own —
every connect is a client, and every client costs the person another Allow. The daemon
already speaks the protocol; ask it, and let it keep the socket.

## Rules of engagement

- **Never run `ensure` twice to "make it work".** The second call is free while a socket is
  open, but if the first one timed out *because the person has not clicked yet*, repeating it
  is how the old version produced a dialog per step.
- **Do not tidy up the socket.** `stop` is for a deliberate restart; re-attaching costs a
  person's click.
- **Do not kill Chrome**, and do not start a second Chrome on their profile: that destroys the
  session you came for.
- **Background by default**, and no `activate` unless they have to look. `shot` does bring a
  tab forward; say so.
- **Their session is their identity.** Reading is yours; a button that spends money, sends a
  message or deletes something is theirs to approve.
- **Close what you open, keep what was theirs.**

The "Chrome is being controlled by automated test software" banner is expected while the
daemon is attached. Nothing needs turning off.

## What was tested

Windows, Chrome 158, Node 24. Against a fake CDP endpoint (in `test/fake-cdp.mjs`): a fast
attach; a 3-second delayed answer, where `ensure` reported `waiting`, the daemon kept the one
socket, and the attach landed with **one** connection in total while `ensure` ran twice more;
an endpoint that never answers, where three `ensure` calls produced **one** connection; three
daemons racing, where two exited on the pipe and exactly one attached; a `/json/version` 404
inspect-shaped endpoint, reached through the `DevToolsActivePort` path with its GUID. Against
real Chrome 158 headless: attach, `ping`, `open`, `eval` on a live DOM, `shot`, `close`, and
the reconnect after Chrome was killed and restarted (one new client, no cooldown).

`test/single-allow.test.mjs` counts dialogs against the fake: concurrent `ensure`s, Cancel,
revocation, a Chrome restart, a stale `state.json`, `stop`, and (`CDP_SLOW=1`) a dialog left
open for 320 s. 2.1.0 was also run against real Chrome 159: headless, and the person's own desktop
Chrome on Windows. There, one Allow served dozens of parallel `ensure`, `allowed` and `eval`
calls on one socket; Cancel closed the socket, three more `ensure`s showed nothing, and
`ensure --force` brought back one dialog. Taking the permission back while attached was only
tested against the fake.

```bash
node --test chrome-cdp/test/single-allow.test.mjs
```

Against the person's own desktop Chrome 158, armed from `chrome://inspect`: one Allow dialog,
clicked 21 s after the dial, `clients` 1, then a signed-in console read over the page's own
`billing/usage` endpoint — 78 pages, 7,760 records, aggregated inside the page in time-boxed
slices, with a second `eval` and a second `ensure` adding no dial. Not tested: macOS or Linux,
an older Chrome, a managed browser, and a managed Edge or Brave.
