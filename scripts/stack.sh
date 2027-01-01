#!/usr/bin/env bash
# Backend demo sekali pakai untuk menguji dashboard, web, dan HP dari repo mana pun.
# scripts/stack.sh <berkas.json> [port publik] [port pegawai]  -> berkas berisi alamat dan akun uji acak. Ctrl+C menghapus semuanya.
set -euo pipefail
OUT="${1:?berkas keluaran}"; case "$OUT" in /*) ;; *) OUT="$PWD/$OUT";; esac
cd "$(dirname "$0")/.."
[ -n "${SKIP_BUILD:-}" ] || { rm -rf dist && node_modules/.bin/tsc -p .; }
C="damri-stack-$$"; T="$(mktemp -d)"; A=""; W=""
trap 'kill $A $W 2>/dev/null || true; docker rm -f "$C" >/dev/null 2>&1 || true; rm -rf "$T" "$OUT"' EXIT
trap 'exit 0' INT TERM
PW="$(openssl rand -hex 16)"
docker run -d --rm --name "$C" -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB=damri --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 postgres:17-alpine >/dev/null
for _ in $(seq 60); do docker exec "$C" psql -h 127.0.0.1 -U postgres -d damri -c 'select 1' >/dev/null 2>&1 && break; sleep 0.5; done
P="$(docker port "$C" 5432/tcp | head -1 | sed 's/.*://')"
export APP_ENV=local MIGRATE_DATABASE_URL="postgres://postgres:$PW@127.0.0.1:$P/damri" APP_DB_PASSWORD="$PW" DATABASE_URL="postgres://damri_api:$PW@127.0.0.1:$P/damri"
export KEYRING_FILE="$T/keyring.json" PAYMENT_WEBHOOK_SECRET="$(openssl rand -hex 32)" PUBLIC_PORT="${2:-4000}" STAFF_PORT="${3:-4001}" TRUST_PROXY=127.0.0.1
export CORS_ORIGINS="${CORS_ORIGINS:-http://localhost:3000,http://localhost:3001}"      # halaman yang boleh membuka WebSocket
node dist/scripts/migrate.js --demo >/dev/null; node dist/scripts/keys.js >/dev/null
node dist/src/main.js >"$T/main.log" 2>&1 & A=$!
node dist/src/worker.js >"$T/worker.log" 2>&1 & W=$!
for _ in $(seq 60); do curl -fs "http://127.0.0.1:$PUBLIC_PORT/public/v1/health" >/dev/null 2>&1 && break; sleep 0.25; done
STACK_LOG="$T" node dist/scripts/stack-users.js "$OUT" || { cat "$T/main.log"; exit 1; }
echo "siap: $OUT"
wait $A
