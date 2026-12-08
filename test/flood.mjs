// Diagnóstico: rajada de dados PC → servidor pelo terminal do OpenCode, sem Chrome.
//   OPENCODE_SERVER_PASSWORD=... node test/flood.mjs <url> <MB> <KB por linha> [pausa ms a cada 1 MB]
const [url, mb = '20', kb = '64', pause = '0', echo = '0'] = process.argv.slice(2);
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64');
const base = url.replace(/\/$/, '');
const sink = `process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');let n=0,l=0;
process.stdin.on('data',d=>{n+=d.length;for(const c of d)if(c==='\\n'){l++;if(${Number(echo)})process.stdout.write('{"ack":'+l+',"pad":"'+'x'.repeat(${Number(echo)})+'"}\\n');}});
setInterval(()=>process.stdout.write(JSON.stringify({n,l})+'\\n'),500);`;
const pty = (await (await fetch(base + '/api/pty', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
  body: JSON.stringify({ command: 'node', args: ['-e', sink], title: 'ocb-flood' }) })).json()).data;
const ws = new WebSocket(base.replace(/^http/, 'ws') + `/api/pty/${pty.id}/connect`, { headers: { authorization: auth } });
let last = {};
let closed = null;
ws.onmessage = (e) => { if (typeof e.data === 'string') for (const m of e.data.split('\n')) { try { const o = JSON.parse(m.replace(/\r/g, '')); if ('n' in o) last = o; } catch {} } };
ws.onclose = (e) => { closed = `${e.code} ${e.reason}`; };
await new Promise((r) => (ws.onopen = r));
await new Promise((r) => setTimeout(r, 800));
const line = 'A'.repeat(Number(kb) * 1024 - 1) + '\n';
const total = Number(mb) * 1024 * 1024;
const t0 = Date.now();
let sent = 0;
let maxBuffered = 0;
while (sent < total && !closed) {
  ws.send(line);
  sent += line.length;
  maxBuffered = Math.max(maxBuffered, ws.bufferedAmount);
  if (sent % (1024 * 1024) < line.length) await new Promise((r) => setTimeout(r, Number(pause)));
}
const tSend = Date.now() - t0;
for (let i = 0; i < 120 && !closed && (last.n ?? 0) < sent; i++) await new Promise((r) => setTimeout(r, 500));
console.log(JSON.stringify({ enviados: sent, recebidos: last.n, linhas: last.l, ms_envio: tSend, ms_total: Date.now() - t0, maxBuffered, fechou: closed }));
ws.close();
await fetch(base + '/api/pty/' + pty.id, { method: 'DELETE', headers: { authorization: auth } });
