# DAMRI API

Baca [AGENTS.md](../../AGENTS.md) dan [keamanan + RC](../../blueprint/06-keamanan-dan-rc.md) dulu.

## Uji

Butuh Docker dan image `postgres:17-alpine`. Database dibuat lalu dihapus otomatis.

```bash
pnpm install --frozen-lockfile
```

```bash
pnpm test
```

```bash
pnpm contract
```

## Menjalankan lokal

1. Salin `.env.example` ke `.env`, isi `POSTGRES_PASSWORD`, `DATABASE_URL`, dan `PAYMENT_WEBHOOK_SECRET`.
2. `docker compose up -d`
3. `pnpm build && pnpm keys`
4. `APP_ENV=local MIGRATE_DATABASE_URL=... APP_DB_PASSWORD=... pnpm migrate --demo`
5. `node --env-file=.env dist/src/main.js` dan `node --env-file=.env dist/src/worker.js`

Alat demo (`node --env-file=.env dist/scripts/demo.js`): `otp <nomor>`, `pay <reference> <jumlah>`, `staff <email>`.

## Backend demo sekali pakai

`scripts/stack.sh <berkas.json> [port publik] [port pegawai]` menyalakan database, API, dan worker berisi data demo, lalu menghapus semuanya saat dihentikan. Dipakai uji dashboard dan web.

## Data kerja

`scripts/operasi.sh` menyalakan backend dengan data yang tersimpan (dipakai `run.sh`). Pengisian pertama ada di `scripts/operasi.ts` dan seluruhnya lewat API. Akun dan kunci tersimpan di `.keys/<nama>/`, yang tidak ikut git. `scripts/robot.ts` menjalankan driver otomatis lewat API driver.

`scripts/uji-operasi.ts` menguji alur harian dari ujung ke ujung: tiket dan promo, 60 orang berebut kursi, pengaduan, sewa bus, kelola data, dan gerak bus. Skrip ini menolak berjalan pada data utama; pakai `OPERASI_NAMA` lain.

`pnpm format` merapikan kode dengan Prettier.

## Demo di internet (Vercel + Neon)

`APP_ENV=demo` menyatukan pintu penumpang dan pegawai di satu alamat (`src/one-port.ts`) dan menjalankan pekerjaan berkala selama ada pengunjung (`src/background.ts`). TLS ke database dan https tetap wajib.

- Proyek Vercel: Root Directory `./`, pengaturan build diambil dari `vercel.json` (pintunya `api/index.mjs`), Node 24. Variabelnya: `APP_ENV`, `DATABASE_URL`, `DATABASE_POOL`, `KEYRING_JSON`, `PAYMENT_WEBHOOK_SECRET`, `TLS_AT_PROXY`, `TRUST_PROXY`, `CORS_ORIGINS`, `DEMO_NO_OTP`, `DEV_NO_MFA`.
- Alamat Neon harus yang langsung, tanpa `-pooler`, karena WebSocket memakai LISTEN/NOTIFY.
- `migrate --hosted` memasang `db/hosted`, pengganti robot driver. Jangan dipakai untuk produksi.
- Bila semua permintaan dijawab 503 `9001`, pengaturan belum lengkap; nama variabelnya ada di log Vercel.

## Menambah endpoint

1. Ubah `contract/openapi.yaml`.
2. Tulis controller dengan `@Endpoint({ op, access, body, response })`. Pakai `obj()` (strict) untuk bentuk jawaban.
3. Pakai `c.trx`, jangan membuka transaksi sendiri. Jangan memanggil sistem luar di dalamnya; tulis ke `core.outbox`.
4. Data pegawai wajib memakai `branchScope()`. Data penumpang wajib menyaring `customer_id`.
5. Kesalahan: `throw new RcError('...')` dari `src/platform/rc.ts`.
6. Tulis uji sukses, tanpa izin, dan cabang/pemilik lain. Lalu `pnpm test` dan `pnpm contract`.
