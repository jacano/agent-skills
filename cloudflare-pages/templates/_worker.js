/**
 * _worker.js — Cloudflare Pages, advanced mode.
 *
 * The whole published site is gated at the edge. There are two ways in:
 *
 *  1. HTTP Basic, checked against env.PORTAL_PASSWORD. The username is ignored.
 *  2. A signed, expiring link: /?access=v1.<exp>.<nonce>.<signature>
 *     A valid link sets an HttpOnly/Secure/SameSite=Lax cookie and redirects to
 *     the clean URL. The signature is HMAC-SHA256 keyed by PORTAL_PASSWORD with
 *     a fixed context; changing the password invalidates every existing link.
 *
 * The password is not in this file: it is a project secret:
 *     wrangler pages secret put PORTAL_PASSWORD --project-name <project>
 * and arrives here as env.PORTAL_PASSWORD.
 *
 * Generate links with ../link.py. Both files use TOKEN_CONTEXT below; keep
 * them in sync when changing the token format.
 */

const COOKIE_NAME = "__Host-cf_pages_session";
const TOKEN_CONTEXT = "cloudflare-pages-link-v1|";
const encoder = new TextEncoder();

function base64UrlToBytes(value) {
  let normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  normalized += "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return "";
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/**
 * @returns {Promise<{exp: number, nonce: string} | null>}
 */
async function verifyAccessToken(token, secret) {
  if (typeof token !== "string" || token.length > 160) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;

  const exp = Number(parts[1]);
  const nonce = parts[2];
  const signature = parts[3];
  if (!Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return null;
  if (!/^[A-Za-z0-9_-]{12,32}$/.test(nonce)) return null;
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(signature)) return null;

  let given;
  try {
    given = base64UrlToBytes(signature);
  } catch {
    return null;
  }

  const payload = `${parts[0]}.${parts[1]}.${parts[2]}`;
  const expected = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      encoder.encode(`${TOKEN_CONTEXT}${payload}`),
    ),
  );
  if (given.length !== expected.length) return null;

  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= given[index] ^ expected[index];
  }
  if (difference !== 0) return null;
  return { exp, nonce };
}

async function safeEqual(left, right) {
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const a = new Uint8Array(leftHash);
  const b = new Uint8Array(rightHash);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index] ^ b[index];
  }
  return difference === 0;
}

async function basicAuthorized(request, password) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Basic ")) return false;
  let given = "";
  try {
    const decoded = atob(header.slice(6));
    given = decoded.slice(decoded.indexOf(":") + 1);
  } catch {
    return false;
  }
  return safeEqual(given, password);
}

async function serveAsset(request, env) {
  const asset = await env.ASSETS.fetch(request);
  const response = new Response(asset.body, asset);
  response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

function cookieForToken(token, exp) {
  const now = Math.floor(Date.now() / 1000);
  const maxAge = Math.max(1, exp - now);
  return [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    `Expires=${new Date(exp * 1000).toUTCString()}`,
  ].join("; ");
}

function cleanUrl(request) {
  const url = new URL(request.url);
  url.searchParams.delete("access");
  return url.toString();
}

function redirectResponse(request, { setCookie } = {}) {
  const headers = {
    Location: cleanUrl(request),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  };
  if (setCookie) headers["Set-Cookie"] = setCookie;
  return new Response(null, { status: 302, headers });
}

function noSecretResponse() {
  return new Response("Site not configured: PORTAL_PASSWORD is missing.\n", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function gatePage(title, message, extra = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>${title}</title>
<style>
 body{margin:0;padding:2.5rem 1.25rem;background:#f4f6f8;color:#1b2733;
      font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
 .c{max-width:34rem;margin:0 auto;background:#fff;border:1px solid #dde3ea;
    border-radius:12px;padding:1.75rem 1.9rem}
 h1{margin:0 0 .35rem;font-size:1.35rem}
 p{margin:.85rem 0}
 .hint{background:#eef6ff;border-left:4px solid #2f6fed;border-radius:0 8px 8px 0;
       padding:.85rem 1rem;margin:1.25rem 0}
 code{background:#eef2f6;border-radius:4px;padding:.1rem .4rem;font-size:.95em}
 small{color:#5b6b7c}
</style></head><body><div class="c">
<h1>${title}</h1>
<p>${message}</p>
${extra}
<p><small>This site is private. Nothing is served without authentication.</small></p>
</div></body></html>`;
}

function unauthorizedResponse() {
  return new Response(
    gatePage(
      "Restricted",
      "This site is private. Enter the password or open a current signed access link.",
      `<div class="hint"><p><b>User:</b> <code>admin</code> — or anything else. It is ignored.</p>
<p><b>Password:</b> the one you were given. Only the password is checked.</p></div>
<p><small>Signed links expire. If yours has expired, ask for a new one.</small></p>`,
    ),
    {
      status: 401,
      headers: {
        "WWW-Authenticate":
          'Basic realm="private site - USER: admin (or anything) - only the PASSWORD matters", charset="UTF-8"',
        "Content-Type": "text/html; charset=utf-8",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
      },
    },
  );
}

function invalidLinkResponse() {
  return new Response(
    gatePage(
      "Link expired or invalid",
      "This access link is invalid or has expired.",
      `<p>Ask for a new link or enter with the portal password.</p>
<p><a href="/">Continue with password</a></p>`,
    ),
    {
      status: 401,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
      },
    },
  );
}

export default {
  async fetch(request, env) {
    const password = env.PORTAL_PASSWORD;
    if (!password) return noSecretResponse();

    const cookieToken = getCookie(request, COOKIE_NAME);
    const cookieSession = cookieToken
      ? await verifyAccessToken(cookieToken, password)
      : null;
    const accessToken = new URL(request.url).searchParams.get("access");

    // Handle ?access first, even when a session cookie already exists: a valid
    // link must always redirect to the clean URL rather than leave the token
    // sitting in the address bar.
    if (accessToken) {
      const linkSession = await verifyAccessToken(accessToken, password);
      if (linkSession) {
        return redirectResponse(request, {
          setCookie: cookieForToken(accessToken, linkSession.exp),
        });
      }
      if (cookieSession) return redirectResponse(request);
      return invalidLinkResponse();
    }

    if (cookieSession) return serveAsset(request, env);
    if (await basicAuthorized(request, password)) return serveAsset(request, env);
    return unauthorizedResponse();
  },
};
