// Cara bayar yang bisa dinyalakan atau dimatikan dari dashboard, dipakai tiket dan sewa bus.
import { z } from 'zod'
import { one, rows, sql, type Trx } from '../platform/db.js'
import { obj } from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'

export const PayMethod = obj({
  code: z.string(),
  label: z.string(),
  expiryMinutes: z.int(),
  available: z.boolean(),
  note: z.string().nullable(),
})

// fungsi untuk membaca cara bayar; yang dimatikan tetap dikirim beserta alasannya supaya penumpang tahu
export const payMethods = (trx: Trx) =>
  rows(
    trx,
    sql<z.infer<typeof PayMethod>>`
      SELECT m.code, m.label, (s.value ->> m.code)::int AS "expiryMinutes", m.active AS available,
        CASE WHEN m.active THEN NULL ELSE COALESCE(m.note, 'Sedang gangguan, pakai cara lain') END AS note
      FROM sales.payment_method m JOIN core.setting s ON s.key = 'payment.expiry_minutes' AND s.value ? m.code ORDER BY m.sort_order, m.code`,
  )

// fungsi untuk memastikan cara bayar masih menyala, lalu memberi batas waktunya
export async function payMinutes(trx: Trx, code: string) {
  const row = await one(
    trx,
    sql<{ minutes: number }>`
      SELECT (s.value ->> m.code)::int AS minutes FROM sales.payment_method m JOIN core.setting s ON s.key = 'payment.expiry_minutes'
      WHERE m.code = ${code} AND m.active AND s.value ? m.code`,
  )
  if (!row) throw new RcError('PAYMENT_METHOD_INVALID')
  return row.minutes
}
