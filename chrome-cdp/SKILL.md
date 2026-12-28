---
name: chrome-cdp
description: Read the person's own Chrome without disturbing it — learn the API a page calls, turn their session into a curl cookie jar, evaluate read-only expressions on a tab that is already open, and do any real work in a background scratch tab this skill opens and closes. Never activates, navigates or closes their tab unless they asked. Use when a task needs a page that only exists logged in in their browser, or a site that blocks a fresh automated browser.
version: 3.0.0
---

# chrome-cdp

Their Chrome is a credential store, not a control surface.

A task that looks like "read this dashboard" is usually three smaller things: an endpoint the
page calls, a session that authorises it, and a request that can be repeated. None of them
needs the person's window. So this skill runs in one order — **curl first, their tab only to
read, a scratch tab only to work** — and their screen is never taken.

Three scripts — [`cdp-daemon.mjs`](cdp-daemon.mjs), [`cdp.mjs`](cdp.mjs) and their shared
[`cdp-paths.mjs`](cdp-paths.mjs) — and this file. Node 22 or later, for the global
`WebSocket`.

## What 3.0.0 changed

2.x could do anything to the window: open a tab, close one, bring one forward for a
screenshot, click, type, drop files. That is interference — it moves their screen, loses a
scroll position, breaks a half-filled form, closes the tab they were reading — and it was
also unnecessary, because the data is behind an API those clicks merely trigger.

3.0.0 draws the line:

- **Their tabs are read-only.** `eval` reads them; an expression that navigates, clicks,
  submits or writes is refused there by name (`change the address`, `click an element`, …).
- **Work happens in a scratch tab.** `open <url>` creates a background tab (never focused),
  records it as this skill's own, and `close` only ends a tab in that record. `type`,
  `setFile` and `drop` work there and nowhere else.
- **The screen is never taken.** `activate` and `shot` bring a tab forward; both need
  `--allow-ui`, which means the person asked for their window. So does `open --foreground`.
- **`eval` must name its tab** (`--target`, or `--url` when that is unambiguous). It never
  falls back to "the first tab", which is how an expression lands on a page nobody meant.
- **`cookies` turns their session into a curl jar**, so the work leaves the browser: values
  go to a file, curl uses them, the transcript does not hold a live session.
- **`eval --out` does the same for anything JS generates** — a CSRF meta tag, a token in
  `localStorage`, the JSON the server inlined.

## The order of operations

| # | When | Do |
| --- | --- | --- |
| 1 | Always | Learn the API the page calls: `curl` its HTML and bundles, or read the requests a tab already made. |
| 2 | The API needs their login | `cookies --url <site> --out jar.txt` — one read of their cookie store, scoped to a site they have open. |
| 3 | The API answers | `curl -b jar.txt …`. Replay, aggregate, page it. Nothing in the browser moves. |
| 4 | The API cannot be replayed | `eval --target <id>` on a tab that is already open — read only. `--out` when the value is a secret. |
| 5 | The page must be *driven* | `open <url>` a scratch tab, work there (`eval`, `type`, `setFile`, `drop`), then `close` it. |

If step 3 works, steps 4 and 5 never happen. Most tasks end at 3.

### 1. Learn the API

```bash
# the HTML, and the bundles it loads
curl -sSL https://app.example.com/dashboard | grep -oE '<script[^>]+src="[^"]+"'
curl -sSL https://app.example.com/static/main.js | grep -oE '"/?(api|v[0-9]|graphql)[^"]*"' | sort -u

# the endpoints a signed-in tab already used: read them, do not guess them
node chrome-cdp/cdp.mjs targets
node chrome-cdp/cdp.mjs eval --target <id> \
  "JSON.stringify(performance.getEntriesByType('resource').map(e=>e.name).filter(n=>/api|graphql|\/v[0-9]+\//.test(n)))"
```

What to look for: the base URL and version (`/api/v3`), the auth (`Authorization: Bearer`,
`X-API-Key`, cookie-only), the CSRF header **and where its value comes from** (a meta tag, a
`/api/csrf` call, a cookie), whether requests are signed (`crypto.subtle`, `hmac`, `sign(`),
how it paginates (`cursor`, `next`, `offset`), and what a response is (JSON, NDJSON,
protobuf).

