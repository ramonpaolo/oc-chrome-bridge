import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { LineDecoder, encodeLine, bridgeMain, wsAccept } from '../src/bridge.mjs';

test('LineDecoder junta pedaços, ignora \\r e lixo', () => {
  const junk = [];
  const d = new LineDecoder({ onJunk: (l) => junk.push(l) });
  assert.deepEqual(d.push('{"t":"a"}\r\n{"t'), [{ t: 'a' }]);
  assert.deepEqual(d.push('":"b"}\n'), [{ t: 'b' }]);
  assert.deepEqual(d.push('sh: node: not found\r\n\r\n[1,2]\n'), []);
  assert.deepEqual(junk, ['sh: node: not found', '[1,2]']);
});

test('LineDecoder aguenta linha de 5 MB em pedaços pequenos', () => {
  const d = new LineDecoder();
  const big = crypto.randomBytes(5 * 1024 * 1024).toString('base64');
  const line = encodeLine({ t: 'msg', c: 1, d: big });
  let got = [];
  for (let i = 0; i < line.length; i += 4096) got = got.concat(d.push(line.slice(i, i + 4096)));
  assert.equal(got.length, 1);
  assert.equal(got[0].d, big);
});

test('wsAccept segue a RFC 6455', () => {
  assert.equal(wsAccept('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

// ---- utilidades da ponte em teste ----
function startBridge(extra = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = [];
  const waiters = [];
  const dec = new LineDecoder();
  stdout.setEncoding('utf8');
  stdout.on('data', (c) => {
    for (const m of dec.push(c)) {
      lines.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
    }
  });
  let exited = null;
  const b = bridgeMain({ port: 0, stdin, stdout, onExit: (c) => (exited = c), ...extra });
  const next = (pred, ms = 3000) =>
    new Promise((res, rej) => {
      const hit = lines.find(pred);
      if (hit) { lines.splice(lines.indexOf(hit), 1); return res(hit); }
      const w = { pred, res: (m) => { clearTimeout(t); lines.splice(lines.indexOf(m), 1); res(m); } };
      const t = setTimeout(() => rej(new Error('timeout esperando linha')), ms);
      waiters.push(w);
    });
  const write = (o) => stdin.write(encodeLine(o));
  return { b, stdin, next, write, exited: () => exited };
}

async function ready(br) {
  await br.next((m) => m.t === 'boot');
  br.write({ t: 'hello', browserPath: '/devtools/browser/abc' });
  return (await br.next((m) => m.t === 'ready')).port;
}

test('ponte: /json/version aponta para ela mesma', async () => {
  const br = startBridge();
  const port = await ready(br);
  const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  assert.equal(v.webSocketDebuggerUrl, `ws://127.0.0.1:${port}/devtools/browser/abc`);
  br.b.close();
});

test('ponte: mensagens grandes vão e voltam íntegras pelo WebSocket', async () => {
  const br = startBridge();
  const port = await ready(br);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/abc`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const open = await br.next((m) => m.t === 'open');
  assert.equal(open.path, '/devtools/browser/abc');

  const big = 'x'.repeat(200 * 1024) + 'ção';
  ws.send(big);
  const msg = await br.next((m) => m.t === 'msg');
  assert.equal(Buffer.from(msg.d, 'base64').toString('utf8'), big);

  const back = 'y'.repeat(3 * 1024 * 1024) + 'é';
  const got = new Promise((r) => (ws.onmessage = (e) => r(e.data)));
  br.write({ t: 'msg', c: open.c, d: Buffer.from(back).toString('base64') });
  assert.equal(await got, back);

  const closed = new Promise((r) => (ws.onclose = r));
  br.write({ t: 'close', c: open.c });
  await closed;
  br.b.close();
});

test('ponte: cliente fechando avisa o PC', async () => {
  const br = startBridge();
  const port = await ready(br);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/abc`);
  await new Promise((r) => (ws.onopen = r));
  const open = await br.next((m) => m.t === 'open');
  ws.close();
  const c = await br.next((m) => m.t === 'close');
  assert.equal(c.c, open.c);
  br.b.close();
});

// Frame cru de cliente (mascarado)
function clientFrame(opcode, payload, fin = true) {
  const mask = crypto.randomBytes(4);
  const p = Buffer.from(payload);
  const masked = Buffer.from(p.map((x, i) => x ^ mask[i & 3]));
  let h;
  if (p.length < 126) h = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | p.length]);
  else { h = Buffer.alloc(4); h[0] = (fin ? 0x80 : 0) | opcode; h[1] = 0x80 | 126; h.writeUInt16BE(p.length, 2); }
  return Buffer.concat([h, mask, masked]);
}

test('ponte: responde ping com pong e remonta fragmentos', async () => {
  const br = startBridge();
  const port = await ready(br);
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  sock.write('GET /devtools/browser/abc HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => (buf = Buffer.concat([buf, d])));
  await new Promise((r) => setTimeout(r, 100));
  assert.match(buf.toString('latin1'), /101 Switching Protocols/);
  assert.match(buf.toString('latin1'), /s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  buf = Buffer.alloc(0);

  sock.write(clientFrame(9, 'oi'));
  // fragmentado: "ab" + ping no meio + "cd"
  sock.write(clientFrame(1, 'ab', false));
  sock.write(clientFrame(9, 'p2'));
  sock.write(clientFrame(0, 'cd', true));
  const msg = await br.next((m) => m.t === 'msg');
  assert.equal(Buffer.from(msg.d, 'base64').toString(), 'abcd');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(buf[0], 0x8a); // pong
  assert.equal(buf.subarray(2, 4).toString(), 'oi');
  sock.destroy();
  br.b.close();
});

test('ponte: sem nada do PC por idleMs, encerra e libera a porta', async () => {
  const br = startBridge({ idleMs: 300 });
  const port = await ready(br);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(br.exited(), 0);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`));
});

test('ponte: ping mantém viva', async () => {
  const br = startBridge({ idleMs: 300 });
  await ready(br);
  for (let i = 0; i < 6; i++) {
    br.write({ t: 'ping' });
    await br.next((m) => m.t === 'pong');
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(br.exited(), null);
  br.b.close();
});

test('ponte: hello com caminho estranho é recusado', async () => {
  const br = startBridge();
  await br.next((m) => m.t === 'boot');
  br.write({ t: 'hello', browserPath: '/devtools/browser/../../x' });
  const e = await br.next((m) => m.t === 'error');
  assert.equal(e.code, 'BAD_HELLO');
  br.b.close();
});
