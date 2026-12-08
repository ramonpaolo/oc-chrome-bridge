# Exemplos

## Pedidos ao agente (linguagem natural)

Com o `ocb connect` ligado no PC, peça ao agente do OpenCode:

| Pedido | O que o agente faz |
| --- | --- |
| “Abre o meu Reddit e me diz o que tem nas notificações.” | `new_page` → `take_snapshot` → resume o conteúdo. Só lê. |
| “Tira um print da página inicial do meu site no modo celular.” | `new_page` → `emulate({ viewport: '390x844x3,mobile,touch' })` → `take_screenshot`. |
| “Grava 10 s rolando a página X.” | `screencast_start` → rola com `evaluate_script` → `screencast_stop`. |
| “Preenche o formulário de contato do site Y com estes dados, mas não envia.” | `take_snapshot` → `fill_form` → `take_screenshot` para mostrar. Só envia com o seu OK. |
| “Anexa o contrato.pdf que está no servidor no formulário Z.” | Usa o contorno de upload da skill (`base64` no servidor + `DataTransfer` na página) e confere o tamanho antes de enviar. |
| “Roda um Lighthouse na minha landing page.” | `lighthouse_audit`. É pesado: em servidor de 1 GB, um por vez. |
| “Quais erros aparecem no console da página X?” | `list_console_messages` / `get_console_message`. |

## Código (Code Mode do OpenCode)

[`code-mode.js`](code-mode.js) tem trechos prontos: abrir uma aba e pegar o `pageId`, ler, preencher,
conferir, anexar um arquivo do servidor, tirar print, gravar vídeo e fechar a aba.
