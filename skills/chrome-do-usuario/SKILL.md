---
name: chrome-do-usuario
description: Use when an OpenCode agent running on a server must use the user's own Chrome (logged-in accounts, open tabs) through the `chrome` MCP tools (chrome-devtools-mcp via oc-chrome-bridge / `ocb connect`) — to open sites, read posts, fill forms, click, take screenshots or record video; also when `chrome` tools fail with "Could not connect to Chrome", "127.0.0.1:9333 fetch failed", "pageId: expected number", stale page ids, or uploads that arrive with 0 bytes.
---

# Chrome do usuário (oc-chrome-bridge)

## Como funciona

O Chrome é o do **PC do usuário**, com as contas dele logadas. Ele só fica disponível enquanto o
usuário mantém `node ocb.mjs connect --url <este OpenCode>` rodando no PC. No servidor, a ponte escuta
em `127.0.0.1:9333`. As ferramentas são as do MCP `chrome`
(`tools.chrome.*` no Code Mode, ou `chrome_*`).

**Princípio:** é o navegador pessoal de alguém. Ler é livre. Qualquer ação com efeito fora da tela
(enviar, publicar, comentar, votar, comprar, apagar, aceitar convite, mudar configuração de conta,
mandar mensagem) só acontece se o usuário pediu ou autorizou **aquela ação**. Se ele ainda não autorizou,
pergunte antes.

**Confira antes de enviar, não depois.** Antes de clicar em enviar, publicar ou salvar, verifique que
cada campo e cada anexo está como deveria. Um envio errado não tem volta.

## Receita para toda tarefa

1. **Abra uma aba nova** com `new_page({ url })`. Não navegue nas abas que o usuário já tem abertas.
2. **Pegue o `pageId` agora** com `list_pages()`. A aba recém-aberta é a linha marcada `[selected]`.
   Não procure só pela URL, porque pode haver outra aba parecida. Guarde o id e o título.
   - Os ids **mudam a cada reconexão**. A resposta avisa com "Page ids have changed": liste de novo.
   - Toda ferramenta de página exige `pageId`. Sem ele: `pageId: Invalid input: expected number`.
3. **Leia antes de agir** com `take_snapshot({ pageId })`. A resposta traz `uid=…` para cada elemento.
   Os uids valem só para esse snapshot. Depois de navegar ou de uma mudança grande, tire outro.
4. **Aja** pelos uids: `click`, `fill`, `fill_form`, `hover`, `press_key`, `type_text`.
5. **Confira o efeito** com `wait_for({ pageId, text: [...] })`, um novo `take_snapshot` ou
   `evaluate_script`.
6. **No fim**, feche as abas que você abriu com `close_page({ pageId })`. Antes, rode `list_pages` e
   confira que aquele id ainda tem o título da sua aba, porque os ids mudam após reconexão. Depois de
   fechar, o Chrome traz outra aba do usuário para a frente. Isso é normal; não mexa nela.

## Formato das respostas

- As ferramentas devolvem **texto** (string), não `{content: [...]}`. Use `String(r)`.
- `new_page`, `navigate_page`, `resize_page` e `handle_dialog` anexam a **lista de todas as abas do
  usuário**. Ela é longa e mostra contas privadas. Não repita essa lista ao usuário: cite só a aba
  que interessa.
