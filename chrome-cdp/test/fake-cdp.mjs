// A fake Chrome DevTools endpoint, so the attach path can be tested without touching the
// person's browser and without a single Allow dialog.
//
//   node fake-cdp.mjs <port> <mode> [logfile] [browser-guid]
//
//   fast        answer immediately, and serve /json/version like a launched Chrome
//   delay:<ms>  stay silent for <ms> first, the way Chrome does while its dialog is open
//   never       accept the connection and never answer, the way an ignored dialog behaves
//   hold:<ms>   leave the handshake itself unanswered for <ms>: real Chrome's open dialog
//   deny:<ms>   drop the unanswered handshake after <ms>: the person pressed Cancel
//   revoke:<ms> attach, then drop the socket after <ms> while still listening
//   inspect     like fast, but 404 on every HTTP path (the chrome://inspect shape)
//
// The logfile gets one JSON line per accepted websocket: that is the count of "clients",
// which is the count of Allow dialogs a real Chrome would have shown.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const port = Number(process.argv[2] || 9391);
const rawMode = process.argv[3] || 'fast';
const logFile = process.argv[4] || '';
const guid = process.argv[5] || 'fake-guid';
const mode = rawMode.split(':')[0];
const delayMs = Number(rawMode.split(':')[1] || 3000);

function log(obj) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(obj) + '\n');
}

let connections = 0;
let created = 0;

const pages = [
  { targetId: 'PAGE-1', type: 'page', title: 'Fake page', url: 'https://example.com/dashboard' },
  { targetId: 'PAGE-2', type: 'page', title: 'Other page', url: 'https://example.org/' },
];

function answer(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'Browser.getVersion':
      return { id, result: { product: 'FakeChrome/158.0.0.0', protocolVersion: '1.3' } };
    case 'Target.getTargets':
      return { id, result: { targetInfos: pages } };
    case 'Target.attachToTarget':
      return { id, result: { sessionId: 'SESSION-1' } };
    case 'Target.detachFromTarget':
      return { id, result: {} };
    case 'Target.createTarget': {
      const targetId = `PAGE-NEW-${++created}`;
      pages.push({ targetId, type: 'page', title: 'Scratch tab', url: params?.url || 'about:blank' });
      return { id, result: { targetId } };
    }
    case 'Target.closeTarget': {
      const at = pages.findIndex((p) => p.targetId === params?.targetId);
      if (at >= 0) pages.splice(at, 1);
      return { id, result: {} };
    }
    case 'Runtime.evaluate': {
      const { expression, throwOnSideEffect } = params;
      if (throwOnSideEffect && expression.includes('click()')) {
        const description = 'EvalError: Possible side-effect in debug-evaluate';
        return { id, result: { result: {}, exceptionDetails: { exception: { description } } } };
      }
      const page = { title: 'Fake', url: 'https://example.com/', ready: true, text: 'Hello' };
      return { id, result: { result: { value: expression.includes('innerText') ? page : `echo:${expression}` } } };
    }
    case 'Storage.getCookies': {
      const c = { path: '/', expires: 2000000000.5, httpOnly: true, secure: true };
      return {
        id,
        result: {
          cookies: [
            { ...c, name: 'sid', value: 'S3CRET', domain: '.example.com' },
            { ...c, name: 'here', value: 'x', domain: 'app.example.com', expires: -1, httpOnly: false },
            { ...c, name: 'parentonly', value: 'x', domain: 'example.com' },
            { ...c, name: 'other', value: 'x', domain: '.ample.com' },
          ],
        },
      };
    }
    case 'Network.enable':
    case 'Page.navigate':
      return { id, result: {} };
    case 'Network.getResponseBody':
      return { id, result: { body: '{"total":7}', base64Encoded: false } };
    default:
      return { id, error: { code: -32601, message: `fake has no ${method}` } };
  }
}

function sendFrame(sock, text) {
  const payload = Buffer.from(text);
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  sock.write(Buffer.concat([header, payload]));
}

function readFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk]);
  const out = [];
  for (;;) {
    const b = state.buf;
    if (b.length < 2) break;
    const op = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) break;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) break;
      len = Number(b.readBigUInt64BE(2));
      off = 10;
    }
    let mask = null;
    if (masked) {
      if (b.length < off + 4) break;
      mask = b.subarray(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) break;
    const payload = Buffer.from(b.subarray(off, off + len));
    if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i % 4];
    state.buf = b.subarray(off + len);
    if (op === 0x8) out.push({ kind: 'close' });
    else if (op === 0x1) out.push({ kind: 'text', data: payload.toString('utf8') });
  }
  return out;
}

const server = http.createServer((req, res) => {
  if (mode !== 'inspect' && req.url === '/json/version') {
    const body = JSON.stringify({
      Browser: 'FakeChrome/158.0.0.0',
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${guid}`,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end();
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'] || '';
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  const grant = () =>
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  if (mode === 'deny') setTimeout(() => socket.destroy(), delayMs);
  else if (mode === 'hold') setTimeout(grant, delayMs);
  else grant();
  if (mode === 'revoke') setTimeout(() => socket.destroy(), delayMs);

  connections += 1;
  log({ t: Date.now(), ev: 'connect', n: connections, url: req.url, mode: rawMode });
  socket.__state = { buf: Buffer.alloc(0) };

  socket.on('data', (chunk) => {
    for (const frame of readFrames(socket.__state, chunk)) {
      if (frame.kind !== 'text') continue;
      let msg;
      try {
        msg = JSON.parse(frame.data);
      } catch {
        continue;
      }
      log({ t: Date.now(), ev: 'msg', method: msg.method, params: msg.params, n: connections });
      if (mode === 'never') continue;
      const reply = () => {
        if (socket.destroyed) return;
        try {
          sendFrame(socket, JSON.stringify(answer(msg)));
          if (msg.method === 'Page.navigate') {
            const event = (method, params) => sendFrame(socket, JSON.stringify({ method, sessionId: msg.sessionId, params }));
            const request = { url: 'https://api.example.com/v1/items?token=S3CRET', method: 'GET', headers: {} };
            event('Network.requestWillBeSent', { requestId: 'R1', type: 'Fetch', request });
            event('Network.requestWillBeSent', { requestId: 'R2', type: 'Image', request });
            event('Network.responseReceived', { requestId: 'R1', response: { status: 200, mimeType: 'application/json', headers: {} } });
          }
        } catch {}
      };
      if (mode === 'delay') setTimeout(reply, delayMs);
      else reply();
    }
  });

  socket.on('error', () => {});
  socket.on('close', () => log({ t: Date.now(), ev: 'close', n: connections }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ listening: port, mode: rawMode, log: logFile }));
});
