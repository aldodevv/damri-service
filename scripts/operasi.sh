#!/usr/bin/env bash
# Backend dengan data kerja yang tersimpan (bukan data demo). Ctrl+C hanya mematikan; datanya tetap ada.
# scripts/operasi.sh <berkas.json> [port publik] [port pegawai]
# OPERASI_NAMA memisahkan beberapa set data. Hapus satu set: docker volume rm <nama> dan folder .keys/<nama>.
set -euo pipefail
OUT="${1:?berkas keluaran}"; case "$OUT" in /*) ;; *) OUT="$PWD/$OUT";; esac
cd "$(dirname "$0")/.."
[ -n "${SKIP_BUILD:-}" ] || { rm -rf dist && node_modules/.bin/tsc -p .; }
NAME="${OPERASI_NAMA:-damri-operasi}"
export OPERASI_DIR="$PWD/.keys/$NAME"
PIDS=(); CID=""
# fungsi untuk mematikan proses dengan sopan, lalu memaksa bila 8 detik belum selesai
end() {
  [ $# -gt 0 ] || return 0
  kill "$@" 2>/dev/null || true
  for _ in $(seq 40); do kill -0 "$@" 2>/dev/null || return 0; sleep 0.2; done
  kill -9 "$@" 2>/dev/null || true
}
# hanya wadah milik proses ini yang dihentikan, bukan wadah lain yang bernama sama
stop() {
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do end "$pid"; done
  [ -z "$CID" ] || docker stop "$CID" >/dev/null 2>&1 || true
  rm -f "$OUT"
}
# fungsi untuk membereskan sisa yang tidak sempat mati; datanya ada di volume, jadi tetap aman
clear_leftover() {
  docker container inspect "$NAME" >/dev/null 2>&1 || return 0
  if curl -fs -m 3 "http://127.0.0.1:$1/public/v1/health" >/dev/null 2>&1; then
    echo "Backend $NAME masih menyala di terminal lain. Matikan dulu dengan Ctrl+C di sana."; exit 1
  fi
  echo "Membereskan sisa layanan sebelumnya..."
  for old in $(pgrep -f "scripts/operasi\.sh .* $1 $2\$" || true); do
    [ "$old" != "$$" ] && [ "$(ps -o ppid= -p "$old" | tr -d ' ')" != "$$" ] || continue
    kids="$(pgrep -P "$old" || true)"
    kill -9 "$old" 2>/dev/null || true
    for pid in $kids; do end "$pid"; done
  done
  docker stop "$NAME" >/dev/null 2>&1 || true
  for _ in $(seq 50); do docker container inspect "$NAME" >/dev/null 2>&1 || return 0; sleep 0.2; done
  echo "Wadah $NAME tidak bisa dihentikan."; exit 1
}
trap stop EXIT
trap 'exit 0' INT TERM

clear_leftover "${2:-4000}" "${3:-4001}"

# pengisian yang terputus di tengah diulang dari awal
if [ ! -f "$OPERASI_DIR/siap" ]; then
  docker volume rm "$NAME" >/dev/null 2>&1 || true
  rm -rf "$OPERASI_DIR"
fi
mkdir -p "$OPERASI_DIR" && chmod 700 "$OPERASI_DIR"
[ -f "$OPERASI_DIR/db" ] || (umask 077 && openssl rand -hex 16 > "$OPERASI_DIR/db")
[ -f "$OPERASI_DIR/webhook" ] || (umask 077 && openssl rand -hex 32 > "$OPERASI_DIR/webhook")
PW="$(cat "$OPERASI_DIR/db")"

CID="$(docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB=damri -v "$NAME:/var/lib/postgresql/data" -p 127.0.0.1::5432 postgres:17-alpine)"
for _ in $(seq 120); do docker exec "$NAME" psql -h 127.0.0.1 -U postgres -d damri -c 'select 1' >/dev/null 2>&1 && break; sleep 0.5; done
P="$(docker port "$NAME" 5432/tcp | head -1 | sed 's/.*://')"

export APP_ENV=local APP_DB_PASSWORD="$PW" TRUST_PROXY=127.0.0.1
export MIGRATE_DATABASE_URL="postgres://postgres:$PW@127.0.0.1:$P/damri" DATABASE_URL="postgres://damri_api:$PW@127.0.0.1:$P/damri"
export KEYRING_FILE="$OPERASI_DIR/keyring.json" PAYMENT_WEBHOOK_SECRET="$(cat "$OPERASI_DIR/webhook")"
export DEMO_NO_OTP="${DEMO_NO_OTP:-false}"
export PUBLIC_PORT="${2:-4000}" STAFF_PORT="${3:-4001}"
export CORS_ORIGINS="${CORS_ORIGINS:-http://localhost:3000,http://localhost:3001}"
node dist/scripts/migrate.js >/dev/null
[ -f "$KEYRING_FILE" ] || node dist/scripts/keys.js >/dev/null

node dist/src/main.js >"$OPERASI_DIR/main.log" 2>&1 & PIDS+=($!)
node dist/src/worker.js >"$OPERASI_DIR/worker.log" 2>&1 & PIDS+=($!)
for _ in $(seq 60); do curl -fs "http://127.0.0.1:$PUBLIC_PORT/public/v1/health" >/dev/null 2>&1 && break; sleep 0.25; done
if [ ! -f "$OPERASI_DIR/siap" ]; then
  echo "Mengisi armada, akun, dan jadwal (sekali saja, sekitar 1-2 menit)..."
  node dist/scripts/operasi.js
  touch "$OPERASI_DIR/siap"
fi
node dist/scripts/operasi-info.js "$OUT"
node dist/scripts/robot.js >"$OPERASI_DIR/robot.log" 2>&1 & PIDS+=($!)
echo "siap: $OUT"
wait "${PIDS[0]}"
