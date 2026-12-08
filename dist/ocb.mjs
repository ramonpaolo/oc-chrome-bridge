#!/usr/bin/env node
// oc-chrome-bridge (arquivo único gerado por scripts/bundle.mjs — não edite à mão)
import http from 'node:http';
import crypto from 'node:crypto';
globalThis.__OCB_BRIDGE_SOURCE__ = "// oc-chrome-bridge — ponte que roda NO SERVIDOR, dentro de um terminal (PTY) do OpenCode.\n//\n// Este arquivo é enviado inteiro pelo ajudante do PC como `node --input-type=module -e <código>`.\n// Por isso ele precisa ser autocontido: só módulos nativos do Node, nada de dependências.\n//\n// O que ele faz:\n// - liga o terminal em modo raw (bytes passam intactos);\n// - escuta 127.0.0.1:<porta> fingindo ser o endpoint de depuração do Chrome\n//   (`/json/version` + WebSocket em `/devtools/...`), para o chrome-devtools-mcp se conectar;\n// - cada conexão WebSocket vira um \"canal\"; as mensagens viajam até o PC como linhas JSON\n//   (payload em base64) pela saída do terminal, e voltam pela entrada do terminal.\n\nimport http from 'node:http';\nimport crypto from 'node:crypto';\n\nexport const PROTOCOL_VERSION = 1;\nconst WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';\nconst MAX_LINE = 256 * 1024 * 1024; // linha absurda = descarta (proteção de memória)\nconst MAX_WS_MESSAGE = 256 * 1024 * 1024;\n\n/** Codifica um objeto como uma linha do protocolo. */\nexport function encodeLine(obj) {\n  return JSON.stringify(obj) + '\\n';\n}\n\n/**\n * Junta pedaços de texto em linhas JSON. Ignora `\\r`, linhas vazias e linhas que não são\n * objetos do protocolo (essas vão para `onJunk`, útil para diagnóstico).\n */\nexport class LineDecoder {\n  #parts = [];\n  #size = 0;\n  #onJunk;\n\n  constructor({ onJunk } = {}) {\n    this.#onJunk = onJunk;\n  }\n\n  push(chunk) {\n    const out = [];\n    const pieces = String(chunk).split('\\n');\n    for (let i = 0; i < pieces.length; i++) {\n      const piece = pieces[i];\n      const last = i === pieces.length - 1;\n      if (last) {\n        if (piece) {\n          this.#parts.push(piece);\n          this.#size += piece.length;\n          if (this.#size > MAX_LINE) {\n            this.#parts = [];\n            this.#size = 0;\n          }\n        }\n        break;\n      }\n      const line = (this.#parts.length ? this.#parts.join('') + piece : piece).replace(/\\r/g, '').trim();\n      this.#parts = [];\n      this.#size = 0;\n      if (!line) continue;\n      let obj;\n      try {\n        obj = JSON.parse(line);\n      } catch {\n        this.#onJunk?.(line);\n        continue;\n      }\n      if (obj && typeof obj === 'object' && typeof obj.t === 'string') out.push(obj);\n      else this.#onJunk?.(line);\n    }\n    return out;\n  }\n}\n\n/** Valor de `Sec-WebSocket-Accept` para uma chave (RFC 6455). */\nexport function wsAccept(key) {\n  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');\n}\n\n/** Monta um frame do servidor (sem máscara). */\nexport function wsFrame(opcode, payload = Buffer.alloc(0)) {\n  const len = payload.length;\n  let header;\n  if (len < 126) {\n    header = Buffer.from([0x80 | opcode, len]);\n  } else if (len < 65536) {\n    header = Buffer.alloc(4);\n    header[0] = 0x80 | opcode;\n    header[1] = 126;\n    header.writeUInt16BE(len, 2);\n  } else {\n    header = Buffer.alloc(10);\n    header[0] = 0x80 | opcode;\n    header[1] = 127;\n    header.writeBigUInt64BE(BigInt(len), 2);\n  }\n  return Buffer.concat([header, payload]);\n}\n\n/**\n * Conexão WebSocket do lado servidor, mínima mas completa para CDP:\n * texto/binário, fragmentação, ping/pong, close, payload de 64 bits, máscara obrigatória.\n */\nexport class WsConn {\n  #socket;\n  #chunks = [];\n  #len = 0;\n  #fragOpcode = 0;\n  #frags = [];\n  #fragLen = 0;\n  #closed = false;\n  #onMessage;\n  #onClose;\n\n  constructor(socket, { onMessage, onClose, head } = {}) {\n    this.#socket = socket;\n    this.#onMessage = onMessage;\n    this.#onClose = onClose;\n    socket.setNoDelay?.(true);\n    socket.on('data', (d) => this.#feed(d));\n    socket.on('close', () => this.#finish());\n    socket.on('error', () => this.#finish());\n    if (head?.length) this.#feed(head);\n  }\n\n  get closed() {\n    return this.#closed;\n  }\n\n  send(data, binary = false) {\n    if (this.#closed) return;\n    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');\n    this.#socket.write(wsFrame(binary ? 2 : 1, payload));\n  }\n\n  close(code = 1000) {\n    if (this.#closed) return;\n    const p = Buffer.alloc(2);\n    p.writeUInt16BE(code, 0);\n    try {\n      this.#socket.write(wsFrame(8, p));\n    } catch {}\n    this.#socket.end();\n    this.#finish();\n  }\n\n  #finish() {\n    if (this.#closed) return;\n    this.#closed = true;\n    try {\n      this.#socket.destroySoon?.();\n    } catch {}\n    this.#onClose?.();\n  }\n\n  #take(n) {\n    // Junta exatamente n bytes do início da fila.\n    if (this.#chunks[0].length === n) {\n      this.#len -= n;\n      return this.#chunks.shift();\n    }\n    if (this.#chunks[0].length > n) {\n      const c = this.#chunks[0];\n      this.#chunks[0] = c.subarray(n);\n      this.#len -= n;\n      return c.subarray(0, n);\n    }\n    const out = Buffer.allocUnsafe(n);\n    let off = 0;\n    while (off < n) {\n      const c = this.#chunks[0];\n      const need = n - off;\n      if (c.length <= need) {\n        c.copy(out, off);\n        off += c.length;\n        this.#chunks.shift();\n      } else {\n        c.copy(out, off, 0, need);\n        this.#chunks[0] = c.subarray(need);\n        off += need;\n      }\n    }\n    this.#len -= n;\n    return out;\n  }\n\n  #peek(n) {\n    if (this.#chunks[0].length >= n) return this.#chunks[0].subarray(0, n);\n    return Buffer.concat(this.#chunks, Math.min(this.#len, 64)).subarray(0, n);\n  }\n\n  #feed(d) {\n    if (this.#closed) return;\n    this.#chunks.push(d);\n    this.#len += d.length;\n    while (!this.#closed && this.#len >= 2) {\n      const h = this.#peek(Math.min(this.#len, 14));\n      const fin = (h[0] & 0x80) !== 0;\n      const opcode = h[0] & 0x0f;\n      const masked = (h[1] & 0x80) !== 0;\n      let len = h[1] & 0x7f;\n      let hlen = 2;\n      if (len === 126) {\n        if (h.length < 4) return;\n        len = h.readUInt16BE(2);\n        hlen = 4;\n      } else if (len === 127) {\n        if (h.length < 10) return;\n        const big = h.readBigUInt64BE(2);\n        if (big > BigInt(MAX_WS_MESSAGE)) return this.close(1009);\n        len = Number(big);\n        hlen = 10;\n      }\n      if (!masked) return this.close(1002); // cliente precisa mascarar\n      const total = hlen + 4 + len;\n      if (this.#len < total) return;\n      const frame = this.#take(total);\n      const mask = frame.subarray(hlen, hlen + 4);\n      const payload = Buffer.from(frame.subarray(hlen + 4));\n      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];\n      this.#handle(fin, opcode, payload);\n    }\n  }\n\n  #handle(fin, opcode, payload) {\n    if (opcode === 8) {\n      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;\n      return this.close(code === 1005 || code === 1006 ? 1000 : code);\n    }\n    if (opcode === 9) {\n      if (!this.#closed) this.#socket.write(wsFrame(10, payload));\n      return;\n    }\n    if (opcode === 10) return;\n    if (opcode === 1 || opcode === 2) {\n      if (this.#fragOpcode) return this.close(1002);\n      if (fin) return this.#onMessage?.(payload, opcode === 2);\n      this.#fragOpcode = opcode;\n      this.#frags = [payload];\n      this.#fragLen = payload.length;\n      return;\n    }\n    if (opcode === 0) {\n      if (!this.#fragOpcode) return this.close(1002);\n      this.#frags.push(payload);\n      this.#fragLen += payload.length;\n      if (this.#fragLen > MAX_WS_MESSAGE) return this.close(1009);\n      if (fin) {\n        const msg = Buffer.concat(this.#frags, this.#fragLen);\n        const binary = this.#fragOpcode === 2;\n        this.#fragOpcode = 0;\n        this.#frags = [];\n        this.#fragLen = 0;\n        this.#onMessage?.(msg, binary);\n      }\n      return;\n    }\n    this.close(1002);\n  }\n}\n\n/**\n * Roda a ponte.\n * @param {object} o\n * @param {number} o.port porta local (127.0.0.1)\n * @param {number} [o.idleMs] encerra se o PC ficar esse tempo sem mandar nada\n * @param {import('node:stream').Readable} o.stdin\n * @param {import('node:stream').Writable} o.stdout\n * @param {(code:number)=>void} [o.onExit] chamado ao encerrar (no servidor: process.exit)\n */\nexport function bridgeMain({ port, idleMs = 45000, stdin, stdout, onExit, host = '127.0.0.1' }) {\n  const channels = new Map();\n  let nextChannel = 1;\n  let browserPath = null;\n  let server = null;\n  let lastInput = Date.now();\n  let done = false;\n\n  const send = (obj) => {\n    if (done) return;\n    try {\n      stdout.write(encodeLine(obj));\n    } catch {}\n  };\n\n  const shutdown = (code = 0, reason = 'close') => {\n    if (done) return;\n    send({ t: 'exit', reason });\n    done = true;\n    clearInterval(idleTimer);\n    for (const conn of channels.values()) conn.close(1001);\n    channels.clear();\n    server?.close();\n    server?.closeAllConnections?.();\n    try {\n      stdin.pause();\n    } catch {}\n    onExit?.(code);\n  };\n\n  const versionJson = () => ({\n    Browser: 'Chrome/oc-chrome-bridge',\n    'Protocol-Version': '1.3',\n    'User-Agent': 'oc-chrome-bridge',\n    webSocketDebuggerUrl: `ws://${host}:${port}${browserPath}`,\n  });\n\n  const startServer = () => {\n    server = http.createServer((req, res) => {\n      const path = (req.url || '/').split('?')[0].replace(/\\/+$/, '');\n      if (req.method === 'GET' && path === '/json/version') {\n        res.writeHead(200, { 'content-type': 'application/json' });\n        return res.end(JSON.stringify(versionJson()));\n      }\n      if (req.method === 'GET' && (path === '/json' || path === '/json/list')) {\n        res.writeHead(200, { 'content-type': 'application/json' });\n        return res.end('[]');\n      }\n      res.writeHead(404, { 'content-type': 'text/plain' });\n      res.end('not found');\n    });\n    server.on('upgrade', (req, socket, head) => {\n      const key = req.headers['sec-websocket-key'];\n      const path = (req.url || '').split('?')[0];\n      if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key || !path.startsWith('/devtools/')) {\n        socket.end('HTTP/1.1 400 Bad Request\\r\\n\\r\\n');\n        return;\n      }\n      socket.write(\n        'HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n' +\n          `Sec-WebSocket-Accept: ${wsAccept(key)}\\r\\n\\r\\n`,\n      );\n      const c = nextChannel++;\n      const conn = new WsConn(socket, {\n        head,\n        onMessage: (payload, binary) => send(binary ? { t: 'msg', c, d: payload.toString('base64'), b: 1 } : { t: 'msg', c, d: payload.toString('base64') }),\n        onClose: () => {\n          if (channels.delete(c)) send({ t: 'close', c });\n        },\n      });\n      channels.set(c, conn);\n      send({ t: 'open', c, path });\n    });\n    server.on('error', (err) => {\n      send({ t: 'error', code: err.code || 'ERR', message: err.message });\n      shutdown(1, 'listen-error');\n    });\n    server.listen(port, host, () => {\n      port = server.address().port;\n      send({ t: 'ready', port, v: PROTOCOL_VERSION });\n    });\n  };\n\n  const decoder = new LineDecoder();\n  const onLine = (m) => {\n    if (m.t === 'hello') {\n      if (typeof m.browserPath !== 'string' || !/^\\/devtools\\/browser\\/[A-Za-z0-9._-]+$/.test(m.browserPath)) {\n        send({ t: 'error', code: 'BAD_HELLO', message: 'browserPath inválido' });\n        return;\n      }\n      browserPath = m.browserPath;\n      if (!server) startServer();\n      else send({ t: 'ready', port, v: PROTOCOL_VERSION });\n    } else if (m.t === 'msg') {\n      const conn = channels.get(m.c);\n      if (conn && typeof m.d === 'string') conn.send(Buffer.from(m.d, 'base64'), !!m.b);\n    } else if (m.t === 'close') {\n      const conn = channels.get(m.c);\n      if (conn) {\n        channels.delete(m.c);\n        conn.close(1000);\n      }\n    } else if (m.t === 'ping') {\n      send({ t: 'pong' });\n    } else if (m.t === 'bye') {\n      shutdown(0, 'bye');\n    }\n  };\n\n  if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);\n  stdin.setEncoding?.('utf8');\n  stdin.on('data', (chunk) => {\n    lastInput = Date.now();\n    for (const m of decoder.push(chunk)) onLine(m);\n  });\n  stdin.on('end', () => shutdown(0, 'stdin-end'));\n  stdin.on('close', () => shutdown(0, 'stdin-close'));\n  stdin.resume?.();\n\n  const idleTimer = setInterval(() => {\n    if (Date.now() - lastInput > idleMs) shutdown(0, 'idle');\n  }, Math.min(1000, Math.max(50, Math.floor(idleMs / 4))));\n\n  send({ t: 'boot', v: PROTOCOL_VERSION, node: process.versions.node });\n\n  return {\n    close: () => shutdown(0),\n    get port() {\n      return port;\n    },\n  };\n}\n";
// oc-chrome-bridge — ponte que roda NO SERVIDOR, dentro de um terminal (PTY) do OpenCode.
//
// Este arquivo é enviado inteiro pelo ajudante do PC como `node --input-type=module -e <código>`.
// Por isso ele precisa ser autocontido: só módulos nativos do Node, nada de dependências.
//
// O que ele faz:
// - liga o terminal em modo raw (bytes passam intactos);
// - escuta 127.0.0.1:<porta> fingindo ser o endpoint de depuração do Chrome
//   (`/json/version` + WebSocket em `/devtools/...`), para o chrome-devtools-mcp se conectar;
// - cada conexão WebSocket vira um "canal"; as mensagens viajam até o PC como linhas JSON
//   (payload em base64) pela saída do terminal, e voltam pela entrada do terminal.




