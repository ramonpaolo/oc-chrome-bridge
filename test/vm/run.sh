#!/bin/sh
# Sobe um OpenCode local (senha de OPENCODE_SERVER_PASSWORD) e roda o e2e com o "PC" no mesmo contêiner.
set -e
cd /work
opencode serve --hostname 127.0.0.1 --port 4096 >/tmp/opencode.log 2>&1 &
for i in $(seq 1 60); do
  curl -s -o /dev/null http://127.0.0.1:4096/ 2>/dev/null && break
  wget -q -O /dev/null http://127.0.0.1:4096/ 2>/dev/null && break
  sleep 1
done
exec node /app/test/e2e.mjs --pc local --url http://127.0.0.1:4096 "$@"
