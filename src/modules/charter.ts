import { Controller, Get, Inject, Post } from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Db, type Trx } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  empty,
  Endpoint,
  idParams,
  mayDecide,
  obj,
  phone,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { DB, hit } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'
import {
  all,
  between,
  equals,
  freeText,
  keysOf,
  like,
  limit,
  maskName,
  PageInfo,
  pageInfo,
  paging,
  range,
} from '../platform/table.js'
import { guessLimit, last4 } from './care.js'
import { num, PROMO_MSG } from './catalog.js'
import { inScope } from './staff-fleet.js'

export const CHARTER = {
  NEW: 'Menunggu penawaran',
  QUOTED: 'Penawaran dikirim',
  ACCEPTED: 'Disetujui pelanggan',
  CONFIRMED: 'Terjadwal',
  COMPLETED: 'Selesai',
  CANCELLED: 'Dibatalkan',
} as const
const OFFER = {
  PENDING: 'Sedang ditinjau',
  APPROVED: 'Disetujui',
  REJECTED: 'Tidak disetujui',
} as const
export const Rental = obj({
  typeCode: z.string(),
  typeName: z.string(),
  buses: z.int(),
  seats: z.int(),
  days: z.int(),
  seatDay: rupiah,
  estimate: rupiah,
  promo: obj({ code: z.string(), title: z.string() }).nullable(),
})
export const Bill = obj({
  quoteId: uuid,
  total: rupiah,
  discount: rupiah,
  deposit: rupiah,
  depositPct: z.int(),
  minDeposit: rupiah,
  depositPaid: rupiah.nullable(),
  depositPaidAt: at.nullable(),
  balance: rupiah,
  balancePaid: rupiah.nullable(),
  balancePaidAt: at.nullable(),
  balanceDueAt: at,
})
export const Offer = obj({
  id: uuid,
  amount: rupiah,
  reason: z.string(),
  status: z.enum(keysOf(OFFER)),
  statusLabel: z.string(),
  counter: rupiah.nullable(),
  note: z.string().nullable(),
  createdAt: at,
})

// fungsi untuk membaca tagihan sewa; uang muka yang berlaku sudah mengikuti hasil tawar-menawar
export const bill = (trx: Trx, id: string) =>
  one(
    trx,
    sql<z.infer<typeof Bill>>`
      SELECT b.quote_id AS "quoteId", b.total, q.discount, b.deposit, round(b.deposit * 100.0 / b.total)::int AS "depositPct", ceil(b.total * core.num('charter.deposit_min_pct') / 100)::bigint AS "minDeposit",
        b.deposit_paid AS "depositPaid", b.deposit_paid_at AS "depositPaidAt", b.balance, b.balance_paid AS "balancePaid", b.balance_paid_at AS "balancePaidAt", b.balance_due_at AS "balanceDueAt"
      FROM charter.v_bill b JOIN charter.quote q ON q.id = b.quote_id WHERE b.request_id = ${id}`,
  )
export const offers = async (trx: Trx, quote: string) =>
  (
    await rows(
      trx,
      sql<Omit<z.infer<typeof Offer>, 'statusLabel'>>`
        SELECT id, amount, reason, status, counter, note, created_at AS "createdAt" FROM charter.deposit_offer WHERE quote_id = ${quote} ORDER BY created_at DESC`,
    )
  ).map((x) => ({
    ...x,
    statusLabel: x.counter ? 'Ada tawaran balik' : OFFER[x.status],
  }))
export const rental = async (trx: Trx, id: string) =>
  (await one(
    trx,
    sql<z.infer<typeof Rental>>`
      SELECT r.type_code AS "typeCode", y.name AS "typeName", r.buses, y.capacity AS seats, charter.days(r.pickup_at, r.return_at) AS days, COALESCE(r.estimate / (y.capacity * r.buses * charter.days(r.pickup_at, r.return_at)), 0) AS "seatDay",
        COALESCE(r.estimate, 0) AS estimate, CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object('code', p.code, 'title', p.title) END AS promo
      FROM charter.request r JOIN fleet.vehicle_type y ON y.code = r.type_code LEFT JOIN pricing.promo p ON p.id = r.promo_id WHERE r.id = ${id}`,
  )) ?? null

