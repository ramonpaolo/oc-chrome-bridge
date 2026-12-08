# Arquitetura

## Problema

Quando o OpenCode (ou outro agente) roda **na mesma máquina** que o navegador, ferramentas como o
[`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp) se ligam direto ao
Chrome por `localhost`. Quando o agente roda **num servidor**, isso não funciona:

- o servidor não alcança o PC, que fica atrás de NAT ou firewall;
- muitas vezes o servidor publica uma única porta, a do próprio OpenCode.

## Ideia

As duas pontas saem para um ponto de encontro que **já existe**: o próprio OpenCode. Desde a versão
2.x, o servidor do OpenCode tem uma API de terminal (`/api/pty`) protegida pela senha dele. O
ajudante do PC abre um terminal no servidor, sobe lá dentro uma ponte pequena em Node e usa esse
terminal como túnel.

```
PC                                              Servidor (OpenCode)
Chrome ◄─ws local─ ocb connect ═wss /api/pty/{id}/connect═► ponte (node, dentro do terminal)
                                                               ▲ 127.0.0.1:9333 (HTTP + WebSocket)
                                                               │
                                             chrome-devtools-mcp --browserUrl http://127.0.0.1:9333
                                                               ▲ stdio
                                                            OpenCode (agente)
```

## Peças

| Peça | Onde roda | O que faz |
| --- | --- | --- |
| `ocb connect` (`src/helper.mjs`) | PC | Lê a senha, acha o Chrome, cria o terminal no OpenCode, sobe a ponte e liga cada conexão da ponte a uma conexão com o Chrome local. Reconecta sozinho. |
| Ponte (`src/bridge.mjs`) | Servidor, dentro do terminal | Liga o terminal em modo raw e escuta `127.0.0.1:9333` imitando o endpoint de depuração do Chrome (`/json/version` + WebSocket). Usa só módulos nativos do Node; o ajudante envia o código como `node --input-type=module -e`. |
| `chrome-devtools-mcp` | Servidor | MCP oficial do Google, com cerca de 30 ferramentas de navegador. Aponta para a ponte com `--browserUrl`. |

## Protocolo no terminal

Uma linha JSON por mensagem, só ASCII, com o conteúdo em base64:

| Sentido | Mensagens |
| --- | --- |
| servidor → PC | `boot`, `ready {port}`, `open {c, path}`, `msg {c, d, b?}`, `close {c}`, `pong`, `exit {reason}`, `error {code}` |
| PC → servidor | `hello {browserPath}`, `msg {c, d, b?}`, `close {c}`, `ping`, `bye` |

O canal `c` corresponde a uma conexão WebSocket feita na ponte, que por sua vez corresponde a uma
conexão do ajudante com o Chrome.

## Descobrir o Chrome

- **Chrome 144+ (modo recomendado):** a pessoa liga a depuração em `chrome://inspect/#remote-debugging`.
  O Chrome grava `DevToolsActivePort` na pasta do perfil (linha 1 = porta, linha 2 =
  `/devtools/browser/<id>`). O ajudante lê esse arquivo e conecta. O Chrome pede **Permitir** a cada
  conexão.
- **Porta clássica:** `--chrome http://127.0.0.1:9222` para um Chrome aberto com
  `--remote-debugging-port`. O Chrome 136+ ignora essa opção no perfil padrão, então ela serve com um
  perfil separado.

## Segurança

- Só quem tem a senha do OpenCode consegue abrir o terminal. A senha viaja só no cabeçalho
  `Authorization`: não entra no comando do terminal, nem em log, nem em arquivo.
- A ponte escuta só em `127.0.0.1` do servidor.
- O ajudante só conecta em `127.0.0.1:<porta do Chrome>`, e só em caminhos
  `^/devtools/(browser|page)/[A-Za-z0-9._-]+$`. O servidor não consegue usar o PC para acessar outra coisa.
- Enquanto o `ocb connect` está ligado, quem controla o OpenCode controla o navegador, com as contas
  logadas. Por isso a skill manda o agente pedir confirmação antes de ações com efeito fora da tela.

## Robustez

- O ajudante manda `ping` a cada 15 s. Se o servidor ficar 45 s sem responder, ele reconecta com
  espera crescente (1, 2, 5, 10 s).
- A ponte encerra sozinha se ficar 45 s sem nada do PC, liberando a porta. Ao encerrar, ela diz o
  motivo (`exit {reason}`), e o ajudante mostra esse motivo.
- Um terminal por porta (`oc-chrome-bridge` ou `oc-chrome-bridge:<porta>`). Um `ocb connect` novo na
  mesma porta substitui o anterior, e o antigo encerra com um aviso em vez de disputar a ponte.
- Validado com mensagens de 3 MB e 512 KB, rajadas de milhares de mensagens, heap snapshot, gravação
  de vídeo, queda brusca do PC e Ctrl+C (`test/e2e.mjs`).

## Limites

- `upload_file` envia **caminhos**, e o Chrome procura o arquivo no PC. A skill traz o contorno.
- Cada conexão nova ao Chrome no modo `chrome://inspect` pede **Permitir**.
- Servidores com pouca memória (cerca de 1 GB) aguentam o uso normal, mas não testes pesados. Rode a
  bancada `test/vm` em outra máquina.
