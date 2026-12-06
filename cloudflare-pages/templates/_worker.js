/**
 * _worker.js — Cloudflare Pages, advanced mode.
 *
 * Gates the whole published site behind HTTP basic authentication, checked at the edge
 * before any asset is served: without the password, neither the page nor any file beside it
 * can be downloaded. It is not a JavaScript password screen — those leave the files public,
 * and the first person to guess a URL is in.
 *
 * The password is not in this file. It is a project secret:
 *     wrangler pages secret put PORTAL_PASSWORD --project-name <project>
 * and arrives here as env.PORTAL_PASSWORD.
 *
 * The username is ignored; only the password is compared.
 */
export default {
  async fetch(request, env) {
    const pass = env.PORTAL_PASSWORD;

    // No secret configured: serve nothing. Failing closed is the only safe default.
    if (!pass) {
      return new Response('Site not configured: the PORTAL_PASSWORD secret is missing.\n', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const header = request.headers.get('Authorization') || '';
    if (header.startsWith('Basic ')) {
      let given = '';
      try {
        const decoded = atob(header.slice(6));
        given = decoded.slice(decoded.indexOf(':') + 1);
      } catch {
        given = '';
      }
      if (given === pass) {
        const asset = await env.ASSETS.fetch(request);
        const response = new Response(asset.body, asset);
        response.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
        response.headers.set('Cache-Control', 'private, no-store');
        return response;
      }
    }

    // 401 with the browser's own dialog. The realm is ASCII on purpose: it travels in a
    // header and not every browser reads accents there the same way.
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Restricted</title>
<style>
 body{margin:0;padding:2.5rem 1.25rem;background:#f4f6f8;color:#1b2733;
      font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
 .c{max-width:34rem;margin:0 auto;background:#fff;border:1px solid #dde3ea;
    border-radius:12px;padding:1.75rem 1.9rem}
 h1{margin:0 0 .35rem;font-size:1.3rem}
 p{margin:.85rem 0}
 .pista{background:#eef6ff;border-left:4px solid #2f6fed;border-radius:0 8px 8px 0;
        padding:.85rem 1rem;margin:1.25rem 0}
 code{background:#eef2f6;border-radius:4px;padding:.1rem .4rem;font-size:.95em}
 small{color:#5b6b7c}
</style></head><body><div class="c">
<h1>Restricted</h1>
<p>This site is private.</p>
<div class="pista">
  <p><b>User:</b> <code>admin</code> — or anything else. It is ignored.</p>
  <p><b>Password:</b> the one you were given. <small>Only the password is checked, and it is
     case sensitive.</small></p>
</div>
<p><small>Reload the page to get the dialog again.</small></p>
</div></body></html>`,
      {
        status: 401,
        headers: {
          'WWW-Authenticate':
            'Basic realm="private site - USER: admin (or anything) - only the PASSWORD matters", charset="UTF-8"',
          'Content-Type': 'text/html; charset=utf-8',
          'X-Robots-Tag': 'noindex, nofollow, noarchive',
        },
      },
    );
  },
};
