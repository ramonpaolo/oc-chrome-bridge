# Bancada de teste completa NA VM: OpenCode original (servidor) + Chromium e ocb (o "PC") no mesmo contêiner.
# Assim nada pesado roda no servidor real do OpenCode (que tem ~1 GB de RAM).
#   docker build -f test/vm/Dockerfile -t ocb-bancada .
#   docker run --rm --env-file .ocb-e2e.env ocb-bancada
FROM ghcr.io/anomalyco/opencode:2.4.2
RUN apk add --no-cache nodejs npm chromium font-noto ffmpeg \
 && npm install -g chrome-devtools-mcp@1.15.0 --no-fund --no-audit
WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY dist ./dist
COPY test ./test
WORKDIR /work
ENTRYPOINT ["sh", "/app/test/vm/run.sh"]
