// Trechos para o Code Mode do OpenCode (ferramenta `execute`), com o MCP `chrome` registrado.
// Cada trecho é independente. Todos foram usados de verdade num Chrome 144+ via oc-chrome-bridge.

// ---------------------------------------------------------------------------------------------
// 1) Abrir uma aba nova e descobrir o pageId dela.
//    new_page não devolve o id: devolve a lista de TODAS as abas (não mostre essa lista ao usuário).
//    A aba recém-aberta é a marcada com [selected].
const abrir = async (url) => {
  await tools.chrome.new_page({ url });
  const linha = String(await tools.chrome.list_pages({}))
    .split('\n')
    .find((l) => /\[selected\]/.test(l));
  const pageId = Number(/^(\d+):/.exec(linha ?? '')?.[1]);
  const titulo = (linha ?? '').replace(/^\d+:\s*/, '').replace(/\s*\(.*$/, '');
  return { pageId, titulo };
};
const { pageId } = await abrir('https://example.com/');

// ---------------------------------------------------------------------------------------------
// 2) Ler a página e achar elementos pelo papel e nome (uid vale só para este snapshot).
const snap = String(await tools.chrome.take_snapshot({ pageId }));
const uid = (re) => (snap.split('\n').find((l) => re.test(l)) ?? '').match(/uid=(\S+)/)?.[1];
const uNome = uid(/textbox "Nome"/);
const uPlano = uid(/combobox "Plano"/);
const uTermos = uid(/checkbox "Aceito/);
const uEnviar = uid(/button "Enviar"/);

// ---------------------------------------------------------------------------------------------
// 3) Preencher vários campos de uma vez (checkbox/radio = 'true'; select = texto da opção).
await tools.chrome.fill_form({
  pageId,
  elements: [
    { uid: uNome, value: 'Maria Silva' },
    { uid: uPlano, value: 'Premium' },
    { uid: uTermos, value: 'true' },
  ],
});

// ---------------------------------------------------------------------------------------------
// 4) Ler um valor da página. evaluate_script devolve texto com o valor num bloco ```json.
const avaliar = async (fn) => {
  const r = String(await tools.chrome.evaluate_script({ pageId, function: fn }));
  const m = /```json\n([\s\S]*?)\n```/.exec(r);
  return m ? JSON.parse(m[1]) : r;
};
const nomeNoCampo = await avaliar("() => document.querySelector('input[name=nome]').value");

// ---------------------------------------------------------------------------------------------
// 5) Anexar um arquivo que está NO SERVIDOR.
//    upload_file NÃO serve: ele manda o caminho e o Chrome procura no PC (chega com 0 bytes).
//    Antes, no servidor (ferramenta shell): base64 -w0 /caminho/contrato.pdf
const b64 = 'COLE_AQUI_O_BASE64';
const tamanho = await avaliar(`() => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
  const input = document.querySelector('input[type=file]');
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'contrato.pdf', { type: 'application/pdf' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return input.files[0].size;
}`);
// Confira ANTES de enviar: tamanho tem que bater com `wc -c` no servidor.

// ---------------------------------------------------------------------------------------------
// 6) Enviar só depois de conferir (e com autorização do usuário) e esperar a resposta.
await tools.chrome.click({ pageId, uid: uEnviar });
await tools.chrome.wait_for({ pageId, text: ['Obrigado', 'Recebido'], timeout: 10000 });

// ---------------------------------------------------------------------------------------------
// 7) Print (salvo no servidor) e vídeo (o Chrome codifica; sai .mp4 AV1).
await tools.chrome.take_screenshot({ pageId, fullPage: true, filePath: '/root/prints/pagina.png' });
await tools.chrome.screencast_start({ pageId, filePath: '/root/prints/rolagem.mp4' });
for (let i = 0; i < 5; i++) {
  await tools.chrome.evaluate_script({ pageId, function: '() => { scrollBy({ top: 600, behavior: "smooth" }); return scrollY; }' });
}
await tools.chrome.screencast_stop({ pageId });
// O usuário baixa com: curl -fsS -u opencode -O https://<OpenCode>/api/fs/read/root/prints/pagina.png

// ---------------------------------------------------------------------------------------------
// 8) Fechar a aba que você abriu, conferindo antes (ids mudam se a ligação foi refeita).
const ainda = String(await tools.chrome.list_pages({})).split('\n').find((l) => l.startsWith(`${pageId}: `));
if (ainda) await tools.chrome.close_page({ pageId });
