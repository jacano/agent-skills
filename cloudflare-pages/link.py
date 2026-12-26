#!/usr/bin/env python3
"""Create a signed, expiring one-click link for a cloudflare-pages gate.

The link has the form:

    https://HOST/?access=v1.<unix-expiry>.<nonce>.<hmac-sha256-base64url>

The default gate worker verifies it with PORTAL_PASSWORD as the HMAC key. On a
valid link it sets an HttpOnly/Secure/SameSite=Lax cookie and redirects to the
clean URL. The Basic-auth password remains valid. Changing PORTAL_PASSWORD
invalidates every link because the password is the signing key.

Examples:
    PORTAL_PASSWORD=... python link.py --url https://my-site.pages.dev
    python link.py --url https://my-site.pages.dev --password-file ./pass.txt --days 7
    python link.py --url my-site.pages.dev --days 1 --quiet
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import os
import secrets
import sys
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

# Keep in sync with TOKEN_CONTEXT in templates/_worker.js.
TOKEN_CONTEXT = "cloudflare-pages-link-v1|"
DEFAULT_DAYS = 30
MAX_DAYS = 3650


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def make_token(
    password: str,
    days: float,
    *,
    now: float | None = None,
    nonce: str | None = None,
) -> tuple[str, int]:
    """Return (token, unix_expiry).

    ``now`` and ``nonce`` exist for tests and deterministic verification; the
    CLI never passes them.
    """
    if not password:
        raise ValueError("the password must not be empty")
    if not (0 < days <= MAX_DAYS):
        raise ValueError(f"days must be between 0 and {MAX_DAYS}")

    base_time = time.time() if now is None else now
    exp = int(base_time + days * 86400)
    nonce = nonce or _b64url(secrets.token_bytes(12))
    if not nonce or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-" for ch in nonce):
        raise ValueError("nonce must be base64url")

    payload = f"v1.{exp}.{nonce}"
    signature = hmac.new(
        password.encode("utf-8"),
        (TOKEN_CONTEXT + payload).encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return f"{payload}.{_b64url(signature)}", exp


def add_access_param(url: str, token: str) -> str:
    """Put ?access=TOKEN on a URL, replacing any existing access parameter."""
    if "://" not in url:
        url = "https://" + url
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        raise ValueError("--url must be an http(s) URL or a host name")
    query = dict(urllib.parse.parse_qsl(parts.query, keep_blank_values=True))
    query["access"] = token
    return urllib.parse.urlunsplit(
        (parts.scheme, parts.netloc, parts.path or "/", urllib.parse.urlencode(query), parts.fragment)
    )


def _resolve_password(args: argparse.Namespace) -> str:
    if args.password:
        return args.password.strip()
    if args.password_file:
        try:
            return Path(args.password_file).read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise ValueError(f"cannot read --password-file: {exc}") from exc
    from_env = os.environ.get("PORTAL_PASSWORD", "").strip()
    if from_env:
        return from_env
    raise ValueError(
        "no password: pass --password, --password-file, or set PORTAL_PASSWORD"
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--url", required=True, help="site URL or host, e.g. my-site.pages.dev")
    parser.add_argument(
        "--days",
        type=float,
        default=DEFAULT_DAYS,
        help=f"validity in days (default {DEFAULT_DAYS}, fractional allowed)",
    )
    parser.add_argument("--password", help="portal password (prefer env/file to avoid shell history)")
    parser.add_argument("--password-file", help="file containing the portal password")
    parser.add_argument("--quiet", action="store_true", help="print only the URL")
    args = parser.parse_args()

    try:
        password = _resolve_password(args)
        token, exp = make_token(password, args.days)
        link = add_access_param(args.url, token)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    print(link)
    if not args.quiet:
        expires = datetime.fromtimestamp(exp, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        print(f"Expires: {expires} ({args.days:g} days from now)")
        print("Treat this URL as a bearer credential: anyone with it can open the site until it expires.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