Signing is the one thing that makes replay expensive: read the function out of the bundle and
redo it, or leave that endpoint to step 4 and replay the rest with curl.

### 2. Take the session, once

```bash
node chrome-cdp/cdp.mjs cookies --url app.example.com --out .jar
# {"ok":true,"site":"app.example.com","jar":"C:\\...\\.jar","count":4,"names":["sid","csrf", …]}

curl -sS -b .jar -w '\n%{http_code}\n' https://app.example.com/api/me
```

- The jar is scoped to a tab they already have open. No tab of that site, no jar: ask them to
  open it — do not open it for them.
- `HttpOnly` cookies are in the jar. That is the point: JS cannot read them and curl does not
  need to.
- The file is written `0600`; `--out` picks the path, the default is `<state dir>/jar.txt`.
- `--show-values` prints the values; it puts a live session in the transcript, so use it only
  for a one-off the person asked for.

Capturing what only JS knows:

```bash
node chrome-cdp/cdp.mjs eval --target <id> "JSON.stringify(Object.keys(localStorage))"
node chrome-cdp/cdp.mjs eval --target <id> --out .token "localStorage.getItem('access_token')"
node chrome-cdp/cdp.mjs eval --target <id> --out .csrf "document.querySelector('meta[name=csrf-token]')?.content"
node chrome-cdp/cdp.mjs eval --target <id> --out .state.json "document.querySelector('#__NEXT_DATA__')?.textContent"
```

Then use them without echoing them:

```bash
curl -sS -b .jar -H "Authorization: Bearer $(cat .token)" -H "x-csrf-token: $(cat .csrf)" \
  https://app.example.com/api/v1/me
```

`--out` writes a string raw (no quotes), so `$(cat …)` works; anything else is written as
JSON.

### 3. Replay with curl

```bash
curl -sS -b .jar -H 'accept: application/json' -w '\n%{http_code}\n' \
  'https://app.example.com/api/v1/items?limit=100' -o .page1.json
```

- Same origin as the tab, or the API host that page called: the jar carries cookies by domain.
- `-sS` so a failure is visible; `-w '%{http_code}'` so a 200 that is really a login page is
  caught.
- Follow `next`/`cursor` yourself. Do not re-request page 1 in a loop and call it pagination.
- Verify one number against the page before trusting the extraction.
- `401` with a cookie that should work: the session is on another host or another scope — go
  back to step 1 rather than guessing. `403` naming CSRF: the token is step 2's. `403` with a
  Cloudflare or interstitial body: bot detection, which is what step 4 is for.

### 4. Read their tab, read-only

```bash
node chrome-cdp/cdp.mjs targets
node chrome-cdp/cdp.mjs eval --target A1B2C3 "document.querySelectorAll('.row').length"
node chrome-cdp/cdp.mjs eval --target A1B2C3 --wait --timeout 60000 "document.querySelector('.confirmation')?.textContent"
node chrome-cdp/cdp.mjs eval --target A1B2C3 "fetch('/api/v1/usage?page=1',{credentials:'include'}).then(r=>r.json())"
```

Rules that matter:

- one tab, named, that they already have open;
- read: `textContent`, `.value`, `JSON.stringify(...)`. Never click, submit, navigate or type
  — those are refused in their tab;
- return an aggregate, not rows. A background tab is not laid out, so `innerText` is `""`
  while `textContent` is correct;
- a long read is several evals, not one: keep the cursor on `window`, give each `--timeout`
  budget;
- `--out` for anything long or secret.

`eval` is a teacher and a key, not a scraper. It shows which request the page makes and which
token it sends; then the loop goes back to step 3 with clean requests. Paging thousands of
rows through `eval` is the pattern 3.0.0 exists to end.

### 5. Drive a scratch tab

```bash
id=$(node chrome-cdp/cdp.mjs open https://studio.example.com/upload | jq -r .result.targetId)
node chrome-cdp/cdp.mjs eval --target "$id" --wait "document.querySelector('form')"
node chrome-cdp/cdp.mjs type --selector '#title' --target "$id" "Episode 12"
node chrome-cdp/cdp.mjs setFile --selector 'input[type=file]' --target "$id" "/abs/path/video.mp4"
node chrome-cdp/cdp.mjs eval --target "$id" "(el => el.dispatchEvent(new Event('change',{bubbles:true})))(document.querySelector('input[type=file]'))"
node chrome-cdp/cdp.mjs close "$id"
```

