import { readFileSync } from 'node:fs'
import { Kysely, PostgresDialect, sql, type RawBuilder, type Transaction } from 'kysely'
import pg from 'pg'
import type { Config } from './config.js'
import type { Crypto, WrappedKey } from './crypto.js'

export type Schema = Record<string, never>
export type Db = Kysely<Schema>
export type Trx = Transaction<Schema>
export { sql }

// Waktu keluar sebagai ISO UTC, uang sebagai angka utuh. Angka di luar batas aman ditolak, bukan dibulatkan.
const types = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === 1184) return (v: string) => new Date(v).toISOString()
    if (oid === 1082) return (v: string) => v
    if (oid === 20)
      return (v: string) => {
        const n = Number(v)
        if (!Number.isSafeInteger(n)) throw new Error('angka terlalu besar')
        return n
      }
    return pg.types.getTypeParser(oid, format as 'text')
  },
}

type DbConfig = Pick<Config, 'APP_ENV' | 'DATABASE_URL' | 'DATABASE_CA_FILE' | 'DATABASE_POOL'>
// alamat dan TLS database; sertifikat selalu diperiksa di luar komputer sendiri
export function connection(c: DbConfig): Pick<pg.ClientConfig, 'connectionString' | 'ssl'> {
  const ca = c.DATABASE_CA_FILE
  if (!ca && c.APP_ENV === 'local') return { connectionString: c.DATABASE_URL }
  const u = new URL(c.DATABASE_URL)
  // pengaturan di alamat akan menimpa `ssl` di bawah
  for (const k of ['sslmode', 'channel_binding', 'sslrootcert']) u.searchParams.delete(k)
  return {
    connectionString: u.href,
    ssl: {
      ...(ca ? { ca: readFileSync(ca) } : {}),
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
    },
  }
}

export function createDb(c: DbConfig, max = 20): Db {
  const pool = new pg.Pool({
    ...connection(c),
    max: Math.min(max, c.DATABASE_POOL ?? max),
    types: types as pg.CustomTypesConfig,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 10_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 15_000,
    options: '-c timezone=UTC',
  })
  pool.on('error', () => undefined) // koneksi menganggur putus; kueri berikutnya membuka yang baru
  return new Kysely<Schema>({ dialect: new PostgresDialect({ pool }) })
}
export const rows = async <T>(db: Db | Trx, q: RawBuilder<T>): Promise<T[]> =>
  (await q.execute(db)).rows
export const one = async <T>(db: Db | Trx, q: RawBuilder<T>): Promise<T | undefined> =>
  (await q.execute(db)).rows[0]

export async function loadDataKeys(db: Db, crypto: Crypto) {
  await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('damri.data_key'))`.execute(trx)
    const all = await rows(trx, sql<WrappedKey & { active: boolean }>`SELECT * FROM core.data_key`)
    for (const k of all) crypto.loadDataKey(k, k.active)
    if (!all.some((k) => k.active)) await insertDataKey(trx, crypto)
  })
}
async function insertDataKey(trx: Trx, crypto: Crypto) {
  const k = crypto.createDataKey()
  await sql`INSERT INTO core.data_key (id, kek_id, kem_ct, eph_pub, wrapped) VALUES (${k.id}, ${k.kek_id}, ${k.kem_ct}, ${k.eph_pub}, ${k.wrapped})`.execute(
    trx,
  )
  crypto.loadDataKey(k, true)
}
