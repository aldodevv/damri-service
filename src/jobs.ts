import type { Crypto } from './platform/crypto.js'
import { sha384 } from './platform/crypto.js'
import { one, rows, sql, type Db, type Trx } from './platform/db.js'
import { log } from './platform/log.js'

// Pengirim pesan. Demo: tidak mengirim apa pun dan tidak menulis kode ke log.
export interface Messenger {
  sendOtp(phone: string, code: string): Promise<void>
}
export const demoMessenger: Messenger = {
  sendOtp: async () => log.info('otp demo tidak dikirim; baca dengan: pnpm demo otp <nomor>'),
}

export const expireBookings = async (db: Db) =>
  (await one(db, sql<{ n: number }>`SELECT sales.expire_bookings() AS n`))!.n
// fungsi untuk memberi kabar pendaftar daftar tunggu saat ada kursi kosong
export const offerWaitlist = async (db: Db) =>
  (await one(db, sql<{ n: number }>`SELECT sales.offer_waitlist() AS n`))!.n

const TOPICS = ['otp.send', 'booking.paid', 'payment.late', 'trip.changed', 'vehicle.held']
export async function drainOutbox(db: Db, crypto: Crypto, m: Messenger, max = 50) {
  for (let n = 0; n < max; n++) {
    const more = await db.transaction().execute(async (trx) => {
      const e = await one(
        trx,
        sql<{
          id: number
          topic: string
          payload: Record<string, string>
        }>`SELECT id, topic, payload FROM core.outbox WHERE published_at IS NULL AND topic = ANY (${TOPICS}) AND next_at <= now() AND attempts < 10 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      )
      if (!e) return false
      try {
        await sql`SAVEPOINT job`.execute(trx)
        await handle(trx, crypto, m, e.topic, e.payload)
        await sql`UPDATE core.outbox SET published_at = now(), attempts = attempts + 1 WHERE id = ${e.id}`.execute(
          trx,
        )
      } catch (err) {
        await sql`ROLLBACK TO SAVEPOINT job`.execute(trx)
        await sql`UPDATE core.outbox SET attempts = attempts + 1, next_at = now() + make_interval(secs => 5 * power(2, attempts)) WHERE id = ${e.id}`.execute(
          trx,
        )
        log.error('outbox gagal', {
          id: e.id,
          topic: e.topic,
          error: err instanceof Error ? err.name : 'unknown',
        })
      }
      return true
    })
    if (!more) return n
  }
  return max
}
async function handle(
  trx: Trx,
  crypto: Crypto,
  m: Messenger,
  topic: string,
  p: Record<string, string>,
) {
  if (topic === 'otp.send') {
    const o = await one(
      trx,
      sql<{
        payload_enc: Buffer
      }>`SELECT payload_enc FROM iam.otp WHERE id = ${p.otpId!} AND used_at IS NULL AND expires_at > now()`,
    )
    if (o) {
      const v = JSON.parse(crypto.decrypt(`iam.otp:${p.otpId!}`, o.payload_enc)) as {
        phone: string
        code: string
      }
      await m.sendOtp(v.phone, v.code)
    }
  } else if (topic === 'booking.paid') {
    await sql`INSERT INTO care.notification (user_id, title, body, link) SELECT customer_id, 'Pembayaran berhasil', 'Tiket ' || code || ' sudah terbit.', '/bookings/' || id FROM sales.booking WHERE id = ${p.bookingId!} AND customer_id IS NOT NULL`.execute(
      trx,
    )
  } else if (topic === 'trip.changed') {
    // Hanya perubahan yang penting bagi penumpang. Satu kabar per pemesan, walau membeli beberapa kursi.
    const cancelled = p.status === 'CANCELLED',
      changed = String(p.vehicleChanged) === 'true',
      route = String(p.routeChanged) === 'true',
      delay = Number(p.delayMin)
    const [title, body] = cancelled
      ? ['Perjalanan dibatalkan', 'Dana dapat dikembalikan penuh.']
      : changed
        ? [
            'Bus Anda diganti',
            delay > 0
              ? `Nomor kursi Anda tetap sama. Perkiraan terlambat ${delay} menit.`
              : 'Jam dan nomor kursi Anda tetap sama.',
          ]
        : route
          ? ['Jalur bus diubah', 'Halte Anda tetap sama. Lihat perkiraan jam terbaru di aplikasi.']
          : delay > 0 && String(p.delayChanged ?? true) === 'true' && p.status !== 'ARRIVED'
            ? ['Bus terlambat', `Perkiraan terlambat ${delay} menit.`]
            : []
    if (title)
      await sql`INSERT INTO care.notification (user_id, title, body, link) SELECT DISTINCT ON (b.customer_id) b.customer_id, ${title}, ${body!} || ' Pesanan ' || b.code || '.', '/bookings/' || b.id
      FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id JOIN ops.trip t ON t.id = k.trip_id WHERE k.trip_id = ${p.tripId!} AND k.status IN ('ISSUED','BOARDED') AND k.to_seq >= COALESCE(t.cancelled_seq, 0) AND b.customer_id IS NOT NULL ORDER BY b.customer_id, b.created_at DESC`.execute(
        trx,
      )
  } else if (topic === 'vehicle.held') {
    return // pusat kendali membacanya langsung dari ops.v_trip_attention
  } else
    await sql`INSERT INTO care.notification (user_id, title, body, link) SELECT b.customer_id, 'Pembayaran terlambat', 'Kursi ' || b.code || ' sudah dilepas. Dana Anda akan dikembalikan.', '/bookings/' || b.id
      FROM sales.payment y JOIN sales.booking b ON b.id = y.booking_id WHERE y.id = ${p.paymentId!} AND b.customer_id IS NOT NULL`.execute(
      trx,
    )
}

// Komponen yang melewati batas aman masuk tugas Auditor. Busnya tidak dikunci: keputusan pemilik proyek, lihat blueprint/05-keputusan.md.
export const requireAudits = (db: Db) => sql`SELECT maint.require_audits()`.execute(db)

// Sinkronisasi pengingat dokumen bus dan SIM pengemudi (H-30, H-14, H-7). Aman dipanggil berulang tanpa duplikasi.
export const syncExpiryReminders = async (db: Db) =>
  (await one(db, sql<{ n: number }>`SELECT maint.sync_expiry_reminders() AS n`))!.n

// ----- segel audit -----
const GENESIS = '0'.repeat(96),
  CTX = 'damri/audit-seal/v1'
interface Seal {
  id: number
  from_id: number
  to_id: number
  rows: number
  prev_hash: string
  hash: string
  signature: Buffer
  key_id: string
}
async function chain(trx: Trx, from: number, to: number, prev: string) {
  let h = prev,
    n = 0,
    last = from - 1
  for (;;) {
    const part = await rows(
      trx,
      sql<{
        id: number
        t: string
      }>`SELECT id, to_jsonb(l)::text AS t FROM audit.log l WHERE id > ${last} AND id <= ${to} ORDER BY id LIMIT 2000`,
    )
    for (const r of part) {
      h = sha384(h + r.t)
      last = r.id
      n++
    }
    if (part.length < 2000) return { hash: h, n }
  }
}
const claim = (s: { from: number; to: number; n: number; prev: string; hash: string }) =>
  JSON.stringify([s.from, s.to, s.n, s.prev, s.hash])
export async function sealAudit(db: Db, crypto: Crypto) {
  const to = (await one(db, sql<{ v: number }>`SELECT audit.seal_upto() AS v`))!.v
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('damri.audit_seal'))`.execute(trx)
    const last = await one(trx, sql<Seal>`SELECT * FROM audit.seal ORDER BY id DESC LIMIT 1`),
      from = (last?.to_id ?? 0) + 1,
      prev = last?.hash ?? GENESIS
    if (to < from) return 0
    const c = await chain(trx, from, to, prev),
      sig = crypto.sign(CTX, claim({ from, to, n: c.n, prev, hash: c.hash }))
    await sql`INSERT INTO audit.seal (from_id, to_id, rows, prev_hash, hash, signature, key_id) VALUES (${from}, ${to}, ${c.n}, ${prev}, ${c.hash}, ${sig}, ${crypto.signId})`.execute(
      trx,
    )
    return c.n
  })
}
// Menghitung ulang seluruh rantai. Perubahan satu huruf pun, termasuk oleh pemilik database, akan ketahuan.
export async function verifyAudit(db: Db, crypto: Crypto) {
  return db.transaction().execute(async (trx) => {
    let prev = GENESIS,
      next = 1,
      total = 0
    for (const s of await rows(trx, sql<Seal>`SELECT * FROM audit.seal ORDER BY id`)) {
      const c = await chain(trx, s.from_id, s.to_id, prev)
      if (
        s.from_id !== next ||
        s.prev_hash !== prev ||
        c.hash !== s.hash ||
        c.n !== s.rows ||
        !crypto.verify(
          CTX,
          claim({ from: s.from_id, to: s.to_id, n: s.rows, prev, hash: s.hash }),
          s.signature,
        )
      )
        return { ok: false, brokenSeal: s.id, rows: total }
      prev = s.hash
      next = s.to_id + 1
      total += c.n
    }
    return { ok: true, brokenSeal: null, rows: total }
  })
}

export async function cleanup(db: Db) {
  await sql`DELETE FROM core.rate_limit WHERE expires_at < now()`.execute(db)
  await sql`DELETE FROM iam.otp WHERE expires_at < now() - interval '1 day'`.execute(db)
  await sql`DELETE FROM core.idempotency_key WHERE created_at < now() - interval '48 hours'`.execute(
    db,
  )
  await sql`DELETE FROM iam.session WHERE expires_at < now() - interval '30 days'`.execute(db)
  await sql`DELETE FROM care.staff_notification WHERE at < now() - interval '90 days'`.execute(db)
  await sql`DELETE FROM insight.event WHERE at < now() - make_interval(days => core.num('insight.keep_days')::int)`.execute(
    db,
  )
}