- `open` is background: it never takes the focus, and its reply says `activated: false`.
- The tab is recorded as this skill's own (`scratch.json`); `targets` marks it `scratch: true`.
- `close` refuses any tab that is not in that record: theirs is not ours to close.
- `type`, `setFile` and `drop` refuse a tab that is not scratch, and so does an `eval` that
  writes.
- Close it when the work is done. A scratch tab left open is the interference this policy
  exists to remove.

What is allowed where:

| | Their tab | Scratch tab |
| --- | --- | --- |
| `eval` that reads | yes, named | yes |
| `eval` that writes or navigates | refused | yes |
| `type`, `setFile`, `drop` | refused | yes |
| `close` | refused | yes, it is ours |
| `cookies` | reads their cookies | reads their cookies |
| `activate`, `shot`, `open --foreground` | `--allow-ui` | `--allow-ui` |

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

## The one rule about the socket

**The daemon holds the only client, and only `ensure` may create one.** `eval`, `cookies`,
`open` and the rest use whatever client is attached and fail with a reason when none is —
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

**3. This directory.** A clone is enough; state lives in the per-user state directory.

```bash
git clone https://github.com/jacano/agent-skills
cd agent-skills
```

Check the machine before blaming the skill:

```bash
node chrome-cdp/cdp.mjs doctor              # state, recent events, verdict
node chrome-cdp/cdp.mjs ensure              # the one dial; click Allow if asked
node chrome-cdp/cdp.mjs targets             # the tabs they have open
```

`targets` lists them without touching any.

## Commands

| Command | Returns |
| --- | --- |
| `allowed` | is the grant alive, checked with Chrome; never prompts. Exit 0 only when it is |
| `ensure [--timeout ms] [--force]` | attach (idempotent). `--force` asks again after a no |
| `status` | the daemon's own state: phase, port, clients, last error |
| `doctor` | state, last 14 events, a verdict, and what to do next |
| `logs [n]` | the last n telemetry events |
| `ping` | `{port, product, protocol, pages}` |
| `targets` | every page target: `{id, title, url, scratch}` |
| `eval [--target id \| --url substr] [--wait] [--timeout ms] [--out file] <expr>` | the expression's value; reads anywhere, writes only in a scratch tab |
| `cookies --url substr [--target id] [--out jar] [--show-values]` | writes a curl cookie jar; prints names and path, not values |
| `open <url>` | `{targetId, scratch: true, activated: false}`: a background tab, and it is ours |
| `close <targetId>` | `{closed}`; a scratch tab this skill opened, nothing else |
| `setFile --selector "css" [--target id] <file...>` | scratch tab only: point a file input at local files |
| `type --selector "css" [--target id] <text>` | scratch tab only: type into a field |
| `drop [--x n --y n] [--target id] <file...>` | scratch tab only: drop local files on the page |
| `activate <targetId>` | `--allow-ui`: brings a tab to the front (their screen) |
| `shot <file> [--url substr]` | `--allow-ui`: forces the tab forward so it can be rendered |
| `reconnect [--force]` | re-dial after Chrome closed the socket |
| `stop [--force]` | close the daemon; `--force` when it holds a grant (costs one click to come back) |
| `probe` | what discovery sees, without spending the grant |

`ensure` exits **0** while Chrome is still waiting for the click: that is a state to wait in,
not a command to repeat.

`eval` is the whole DOM API and returns objects as JSON. `--wait` polls every 300 ms until
the value is truthy, which is how a page is allowed to settle. `--timeout` is the caller's own
deadline, and the protocol call waits as long as it says. Every command fails in about 40 ms
when no daemon is attached, so a wrong assumption costs a line, not a timeout.

## What the person sees, and when

