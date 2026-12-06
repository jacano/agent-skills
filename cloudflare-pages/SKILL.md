---
name: cloudflare-pages
description: Publish a static directory to Cloudflare Pages, optionally behind an HTTP basic-auth password checked at the edge. Use when a site, report or dashboard has to be reachable at a URL but not public, when an existing Pages site must be redeployed, or when a project needs a cleaner subdomain than the one Cloudflare handed out.
version: 1.0.1
---

# cloudflare-pages

A folder of files in, a URL out. With `--password`, the whole site sits behind HTTP basic
authentication checked at Cloudflare's edge **before any file is served** — not a JavaScript
password screen, which leaves the files public and protects nothing.

## Setup, once per machine

- **Node**, for `npx` (the script runs `npx --yes wrangler@4`; nothing to install in the repo).
- **A Cloudflare session**:

```bash
npx wrangler whoami        # the account that will publish
npx wrangler login         # opens a browser; needed once
```

When there is no browser, or the shell is non-interactive and login fails with
`Not logged in ... non-interactive`, drive the login through the person's own Chrome — the
`chrome-cdp` skill in this repository does exactly that, and this is the sequence that worked
against Cloudflare:

```bash
# 1. start the login and keep the process alive; it prints the OAuth URL
npx wrangler login --browser=false     # run in the background, read its output for the URL
# 2. open that URL in their Chrome, sign in with the account they named, and click Authorize
# 3. the background process finishes by itself with "Successfully logged in."
```

The first run of `npx` downloads wrangler into the npm cache; that takes a few seconds.

## Publish

```bash
python cloudflare-pages/publish.py --dir docs --project my-site --password "..."   # gated
python cloudflare-pages/publish.py --dir docs --project my-site                    # public
python cloudflare-pages/publish.py --dir docs --project my-site --dry-run          # build only
```

| Flag | Means |
| --- | --- |
| `--dir` | the folder to publish (default `docs`); it must hold `index.html` at its root |
| `--project` | the Cloudflare Pages project; created if missing |
| `--password` | gate the site behind this password (set as a project **secret**) |
| `--worker` | a custom gate worker, replacing `templates/_worker.js` |
| `--dist` | scratch directory (default `.pages-dist`, and it should be git-ignored) |
| `--branch` | the project's production branch when it is created (default `main`) |

It copies the folder into a clean `dist/`, puts the worker at its root as `_worker.js`, creates
the project if needed, sets `PORTAL_PASSWORD`, deploys, and prints the host it actually
deployed to.

## The two things that bite

**1. The project name is not always the subdomain.** `*.pages.dev` names are global. If
`my-site.pages.dev` already belongs to another account, Cloudflare gives you
`my-site-ci3.pages.dev` and everything still works — but the URL you assumed is somebody
else's site. The script prints the host it deployed to and warns when it differs. To get a
clean name: create a second project with a free name, deploy it, verify it, then delete the
first (`npx wrangler pages project delete <old> --yes`).

**2. The secret needs the project to exist.** `wrangler pages secret put` on a project that
does not exist fails with `Project "..." does not exist`; the script creates the project
first. And with **no** secret the worker answers `503` and serves nothing, deliberately: a
half-configured deploy cannot leak the site.

## Verify, always

```bash
curl -I https://HOST                    # 401 + WWW-Authenticate
curl -I -u you:THE_PASSWORD https://HOST # 200
curl -o NUL -w "%{http_code}" -u you:wrong https://HOST   # 401
```

On POSIX, `-o NUL` is `-o /dev/null`.

## What the gate is, and is not

It is one shared password: anyone who knows it gets in, there is no logout, no per-person
identity and no access log. It keeps out crawlers, link-scanners and casual visitors; it does
not resist someone who has the link and the password. When the person asks for the password to
be the domain — it happens — that is a decoration, and worth saying out loud once.

For real identity (only their email, session expiry, an audit trail) the next step is
Cloudflare Access, which requires a domain of their own: `*.pages.dev` cannot be put behind it.

Everything inside `--dir` is published. Do not copy a folder that also holds secrets, drafts
or files you would not hand to whoever has the password.

## When it goes wrong

| Symptom | Cause |
| --- | --- |
| `Not logged in ... non-interactive` | no wrangler session; log in (above), or set `CLOUDFLARE_API_TOKEN` |
| `Project "x" does not exist` on `secret put` | the project was never created; the script creates it first, so this means the create failed — read its output |
| `503 Site not configured` | the secret is missing or was set on another project name; publish again with `--password` |
| `FileNotFoundError` on Windows | `npx` is a `.cmd`; the script routes it through `cmd.exe` (fixed) — a custom script must do the same |
| `UnicodeEncodeError` / `charmap` | wrangler draws box characters; decode and print as UTF-8 |
| The page shows an old version | the worker sends `Cache-Control: no-store`; try a private window |
| A different site answers | you are on `<project>.pages.dev` while the real subdomain carries a suffix — read the host the script printed |

## What was tested

Windows, Node 24, wrangler 4.171, against a live Cloudflare account: a four-file site gated
with the template worker (401 without, 401 with a wrong password, 200 with the right one); the
suffixed-subdomain case (`model-bench` → `model-bench-ci3.pages.dev`) and its cure (recreate
as `model-bench-jacano`, deploy, delete the old project); the `secret put`-before-`create`
failure and its fix. Not tested: a Git-connected project, a custom domain, macOS or Linux.