export const PROTOCOL_VERSION = 1;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_LINE = 256 * 1024 * 1024; // linha absurda = descarta (proteção de memória)
const MAX_WS_MESSAGE = 256 * 1024 * 1024;

/** Codifica um objeto como uma linha do protocolo. */
export function encodeLine(obj) {
  return JSON.stringify(obj) + '\n';
}

/**
 * Junta pedaços de texto em linhas JSON. Ignora `\r`, linhas vazias e linhas que não são
 * objetos do protocolo (essas vão para `onJunk`, útil para diagnóstico).
 */
export class LineDecoder {
  #parts = [];
  #size = 0;
  #onJunk;

  constructor({ onJunk } = {}) {
    this.#onJunk = onJunk;
  }

  push(chunk) {
    const out = [];
    const pieces = String(chunk).split('\n');
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      const last = i === pieces.length - 1;
      if (last) {
        if (piece) {
          this.#parts.push(piece);
          this.#size += piece.length;
          if (this.#size > MAX_LINE) {
            this.#parts = [];
            this.#size = 0;
          }
        }
        break;
      }
      const line = (this.#parts.length ? this.#parts.join('') + piece : piece).replace(/\r/g, '').trim();
      this.#parts = [];
      this.#size = 0;
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        this.#onJunk?.(line);
        continue;
      }
      if (obj && typeof obj === 'object' && typeof obj.t === 'string') out.push(obj);
      else this.#onJunk?.(line);
    }
    return out;
  }
}

