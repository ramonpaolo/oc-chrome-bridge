// Teste de ponta a ponta real (manual).
//
// O "PC" (Chromium + ocb connect) roda num contêiner de outra máquina (ssh <host>), ligado ao OpenCode
// pela URL pública. Este script roda NO SERVIDOR do OpenCode e faz o papel do agente:
// conversa com o chrome-devtools-mcp (instalado com npm -g) via stdio.
//
//   OPENCODE_SERVER_PASSWORD=... node test/e2e.mjs --url https://seu-opencode --vm <host-ssh>
//
// Pré-requisito na VM: imagem `ocb-pc` (docker build -f test/pc/Dockerfile -t ocb-pc .) e
// arquivo .ocb-e2e.env (chmod 600) com OPENCODE_SERVER_PASSWORD.

import { spawn, execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    vm: { type: 'string' },
    port: { type: 'string', default: '9333' },
    mcp: { type: 'string', default: 'chrome-devtools-mcp' },
    pc: { type: 'string', default: 'vm' }, // vm = contêiner ocb-pc via ssh; local = mesmo contêiner (bancada test/vm)
  },
});
if (!values.url || !process.env.OPENCODE_SERVER_PASSWORD || (values.pc !== 'local' && !values.vm)) {
  console.error('uso: OPENCODE_SERVER_PASSWORD=... node test/e2e.mjs --url <opencode> (--vm <host-ssh> | --pc local)');
  process.exit(2);
}
const PORT = Number(values.port);
const PAGE = 'http://127.0.0.1:8765/'; // servida dentro do "PC"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => {
  results.push([name, ok]);
  console.log(`${ok ? 'OK    ' : 'FALHOU'} ${name}${extra ? ' — ' + extra : ''}`);
};
const vm = (cmd) => execFileSync('ssh', [values.vm, cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let pcProc = null;
function pcKill(sig) {
  // SIGKILL no grupo = PC caiu de vez; SIGINT só no run-pc (ele repassa ao ocb, como um Ctrl+C único)
  if (values.pc === 'local') { try { process.kill(sig === 'SIGKILL' ? -pcProc.pid : pcProc.pid, sig); } catch {} return; }
  vm(sig === 'SIGKILL' ? 'docker kill ocb-pc >/dev/null' : `docker kill -s ${sig.replace('SIG', '')} ocb-pc >/dev/null`);
}
function startPc() {
  let p;
  if (values.pc === 'local') {
    p = spawn(process.execPath, [path.join(ROOT, 'test/pc/run-pc.mjs'), values.url, String(PORT)], { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    try { vm('docker rm -f ocb-pc >/dev/null 2>&1 || true'); } catch {}
    p = spawn('ssh', [values.vm, `docker run --rm --name ocb-pc --env-file .ocb-e2e.env ocb-pc ${values.url} ${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  pcProc = p;
  let out = '';
  const ready = new Promise((resolve) => {
    const on = (d) => {
      out += d;
      process.stdout.write('   [pc] ' + d.toString().trimEnd().replace(/\n/g, '\n   [pc] ') + '\n');
      if (out.includes('Pronto!')) resolve(true);
    };
    p.stdout.on('data', on);
    p.stderr.on('data', on);
    setTimeout(() => resolve(false), 45000);
  });
  return { p, ready };
}

// cliente MCP mínimo (stdio, JSON por linha)
function startMcp() {
  const p = spawn(values.mcp, ['--browserUrl', `http://127.0.0.1:${PORT}`, '--no-usage-statistics', '--no-performance-crux'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let id = 0;
  const pending = new Map();
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  p.stderr.on('data', () => {});
  const req = (method, params, ms = 90000) =>
    new Promise((resolve, reject) => {
      const myId = ++id;
      const t = setTimeout(() => reject(new Error(`timeout em ${method}`)), ms);
      pending.set(myId, (m) => { clearTimeout(t); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
    });
  const notify = (method, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const call = async (name, args = {}) => {
    try {
      const r = await req('tools/call', { name, arguments: args });
      const text = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      const images = (r.content || []).filter((c) => c.type === 'image');
      return { text, images, isError: !!r.isError };
    } catch (e) {
      return { text: e.message, images: [], isError: true };
    }
  };
  return { p, req, notify, call };
}

const portOpen = async () => {
  try { await fetch(`http://127.0.0.1:${PORT}/json/version`); return true; } catch { return false; }
};
const short = (r) => (r.isError ? r.text.slice(0, 300) : '');

let pc = startPc();
check(`ocb connect ficou pronto (${values.pc === 'local' ? 'mesmo contêiner' : 'VM, pela URL pública'})`, await pc.ready);
check('ponte responde /json/version no servidor', await portOpen());

const mcp = startMcp();
await mcp.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } }, 120000);
mcp.notify('notifications/initialized', {});
const tools = (await mcp.req('tools/list', {})).tools.map((t) => t.name);
check('MCP lista ferramentas', tools.includes('navigate_page') && tools.includes('take_snapshot'), `${tools.length} ferramentas`);

let r = await mcp.call('new_page', { url: PAGE });
check('new_page abre a página de teste no Chrome do "PC"', !r.isError, short(r));
// pageIdRouting (padrão no 1.15): ferramentas de página pedem o pageId listado em new_page/list_pages
const pageLine = r.text.split('\n').find((l) => l.includes(PAGE) && /selected/.test(l)) ?? r.text.split('\n').find((l) => l.includes(PAGE));
const pageId = Number(/(\d+)/.exec(pageLine ?? '')?.[1]);
check('new_page informa o pageId', Number.isInteger(pageId), Number.isInteger(pageId) ? `pageId=${pageId}` : r.text.slice(0, 400));
const P = { pageId };
r = await mcp.call('take_snapshot', P);
check('take_snapshot lê o conteúdo', r.text.includes('Olá, ponte!'), short(r));
const uidInput = /uid=(\S+) textbox "Nome"/.exec(r.text)?.[1];
const uidBtn = /uid=(\S+) button "Enviar"/.exec(r.text)?.[1];
check('snapshot traz campo e botão', !!uidInput && !!uidBtn);
r = await mcp.call('fill', { ...P, uid: uidInput, value: 'Teste ção' });
check('fill digita no campo', !r.isError, short(r));
r = await mcp.call('click', { ...P, uid: uidBtn });
check('click no botão', !r.isError, short(r));
r = await mcp.call('evaluate_script', { ...P, function: '() => document.title' });
check('o clique teve efeito (título mudou)', r.text.includes('clicou:Teste ção'), r.text.slice(0, 200));
let t0 = Date.now();
r = await mcp.call('take_screenshot', { ...P, fullPage: true });
const imgBytes = r.images.reduce((n, i) => n + Buffer.from(i.data, 'base64').length, 0);
check('take_screenshot devolve imagem', imgBytes > 1000, `${imgBytes} bytes em ${Date.now() - t0} ms`);
t0 = Date.now();
r = await mcp.call('evaluate_script', { ...P, function: '() => "z".repeat(3 * 1024 * 1024) + "FIM"' });
check('resposta grande (3 MB do navegador → servidor) chega inteira', !r.isError && r.text.includes('z'.repeat(3 * 1024 * 1024) + 'FIM'), `${r.text.length} chars em ${Date.now() - t0} ms`);
t0 = Date.now();
r = await mcp.call('evaluate_script', { ...P, function: `() => ${JSON.stringify('w'.repeat(512 * 1024))}.length` });
check('pedido grande (512 KB do servidor → PC) chega inteiro', r.text.includes('524288'), `${Date.now() - t0} ms ${short(r)}`);

// rajadas grandes Chrome → servidor (já derrubaram a ligação num servidor com pouca memória)
t0 = Date.now();
r = await mcp.call('take_heapsnapshot', { ...P, filePath: '/tmp/ocb-e2e.heapsnapshot' });
check('take_heapsnapshot (rajada de mensagens) não derruba a ponte', !r.isError && (await portOpen()), `${Date.now() - t0} ms ${short(r)}`);
r = await mcp.call('screencast_start', { ...P, filePath: '/tmp/ocb-e2e.mp4' });
for (let i = 0; i < 6; i++) { await mcp.call('evaluate_script', { ...P, function: '() => { document.body.style.background = "#" + Math.floor(Math.random()*0xffffff).toString(16).padStart(6, "0"); return 1; }' }); await sleep(700); }
r = await mcp.call('screencast_stop', P);
check('screencast de ~5 s não derruba a ponte', !r.isError && (await portOpen()), short(r));
r = await mcp.call('take_snapshot', P);
check('depois das rajadas, a ponte segue funcionando', !r.isError, short(r));

// queda brusca do PC: a ponte tem que sair sozinha e liberar a porta
pcKill('SIGKILL');
const tKill = Date.now();
let freed = false;
while (Date.now() - tKill < 75000) {
  if (!(await portOpen())) { freed = true; break; }
  await sleep(1000);
}
check('após queda brusca do PC, a porta é liberada', freed, `${Math.round((Date.now() - tKill) / 1000)} s`);
r = await mcp.call('take_snapshot', P);
check('com o PC fora, o MCP devolve erro (não trava)', r.isError && !/Input validation/.test(r.text), r.text.slice(0, 160));

// religa: o MCP tem que voltar a funcionar sem reiniciar
pc = startPc();
check('ocb connect religou', await pc.ready);
r = await mcp.call('new_page', { url: PAGE + '?volta=1' });
check('MCP voltou a funcionar após religar', !r.isError, short(r));

// Ctrl+C limpa o terminal no servidor
pcKill('SIGINT');
await new Promise((res) => pc.p.on('exit', res));
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64');
const ptys = (await (await fetch(values.url.replace(/\/$/, '') + '/api/pty', { headers: { authorization: auth } })).json()).data;
check('Ctrl+C apaga o terminal no servidor', !ptys.some((p) => p.title.startsWith('oc-chrome-bridge') && p.title.endsWith(String(PORT))));
await sleep(1500);
check('Ctrl+C libera a porta', !(await portOpen()));

mcp.p.kill();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} verificações OK`);
process.exit(failed ? 1 : 0);
