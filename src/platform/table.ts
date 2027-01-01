// Penyaring, urutan, dan halaman yang sama untuk semua tabel. Semuanya dihitung di database.
import { z } from 'zod'
import { rows, sql, type Trx } from './db.js'
import { obj, text, uuid } from './endpoint.js'

export const SERVICES = {
  CITY: 'Dalam kota',
  INTERCITY: 'Antar kota',
  CROSS_BORDER: 'Lintas negara',
  AIRPORT: 'Bandara',
  TOURISM: 'Pariwisata',
  LOGISTICS: 'Logistik',
  PIONEER: 'Perintis',
} as const
export const CHANNELS = { APP: 'Aplikasi', WEB: 'Web', COUNTER: 'Loket', PARTNER: 'Mitra' } as const
export const keysOf = <T extends Record<string, unknown>>(o: T) =>
  Object.keys(o) as [keyof T & string, ...(keyof T & string)[]]

export const paging = {
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  size: z.coerce.number().int().min(10).max(100).default(25),
}
export const range = { from: z.iso.date().optional(), to: z.iso.date().optional() }
export const scopeFilter = {
  branchId: uuid.optional(),
  service: z.enum(keysOf(SERVICES)).optional(),
}
export const freeText = text(60, 2).optional()
// Dipakai di alamat GET: hanya kode, tidak bisa memuat nama atau nomor HP.
export const codeText = z
  .string()
  .trim()
  .regex(/^(?=.*[A-Za-z])[A-Za-z0-9-]{2,30}$/)
  .optional()

export const PageInfo = obj({
  page: z.int(),
  size: z.int(),
  total: z.int(),
  pages: z.int(),
  hasPrev: z.boolean(),
  hasNext: z.boolean(),
  label: z.string(),
})
export function pageInfo(
  q: { page: number; size: number },
  total: number,
): z.infer<typeof PageInfo> {
  const pages = Math.max(1, Math.ceil(total / q.size)),
    first = (q.page - 1) * q.size + 1,
    last = Math.min(total, q.page * q.size)
  return {
    page: q.page,
    size: q.size,
    total,
    pages,
    hasPrev: q.page > 1,
    hasNext: q.page < pages,
    label: total && first <= total ? `${first}–${last} dari ${total}` : 'Tidak ada data',
  }
}
export const limit = (q: { page: number; size: number }) =>
  sql`LIMIT ${q.size} OFFSET ${(q.page - 1) * q.size}`
export const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`
type Cond = ReturnType<typeof sql>
export const all = (conds: (Cond | false | 0 | '' | undefined | null)[]) => {
  const c = conds.filter((x): x is Cond => !!x)
  return c.length ? sql`(${sql.join(c, sql` AND `)})` : sql`true`
}
// Tanggal selalu dibaca sebagai waktu Jakarta.
export const between = (col: string, q: { from?: string; to?: string }) =>
  all([
    q.from && sql`${sql.ref(col)} >= (${q.from}::date)::timestamp AT TIME ZONE 'Asia/Jakarta'`,
    q.to && sql`${sql.ref(col)} < (${q.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta'`,
  ])
export const equals = (col: string, v: string | undefined) =>
  v !== undefined && sql`${sql.ref(col)}::text = ${v}`

// Pilihan cabang untuk penyaring, sebatas wewenang pengguna.
export const Branches = z.array(obj({ id: uuid, name: z.string() }))
export const branchOptions = (trx: Trx, scope: string[] | null) =>
  rows(
    trx,
    sql<{
      id: string
      name: string
    }>`SELECT id, name FROM iam.branch WHERE active AND (${scope === null} OR id = ANY (${scope ?? []}::uuid[])) ORDER BY name`,
  )
export const options = (o: Record<string, string>) =>
  Object.entries(o).map(([code, label]) => ({ code, label }))
export const Options = z.array(obj({ code: z.string(), label: z.string() }))

// Budi Santoso -> B*** S***. Dipakai di laporan dan pelacakan publik.
export const maskName = (v: string) =>
  v
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((w) => `${[...w][0]}***`)
    .join(' ')
const wib = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jakarta',
  dateStyle: 'short',
  timeStyle: 'short',
})
export const wibText = (iso: string | null) => (iso ? `${wib.format(new Date(iso))} WIB` : '')
// Irisan dua wewenang cabang; null = semua cabang.
export const both = (a: string[] | null, b: string[] | null) =>
  a === null ? b : b === null ? a : a.filter((x) => b.includes(x))
