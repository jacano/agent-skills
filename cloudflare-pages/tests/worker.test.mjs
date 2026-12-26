import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import worker from "../templates/_worker.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LINK = path.resolve(HERE, "../link.py");
const PASSWORD = "correct horse battery staple";
const ORIGIN = "https://example.test";
const PYTHON = process.env.PYTHON || "python";

function makeEnv(password = PASSWORD) {
  return {
    PORTAL_PASSWORD: password,
    ASSETS: {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        return new Response(`asset:${pathname}`, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      },
    },
  };
}

function basic(password) {
  return `Basic ${Buffer.from(`admin:${password}`, "utf8").toString("base64")}`;
}

function makeLink({ days = 30, password = PASSWORD, now } = {}) {
  if (now === undefined) {
    return execFileSync(
      PYTHON,
      [LINK, "--url", ORIGIN, "--days", String(days), "--password", password, "--quiet"],
      { encoding: "utf8" },
    ).trim();
  }
  const code = [
    "import sys,json",
    "sys.path.insert(0, sys.argv[1])",
    "import link",
    "token, _ = link.make_token(sys.argv[2], float(sys.argv[3]), now=float(sys.argv[4]))",
    "print(link.add_access_param(sys.argv[5], token))",
  ].join("; ");
  return execFileSync(
    PYTHON,
    ["-c", code, path.dirname(LINK), password, String(days), String(now), ORIGIN],
    { encoding: "utf8" },
  ).trim();
}

test("no secret fails closed", async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/`), makeEnv(""));
  assert.equal(response.status, 503);
  assert.match(await response.text(), /PORTAL_PASSWORD/);
});

test("no credentials asks for Basic auth", async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/`), makeEnv());
  assert.equal(response.status, 401);
  assert.match(response.headers.get("WWW-Authenticate") || "", /^Basic /);
  assert.match(await response.text(), /Restricted/);
});

test("Basic auth still works and a wrong password is rejected", async () => {
  const good = await worker.fetch(
    new Request(`${ORIGIN}/data/portfolio.json`, { headers: { Authorization: basic(PASSWORD) } }),
    makeEnv(),
  );
  assert.equal(good.status, 200);
  assert.equal(await good.text(), "asset:/data/portfolio.json");

  const bad = await worker.fetch(
    new Request(`${ORIGIN}/`, { headers: { Authorization: basic("wrong") } }),
    makeEnv(),
  );
  assert.equal(bad.status, 401);
});

test("a Python-signed link sets an HttpOnly cookie and redirects cleanly", async () => {
  const link = makeLink();
  const token = new URL(link).searchParams.get("access");
  assert.match(token, /^v1\.\d+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  const response = await worker.fetch(new Request(link), makeEnv());
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), `${ORIGIN}/`);
  const cookie = response.headers.get("Set-Cookie") || "";
  assert.match(cookie, /^__Host-cf_pages_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);

  const cookieHeader = cookie.split(";")[0];
  const asset = await worker.fetch(
    new Request(`${ORIGIN}/data/portfolio.json`, { headers: { Cookie: cookieHeader } }),
    makeEnv(),
  );
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), "asset:/data/portfolio.json");
});

test("a valid link still redirects when a session cookie is already present", async () => {
  const link = makeLink();
  const token = new URL(link).searchParams.get("access");
  const response = await worker.fetch(
    new Request(link, { headers: { Cookie: `__Host-cf_pages_session=${token}` } }),
    makeEnv(),
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), `${ORIGIN}/`);
});

test("tampered, wrong-password, and expired links are rejected", async () => {
  const link = makeLink();
  const token = new URL(link).searchParams.get("access");
  const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;

  for (const url of [
    `${ORIGIN}/?access=${tampered}`,
    makeLink({ password: "another password" }),
    makeLink({ days: 1, now: Date.now() / 1000 - 2 * 86400 }),
  ]) {
    const response = await worker.fetch(new Request(url), makeEnv());
    assert.equal(response.status, 401);
    assert.match(await response.text(), /invalid or has expired/i);
  }
});

test("an expired cookie cannot access an asset", async () => {
  const expiredLink = makeLink({ days: 1, now: Date.now() / 1000 - 2 * 86400 });
  const expiredToken = new URL(expiredLink).searchParams.get("access");
  const response = await worker.fetch(
    new Request(`${ORIGIN}/`, {
      headers: { Cookie: `__Host-cf_pages_session=${expiredToken}` },
    }),
    makeEnv(),
  );
  assert.equal(response.status, 401);
});