| Moment | Dialogs |
| --- | --- |
| First `ensure` of a Chrome run | one Allow dialog |
| Every later `ensure` while that Chrome runs | none — the socket is already attached |
| `ensure` while the dialog is still open | none — the daemon keeps the socket; the click lands on it |
| `ensure` after Chrome closed the connection (restart, update) | one — a new browser is a new grant |
| `ensure` after Cancel, or after the permission was taken back | none, until `--force` or a new Chrome run |
| The daemon died (reboot, killed) while that Chrome kept running | one — the grant belonged to its socket |
| `allowed`, and repeated `eval`, `cookies`, `open` | none, ever |
| `ensure` when Chrome is not listening or the box is unchecked | none — it fails with a reason instead of dialling blind |

A scratch tab appears in their tab strip without being focused. That is the only visible
effect of a normal task, and `close` removes it.

## Instrumentation

State is in the per-user state directory — `%LOCALAPPDATA%\chrome-cdp` on Windows,
`~/Library/Application Support/chrome-cdp` on macOS, `~/.local/state/chrome-cdp` on Linux;
`CDP_HOME` overrides it.

| File | Holds |
| --- | --- |
| `state.json` | the live phase, port, product, client count, timestamps |
| `events.jsonl` | one line per transition: `daemon.start`, `ws.connect`, `attach.waiting`, `attach.ok`, `attach.declined`, `cmd`, `cmd.fail`, `daemon.stop` |
| `declined.json` | the Chrome run whose person said no |
| `scratch.json` | the target ids this skill opened; the only tabs `close` may end |
| `jar.txt` | the default curl cookie jar, written `0600` |
| `daemon.pid` / `daemon.log` | the daemon's pid and version, and its stderr |

`clients` is the number of websockets this daemon has opened — that is, **the number of Allow
dialogs Chrome has shown for it**. `doctor` prints it, so "it asked me again" becomes a
timestamp and a count instead of a memory:

```bash
node chrome-cdp/cdp.mjs doctor
node chrome-cdp/cdp.mjs logs 50        # pipe to jq: .[] | select(.ev=="ws.connect")
```

## Recipes

```bash
# a dashboard they are signed in to: session first, browser never
node chrome-cdp/cdp.mjs cookies --url app.example.com --out .jar
curl -sS -b .jar 'https://app.example.com/api/v1/summary' | jq '.totals'

# something only the page computes (a signed query, a WASM token)
node chrome-cdp/cdp.mjs eval --target <id> "fetch('/api/v1/items?cursor=',{credentials:'include'}).then(r=>r.json())"

# hand a file to an upload form, in a scratch tab: no native dialog, no local server
id=$(node chrome-cdp/cdp.mjs open https://studio.example.com/upload | jq -r .result.targetId)
node chrome-cdp/cdp.mjs setFile --selector 'input[type=file]' --target "$id" "/abs/path/video.mp4"
node chrome-cdp/cdp.mjs eval --target "$id" "(el => el.dispatchEvent(new Event('change', {bubbles: true})))(document.querySelector('input[type=file]'))"
node chrome-cdp/cdp.mjs close "$id"
```

`setFile` is the only way local bytes reach a page on a site that blocks the local host: it
makes Chrome itself read the file, so no fetch, no CORS, no Private Network Access preflight.
It fires no `change` event — dispatch one if the page's own handler starts the upload.

```bash
# a screenshot needs the tab rendered, which brings it forward: ask first
node chrome-cdp/cdp.mjs shot page.png --url example.com     # refuses without --allow-ui
```

## When it goes wrong

