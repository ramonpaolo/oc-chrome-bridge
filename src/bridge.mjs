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

import http from 'node:http';
import crypto from 'node:crypto';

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
