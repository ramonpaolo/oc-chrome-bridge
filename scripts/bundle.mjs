// Gera dist/ocb.mjs: um arquivo único (ajudante + ponte embutida), fácil de baixar e rodar com `node ocb.mjs`.
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const bridge = fs.readFileSync(new URL('src/bridge.mjs', root), 'utf8');
let helper = fs.readFileSync(new URL('src/helper.mjs', root), 'utf8');

// A ponte entra duas vezes: como texto (para mandar ao servidor) e como código (LineDecoder/encodeLine no PC).
const importLine = "import { LineDecoder, encodeLine } from './bridge.mjs';";
if (!helper.includes(importLine)) throw new Error('import da ponte mudou; atualize scripts/bundle.mjs');
helper = helper.replace(importLine, '');
const bridgeAsCode = bridge.replace(/^import (http|crypto) from 'node:(http|crypto)';$/gm, '');

const out = `#!/usr/bin/env node
// oc-chrome-bridge (arquivo único gerado por scripts/bundle.mjs — não edite à mão)
import http from 'node:http';
import crypto from 'node:crypto';
globalThis.__OCB_BRIDGE_SOURCE__ = ${JSON.stringify(bridge)};
${bridgeAsCode}
${helper}
process.exitCode = await main(process.argv.slice(2));
`;
fs.mkdirSync(new URL('dist/', root), { recursive: true });
fs.writeFileSync(new URL('dist/ocb.mjs', root), out, { mode: 0o755 });
console.log(`dist/ocb.mjs gerado (${out.length} bytes)`);
