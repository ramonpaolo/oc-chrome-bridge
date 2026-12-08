# "PC de teste" para o e2e: Node 24 + Chromium + ocb. Roda na VM, nunca no servidor do OpenCode.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-noto-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY dist ./dist
COPY test/pc/run-pc.mjs ./test/pc/run-pc.mjs
ENTRYPOINT ["node", "test/pc/run-pc.mjs"]