| The symptom | The cause | Do |
| --- | --- | --- |
| `refusing to … that tab is theirs` | a write or a close aimed at their tab | `open <url>` a scratch tab and work there |
| `eval must name the tab` | no `--target` / `--url` | `targets`, then name the one you mean |
| `takes the person's screen` | `activate`, `shot`, `open --foreground` | ask them; only then `--allow-ui` |
| `node: command not found`, or `typeof WebSocket` is `undefined` | No Node, or an old one | Install Node 22 or newer |
| `{ "ports": [] }` from `probe` | No Chrome listening, or discovery cannot see it | Start Chrome. Pass `CDP_PORT=<port>` from `chrome://inspect` if the profile is elsewhere |
| `phase: failed`, `refused` | Nothing on those ports speaks DevTools | Check the box in `chrome://inspect/#remote-debugging`, then `ensure` once |
| `waiting` and it never attaches | The dialog is behind another window, or was dismissed | Bring Chrome forward |
| `declined` | The person pressed Cancel or took the permission back | Ask them; on a yes, `ensure --force` once |
| `disconnected` in `status` | Chrome closed the socket: restart or update | `ensure` once — a new browser needs one new grant |
| The jar is empty (`count: 0`) | The matched tab is on another host (`www.` vs `app.`) or the cookies are partitioned | `targets`, then `--url` a tab on the exact host |
| curl gets `403` and the page works | Bot detection, or a request the page signs | step 4: let the page make that one request |
| Asked to Allow once per step | Something other than the daemon is opening sockets | `doctor`, then remove that client |
| The box cannot be checked | A managed browser forbids remote debugging | Only a separate Chrome with its own profile gets round it, and it will not carry their session |
| They browse in Edge, Brave or Chromium | Discovery reads Chrome's profile paths | Pass `CDP_PORT=<port>` from their own `edge://inspect` |
| A `fetch()` to `127.0.0.1` from the page never settles | CSP `connect-src` / Private Network Access | Not a network bug: use `setFile` |
| `innerText` is `""` on a tab you opened | Background tabs are not laid out | Use `textContent` |

## What not to reach for

Four dead ends, each costing an afternoon: `--remote-debugging-port` on the default profile
(Chrome no longer offers it), `chromium.connectOverCDP` (it calls HTTP `/json/version` first,
and the inspect endpoint answers 404 to every HTTP path), copying the profile's `Cookies`
while Chrome runs (SQLite keeps an exclusive lock), and writing a CDP client of your own —
every connect is a client, and every client costs the person another Allow. The daemon
already speaks the protocol; ask it, and let it keep the socket.

## Rules of engagement

- **Never take their screen.** `activate`, `shot` and `open --foreground` are theirs to ask
  for; `--allow-ui` is that ask, not a shortcut.
- **Their tabs are read-only.** No clicks, no submits, no navigation, no typing in them — the
  guard refuses by name, and it is right.
- **Work in a scratch tab, and close it.** A tab this skill opened and left behind is the
  interference 3.0.0 removed.
- **curl first, always.** `eval` is how you learn the API and take the key; the requests that
  follow are clean and outside the browser.
- **The session is theirs.** Reading is yours; a button that spends money, sends a message or
  deletes something is theirs to approve. Keep values in files, not in the transcript.
- **Do not tidy up the socket.** `stop` is for a deliberate restart; re-attaching costs a
  person's click.
- **Do not kill Chrome**, and do not start a second Chrome on their profile: that destroys
  the session you came for.
- **Never run `ensure` twice to "make it work".** A `waiting` state is a state to wait in.

The "Chrome is being controlled by automated test software" banner is expected while the
daemon is attached. Nothing needs turning off.

## What was tested

Windows, Chrome 158, Node 24. Against a fake CDP endpoint (in [`test/fake-cdp.mjs`](test/fake-cdp.mjs)):
a fast attach; a 3-second delayed answer, where `ensure` reported `waiting` and the attach
landed with **one** connection while `ensure` ran twice more; an endpoint that never answers,
where three `ensure` calls produced **one** connection; three daemons racing, where two exited
on the pipe and exactly one attached; a `/json/version` 404 inspect-shaped endpoint, reached
through the `DevToolsActivePort` path.

The policy itself (3.0.0) is covered by `test/single-allow.test.mjs`: `activate` and `shot`
refusing without `--allow-ui`; `--foreground` refused; `open` returning a background scratch
tab marked `scratch: true` in `targets`; reading their tab allowed and writing it refused;
the same expression accepted in the scratch tab; `type`, `setFile` and `drop` refused in their
tab and accepted in scratch; `close` refused for their tab and accepted for ours; and
`cookies` writing a `0600` jar whose `#HttpOnly_` line curl can read, with the value absent
from the printed output.

```bash
node --test chrome-cdp/test/single-allow.test.mjs
```

Not tested here: macOS or Linux, an older Chrome, a managed browser, a managed Edge or Brave,
and the policy against a real Chrome after 3.0.0 — the fake proves the plumbing, the earlier
2.x work proved the grant on Chrome 158/159 with a signed-in console read of 7,760 records in
time-boxed slices.
