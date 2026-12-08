import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { isAllowedPath, findChromeEndpoint, defaultProfileDir, bridgeProgram, loadBridgeSource, makeApi } from '../src/helper.mjs';

test('isAllowedPath só aceita caminhos do DevTools', () => {
  assert.ok(isAllowedPath('/devtools/browser/0f1-ab'));
  assert.ok(isAllowedPath('/devtools/page/ABC123'));
  for (const bad of ['/devtools/browser/../x', '/devtools/browser/..', '/json', '//evil/devtools/browser/x',
    'http://x/devtools/browser/a', '/devtools/browser/a?x=1', '/devtools/browser/a/b', '/devtools/other/a', '', null]) {
    assert.equal(isAllowedPath(bad), false, String(bad));
  }
});

test('findChromeEndpoint lê DevToolsActivePort', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-'));
  const srv = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => srv.on('listening', r));
  const port = srv.address().port;
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${port}\n/devtools/browser/xyz-1\n`);
  const r = await findChromeEndpoint({ profileDir: dir });
  assert.deepEqual({ port: r.port, browserPath: r.browserPath }, { port, browserPath: '/devtools/browser/xyz-1' });
  srv.close();
  await assert.rejects(findChromeEndpoint({ profileDir: dir }), /não está escutando/);
});

test('findChromeEndpoint sem arquivo explica chrome://inspect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-'));
  await assert.rejects(findChromeEndpoint({ profileDir: dir }), /chrome:\/\/inspect\/#remote-debugging/);
});

test('findChromeEndpoint recusa --chrome remoto', async () => {
  await assert.rejects(findChromeEndpoint({ chrome: 'http://10.0.0.5:9222' }), /precisa ser local/);
});

test('defaultProfileDir por sistema', () => {
  assert.equal(defaultProfileDir({ platform: 'linux', env: {}, home: '/home/a' }), '/home/a/.config/google-chrome');
  assert.equal(defaultProfileDir({ platform: 'linux', env: {}, home: '/home/a', channel: 'chromium' }), '/home/a/.config/chromium');
  assert.equal(defaultProfileDir({ platform: 'darwin', env: {}, home: '/Users/a' }), '/Users/a/Library/Application Support/Google/Chrome');
  assert.equal(
    defaultProfileDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, home: 'C:\\Users\\a' }),
    'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\User Data',
  );
});

test('programa da ponte cabe num argumento e não leva a senha', () => {
  const code = bridgeProgram({ bridgeSource: loadBridgeSource(), port: 9333 });
  assert.ok(code.length < 100 * 1024);
  assert.match(code, /bridgeMain\(\{ port: 9333/);
  assert.doesNotMatch(code, /password|authorization/i);
});

test('makeApi: 401 vira erro fatal com mensagem clara', async () => {
  const api = makeApi({ url: 'http://x/', password: 'p', fetchImpl: async () => new Response('{}', { status: 401 }) });
  await assert.rejects(api.listPty(), (e) => e.fatal && /Senha do OpenCode recusada/.test(e.message));
  assert.equal(api.wsUrl('/api/pty/a/connect'), 'ws://x/api/pty/a/connect');
  assert.equal(makeApi({ url: 'https://h.com', password: 'p' }).wsUrl('/q'), 'wss://h.com/q');
});

test('takenOverBy: detecta ponte de outro ocb connect e ignora a nossa', async () => {
  const { takenOverBy } = await import('../src/helper.mjs');
  const api = { listPty: async () => [{ id: 'pty_nossa', title: 'oc-chrome-bridge' }, { id: 'pty_x', title: 'Terminal' }] };
  assert.equal(await takenOverBy(api, 'pty_nossa'), null);
  api.listPty = async () => [{ id: 'pty_outra', title: 'oc-chrome-bridge' }];
  assert.equal(await takenOverBy(api, 'pty_nossa'), 'pty_outra');
  api.listPty = async () => { throw new Error('rede'); };
  assert.equal(await takenOverBy(api, 'pty_nossa'), null);
});

test('ptyTitle: porta padrão mantém o nome; outras portas ganham sufixo', async () => {
  const { ptyTitle, takenOverBy } = await import('../src/helper.mjs');
  assert.equal(ptyTitle(9333), 'oc-chrome-bridge');
  assert.equal(ptyTitle(9334), 'oc-chrome-bridge:9334');
  const api = { listPty: async () => [{ id: 'pty_outra_porta', title: 'oc-chrome-bridge:9334' }] };
  assert.equal(await takenOverBy(api, 'pty_nossa', 9333), null);
  assert.equal(await takenOverBy(api, 'pty_nossa', 9334), 'pty_outra_porta');
});
