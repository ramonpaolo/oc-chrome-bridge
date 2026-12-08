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
import { LineDecoder, encodeLine } from './bridge.mjs';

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
