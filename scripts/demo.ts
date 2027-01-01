// Alat demo lokal: pnpm demo otp <nomor> | pnpm demo pay <reference> <jumlah> | pnpm demo staff <email>
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { DemoPayment } from '../src/connectors/payment.js'
import { loadConfig } from '../src/platform/config.js'
import { Crypto, newToken } from '../src/platform/crypto.js'
import { createDb, loadDataKeys, one, sql } from '../src/platform/db.js'
import { phone } from '../src/platform/endpoint.js'

const c = loadConfig()
if (c.APP_ENV !== 'local') throw new Error('hanya lokal')
const [cmd, a, b] = process.argv.slice(2),
  crypto = Crypto.fromFile(c.KEYRING_FILE),
  db = createDb(c, 1)
await loadDataKeys(db, crypto)
if (cmd === 'otp') {
  const o = await one(
    db,
    sql<{
      id: string
      payload_enc: Buffer
    }>`SELECT id, payload_enc FROM iam.otp WHERE phone_hash = ${crypto.hmac('phone', phone.parse(a)).toString('hex')} AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1`,
  )
  console.log(
    o
      ? (JSON.parse(crypto.decrypt(`iam.otp:${o.id}`, o.payload_enc)) as { code: string }).code
      : 'tidak ada kode aktif',
  )
} else if (cmd === 'pay') {
  const raw = JSON.stringify({
      eventId: randomUUID(),
      reference: a,
      amount: Number(b),
      status: 'PAID',
    }),
    ts = String(Math.floor(Date.now() / 1000))
  const r = await fetch(
    `${c.TLS_CERT_FILE ? 'https' : 'http'}://localhost:${c.PUBLIC_PORT}/webhook/v1/payments/demo`,
    {
      method: 'POST',
      body: raw,
      headers: {
        'content-type': 'application/json',
        'x-timestamp': ts,
        'x-signature': new DemoPayment(c.PAYMENT_WEBHOOK_SECRET).sign(raw, ts),
      },
    },
  )
  console.log(r.status, await r.text())
} else if (cmd === 'staff') {
  const pw = newToken().slice(0, 20),
    r = await one(
      db,
      sql<{
        id: string
      }>`UPDATE iam.app_user SET password_hash = ${await crypto.hashPassword(pw)} WHERE email = ${a ?? ''} AND kind = 'STAFF' AND email LIKE '%@demo.invalid' RETURNING id`,
    )
  if (r) {
    appendFileSync('.keys/demo-staff.txt', `${a} ${pw}\n`, { mode: 0o600 })
    console.log('Kata sandi baru ada di .keys/demo-staff.txt')
  } else console.log('akun demo tidak ditemukan')
} else console.log('otp <nomor> | pay <reference> <jumlah> | staff <email>')
await db.destroy()
