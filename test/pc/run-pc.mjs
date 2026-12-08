// Faz o papel do "PC" no e2e: página de teste + Chromium com perfil próprio + `ocb connect`.
// Uso (dentro do contêiner): OPENCODE_SERVER_PASSWORD=... node test/pc/run-pc.mjs <url-do-opencode> [porta]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';

const [url, port = '9333'] = process.argv.slice(2);
const profile = '/tmp/ocb-profile';
fs.mkdirSync(profile, { recursive: true });
fs.rmSync(`${profile}/DevToolsActivePort`, { force: true });

http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>inicial</title><h1>Olá, ponte!</h1>
<input id="nome" aria-label="Nome"><button onclick="document.title='clicou:'+document.getElementById('nome').value">Enviar</button>`);
  })
  .listen(8765, '127.0.0.1');

const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
for (let i = 0; i < 150 && !fs.existsSync(`${profile}/DevToolsActivePort`); i++) await new Promise((r) => setTimeout(r, 100));
console.log(fs.existsSync(`${profile}/DevToolsActivePort`) ? 'PC: Chromium pronto' : 'PC: Chromium NÃO subiu');

const ocb = spawn(process.execPath, ['dist/ocb.mjs', 'connect', '--url', url, '--profile-dir', profile, '--port', port, '--verbose'], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => ocb.kill(sig));
ocb.on('exit', (code) => {
  chrome.kill();
  process.exit(code ?? 0);
});
