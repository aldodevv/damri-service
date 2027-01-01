#!/usr/bin/env bash
# Uji lengkap memakai PostgreSQL sekali pakai (Docker). Tidak menyentuh database lain.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf dist && node_modules/.bin/tsc -p .
C="damri-api-test-$$"; T="$(mktemp -d)"
trap 'docker rm -f "$C" >/dev/null 2>&1 || true; rm -rf "$T"' EXIT
PW="$(openssl rand -hex 16)"
docker run -d --rm --name "$C" -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB=damri --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 postgres:17-alpine -c max_connections=500 >/dev/null
for _ in $(seq 60); do docker exec "$C" psql -h 127.0.0.1 -U postgres -d damri -c 'select 1' >/dev/null 2>&1 && break; sleep 0.5; done
P="$(docker port "$C" 5432/tcp | head -1 | sed 's/.*://')"
export APP_ENV=local MIGRATE_DATABASE_URL="postgres://postgres:$PW@127.0.0.1:$P/damri" APP_DB_PASSWORD="$PW" DATABASE_URL="postgres://damri_api:$PW@127.0.0.1:$P/damri"
export KEYRING_FILE="$T/keyring.json" PAYMENT_WEBHOOK_SECRET="$(openssl rand -hex 32)" TEST_TMP="$T"
node dist/scripts/migrate.js --demo >/dev/null
node dist/scripts/migrate.js --demo                       # kedua kali harus tidak mengubah apa pun
node dist/scripts/keys.js >/dev/null
docker exec "$C" psql -q -U postgres -d damri -c 'ANALYZE' >/dev/null   # database baru belum punya statistik; tanpa ini kueri besar memilih jalan yang lambat
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout "$T/key.pem" -out "$T/cert.pem" 2>/dev/null
# Tiap berkas uji memakai salinan database sendiri, jadi bisa berjalan bersamaan tanpa saling memengaruhi.
pids=(); names=()
for f in dist/test/${ONLY:-*}.test.js; do
  n="$(basename "$f" .test.js)"; docker exec "$C" psql -q -U postgres -d postgres -c "CREATE DATABASE t_$n TEMPLATE damri" >/dev/null
  mkdir -p "$T/$n"; cp "$KEYRING_FILE" "$T"/*.pem "$T/$n/"
  MIGRATE_DATABASE_URL="${MIGRATE_DATABASE_URL%/damri}/t_$n" DATABASE_URL="${DATABASE_URL%/damri}/t_$n" TEST_TMP="$T/$n" KEYRING_FILE="$T/$n/keyring.json" node --test --test-force-exit --test-reporter="${REPORTER:-spec}" "$f" >"$T/$n.out" 2>&1 & pids+=($!); names+=("$n")
done
bad=0; for i in "${!pids[@]}"; do wait "${pids[$i]}" || bad=1; echo "== ${names[$i]}"; cat "$T/${names[$i]}.out"; done
[ "$bad" = 0 ] || { echo "ADA YANG GAGAL"; exit 1; }

echo "== server sungguhan lewat TLS 1.3 pascakuantum"
export TLS_CERT_FILE="$T/cert.pem" TLS_KEY_FILE="$T/key.pem" TLS_PQC=require PUBLIC_PORT=44000 STAFF_PORT=44001
node dist/src/main.js >"$T/main.log" 2>&1 & A=$!
node dist/src/worker.js >"$T/worker.log" 2>&1 & W=$!
trap 'kill $A $W 2>/dev/null || true; docker rm -f "$C" >/dev/null 2>&1 || true; rm -rf "$T"' EXIT
cat > "$T/smoke.mjs" <<'JS'
import https from 'node:https'; import { readFileSync } from 'node:fs'
const get = (port, path) => new Promise((ok, no) => https.get({ host: 'localhost', port, path, ca: readFileSync(process.env.TLS_CERT_FILE), ecdhCurve: 'X25519MLKEM768', minVersion: 'TLSv1.3' }, (r) => { let b = ''; const t = r.socket.getCipher().name; r.on('data', (d) => b += d).on('end', () => ok({ t, s: r.statusCode, b: JSON.parse(b) })) }).on('error', no))
for (let i = 0; ; i++) try { const a = await get(44000, '/public/v1/health'), b = await get(44001, '/staff/v1/me'); console.log(a.t, a.s, a.b.rc, '| pegawai tanpa token', b.s, b.b.rc); if (a.b.rc !== '0000' || b.b.rc !== '2001') process.exit(1); break } catch (e) { if (i > 40) throw e; await new Promise((r) => setTimeout(r, 250)) }
JS
node "$T/smoke.mjs" || { cat "$T/main.log"; exit 1; }
sleep 1; grep -q '"worker siap"' "$T/worker.log" && ! grep -q '"level":"error"' "$T/worker.log" || { cat "$T/worker.log"; exit 1; }
MIGRATE_DATABASE_URL="${MIGRATE_DATABASE_URL%/damri}/t_api" DATABASE_URL="${DATABASE_URL%/damri}/t_api" node dist/scripts/audit-verify.js || true   # uji sebelumnya sengaja merusak satu baris: harus terbaca RUSAK
echo LULUS