const Plan = obj({
  typeCode: z.string(),
  typeName: z.string(),
  buses: z.int(),
  seats: z.int(),
  days: z.int(),
  seatDay: rupiah,
  formula: z.string(),
  total: rupiah,
  discount: rupiah,
  net: rupiah,
  depositPct: z.int(),
  deposit: rupiah,
  promo: obj({ code: z.string(), applied: z.boolean(), message: z.string() }).nullable(),
})
interface PlanInput {
  typeCode: string
  buses?: number
  passengers: number
  pickupAt: string
  returnAt: string
  promoCode?: string
  userId?: string
}
// fungsi untuk memperkirakan biaya sewa: kursi x hari x tarif x jumlah bus, lalu dikurangi promo
export async function estimate(c: Ctx<any, any, any>, b: PlanInput): Promise<z.infer<typeof Plan>> {
  const type = await one(
    c.trx,
    sql<{ name: string; capacity: number }>`
      SELECT y.name, y.capacity FROM charter.rate r JOIN fleet.vehicle_type y ON y.code = r.type_code WHERE r.type_code = ${b.typeCode} AND r.active`,
  )
  if (!type) throw new RcError('BAD_REQUEST', { typeCode: 'Tipe bus ini tidak disewakan' })
  const need = Math.ceil(b.passengers / type.capacity)
  const buses = b.buses ?? need
  const max = await num(c.trx, 'charter.max_buses')
  if (buses < need)
    throw new RcError('BAD_REQUEST', {
      buses: `Perlu paling sedikit ${need} bus untuk ${b.passengers} orang`,
    })
  if (buses > max) throw new RcError('BAD_REQUEST', { buses: `Paling banyak ${max} bus` })
  const e = (await one(
    c.trx,
    sql<{ seats: number; days: number; seat_day: number; total: number }>`
      SELECT * FROM charter.estimate(${b.typeCode}, ${buses}, ${b.pickupAt}, ${b.returnAt})`,
  ))!
  const promo = b.promoCode
    ? await one(
        c.trx,
        sql<{ ok: boolean; discount: number; reason: string | null }>`
          SELECT promo_id IS NOT NULL AS ok, discount, reason FROM charter.promo_check(${b.promoCode}, ${e.total}, ${b.userId ?? null})`,
      )
    : undefined
  const discount = promo?.discount ?? 0,
    net = e.total - discount,
    pct = await num(c.trx, 'charter.deposit_pct')
  return {
    typeCode: b.typeCode,
    typeName: type.name,
    buses,
    seats: e.seats,
    days: e.days,
    seatDay: e.seat_day,
    formula: `${e.seats} kursi x ${e.days} hari x ${buses} bus`,
    total: e.total,
    discount,
    net,
    depositPct: pct,
    deposit: Math.ceil((net * pct) / 100),
    promo: promo
      ? {
          code: b.promoCode!.toUpperCase(),
          applied: promo.ok,
          message: promo.ok ? 'Promo dipakai' : CHARTER_PROMO[promo.reason ?? 'INVALID']!,
        }
      : null,
  }
}
const CHARTER_PROMO: Record<string, string> = {
  ...PROMO_MSG,
  SCOPE: 'Promo ini bukan untuk sewa bus',
}
const later = (b: { pickupAt: string; returnAt: string }) => {
  if (Date.parse(b.returnAt) <= Date.parse(b.pickupAt))
    throw new RcError('BAD_REQUEST', { returnAt: 'Harus setelah waktu jemput' })
}
const QUOTE = {
  PENDING: 'Menunggu persetujuan',
  APPROVED: 'Disetujui',
  REJECTED: 'Ditolak',
} as const
const Line = obj({
  label: text(80, 3),
  qty: z.int().min(1).max(1000),
  unitPrice: z.int().min(1).max(1_000_000_000),
})
const place = text(120, 3)