- `evaluate_script` devolve o valor dentro de um bloco ```` ```json ````. Extraia antes de comparar.
- `take_screenshot` sem `filePath` devolve a imagem na resposta. Com `filePath`, salva **no servidor**,
  e a extensão pode ser normalizada (`.jpg` vira `.jpeg`).

## Tabela rápida

| Quero… | Use | Observação |
| --- | --- | --- |
| Ver o que tem na página | `take_snapshot` | Texto da árvore de acessibilidade, com uids. É mais barato que um print. |
| Print | `take_screenshot({ pageId, fullPage?, uid?, format?, quality?, filePath? })` | `uid` = só um elemento. Para entregar ao usuário, salve em `~/prints/`. |
| Vídeo | `screencast_start({ pageId, filePath })` … `screencast_stop({ pageId })` | Sai em `.mp4` AV1 (abre no Chrome e no VLC). Grave poucos segundos. |
| Formulário inteiro | `fill_form({ pageId, elements: [{ uid, value }] })` | Checkbox e radio: `value: 'true'`; lista: o texto da opção. |
| Um campo | `fill({ pageId, uid, value })` | Para digitar tecla a tecla: `click` no campo e depois `type_text`. |
| Tecla | `press_key({ pageId, key: 'Enter' })` | Combinações como `Control+A` também funcionam. |
| `alert`/`confirm`/`prompt` | `handle_dialog({ pageId, action: 'accept' \| 'dismiss' })` | Quando um clique abre um diálogo, a resposta do `click` avisa. |
| Navegar | `navigate_page({ pageId, type: 'url' \| 'back' \| 'forward' \| 'reload', url? })` | |
| Esperar algo | `wait_for({ pageId, text: ['…'], timeout })` | |
| Celular/tema escuro | `emulate({ pageId, viewport: '390x844x3,mobile,touch', colorScheme: 'dark' })` | Para desfazer: `emulate({ pageId })` sem nada. |
| Console/rede | `list_console_messages`, `get_console_message({ msgid })`, `list_network_requests`, `get_network_request` | |
| Estilos | `get_css_styles({ pageId, uid })` | |
| Desempenho | `performance_start_trace({ pageId, reload: true, autoStop: true })` | Depois use `performance_analyze_insight`. |

## O que NÃO funciona direto (e o contorno)

| Ferramenta | Problema | Contorno |
| --- | --- | --- |
| `upload_file({ filePaths })` | O Chrome procura o caminho **no PC do usuário**. Um arquivo do servidor chega com **0 bytes**, mas a ferramenta diz que deu certo. | Monte o arquivo na página com `evaluate_script` (exemplo abaixo). Também dá para pedir ao usuário um caminho que exista no PC dele. |
| `drag` | Diz que deu certo, mas o arrastar e soltar em HTML5 (`ondrop`) não acontece. | Dispare `dragstart`/`dragover`/`drop` com `DragEvent` e `DataTransfer` via `evaluate_script`. |
| `resize_page` | Não muda nada quando a janela está maximizada. | `emulate({ viewport })`. |
| `take_heapsnapshot`, `lighthouse_audit` | São pesados para o servidor (~1 GB) e para a ligação. | Só se o usuário pedir. Nunca em loop. |

Upload de um arquivo que está no servidor (até alguns MB):

1. Pegue o base64 **no servidor** com `shell`: `base64 -w0 /caminho/arquivo`. O Code Mode não lê arquivos.
2. Monte o arquivo na página e **confira o tamanho retornado** antes de enviar o formulário:

```js
const b64 = '...base64 do arquivo...';
await tools.chrome.evaluate_script({ pageId, function: `() => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), c => c.charCodeAt(0));
  const input = document.querySelector('input[type=file]');        // ajuste o seletor
  const dt = new DataTransfer(); dt.items.add(new File([bytes], 'nome.pdf', { type: 'application/pdf' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return input.files[0].size;                                        // confira o tamanho
}` });
```

## Quando dá erro

| Mensagem | Causa | O que fazer |
| --- | --- | --- |
| `Could not connect to Chrome` / `127.0.0.1:9333 … fetch failed` / `ECONNREFUSED` | O `ocb connect` não está rodando, ou caiu. | Peça ao usuário: "rode `node ocb.mjs connect --url <OpenCode>` no seu PC e deixe aberto". Não tente abrir um Chrome no servidor. |
| A primeira ação fica parada | O Chrome está mostrando "Permitir depuração remota?". | Avise: "clique em **Permitir** no Chrome". |
| `Page ids have changed` | Houve reconexão. | Rode `list_pages` e pegue o `pageId` de novo. |
| `pageId: Invalid input` | Faltou o `pageId`. | Passe o `pageId` em toda ferramenta de página. |
| `uid … not found` / elemento errado | O snapshot está velho. | Tire outro `take_snapshot`. |

## Mostrar prints ao usuário no chat

Quando o usuário pedir para **ver** um print, salve com `take_screenshot({ …, filePath })` e ponha **na sua
resposta** um markdown de imagem com o **caminho absoluto do servidor**, sem http:

```markdown
![site.com — topo](/root/prints/site.png)
```

- A tela do OpenCode (web e desktop) busca esse caminho pela API autenticada e mostra a imagem dentro da sua
  resposta.
- Ponha a imagem no **texto final** da resposta. Alguns provedores, como o Claude Agent, gravam o texto escrito entre
  ferramentas como raciocínio resumido, e a imagem some.
- Com a extensão [oc-imagem](https://github.com/ramonpaolo/oc-imagem), chame `tools.oc_imagem.mostrar({ paths, legenda })`:
  ela confere o arquivo e devolve a linha pronta para copiar.
- **Não** use `![](https://<OpenCode>/api/fs/read/…)`, porque a imagem fica quebrada (sem senha). Também não crie
  mensagens em nome do usuário para mostrar imagem.

## Entregar arquivos ao usuário

Prints e vídeos ficam no servidor. Salve numa pasta como `~/prints/` e passe ao usuário o comando
para baixar, que pede a senha do OpenCode. O caminho vai **absoluto e sem a barra inicial**:
`curl -fsS -u opencode -O https://<OpenCode>/api/fs/read/<caminho/absoluto/do/arquivo>`
(ex.: `/root/prints/a.png` vira `…/api/fs/read/root/prints/a.png`).
