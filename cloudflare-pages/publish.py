#!/usr/bin/env python3
"""Publish a static directory to Cloudflare Pages, optionally behind a password.

    python publish.py --dir docs --project my-site --password "..."   # gated
    python publish.py --dir docs --project my-site                    # public
    python publish.py --dir docs --project my-site --dry-run          # build dist only

What it does, in order: copy `--dir` into a clean `dist/`, put the gate worker at its root
when a password is given, create the Pages project if it does not exist, set the
PORTAL_PASSWORD secret, deploy, and read back the host it actually deployed to.

The password never enters the repository: it becomes a Pages project secret, and the worker
reads it as env.PORTAL_PASSWORD. With the secret missing the worker answers 503 and serves
nothing, so a half-configured deploy cannot leak the site.

The default gate worker also accepts signed expiring links made by link.py:

    PORTAL_PASSWORD=... python link.py --url https://my-site.pages.dev --days 30
"""

from __future__ import annotations

import argparse
import os
import pathlib
import re
import shutil
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
TEMPLATE_WORKER = HERE / "templates" / "_worker.js"
WRANGLER = ["npx", "--yes", "wrangler@4"]

# Wrangler draws boxes and spinners; a cp1252 console raises instead of printing them.
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # pragma: no cover - Python < 3.7 or a redirected stream
    pass


def run(cmd: list[str], *, input_text: str | None = None, cwd: pathlib.Path | None = None):
    """Run a command, feeding stdin when given. On Windows npx is a .cmd and needs cmd.exe."""
    common = dict(
        cwd=cwd or pathlib.Path.cwd(),
        input=input_text,
        text=True,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if os.name == "nt":
        return subprocess.run(subprocess.list2cmdline(cmd), shell=True, **common)
    return subprocess.run(cmd, **common)


def assemble(source: pathlib.Path, dist: pathlib.Path, worker: pathlib.Path | None) -> list[pathlib.Path]:
    """Copy the site to dist/, and the worker too when the site is gated."""
    if not source.exists():
        sys.exit(f"no such directory: {source}")
    if not (source / "index.html").exists():
        print(f"warning: {source}/index.html is missing; the site will 404 at its root")

    if dist.exists():
        shutil.rmtree(dist)
    dist.mkdir(parents=True)

    for item in source.iterdir():
        target = dist / item.name
        if item.is_dir():
            shutil.copytree(item, target)
        else:
            shutil.copy2(item, target)

    if worker is not None:
        if not worker.exists():
            sys.exit(f"no worker at {worker}: the gate would be missing")
        shutil.copy2(worker, dist / "_worker.js")
        (dist / "robots.txt").write_text("User-agent: *\nDisallow: /\n", encoding="utf-8")
    else:
        # A stale gate left by an earlier gated deploy would fail closed behind our back.
        for stale in ("_worker.js", "_worker.js.map"):
            try:
                (dist / stale).unlink()
            except FileNotFoundError:
                pass

    files = sorted(p.relative_to(dist).as_posix() for p in dist.rglob("*") if p.is_file())
    total = sum(p.stat().st_size for p in dist.rglob("*") if p.is_file())
    print(f"assembled {len(files)} files, {total / 1024:.0f} kB:")
    for name in files:
        print(f"  {name}")
    return [dist / name for name in files]


def ensure_project(project: str, branch: str) -> None:
    """The secret cannot be set on a project that does not exist yet."""
    result = run([*WRANGLER, "pages", "project", "create", project, "--production-branch", branch])
    blob = ((result.stdout or "") + (result.stderr or "")).lower()
    if result.returncode != 0 and "already exists" not in blob:
        print(f"could not create the project (continuing):\n{(result.stdout or '').strip()[-400:]}")


def set_secret(project: str, password: str) -> None:
    print(f"setting PORTAL_PASSWORD on {project} ...")
    result = run(
        [*WRANGLER, "pages", "secret", "put", "PORTAL_PASSWORD", "--project-name", project],
        input_text=password + "\n",
    )
    if result.returncode != 0:
        sys.exit(f"could not set the secret:\n{result.stdout}\n{result.stderr}")


def deploy(project: str, dist: pathlib.Path) -> str:
    print(f"deploying {dist} to {project} ...")
    result = run([*WRANGLER, "pages", "deploy", str(dist), "--project-name", project, "--commit-dirty=true"])
    if result.returncode != 0:
        sys.exit(f"deploy failed:\n{result.stdout}\n{result.stderr}")
    print((result.stdout or "").strip()[-1200:])
    # Wrangler prints the deployment URL, `<id>.<subdomain>.pages.dev`, and the id is the
    # first eight hex characters. The site's own host is what remains.
    hosts = re.findall(r"https://([a-z0-9.-]+\.pages\.dev)", result.stdout or "")
    hosts = [re.sub(r"^[0-9a-f]{8}\.", "", host) for host in hosts]
    if f"{project}.pages.dev" in hosts:
        return f"{project}.pages.dev"
    return hosts[-1] if hosts else f"{project}.pages.dev"


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--dir", default="docs", help="static directory to publish (default: docs)")
    parser.add_argument("--project", required=True, help="Cloudflare Pages project name")
    parser.add_argument("--password", help="gate the site behind this password (sets the secret)")
    parser.add_argument("--worker", help="custom gate worker (default: templates/_worker.js)")
    parser.add_argument("--dist", default=".pages-dist", help="scratch directory (default: .pages-dist)")
    parser.add_argument("--branch", default="main", help="production branch (default: main)")
    parser.add_argument("--dry-run", action="store_true", help="assemble the dist and stop")
    args = parser.parse_args()

    source = pathlib.Path(args.dir).resolve()
    dist = pathlib.Path(args.dist).resolve()
    gated = args.password is not None

    if gated and len(args.password) < 8:
        sys.exit("--password is too short: it is the only thing between the site and the internet")

    worker = pathlib.Path(args.worker).resolve() if args.worker else (TEMPLATE_WORKER if gated else None)
    assemble(source, dist, worker)

    if args.dry_run:
        return 0

    ensure_project(args.project, args.branch)
    if gated:
        set_secret(args.project, args.password)

    host = deploy(args.project, dist)

    if host != f"{args.project}.pages.dev":
        print(
            f"\nnote: the project is {args.project} but its subdomain is {host} —\n"
            f"      {args.project}.pages.dev already belongs to another Cloudflare account.\n"
            "      Either live with the suffix or recreate the project under a name whose\n"
            "      subdomain is free (create, deploy, delete the old one)."
        )

    if gated:
        sink = "NUL" if os.name == "nt" else "/dev/null"
        print(
            "\ncheck it, from a shell:\n"
            f"  curl -I https://{host}                         # expect 401\n"
            f"  curl -I -u you:THE_PASSWORD https://{host}      # expect 200\n"
            f"  curl -o {sink} -w \"%{{http_code}}\" -u you:wrong https://{host}   # expect 401\n"
            f"  # signed one-click link:\n"
            f"  python cloudflare-pages/link.py --url https://{host} --days 30\n"
        )
    else:
        print(f"\npublished without a gate: https://{host}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