@Controller('public/v1/charter')
export class PublicCharterController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}
  @Get('options')
  @Endpoint({
    op: 'listCharterOptions',
    access: 'public',
    response: obj({
      maxBuses: z.int(),
      types: z.array(
        obj({
          code: z.string(),
          name: z.string(),
          className: z.string(),
          capacity: z.int(),
          amenities: z.array(z.string()),
          seatDay: rupiah,
          busDay: rupiah,
        }),
      ),
      rules: z.array(z.string()),
    }),
  })
  async options(@C() c: Ctx) {
    const n = (k: string) => num(c.trx, k)
    return {
      maxBuses: await n('charter.max_buses'),
      types: await rows(
        c.trx,
        sql`SELECT y.code, y.name, k.name AS "className", y.capacity, y.amenities, r.seat_day AS "seatDay", r.seat_day * y.capacity AS "busDay"
          FROM charter.rate r JOIN fleet.vehicle_type y ON y.code = r.type_code JOIN fleet.service_class k ON k.code = y.class_code WHERE r.active ORDER BY y.capacity DESC, k.rank`,
      ),
      rules: [
        `Uang muka ${await n('charter.deposit_pct')}%, bisa ditawar dan ditinjau petugas.`,
        `Sisanya dilunasi paling lambat ${await n('charter.balance_due_days')} hari sebelum jemput.`,
        `Batal lebih dari ${await n('charter.cancel_free_days')} hari sebelum jemput, ${await n('charter.cancel_back_pct')}% uang muka kembali. Setelah itu uang muka hangus.`,
      ],
    }
  }
  @Post('estimate')
  @Endpoint({
    op: 'estimateCharter',
    access: 'public',
    readOnly: true,
    limit: [120, 600],
    body: obj({
      typeCode: z.string().regex(/^[A-Z_]{2,30}$/),
      buses: z.int().min(1).max(100).optional(),
      passengers: z.int().min(1).max(2000),
      pickupAt: at,
      returnAt: at,
      promoCode: text(30).optional(),
    }),
    response: Plan,
  })
  estimate(@C() c: Ctx<PlanInput>) {
    later(c.body)
    return estimate(c, c.body)
  }
  @Post('requests')
  @Endpoint({
    op: 'requestCharter',
    access: 'public',
    status: 201,
    idempotent: true,
    limit: [30, 3600],
    body: obj({
      contactName: text(80, 3),
      company: text(80, 2).optional(),
      phone,
      email: z.email().max(120),
      purpose: text(120, 3),
      pickup: place,
      destination: place,
      pickupAt: at,
      returnAt: at,
      passengers: z.int().min(1).max(2000),
    }),
    response: obj({ code: z.string(), message: z.string() }),
  })
  async create(
    @C()
    c: Ctx<{
      contactName: string
      company?: string
      phone: string
      email: string
      purpose: string
      pickup: string
      destination: string
      pickupAt: string
      returnAt: string
      passengers: number
    }>,
  ) {
    const b = c.body,
      go = Date.parse(b.pickupAt),
      back = Date.parse(b.returnAt)
    if (go < Date.now() + 86_400_000)
      throw new RcError('BAD_REQUEST', { pickupAt: 'Paling cepat besok' })
    if (back <= go) throw new RcError('BAD_REQUEST', { returnAt: 'Harus setelah waktu jemput' })
    await hit(this.db, this.crypto, 'charter-phone', b.phone, 5, 86_400)
    const code = `SWA-${randomBytes(5).toString('hex').toUpperCase()}`
    await sql`INSERT INTO charter.request (code, contact_name, company, phone, email, purpose, pickup, destination, pickup_at, return_at, passengers) VALUES (${code}, ${b.contactName}, ${b.company ?? null}, ${b.phone}, ${b.email}, ${b.purpose}, ${b.pickup}, ${b.destination}, ${b.pickupAt}, ${b.returnAt}, ${b.passengers})`.execute(
      c.trx,
    )
    return { code, message: 'Simpan kode ini untuk melihat penawaran.' }
  }
  @Post('track')
  @Endpoint({
    op: 'trackCharter',
    access: 'public',
    readOnly: true,
    body: obj({
      code: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^SWA-[0-9A-Z]{10}$/),
      phoneLast4: last4,
    }),
    response: obj({
      code: z.string(),
      contact: z.string(),
      status: z.enum(keysOf(CHARTER)),
      statusLabel: z.string(),
      pickup: z.string(),
      destination: z.string(),
      pickupAt: at,
      returnAt: at,
      passengers: z.int(),
      quote: obj({
        lines: z.array(obj({ label: z.string(), qty: z.int(), unitPrice: rupiah, amount: rupiah })),
        total: rupiah,
        deposit: rupiah,
        validUntil: z.iso.date(),
        expired: z.boolean(),
      }).nullable(),
    }),
  })
  async track(@C() c: Ctx<{ code: string; phoneLast4: string }>) {
    await guessLimit(this.db, this.crypto, c, 'charter', c.body.code)
    const x = await one(
      c.trx,
      sql<{
        id: string
        name: string
        status: keyof typeof CHARTER
      }>`SELECT id, code, contact_name AS name, status, pickup, destination, pickup_at AS "pickupAt", return_at AS "returnAt", passengers FROM charter.request WHERE code = ${c.body.code} AND right(phone, 4) = ${c.body.phoneLast4}`,
    )
    if (!x) throw new RcError('NOT_FOUND')
    const { id, name, ...r } = x // hanya penawaran yang sudah disahkan yang terlihat pelanggan
    const quote = await one(
      c.trx,
      sql`SELECT ${LINES} AS lines, q.total, q.deposit, q.valid_until AS "validUntil", q.valid_until < current_date AS expired FROM charter.quote q WHERE q.request_id = ${id} AND q.status = 'APPROVED' ORDER BY q.version DESC LIMIT 1`,
    )
    return { ...r, contact: maskName(name), statusLabel: CHARTER[r.status], quote: quote ?? null }
  }
}
export const LINES = sql`(SELECT jsonb_agg(jsonb_build_object('label', l ->> 'label', 'qty', (l ->> 'qty')::int, 'unitPrice', (l ->> 'unitPrice')::bigint, 'amount', (l ->> 'qty')::bigint * (l ->> 'unitPrice')::bigint)) FROM jsonb_array_elements(q.lines) l)`

