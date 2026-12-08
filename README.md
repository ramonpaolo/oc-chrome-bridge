# oc-chrome-bridge

**Deixe o OpenCode que roda num servidor usar o Chrome do seu PC**, com as suas abas e os seus logins,
como se ele estivesse na sua máquina.

- Não há nada para hospedar. A ligação passa pelo próprio OpenCode, pela API de terminal dele,
  protegida pela senha dele.
- No servidor, o agente usa o [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp)
  oficial do Google: abrir páginas, ler, clicar, preencher formulários, tirar prints, gravar vídeo,
  ver console e rede, entre outras.
- No PC você roda um único arquivo (`ocb.mjs`, cerca de 45 KB), sem dependências.
- Inclui uma **skill** que ensina o agente a usar o seu navegador com segurança e a contornar as
  pegadinhas.

```
Seu PC                                         Servidor (OpenCode)
Chrome ◄── ocb connect ══ HTTPS do OpenCode ══► ponte 127.0.0.1:9333 ◄── chrome-devtools-mcp ◄── agente
```

> 🇺🇸 **In English:** `oc-chrome-bridge` lets an [OpenCode](https://opencode.ai) agent running on a
> remote server drive **your own Chrome** (real profile, logged-in sessions) through the official
> `chrome-devtools-mcp`. The tunnel goes through OpenCode's own terminal API (`/api/pty`), so there is
> nothing to host. Run `node ocb.mjs connect --url https://your-opencode` on your PC, enable
> `chrome://inspect/#remote-debugging` in Chrome 144+, and give `AGENT-SETUP.md` to your agent.
> Docs are in Portuguese; the code and the commands are self-explanatory.

## Requisitos

| Onde | O quê |
| --- | --- |
| Servidor | OpenCode 2.x com senha (`OPENCODE_SERVER_PASSWORD`) e Node.js 20.19 ou mais novo |
| PC | Node.js 22 ou mais novo e Google Chrome 144 ou mais novo |

## Início rápido

### 1. No servidor (uma vez só)

Mande ao seu agente OpenCode:

> Siga as instruções de https://raw.githubusercontent.com/ramonpaolo/oc-chrome-bridge/main/AGENT-SETUP.md

Ele vai instalar o Node e o `chrome-devtools-mcp`, registrar o MCP `chrome` e instalar a skill
`chrome-do-usuario`. Para fazer à mão, siga o [`AGENT-SETUP.md`](AGENT-SETUP.md).

### 2. No Chrome do PC (uma vez só)

Abra `chrome://inspect/#remote-debugging` e **ligue a depuração remota**.

### 3. No PC, sempre que quiser emprestar o navegador

```sh
curl -fsSLO https://raw.githubusercontent.com/ramonpaolo/oc-chrome-bridge/main/dist/ocb.mjs
node ocb.mjs connect --url https://SEU-OPENCODE
```

1. Digite a senha do OpenCode. Ela não aparece na tela. Também dá para usar a variável
   `OPENCODE_SERVER_PASSWORD`.
2. Espere a mensagem **`✅ Pronto!`** e deixe o terminal aberto.
3. Na primeira ação do agente, o Chrome pergunta se permite a depuração. Clique em **Permitir**.
4. Para desligar, use **Ctrl+C**. O terminal e a ponte no servidor são apagados na hora.

## Exemplos

Peça ao agente em linguagem natural. Mais exemplos em [`examples/`](examples/).

- “Abre o meu Reddit e me diz o que tem nas notificações.”
- “Entra no Search Console e tira um print do desempenho dos últimos 7 dias.”
- “Grava um vídeo de 10 segundos rolando a página inicial do meu site.”
- “Preenche o formulário de contato do site X com estes dados, mas **não envia**: me mostra antes.”
- “Roda um Lighthouse na minha landing page no modo celular e me diz os 3 piores problemas.”

O agente abre uma aba nova para cada tarefa, lê a página antes de agir e **pede confirmação** antes de
enviar, publicar, comprar ou apagar qualquer coisa. Essa regra está na skill.

## A skill `chrome-do-usuario`

O arquivo [`skills/chrome-do-usuario/SKILL.md`](skills/chrome-do-usuario/SKILL.md) ensina o agente a:

- seguir uma receita segura: aba nova, `pageId`, snapshot, ação, conferência e fechar a aba;
- **conferir antes de enviar**: num teste sem a skill, o agente enviou um formulário com o anexo vazio;
  com a skill, acertou de primeira;
- contornar o que não funciona direto, como anexo de arquivo do servidor, arrastar e soltar em HTML5 e
  janela maximizada;
- interpretar os erros (“Could not connect to Chrome”, ids de aba que mudaram, `pageId` faltando).

Para instalar à mão no servidor:

```sh
mkdir -p ~/.agents/skills/chrome-do-usuario
curl -fsSL -o ~/.agents/skills/chrome-do-usuario/SKILL.md \
  https://raw.githubusercontent.com/ramonpaolo/oc-chrome-bridge/main/skills/chrome-do-usuario/SKILL.md
```

## Opções do `ocb connect`

| Opção | Para quê |
| --- | --- |
| `--url <url>` | Endereço do OpenCode (obrigatório). |
| `--user <nome>` | Usuário do OpenCode (padrão `opencode`). |
| `--port <n>` | Porta da ponte no servidor (padrão `9333`). Se mudar, ajuste o `--browserUrl` do MCP. |
| `--channel beta\|dev\|canary\|chromium` | Outro canal do Chrome. |
| `--profile-dir <pasta>` | Pasta de dados do Chrome, se não for a padrão. |
| `--chrome http://127.0.0.1:9222` | Chrome aberto com `--remote-debugging-port`. Precisa de perfil separado no Chrome 136+. |
| `--verbose` | Mais detalhes. |

## Resolução de problemas

| O que aparece | O que fazer |
| --- | --- |
| `Não achei …/DevToolsActivePort` | Ligue a depuração em `chrome://inspect/#remote-debugging`. Chrome Beta ou Canary: use `--channel`. Perfil em outra pasta: use `--profile-dir`. |
| `Senha do OpenCode recusada (401)` | Confira a senha e o `--user`. |
| `A ponte não iniciou no servidor em 20 s` | O servidor não tem Node 20.19+. Veja o `AGENT-SETUP.md`. |
| `Ligação com o servidor caiu: …` | O motivo vem na própria mensagem, e o `ocb` reconecta sozinho. Se cair sempre ao gravar vídeo ou fazer operações pesadas, o servidor pode estar sem memória. |
| `Outro "ocb connect" assumiu a ponte` | Você rodou o `ocb` em outro terminal ou outro PC. Fica valendo o mais novo. |
| O agente diz “Could not connect to Chrome” | O `ocb connect` não está rodando. Ligue de novo. |

## Segurança

- **Quem tem a senha do OpenCode controla o seu Chrome enquanto o `ocb connect` estiver ligado**,
  incluindo as contas logadas e as abas abertas. Ligue só quando for usar.
- No servidor, a ponte só escuta em `127.0.0.1`. No PC, o ajudante só conecta no Chrome local, em
  caminhos `/devtools/...`. O servidor não consegue usar o seu PC para acessar outra coisa.
- A senha vai só no cabeçalho HTTPS: não entra no comando do terminal do servidor nem em log.
- Enquanto o agente controla o navegador, o Chrome mostra a faixa “controlado por software de teste
  automatizado”.

Detalhes em [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md).

## Desenvolvimento

```sh
npm test            # testes unitários (node:test, sem dependências)
npm run bundle      # gera dist/ocb.mjs
```

O teste de ponta a ponta completo sobe num contêiner um OpenCode, um Chromium e o `ocb`, e verifica
22 cenários: navegação, formulário, prints, vídeo, mensagens de 3 MB, heap snapshot, queda brusca,
reconexão e Ctrl+C.

```sh
docker build -f test/vm/Dockerfile -t ocb-bancada .
docker run --rm -e OPENCODE_SERVER_PASSWORD=teste ocb-bancada
```

## Licença

[MIT](LICENSE)
