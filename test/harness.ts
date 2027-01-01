// Server, database, dan akun uji bersama. Dipakai oleh *.test.ts.
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { after, before } from 'node:test'
import pg from 'pg'
import { DemoPayment } from '../src/connectors/payment.js'
import { loadConfig } from '../src/platform/config.js'
import { Crypto, newToken, sha384 } from '../src/platform/crypto.js'
import { createDb, loadDataKeys, type Db } from '../src/platform/db.js'
import { setLogSink } from '../src/platform/log.js'
import { publicApp, staffApp } from '../src/surfaces.js'

export const config = loadConfig(),
  crypto = Crypto.fromFile(config.KEYRING_FILE),
  gateway = new DemoPayment(config.PAYMENT_WEBHOOK_SECRET)
export const owner = new pg.Pool({ connectionString: process.env.MIGRATE_DATABASE_URL, max: 3 })
export const logs: string[] = []
setLogSink((l) => logs.push(l))
export let db: Db,
  pub: NestFastifyApplication,
  staff: NestFastifyApplication,
  P = '',
  S = ''
export interface Res {
  status: number
  rc: string
  desc: string
  data: any
  fields?: Record<string, string>
  raw: string
  headers: Headers
}

const LEAK =
  /select |insert |postgres|kysely|constraint|sales\.|iam\.|node_modules|\.ts:|\.js:|exception|stack/i
export async function call(
  base: string,
  method: string,
  path: string,
  o: {
    token?: string
    body?: unknown
    raw?: string
    headers?: Record<string, string>
    key?: string
  } = {},
): Promise<Res> {
  const body = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body))
  const r = await fetch(base + path, {
    method,
    body,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.key ? { 'idempotency-key': o.key } : {}),
      ...o.headers,
    },
  })
  const raw = await r.text(),
    j = JSON.parse(raw) as Res
  assert.match(j.rc, /^\d{4}$/)
  assert.ok(j.desc.length <= 40)
  assert.ok('data' in j && 'requestId' in j)
  if (!r.ok) {
    assert.equal(j.data, null)
    assert.doesNotMatch(raw, LEAK)
    assert.deepEqual(
      Object.keys(j).filter((x) => !['rc', 'desc', 'data', 'requestId', 'fields'].includes(x)),
      [],
    )
  } else assert.equal(j.rc, '0000')
  return { ...j, status: r.status, raw, headers: r.headers }
}
export const q = async (sql: string, v: unknown[] = []) => (await owner.query(sql, v)).rows as any[]
export const key = () => randomUUID()
export async function session(userId: string, surface: string, mfa = true) {
  const t = newToken()
  await q(
    `INSERT INTO iam.session (user_id, surface, refresh_hash, access_hash, access_expires_at, expires_at, mfa_ok) VALUES ($1,$2,$3,$4, now()+interval '10 min', now()+interval '1 day', $5)`,
    [userId, surface, sha384(newToken()), sha384(t), mfa],
  )
  return t
}
export const customer = async () => {
  const [u] = await q(
    `INSERT INTO iam.app_user (kind, full_name, phone) VALUES ('CUSTOMER','Uji',$1) RETURNING id`,
    ['+62800' + randomInt(1e6, 1e7)],
  )
  return { id: u.id as string, token: await session(u.id, 'CUSTOMER') }
}
export const staffOf = async (name: string) => {
  const [u] = await q('SELECT id FROM iam.app_user WHERE email = $1', [`${name}@demo.invalid`])
  return { id: u.id as string, token: await session(u.id, 'STAFF') }
}
export const trip = async (code: string, nth = 0) =>
  (
    await q(`SELECT id FROM ops.trip WHERE code LIKE $1 ORDER BY depart_at OFFSET $2 LIMIT 1`, [
      code + '%',
      nth,
    ])
  )[0].id as string
export const pax = (seatNo?: string, x = {}) => ({
  name: 'Uji Coba',
  title: 'ADULT_FEMALE',
  ...(seatNo ? { seatNo } : {}),
  addons: [],
  ...x,
})
export async function order(
  tripId: string,
  seats: (string | undefined)[],
  x: Record<string, unknown> = {},
  to = 2,
) {
  const passengers = seats.map((s) => pax(s)),
    quote = await call(P, 'POST', `/public/v1/trips/${tripId}/quote`, {
      body: {
        fromSeq: 1,
        toSeq: to,
        passengers: passengers.map((p) => ({
          ...(p.seatNo ? { seatNo: p.seatNo } : {}),
          addons: [],
        })),
      },
    })
  return {
    tripId,
    fromSeq: 1,
    toSeq: to,
    expectedTotal: quote.data?.total ?? 0,
    contact: { name: 'Uji Coba', phone: '081200000000' },
    passengers,
    ...x,
  }
}
export const hook = (b: object, o: { ts?: string; sig?: string } = {}) => {
  const raw = JSON.stringify(b),
    ts = o.ts ?? String(Math.floor(Date.now() / 1000))
  return call(P, 'POST', '/webhook/v1/payments/demo', {
    raw,
    headers: { 'x-timestamp': ts, 'x-signature': o.sig ?? gateway.sign(raw, ts) },
  })
}

before(async () => {
  db = createDb(config, 30)
  await loadDataKeys(db, crypto)
  pub = await publicApp({ config, db, crypto })
  staff = await staffApp({ config, db, crypto })
  await pub.listen(0, '127.0.0.1')
  await staff.listen(0, '127.0.0.1')
  P = (await pub.getUrl()).replace('[::1]', '127.0.0.1')
  S = await staff.getUrl()
})
after(async () => {
  await pub?.close()
  await staff?.close()
  await db?.destroy()
  await owner.end()
})

// Database menolak rangkap jabatan. Penjaga itu dimatikan sebentar di sini hanya untuk membuktikan lapisan berikutnya juga menolak.
export async function forceRole(userId: string, role: string) {
  const add = () =>
    q('INSERT INTO iam.user_role (user_id, role_code) VALUES ($1, $2)', [userId, role])
  let why = ''
  try {
    await add()
  } catch (e) {
    why = (e as Error).message
  }
  if (!why.startsWith('ROLE_CONFLICT'))
    throw new Error(`rangkap jabatan ${role} seharusnya ditolak`)
  await q('ALTER TABLE iam.user_role DISABLE TRIGGER z_duty')
  try {
    await add()
  } finally {
    await q('ALTER TABLE iam.user_role ENABLE TRIGGER z_duty')
  }
}