const Item = obj({
  id: uuid,
  code: z.string(),
  contactName: z.string(),
  company: z.string().nullable(),
  purpose: z.string(),
  pickup: z.string(),
  destination: z.string(),
  pickupAt: at,
  returnAt: at,
  passengers: z.int(),
  status: z.enum(keysOf(CHARTER)),
  statusLabel: z.string(),
  createdAt: at,
  latestTotal: rupiah.nullable(),
  waitingApproval: z.boolean(),
})
export const CharterQuery = obj({
  ...range,
  status: z.enum(keysOf(CHARTER)).optional(),
  waiting: z.boolean().optional(),
  q: freeText,
  ...paging,
})
export type CharterQ = z.infer<typeof CharterQuery>
export async function charterList(
  c: Ctx<any, any, any>,
  q: Partial<CharterQ>,
  scope: string[] | null,
  id?: string,
) {
  const l = q.q && like(q.q),
    pending = sql`EXISTS (SELECT 1 FROM charter.quote q WHERE q.request_id = x.id AND q.status = 'PENDING')`
  const list = await rows(
    c.trx,
    sql<
      Omit<z.infer<typeof Item>, 'statusLabel'> & { total: number }
    >`SELECT x.id, x.code, x.contact_name AS "contactName", x.company, x.purpose, x.pickup, x.destination, x.pickup_at AS "pickupAt", x.return_at AS "returnAt", x.passengers, x.status, x.created_at AS "createdAt",
      (SELECT q.total FROM charter.quote q WHERE q.request_id = x.id ORDER BY q.version DESC LIMIT 1) AS "latestTotal", ${pending} AS "waitingApproval", count(*) OVER ()::int AS total
    FROM charter.request x WHERE ${inScope('x.branch_id', scope)} AND ${all([equals('x.id', id), equals('x.status', q.status), q.waiting && pending, between('x.created_at', q), l && sql`(x.code ILIKE ${l} OR x.contact_name ILIKE ${l} OR x.company ILIKE ${l} OR x.destination ILIKE ${l})`])}
    ORDER BY ${pending} DESC, (x.status = 'NEW') DESC, x.created_at DESC, x.id ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
  )
  return {
    total: list[0]?.total ?? 0,
    items: list.map(({ total: _, ...x }) => ({ ...x, statusLabel: CHARTER[x.status] })),
  }
}
const Quote = obj({
  id: uuid,
  version: z.int(),
  lines: z.array(obj({ label: z.string(), qty: z.int(), unitPrice: rupiah, amount: rupiah })),
  total: rupiah,
  deposit: rupiah,
  validUntil: z.iso.date(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  statusLabel: z.string(),
  createdBy: z.string(),
  createdAt: at,
  decidedBy: z.string().nullable(),
  decisionNote: z.string().nullable(),
  canDecide: z.boolean(),
})
const Detail = obj({
  request: Item,
  phone: z.string(),
  email: z.string(),
  quotes: z.array(Quote),
  canQuote: z.boolean(),
  rental: Rental.nullable(),
  bill: Bill.nullable(),
  offers: z.array(Offer),
  depositPct: z.int(),
  refundDue: rupiah.nullable(),
  refundPaid: z.boolean(),
  canDecideOffer: z.boolean(),
  canPayRefund: z.boolean(),
})
const PERMS = ['charter.manage', 'charter.approve']

@Controller('staff/v1/charter')
export class StaffCharterController {
  private scope(c: Ctx<any, any, any>) {
    return branchScope(c.user, ...PERMS)
  }
  @Post('requests/search')
  @Endpoint({
    op: 'listCharterRequests',
    access: { perm: PERMS },
    readOnly: true,
    body: CharterQuery,
    response: obj({
      newCount: z.int(),
      waitingCount: z.int(),
      page: PageInfo,
      items: z.array(Item),
    }),
  })
  async list(@C() c: Ctx<CharterQ>) {
    const scope = this.scope(c),
      { total, items } = await charterList(c, c.body, scope)
    const n = (await one(
      c.trx,
      sql<{
        fresh: number
        waiting: number
      }>`SELECT count(*) FILTER (WHERE x.status = 'NEW') AS fresh, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM charter.quote q WHERE q.request_id = x.id AND q.status = 'PENDING')) AS waiting FROM charter.request x WHERE ${inScope('x.branch_id', scope)}`,
    ))!
    return { newCount: n.fresh, waitingCount: n.waiting, page: pageInfo(c.body, total), items }
  }
  private async detail(c: Ctx<any>, id: string) {
    const {
      items: [request],
    } = await charterList(c, {}, this.scope(c), id)
    if (!request) throw new RcError('NOT_FOUND')
    const x = (await one(
      c.trx,
      sql<{
        phone: string
        email: string
        refundDue: number | null
        refundPaid: boolean
      }>`SELECT phone, email::text AS email, refund_due AS "refundDue", refund_paid_at IS NOT NULL AS "refundPaid" FROM charter.request WHERE id = ${id}`,
    ))!
    const quotes = (
      await rows(
        c.trx,
        sql<
          Omit<z.infer<typeof Quote>, 'statusLabel' | 'canDecide'> & { maker: string }
        >`SELECT q.id, q.version, ${LINES} AS lines, q.total, q.deposit, q.valid_until AS "validUntil", q.status, m.full_name AS "createdBy", q.created_at AS "createdAt", d.full_name AS "decidedBy", q.decision_note AS "decisionNote", q.created_by AS maker
      FROM charter.quote q JOIN iam.app_user m ON m.id = q.created_by LEFT JOIN iam.app_user d ON d.id = q.approved_by WHERE q.request_id = ${id} ORDER BY q.version DESC`,
      )
    ).map(({ maker, ...q }) => ({
      ...q,
      statusLabel: QUOTE[q.status],
      canDecide:
        q.status === 'PENDING' && mayDecide(c, maker) && c.user.grants.has('charter.approve'),
    }))
    const due = await bill(c.trx, id)
    const offered = due ? await offers(c.trx, due.quoteId) : []
    return {
      request,
      ...x,
      quotes,
      rental: await rental(c.trx, id),
      bill: due ?? null,
      offers: offered,
      depositPct: await num(c.trx, 'charter.deposit_pct'),
      canDecideOffer: c.user.grants.has('charter.manage') && offered[0]?.status === 'PENDING',
      canPayRefund: c.user.grants.has('refund.approve') && !!x.refundDue && !x.refundPaid,
      canQuote:
        c.user.grants.has('charter.manage') &&
        ['NEW', 'QUOTED'].includes(request.status) &&
        !request.waitingApproval,
    }
  }
  @Get('requests/:id')
  @Endpoint({
    op: 'getCharterRequest',
    access: { perm: PERMS },
    params: idParams,
    response: Detail,
  })
  get(@C() c: Ctx) {
    return this.detail(c, c.params.id)
  }

  @Post('requests/:id/quotes')
  @Endpoint({
    op: 'createCharterQuote',
    access: { perm: ['charter.manage'] },
    status: 201,
    params: idParams,
    body: obj({ lines: z.array(Line).min(1).max(20), deposit: rupiah, validUntil: z.iso.date() }),
    response: Detail,
  })
  async quote(@C() c: Ctx<{ lines: z.infer<typeof Line>[]; deposit: number; validUntil: string }>) {
    const b = c.body,
      sum = b.lines.reduce((s, l) => s + l.qty * l.unitPrice, 0)
    if (
      !(await one(
        c.trx,
        sql`SELECT 1 FROM charter.request x WHERE id = ${c.params.id} AND ${inScope('x.branch_id', branchScope(c.user, 'charter.manage'))}`,
      ))
    )
      throw new RcError('NOT_FOUND')
    if (b.deposit > sum) throw new RcError('BAD_REQUEST', { deposit: 'Uang muka melebihi total' })
    if (b.validUntil < new Date().toISOString().slice(0, 10))
      throw new RcError('BAD_REQUEST', { validUntil: 'Tanggal sudah lewat' })
    // total dan nomor versi diisi trigger database
    await sql`INSERT INTO charter.quote (request_id, version, lines, deposit, valid_until, created_by) VALUES (${c.params.id}, 1, ${JSON.stringify(b.lines)}::jsonb, ${b.deposit}, ${b.validUntil}, ${c.userId})`.execute(
      c.trx,
    )
    return this.detail(c, c.params.id)
  }
  // fungsi untuk meninjau tawaran uang muka: setuju, tolak, atau tawar balik
  @Post('deposit-offers/:id/decision')
  @Endpoint({
    op: 'decideCharterDeposit',
    access: { perm: ['charter.manage'] },
    params: idParams,
    body: obj({
      approve: z.boolean(),
      counter: z.int().min(1).optional(),
      note: text(200, 5).optional(),
    }),
    response: Detail,
  })
  async decideOffer(@C() c: Ctx<{ approve: boolean; counter?: number; note?: string }>) {
    const b = c.body
    const o = await one(
      c.trx,
      sql<{ id: string; request: string; status: string }>`
        SELECT o.id, x.id AS request, o.status FROM charter.deposit_offer o JOIN charter.quote q ON q.id = o.quote_id JOIN charter.request x ON x.id = q.request_id
        WHERE o.id = ${c.params.id} AND ${inScope('x.branch_id', branchScope(c.user, 'charter.manage'))}`,
    )
    if (!o) throw new RcError('NOT_FOUND')
    if (o.status !== 'PENDING') throw new RcError('STATE_INVALID')
    if (!b.approve && !b.note) throw new RcError('BAD_REQUEST', { note: 'Tulis alasannya' })
    await sql`UPDATE charter.deposit_offer SET status = ${b.approve ? 'APPROVED' : 'REJECTED'}, counter = ${b.approve ? null : (b.counter ?? null)}, note = ${b.note ?? null}, decided_by = ${c.userId} WHERE id = ${o.id}`.execute(
      c.trx,
    )
    await sql`INSERT INTO care.notification (user_id, title, body, link)
      SELECT customer_id, ${b.approve ? 'Uang muka disetujui' : b.counter ? 'Ada tawaran balik uang muka' : 'Tawaran uang muka tidak disetujui'}, code || ': lihat dan bayar di halaman sewa.', '/charter/' || id
      FROM charter.request WHERE id = ${o.request} AND customer_id IS NOT NULL`.execute(c.trx)
    return this.detail(c, o.request)
  }

  // fungsi untuk mencatat bahwa dana pembatalan sudah ditransfer
  @Post('requests/:id/refund-paid')
  @Endpoint({
    op: 'payCharterRefund',
    access: { perm: ['refund.approve'] },
    params: idParams,
    body: empty,
    response: Detail,
  })
  async refundPaid(@C() c: Ctx) {
    const done = await one(
      c.trx,
      sql`UPDATE charter.request x SET refund_paid_at = now(), refund_paid_by = ${c.userId} WHERE id = ${c.params.id} AND refund_due > 0 AND refund_paid_at IS NULL
        AND ${inScope('x.branch_id', branchScope(c.user, 'refund.approve'))} RETURNING id`,
    )
    if (!done) throw new RcError('STATE_INVALID')
    await sql`INSERT INTO care.notification (user_id, title, body, link) SELECT customer_id, 'Dana sewa dikembalikan', code || ': Rp' || replace(to_char(refund_due, 'FM999,999,999,999'), ',', '.'), '/charter/' || id
      FROM charter.request WHERE id = ${c.params.id} AND customer_id IS NOT NULL`.execute(c.trx)
    return this.detail(c, c.params.id)
  }

  @Post('quotes/:id/decision')
  @Endpoint({
    op: 'decideCharterQuote',
    access: { perm: ['charter.approve'] },
    params: idParams,
    body: obj({ approve: z.boolean(), note: text(200, 5).optional() }),
    response: Detail,
  })
  async decide(@C() c: Ctx<{ approve: boolean; note?: string }>) {
    const q = await one(
        c.trx,
        sql<{
          id: string
          request_id: string
          status: string
          created_by: string
        }>`SELECT q.id, q.request_id, q.status, q.created_by FROM charter.quote q JOIN charter.request x ON x.id = q.request_id WHERE q.id = ${c.params.id} AND ${inScope('x.branch_id', branchScope(c.user, 'charter.approve'))} FOR UPDATE`,
      ),
      { approve, note } = c.body
    if (!q) throw new RcError('NOT_FOUND')
    if (!mayDecide(c, q.created_by)) throw new RcError('SELF_APPROVAL')
    if (q.status !== 'PENDING') throw new RcError('STATE_INVALID')
    if (!approve && !note) throw new RcError('BAD_REQUEST', { note: 'Tulis alasannya' })
    await sql`UPDATE charter.quote SET status = ${approve ? 'APPROVED' : 'REJECTED'}, approved_by = ${c.userId}, decision_note = ${note ?? null} WHERE id = ${q.id}`.execute(
      c.trx,
    )
    if (approve)
      await sql`INSERT INTO care.notification (user_id, title, body, link)
      SELECT customer_id, 'Penawaran sewa siap', 'Penawaran untuk ' || code || ' sudah bisa dilihat.', '/charter/' || id FROM charter.request WHERE id = ${q.request_id} AND customer_id IS NOT NULL`.execute(
        c.trx,
      )
    return this.detail(c, q.request_id)
  }
}