/** Valor de `Sec-WebSocket-Accept` para uma chave (RFC 6455). */
export function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** Monta um frame do servidor (sem máscara). */
export function wsFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Conexão WebSocket do lado servidor, mínima mas completa para CDP:
 * texto/binário, fragmentação, ping/pong, close, payload de 64 bits, máscara obrigatória.
 */
export class WsConn {
  #socket;
  #chunks = [];
  #len = 0;
  #fragOpcode = 0;
  #frags = [];
  #fragLen = 0;
  #closed = false;
  #onMessage;
  #onClose;

  constructor(socket, { onMessage, onClose, head } = {}) {
    this.#socket = socket;
    this.#onMessage = onMessage;
    this.#onClose = onClose;
    socket.setNoDelay?.(true);
    socket.on('data', (d) => this.#feed(d));
    socket.on('close', () => this.#finish());
    socket.on('error', () => this.#finish());
    if (head?.length) this.#feed(head);
  }

  get closed() {
    return this.#closed;
  }

  send(data, binary = false) {
    if (this.#closed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    this.#socket.write(wsFrame(binary ? 2 : 1, payload));
  }

  close(code = 1000) {
    if (this.#closed) return;
    const p = Buffer.alloc(2);
    p.writeUInt16BE(code, 0);
    try {
      this.#socket.write(wsFrame(8, p));
    } catch {}
    this.#socket.end();
    this.#finish();
  }

  #finish() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#socket.destroySoon?.();
    } catch {}
    this.#onClose?.();
  }

  #take(n) {
    // Junta exatamente n bytes do início da fila.
    if (this.#chunks[0].length === n) {
      this.#len -= n;
      return this.#chunks.shift();
    }
    if (this.#chunks[0].length > n) {
      const c = this.#chunks[0];
      this.#chunks[0] = c.subarray(n);
      this.#len -= n;
      return c.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const c = this.#chunks[0];
      const need = n - off;
      if (c.length <= need) {
        c.copy(out, off);
        off += c.length;
        this.#chunks.shift();
      } else {
        c.copy(out, off, 0, need);
        this.#chunks[0] = c.subarray(need);
        off += need;
      }
    }
    this.#len -= n;
    return out;
  }

  #peek(n) {
    if (this.#chunks[0].length >= n) return this.#chunks[0].subarray(0, n);
    return Buffer.concat(this.#chunks, Math.min(this.#len, 64)).subarray(0, n);
  }

  #feed(d) {
    if (this.#closed) return;
    this.#chunks.push(d);
    this.#len += d.length;
    while (!this.#closed && this.#len >= 2) {
      const h = this.#peek(Math.min(this.#len, 14));
      const fin = (h[0] & 0x80) !== 0;
      const opcode = h[0] & 0x0f;
      const masked = (h[1] & 0x80) !== 0;
      let len = h[1] & 0x7f;
      let hlen = 2;
      if (len === 126) {
        if (h.length < 4) return;
        len = h.readUInt16BE(2);
        hlen = 4;
      } else if (len === 127) {
        if (h.length < 10) return;
        const big = h.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_MESSAGE)) return this.close(1009);
        len = Number(big);
        hlen = 10;
      }
      if (!masked) return this.close(1002); // cliente precisa mascarar
      const total = hlen + 4 + len;
      if (this.#len < total) return;
      const frame = this.#take(total);
      const mask = frame.subarray(hlen, hlen + 4);
      const payload = Buffer.from(frame.subarray(hlen + 4));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.#handle(fin, opcode, payload);
    }
  }

  #handle(fin, opcode, payload) {
    if (opcode === 8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      return this.close(code === 1005 || code === 1006 ? 1000 : code);
    }
    if (opcode === 9) {
      if (!this.#closed) this.#socket.write(wsFrame(10, payload));
      return;
    }
    if (opcode === 10) return;
    if (opcode === 1 || opcode === 2) {
      if (this.#fragOpcode) return this.close(1002);
      if (fin) return this.#onMessage?.(payload, opcode === 2);
      this.#fragOpcode = opcode;
      this.#frags = [payload];
      this.#fragLen = payload.length;
      return;
    }
    if (opcode === 0) {
      if (!this.#fragOpcode) return this.close(1002);
      this.#frags.push(payload);
      this.#fragLen += payload.length;
      if (this.#fragLen > MAX_WS_MESSAGE) return this.close(1009);
      if (fin) {
        const msg = Buffer.concat(this.#frags, this.#fragLen);
        const binary = this.#fragOpcode === 2;
        this.#fragOpcode = 0;
        this.#frags = [];
        this.#fragLen = 0;
        this.#onMessage?.(msg, binary);
      }
      return;
    }
    this.close(1002);
  }
}

/**
 * Roda a ponte.
 * @param {object} o
 * @param {number} o.port porta local (127.0.0.1)
 * @param {number} [o.idleMs] encerra se o PC ficar esse tempo sem mandar nada
 * @param {import('node:stream').Readable} o.stdin
 * @param {import('node:stream').Writable} o.stdout
 * @param {(code:number)=>void} [o.onExit] chamado ao encerrar (no servidor: process.exit)
 */
export function bridgeMain({ port, idleMs = 45000, stdin, stdout, onExit, host = '127.0.0.1' }) {
  const channels = new Map();
  let nextChannel = 1;
  let browserPath = null;
  let server = null;
  let lastInput = Date.now();
  let done = false;

  const send = (obj) => {
    if (done) return;
    try {
      stdout.write(encodeLine(obj));
    } catch {}
  };

  const shutdown = (code = 0, reason = 'close') => {
    if (done) return;
    send({ t: 'exit', reason });
    done = true;
    clearInterval(idleTimer);
    for (const conn of channels.values()) conn.close(1001);
    channels.clear();
    server?.close();
    server?.closeAllConnections?.();
    try {
      stdin.pause();
    } catch {}
    onExit?.(code);
  };

  const versionJson = () => ({
    Browser: 'Chrome/oc-chrome-bridge',
    'Protocol-Version': '1.3',
    'User-Agent': 'oc-chrome-bridge',
    webSocketDebuggerUrl: `ws://${host}:${port}${browserPath}`,
  });

  const startServer = () => {
    server = http.createServer((req, res) => {
      const path = (req.url || '/').split('?')[0].replace(/\/+$/, '');
      if (req.method === 'GET' && path === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(versionJson()));
      }
      if (req.method === 'GET' && (path === '/json' || path === '/json/list')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('[]');
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    server.on('upgrade', (req, socket, head) => {
      const key = req.headers['sec-websocket-key'];
      const path = (req.url || '').split('?')[0];
      if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key || !path.startsWith('/devtools/')) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
      );
      const c = nextChannel++;
      const conn = new WsConn(socket, {
        head,
        onMessage: (payload, binary) => send(binary ? { t: 'msg', c, d: payload.toString('base64'), b: 1 } : { t: 'msg', c, d: payload.toString('base64') }),
        onClose: () => {
          if (channels.delete(c)) send({ t: 'close', c });
        },
      });
      channels.set(c, conn);
      send({ t: 'open', c, path });
    });
    server.on('error', (err) => {
      send({ t: 'error', code: err.code || 'ERR', message: err.message });
      shutdown(1, 'listen-error');
    });
    server.listen(port, host, () => {
      port = server.address().port;
      send({ t: 'ready', port, v: PROTOCOL_VERSION });
    });
  };

  const decoder = new LineDecoder();
  const onLine = (m) => {
    if (m.t === 'hello') {
      if (typeof m.browserPath !== 'string' || !/^\/devtools\/browser\/[A-Za-z0-9._-]+$/.test(m.browserPath)) {
        send({ t: 'error', code: 'BAD_HELLO', message: 'browserPath inválido' });
        return;
      }
      browserPath = m.browserPath;
      if (!server) startServer();
      else send({ t: 'ready', port, v: PROTOCOL_VERSION });
    } else if (m.t === 'msg') {
      const conn = channels.get(m.c);
      if (conn && typeof m.d === 'string') conn.send(Buffer.from(m.d, 'base64'), !!m.b);
    } else if (m.t === 'close') {
      const conn = channels.get(m.c);
      if (conn) {
        channels.delete(m.c);
        conn.close(1000);
      }
    } else if (m.t === 'ping') {
      send({ t: 'pong' });
    } else if (m.t === 'bye') {
      shutdown(0, 'bye');
    }
  };

  if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
  stdin.setEncoding?.('utf8');
  stdin.on('data', (chunk) => {
    lastInput = Date.now();
    for (const m of decoder.push(chunk)) onLine(m);
  });
  stdin.on('end', () => shutdown(0, 'stdin-end'));
  stdin.on('close', () => shutdown(0, 'stdin-close'));
  stdin.resume?.();

  const idleTimer = setInterval(() => {
    if (Date.now() - lastInput > idleMs) shutdown(0, 'idle');
  }, Math.min(1000, Math.max(50, Math.floor(idleMs / 4))));

  send({ t: 'boot', v: PROTOCOL_VERSION, node: process.versions.node });

  return {
    close: () => shutdown(0),
    get port() {
      return port;
    },
  };
}

// oc-chrome-bridge — ajudante que roda NO SEU PC.
//
// Ele abre um terminal (PTY) no OpenCode do servidor, sobe a ponte lá dentro e liga cada
// conexão que o chrome-devtools-mcp fizer na ponte a uma conexão com o seu Chrome local.
// Só precisa do Node 22+ (WebSocket nativo). Nenhuma dependência.

import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';


export const VERSION = '0.1.0';
export const PTY_TITLE = 'oc-chrome-bridge';
export const DEFAULT_PORT = 9333;
/** Nome do terminal da ponte: um por porta, para pontes em portas diferentes não se derrubarem. */
export function ptyTitle(port) {
  return Number(port) === DEFAULT_PORT ? PTY_TITLE : `${PTY_TITLE}:${Number(port)}`;
}
export const MCP_PACKAGE = 'chrome-devtools-mcp@1.15.0';
const PING_MS = 15000;
const DEAD_MS = 45000;
const BOOT_TIMEOUT_MS = 20000;
const BACKOFF = [1000, 2000, 5000, 10000];

// ------------------------------------------------------------------ segurança

/** Só caminhos de depuração do Chrome; nada de subir diretório, outra porta ou outro host. */
export function isAllowedPath(p) {
  return typeof p === 'string' && /^\/devtools\/(browser|page)\/[A-Za-z0-9._-]+$/.test(p) && !p.includes('..');
}

// ------------------------------------------------------------------ Chrome local

/** Pastas de perfil padrão do Chrome por sistema e canal. */
export function defaultProfileDir({ channel = 'stable', platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const names = {
    linux: { stable: 'google-chrome', beta: 'google-chrome-beta', canary: 'google-chrome-unstable', dev: 'google-chrome-unstable', chromium: 'chromium' },
    darwin: { stable: 'Google/Chrome', beta: 'Google/Chrome Beta', canary: 'Google/Chrome Canary', dev: 'Google/Chrome Dev', chromium: 'Chromium' },
    win32: { stable: 'Google/Chrome/User Data', beta: 'Google/Chrome Beta/User Data', canary: 'Google/Chrome SxS/User Data', dev: 'Google/Chrome Dev/User Data', chromium: 'Chromium/User Data' },
  };
  const table = names[platform] ?? names.linux;
  const rel = table[channel];
  if (!rel) throw new Error(`Canal desconhecido: ${channel} (use stable, beta, dev, canary ou chromium)`);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', ...rel.split('/'));
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), ...rel.split('/'));
  return path.join(env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || path.join(home, '.config'), rel);
}

function canConnect(port, host = '127.0.0.1', ms = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok) => {
      clearTimeout(t);
      s.destroy();
      resolve(ok);
    };
    const t = setTimeout(() => done(false), ms);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/**
 * Descobre como falar com o Chrome local.
 * - `chrome` = URL http(s) (Chrome aberto com --remote-debugging-port): lê /json/version.
 * - senão: lê `DevToolsActivePort` do perfil (Chrome 144+ com chrome://inspect/#remote-debugging).
 * @returns {Promise<{port:number, browserPath:string, source:string}>}
 */
export async function findChromeEndpoint({ chrome = 'auto', channel = 'stable', profileDir, platform, env, home, checkPort = true } = {}) {
  if (chrome && chrome !== 'auto') {
    let url;
    try {
      url = new URL(chrome);
    } catch {
      throw new Error(`--chrome inválido: ${chrome} (use "auto" ou algo como http://127.0.0.1:9222)`);
    }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('--chrome precisa ser local (127.0.0.1/localhost).');
    let v;
    try {
      v = await (await fetch(new URL('/json/version', url))).json();
    } catch (e) {
      throw new Error(`Não consegui falar com o Chrome em ${url.origin} (${e.message}). Ele foi aberto com --remote-debugging-port?`);
    }
    const ws = new URL(v.webSocketDebuggerUrl);
    return { port: Number(ws.port || url.port), browserPath: ws.pathname, source: url.origin };
  }

  const dir = profileDir ?? defaultProfileDir({ channel, platform, env, home });
  const file = path.join(dir, 'DevToolsActivePort');
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(
      `Não achei ${file}.\n` +
        '  1. Abra o Chrome (versão 144 ou mais nova).\n' +
        '  2. Acesse chrome://inspect/#remote-debugging e ligue a depuração remota.\n' +
        '  3. Rode de novo. (Perfil em outro lugar? use --profile-dir; Chrome Beta/Canary? use --channel.)',
    );
  }
  const [rawPort, rawPath] = content.split('\n').map((l) => l.trim()).filter(Boolean);
  const port = parseInt(rawPort, 10);
  if (!(port > 0 && port < 65536) || !rawPath || !/^\/devtools\/browser\/[A-Za-z0-9._-]+$/.test(rawPath)) {
    throw new Error(`${file} tem conteúdo inesperado. Desligue e ligue a depuração em chrome://inspect/#remote-debugging.`);
  }
  if (checkPort && !(await canConnect(port))) {
    throw new Error(
      `O Chrome não está escutando na porta ${port} (arquivo ${file} antigo?).\n` +
        '  Abra o Chrome e confira em chrome://inspect/#remote-debugging se a depuração remota está ligada.',
    );
  }
  return { port, browserPath: rawPath, source: dir };
}

// ------------------------------------------------------------------ API do OpenCode

export function makeApi({ url, user = 'opencode', password, fetchImpl = fetch }) {
  const base = url.replace(/\/+$/, '');
  const authorization = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
  const call = async (method, p, body) => {
    let res;
    try {
      res = await fetchImpl(base + p, {
        method,
        headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new Error(`Não consegui acessar ${base} (${e.cause?.code || e.message}).`);
    }
    if (res.status === 401) throw Object.assign(new Error('Senha do OpenCode recusada (401). Confira a senha e o --user.'), { fatal: true });
    if (!res.ok && res.status !== 204) {
      const text = await res.text().catch(() => '');
      throw new Error(`OpenCode respondeu ${res.status} em ${method} ${p}: ${text.slice(0, 200)}`);
    }
    if (res.status === 204) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) {
      throw Object.assign(new Error(`${base} não parece ser um servidor OpenCode 2.x (resposta não-JSON em ${p}).`), { fatal: true });
    }
    return res.json();
  };
  return {
    authorization,
    wsUrl: (p) => base.replace(/^http/, 'ws') + p,
    listPty: async () => (await call('GET', '/api/pty'))?.data ?? [],
    createPty: async (spec) => (await call('POST', '/api/pty', spec))?.data,
    deletePty: (id) => call('DELETE', `/api/pty/${encodeURIComponent(id)}`),
  };
}

/** Código que roda no servidor: a ponte + a chamada de partida. */
export function bridgeProgram({ bridgeSource, port }) {
  return (
    bridgeSource +
    `\nbridgeMain({ port: ${Number(port)}, idleMs: ${DEAD_MS}, stdin: process.stdin, stdout: process.stdout, ` +
    `onExit: (c) => setTimeout(() => process.exit(c), 50) });\n`
  );
}

export function loadBridgeSource() {
  if (globalThis.__OCB_BRIDGE_SOURCE__) return globalThis.__OCB_BRIDGE_SOURCE__;
  return fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8');
}

// ------------------------------------------------------------------ sessão

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * Uma sessão: cria o PTY, liga a ponte e repassa os canais até algo cair.
 * Resolve com { ranMs } quando a sessão termina; rejeita em erro de partida.
 */
export async function runSession({ api, port, getChrome, bridgeSource, log, signal, WebSocketImpl = WebSocket }) {
  const chrome = await getChrome();

  for (const p of await api.listPty()) {
    if (p.title === ptyTitle(port)) {
      log.debug(`Removendo ponte antiga ${p.id}`);
      await api.deletePty(p.id).catch(() => {});
    }
  }

  const code = bridgeProgram({ bridgeSource, port });
  const pty = await api.createPty({ command: 'node', args: ['--input-type=module', '-e', code], title: ptyTitle(port) });
  if (!pty?.id) throw new Error('O OpenCode não devolveu o id do terminal.');
  log.debug(`Terminal ${pty.id} criado`);

  const started = Date.now();
  const channels = new Map(); // c -> { ws, queue }
  const junk = [];
  let ws;
  let pingTimer;
  let bootTimer;
  let lastSeen = Date.now();
  let readyOnce = false;
  let endReason = null;

  const cleanup = async () => {
    clearInterval(pingTimer);
    clearTimeout(bootTimer);
    for (const ch of channels.values()) {
      try {
        ch.ws.close();
      } catch {}
    }
    channels.clear();
    try {
      ws?.send(encodeLine({ t: 'bye' }));
    } catch {}
    try {
      ws?.close();
    } catch {}
    await api.deletePty(pty.id).catch(() => {});
  };

  try {
    await new Promise((resolve, reject) => {
      const send = (o) => {
        if (ws.readyState === 1) ws.send(encodeLine(o));
      };
      const decoder = new LineDecoder({
        onJunk: (l) => {
          junk.push(l);
          if (junk.length > 20) junk.shift();
        },
      });

      const fail = (err) => reject(err);
      const onAbort = () => resolve();
      signal?.addEventListener('abort', onAbort, { once: true });

      bootTimer = setTimeout(() => {
        const hint = junk.length ? `\n  Saída do servidor:\n    ${junk.slice(-8).join('\n    ')}` : '';
        fail(
          new Error(
            'A ponte não iniciou no servidor em 20 s. O Node (20.19+) está instalado lá? Veja AGENT-SETUP.md.' + hint,
          ),
        );
      }, BOOT_TIMEOUT_MS);

      const openChannel = (c, p) => {
        if (!isAllowedPath(p)) {
          log.warn(`Recusei um pedido do servidor para ${JSON.stringify(p)} (fora do Chrome).`);
          send({ t: 'close', c });
          return;
        }
        log.info(`Conexão #${c} do agente → Chrome. Se o Chrome perguntar, clique em "Permitir".`);
        const cws = new WebSocketImpl(`ws://127.0.0.1:${chrome.port}${p}`);
        cws.binaryType = 'arraybuffer';
        const ch = { ws: cws, queue: [] };
        channels.set(c, ch);
        cws.onopen = () => {
          for (const [data, bin] of ch.queue) cws.send(bin ? data : data.toString('utf8'));
          ch.queue = [];
        };
        cws.onmessage = (e) => {
          const bin = typeof e.data !== 'string';
          const buf = bin ? Buffer.from(e.data) : Buffer.from(e.data, 'utf8');
          send(bin ? { t: 'msg', c, d: buf.toString('base64'), b: 1 } : { t: 'msg', c, d: buf.toString('base64') });
        };
        const closed = () => {
          if (channels.get(c) === ch) {
            channels.delete(c);
            send({ t: 'close', c });
            log.info(`Conexão #${c} encerrada.`);
          }
        };
        cws.onclose = closed;
        cws.onerror = () => {
          log.warn(`Conexão #${c}: o Chrome recusou ou caiu (você clicou em "Permitir"?).`);
          closed();
        };
      };

      ws = new WebSocketImpl(api.wsUrl(`/api/pty/${encodeURIComponent(pty.id)}/connect`), {
        headers: { authorization: api.authorization },
      });
      ws.onerror = (e) => {
        if (!readyOnce) fail(new Error(`Falha ao abrir o terminal no OpenCode (${e?.message || 'erro de WebSocket'}).`));
      };
      ws.onclose = (e) => {
        endReason ??= `o OpenCode fechou a ligação (código ${e?.code ?? '?'}${e?.reason ? ', ' + e.reason : ''})`;
        resolve();
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return; // frames de controle do OpenCode
        lastSeen = Date.now();
        for (const m of decoder.push(e.data)) {
          if (m.t === 'boot') {
            log.debug(`Ponte iniciou no servidor (Node ${m.node}).`);
            send({ t: 'hello', browserPath: chrome.browserPath });
          } else if (m.t === 'ready') {
            clearTimeout(bootTimer);
            if (!readyOnce) {
              readyOnce = true;
              log.ready(m.port);
            }
          } else if (m.t === 'open') {
            openChannel(m.c, m.path);
          } else if (m.t === 'msg') {
            const ch = channels.get(m.c);
            if (!ch) continue;
            const buf = Buffer.from(m.d, 'base64');
            if (ch.ws.readyState === 1) ch.ws.send(m.b ? buf : buf.toString('utf8'));
            else if (ch.ws.readyState === 0) ch.queue.push([buf, !!m.b]);
          } else if (m.t === 'close') {
            const ch = channels.get(m.c);
            if (ch) {
              channels.delete(m.c);
              try {
                ch.ws.close();
              } catch {}
            }
          } else if (m.t === 'exit') {
            const why = { idle: 'ficou 45 s sem receber nada deste PC', bye: 'recebeu o aviso de desligar', 'stdin-end': 'a entrada do terminal fechou', 'stdin-close': 'a entrada do terminal fechou', 'listen-error': 'não conseguiu abrir a porta' };
            endReason = `a ponte no servidor encerrou: ${why[m.reason] ?? m.reason}`;
          } else if (m.t === 'error') {
            if (m.code === 'EADDRINUSE') {
              fail(Object.assign(new Error(`A porta ${port} já está em uso no servidor. Use outra com --port (e ajuste o MCP).`), { fatal: true }));
            } else fail(new Error(`Erro na ponte: ${m.message}`));
          }
        }
      };

      pingTimer = setInterval(() => {
        if (Date.now() - lastSeen > DEAD_MS) {
          endReason = `sem resposta do servidor por ${Math.round((Date.now() - lastSeen) / 1000)} s (fila de envio deste PC: ${Math.round((ws.bufferedAmount ?? 0) / 1024)} KB)`;
          try {
            ws.close();
          } catch {}
          resolve();
          return;
        }
        send({ t: 'ping' });
      }, PING_MS);
    });
  } finally {
    await cleanup();
  }
  return { ranMs: Date.now() - started, ready: readyOnce, ptyId: pty.id, endReason };
}

/** Outro `ocb connect` subiu uma ponte nova depois da nossa? (ele assume; nós saímos, sem brigar) */
export async function takenOverBy(api, ourPtyId, port = DEFAULT_PORT) {
  const others = (await api.listPty().catch(() => [])).filter((p) => p.title === ptyTitle(port) && p.id !== ourPtyId);
  return others[0]?.id ?? null;
}

/** Laço principal: mantém a ponte de pé, reconectando quando cai. */
export async function runHelper({ api, port, getChrome, bridgeSource, log, signal, WebSocketImpl }) {
  let attempt = 0;
  while (!signal?.aborted) {
    try {
      const r = await runSession({ api, port, getChrome, bridgeSource, log, signal, WebSocketImpl });
      if (signal?.aborted) break;
      if (r.ready && (await takenOverBy(api, r.ptyId, port))) {
        throw Object.assign(
          new Error('Outro "ocb connect" (outro terminal ou outro computador) assumiu a ponte. Encerrando este para não brigarem.'),
          { fatal: true, takenOver: true },
        );
      }
      if (r.ranMs > 60000 && r.ready) attempt = 0;
      log.warn(`Ligação com o servidor caiu: ${r.endReason ?? 'motivo desconhecido'}.`);
    } catch (e) {
      if (e.fatal) throw e;
      log.warn(e.message);
    }
    if (signal?.aborted) break;
    const wait = BACKOFF[Math.min(attempt++, BACKOFF.length - 1)];
    log.info(`Tentando de novo em ${Math.round(wait / 1000)} s…`);
    await sleep(wait, signal);
  }
}

// ------------------------------------------------------------------ CLI

const HELP = `oc-chrome-bridge ${VERSION} — liga o Chrome deste PC ao OpenCode de um servidor

Uso:
  ocb connect --url https://seu-opencode.exemplo.com [opções]

Opções:
  --url <url>          Endereço do OpenCode no servidor (obrigatório)
  --user <nome>        Usuário do OpenCode (padrão: opencode)
  --port <n>           Porta da ponte no servidor (padrão: ${DEFAULT_PORT})
  --chrome <modo>      "auto" (padrão: Chrome 144+ via chrome://inspect) ou
                       http://127.0.0.1:9222 (Chrome aberto com --remote-debugging-port)
  --channel <canal>    stable (padrão), beta, dev, canary ou chromium
  --profile-dir <dir>  Pasta de dados do Chrome, se não for a padrão
  --verbose            Mostra detalhes
  -h, --help           Esta ajuda

Senha: variável OPENCODE_SERVER_PASSWORD ou digitada (sem aparecer na tela).

No servidor, o OpenCode precisa do MCP (uma vez só; veja AGENT-SETUP.md):
  opencode mcp add chrome --global -- npx -y ${MCP_PACKAGE} --browserUrl http://127.0.0.1:${DEFAULT_PORT} --no-usage-statistics --no-performance-crux
`;

export function readPasswordHidden(prompt, { stdin = process.stdin, stdout = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (d) => (data += d));
      stdin.on('end', () => resolve(data.split('\n')[0].replace(/\r$/, '')));
      return;
    }
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let pw = '';
    const onData = (s) => {
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          return resolve(pw);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          stdout.write('\n');
          return reject(Object.assign(new Error('Cancelado.'), { fatal: true }));
        }
        if (ch === '\u007f' || ch === '\b') pw = pw.slice(0, -1);
        else pw += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function makeLog(verbose) {
  const t = () => new Date().toLocaleTimeString('pt-BR');
  return {
    debug: (m) => verbose && console.log(`[${t()}] ${m}`),
    info: (m) => console.log(`[${t()}] ${m}`),
    warn: (m) => console.warn(`[${t()}] ⚠ ${m}`),
    ready: (port) =>
      console.log(
        `[${t()}] ✅ Pronto! O OpenCode do servidor já pode usar este Chrome (ponte em 127.0.0.1:${port} lá).\n` +
          `           Deixe este terminal aberto. Ctrl+C desliga.`,
      ),
  };
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        url: { type: 'string' },
        user: { type: 'string', default: 'opencode' },
        port: { type: 'string', default: String(DEFAULT_PORT) },
        chrome: { type: 'string', default: 'auto' },
        channel: { type: 'string', default: 'stable' },
        'profile-dir': { type: 'string' },
        verbose: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (e) {
    console.error(`${e.message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.help || positionals[0] !== 'connect') {
    console.log(HELP);
    return values.help ? 0 : 2;
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) {
    console.error(`Precisa do Node 22 ou mais novo neste PC (você tem ${process.versions.node}).`);
    return 1;
  }
  if (!values.url || !/^https?:\/\//.test(values.url)) {
    console.error('Informe --url com http:// ou https:// (o endereço do OpenCode no servidor).');
    return 2;
  }
  const port = Number(values.port);
  if (!(port > 0 && port < 65536)) {
    console.error('--port inválida.');
    return 2;
  }
  const log = makeLog(values.verbose);

  const getChrome = () =>
    findChromeEndpoint({ chrome: values.chrome, channel: values.channel, profileDir: values['profile-dir'] });
  try {
    const c = await getChrome();
    log.info(`Chrome encontrado (${c.source}, porta ${c.port}).`);
  } catch (e) {
    console.error(e.message);
    return 1;
  }

  let password = process.env.OPENCODE_SERVER_PASSWORD;
  if (!password) {
    try {
      password = await readPasswordHidden('Senha do OpenCode: ');
    } catch (e) {
      console.error(e.message);
      return 1;
    }
  }
  if (!password) {
    console.error('Senha vazia.');
    return 1;
  }

  const api = makeApi({ url: values.url, user: values.user, password });
  const ac = new AbortController();
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(130);
    stopping = true;
    log.info('Desligando a ponte…');
    ac.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  log.info(`Ligando ao OpenCode em ${values.url}…`);
  try {
    await runHelper({ api, port, getChrome, bridgeSource: loadBridgeSource(), log, signal: ac.signal });
  } catch (e) {
    console.error(e.message);
    return 1;
  }
  log.info('Ponte desligada.');
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
