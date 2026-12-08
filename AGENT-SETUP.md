# Instruções para o agente OpenCode: usar o Chrome do usuário (oc-chrome-bridge)

Você é o agente OpenCode rodando num servidor. Siga estes passos **uma vez só** para poder controlar
o Chrome do computador do usuário. Mostre ao usuário o resultado de cada passo e não invente:
se algo falhar, diga o que falhou.

## 1. Node.js 20.19 ou mais novo

Confira com `node --version`. Se não houver Node, ou se a versão for antiga, instale pelo
gerenciador de pacotes do sistema:

- Alpine: `apk add --no-cache nodejs npm`
- Debian/Ubuntu: `apt-get update && apt-get install -y nodejs npm`. Se a versão vier abaixo de 20.19,
  avise o usuário em vez de improvisar.

## 2. Instalar o MCP do Chrome (versão fixa)

```sh
npm install -g chrome-devtools-mcp@1.15.0 --no-fund --no-audit
```

A instalação global é mais leve que `npx` a cada início, o que conta em servidor com pouca memória.

## 3. Registrar o MCP no OpenCode

```sh
opencode mcp add chrome --global -- chrome-devtools-mcp --browserUrl http://127.0.0.1:9333 --no-usage-statistics --no-performance-crux
```

- `--browserUrl http://127.0.0.1:9333` aponta para a ponte que o `ocb connect` sobe no servidor.
- `--no-usage-statistics --no-performance-crux` evita enviar estatísticas e URLs ao Google.
- Não precisa reiniciar o OpenCode: a configuração é recarregada sozinha.

## 4. Instalar a skill `chrome-do-usuario`

```sh
mkdir -p ~/.agents/skills/chrome-do-usuario
curl -fsSL -o ~/.agents/skills/chrome-do-usuario/SKILL.md \
  https://raw.githubusercontent.com/ramonpaolo/oc-chrome-bridge/main/skills/chrome-do-usuario/SKILL.md
```

A partir daqui, **toda tarefa no navegador do usuário segue essa skill**.

## 5. Opcional: vídeo

A gravação (`screencast_start`/`screencast_stop`) funciona sem nada extra. Se o usuário quiser o
gravador antigo, que usa ffmpeg, instale o `ffmpeg` (`apk add ffmpeg` / `apt-get install -y ffmpeg`).

## 6. Diga ao usuário o que ele precisa fazer no PC

Mostre isto ao usuário, trocando `<URL deste OpenCode>`:

1. No Chrome 144 ou mais novo, abrir `chrome://inspect/#remote-debugging` e ligar a depuração remota.
2. No PC, com Node 22 ou mais novo:
   ```sh
   curl -fsSLO https://raw.githubusercontent.com/ramonpaolo/oc-chrome-bridge/main/dist/ocb.mjs
   node ocb.mjs connect --url <URL deste OpenCode>
   ```
3. Digitar a senha do OpenCode, esperar o `✅ Pronto!` e deixar o terminal aberto.
4. Na primeira ação, clicar em **Permitir** no Chrome.

## Depois disso

- O navegador só fica disponível enquanto o `ocb connect` estiver rodando no PC. Se uma ferramenta do
  `chrome` der “Could not connect to Chrome”, peça ao usuário para ligá-lo. Não tente abrir um Chrome
  no servidor.
- É o navegador pessoal do usuário, com contas logadas. Peça confirmação antes de ações com efeito
  fora da tela: enviar, publicar, comprar, apagar, mudar configurações de conta.
