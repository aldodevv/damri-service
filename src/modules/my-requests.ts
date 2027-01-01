// Pengaduan dan sewa bus dari akun yang sudah masuk: penumpang, driver, dan auditor.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { PAYMENT, type PaymentGateway } from '../connectors/payment.js'
import type { Config } from '../platform/config.js'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Db } from '../platform/db.js'
import {
  at,
  C,
  empty,
  Endpoint,
  idParams,
  obj,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { CONFIG, DB, hit } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'
import { keysOf } from '../platform/table.js'
import { body1000, CATEGORY, COMPLAINT } from './care.js'
import {
  bill,
  Bill,
  CHARTER,
  estimate,
  LINES,
  Offer as DepositOffer,
  offers,
  Rental,
  rental,
} from './charter.js'
import { PayMethod, payMethods, payMinutes } from './pay-methods.js'

type AnyCtx = Ctx<any, any, any>
const Complaint = obj({
  id: uuid,
  code: z.string(),
  category: z.enum(keysOf(CATEGORY)),
  categoryLabel: z.string(),
  excerpt: z.string(),
  status: z.enum(keysOf(COMPLAINT)),
  statusLabel: z.string(),
  createdAt: at,
  replyBy: at,
})
const ComplaintDetail = Complaint.extend({
  description: z.string(),
  canReply: z.boolean(),
  messages: z.array(
    obj({ id: z.int(), mine: z.boolean(), fromLabel: z.string(), body: z.string(), at }),
  ),
})
const Message = obj({
  body: z
    .string()
    .trim()
    .min(2)
    .max(1000)
    .regex(/^[^<>]*$/),
})
const category = z.enum(keysOf(CATEGORY))

// fungsi untuk membaca pengaduan milik akun ini saja
async function myComplaints(c: AnyCtx, id?: string) {
  const list = await rows(
    c.trx,
    sql<Omit<z.infer<typeof Complaint>, 'categoryLabel' | 'statusLabel'>>`
      SELECT id, code, category, left(description, 140) AS excerpt, status, created_at AS "createdAt", sla_due_at AS "replyBy"
      FROM care.complaint WHERE customer_id = ${c.userId} AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)
      ORDER BY created_at DESC LIMIT 50`,
  )
  return list.map((x) => ({
    ...x,
    categoryLabel: CATEGORY[x.category],
    statusLabel: COMPLAINT[x.status],
  }))
}

async function complaintDetail(c: AnyCtx, id: string) {
  const [item] = await myComplaints(c, id)
  if (!item) throw new RcError('NOT_FOUND')
  const full = await one(
    c.trx,
    sql<{ description: string }>`SELECT description FROM care.complaint WHERE id = ${id}`,
  )
  const messages = await rows(
    c.trx,
    sql`SELECT id, author_id = ${c.userId} AS mine, CASE WHEN author_id = ${c.userId} THEN 'Anda' ELSE 'Layanan DAMRI' END AS "fromLabel", body, at
      FROM care.complaint_message WHERE complaint_id = ${id} AND NOT internal ORDER BY id`,
  )
  return {
    ...item,
    description: full!.description,
    canReply: !['RESOLVED', 'CLOSED'].includes(item.status),
    messages,
  }
}

// fungsi untuk membalas; status "menunggu pelapor" kembali ditangani petugas
async function replyComplaint(c: Ctx<{ body: string }>) {
  const x = await one(
    c.trx,
    sql<{
      id: string
      status: string
    }>`SELECT id, status FROM care.complaint WHERE id = ${c.params.id} AND customer_id = ${c.userId} FOR UPDATE`,
  )
  if (!x) throw new RcError('NOT_FOUND')
  if (['RESOLVED', 'CLOSED'].includes(x.status)) throw new RcError('STATE_INVALID')
  await sql`INSERT INTO care.complaint_message (complaint_id, author_id, internal, body) VALUES (${x.id}, ${c.userId}, false, ${c.body.body})`.execute(
    c.trx,
  )
  if (x.status === 'WAITING_CUSTOMER')
    await sql`UPDATE care.complaint SET status = 'IN_PROGRESS' WHERE id = ${x.id}`.execute(c.trx)
  return complaintDetail(c, x.id)
}

@Controller('customer/v1/complaints')
export class CustomerComplaintController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}

  @Get()
  @Endpoint({ op: 'listMyComplaints', access: { self: true }, response: z.array(Complaint) })
  list(@C() c: Ctx) {
    return myComplaints(c)
  }

  @Post()
  @Endpoint({
    op: 'createMyComplaint',
    access: { self: true },
    status: 201,
    idempotent: true,
    body: obj({
      category,
      description: body1000,
      bookingCode: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z0-9]{6,12}$/)
        .optional(),
    }),
    response: ComplaintDetail,
  })
  async create(@C() c: Ctx<{ category: string; description: string; bookingCode?: string }>) {
    const b = c.body
    await hit(this.db, this.crypto, 'complaint-account', c.userId, 10, 86_400)
    const ticket = b.bookingCode
      ? await one(
          c.trx,
          sql<{
            id: string
          }>`SELECT k.id FROM sales.ticket k JOIN sales.booking x ON x.id = k.booking_id WHERE x.code = ${b.bookingCode} AND x.customer_id = ${c.userId} ORDER BY k.id LIMIT 1`,
        )
      : undefined
    if (b.bookingCode && !ticket)
      throw new RcError('BAD_REQUEST', { bookingCode: 'Pesanan tidak ditemukan' })
    const row = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO care.complaint (customer_id, ticket_id, category, description, source)
        VALUES (${c.userId}, ${ticket?.id ?? null}, ${b.category}, ${b.description}, 'APP') RETURNING id`,
    )
    return complaintDetail(c, row!.id)
  }

  @Get(':id')
  @Endpoint({
    op: 'getMyComplaint',
    access: { self: true },
    params: idParams,
    response: ComplaintDetail,
  })
  detail(@C() c: Ctx) {
    return complaintDetail(c, c.params.id)
  }

  @Post(':id/messages')
  @Endpoint({
    op: 'replyMyComplaint',
    access: { self: true },
    params: idParams,
    limit: [60, 3600],
    body: Message,
    response: ComplaintDetail,
  })
  reply(@C() c: Ctx<{ body: string }>) {
    return replyComplaint(c)
  }
}

@Controller('staff/v1/field/complaints')
export class FieldComplaintController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}

  @Get()
  @Endpoint({ op: 'listFieldComplaints', access: { self: true }, response: z.array(Complaint) })
  list(@C() c: Ctx) {
    return myComplaints(c)
  }

  // fungsi untuk membuat pengaduan pegawai; cabangnya mengikuti perjalanan atau cabang pegawai
  @Post()
  @Endpoint({
    op: 'createFieldComplaint',
    access: { self: true },
    status: 201,
    idempotent: true,
    body: obj({ category, description: body1000, tripId: uuid.optional() }),
    response: ComplaintDetail,
  })
  async create(@C() c: Ctx<{ category: string; description: string; tripId?: string }>) {
    const b = c.body
    await hit(this.db, this.crypto, 'complaint-account', c.userId, 20, 86_400)
    const trip = b.tripId
      ? await one(
          c.trx,
          sql<{
            branch: string
          }>`SELECT r.branch_id AS branch FROM ops.trip t JOIN network.route r ON r.id = t.route_id
            WHERE t.id = ${b.tripId} AND EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = t.id AND w.user_id = ${c.userId})`,
        )
      : undefined
    if (b.tripId && !trip) throw new RcError('NOT_FOUND')
    const row = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO care.complaint (customer_id, branch_id, category, description, source)
        VALUES (${c.userId}, ${trip?.branch ?? c.user.branchId}, ${b.category}, ${b.description}, 'DRIVER') RETURNING id`,
    )
    return complaintDetail(c, row!.id)
  }

  @Get(':id')
  @Endpoint({
    op: 'getFieldComplaint',
    access: { self: true },
    params: idParams,
    response: ComplaintDetail,
  })
  detail(@C() c: Ctx) {
    return complaintDetail(c, c.params.id)
  }

  @Post(':id/messages')
  @Endpoint({
    op: 'replyFieldComplaint',
    access: { self: true },
    params: idParams,
    limit: [60, 3600],
    body: Message,
    response: ComplaintDetail,
  })
  reply(@C() c: Ctx<{ body: string }>) {
    return replyComplaint(c)
  }
}

const Charter = obj({
  id: uuid,
  code: z.string(),
  pickup: z.string(),
  destination: z.string(),
  pickupAt: at,
  returnAt: at,
  passengers: z.int(),
  status: z.enum(keysOf(CHARTER)),
  statusLabel: z.string(),
  createdAt: at,
})
const Line = obj({ label: z.string(), qty: z.int(), unitPrice: rupiah, amount: rupiah })
const Offer = obj({
  lines: z.array(Line),
  total: rupiah,
  deposit: rupiah,
  validUntil: z.iso.date(),
  expired: z.boolean(),
})
const CharterDetail = Charter.extend({
  purpose: z.string(),
  quote: Offer.nullable(),
  rental: Rental.nullable(),
  bill: Bill.nullable(),
  offer: DepositOffer.nullable(),
  payment: obj({
    kind: z.enum(['DEPOSIT', 'BALANCE']),
    amount: rupiah,
    method: z.string(),
    expiresAt: at,
    instruction: obj({ simulated: z.boolean(), title: z.string(), code: z.string() }),
  }).nullable(),
  paymentMethods: z.array(PayMethod),
  payNow: obj({
    kind: z.enum(['DEPOSIT', 'BALANCE']),
    label: z.string(),
    amount: rupiah,
  }).nullable(),
  cancelRefund: rupiah,
  cancelNote: z.string(),
  refundDue: rupiah.nullable(),
  refundPaid: z.boolean(),
  canAccept: z.boolean(),
  canOffer: z.boolean(),
  canCancel: z.boolean(),
  canSkipPayment: z.boolean(),
})
const place = text(120, 3)
const CharterBody = obj({
  contactName: text(80, 3),
  company: text(80, 2).optional(),
  email: z.email().max(120),
  purpose: text(120, 3),
  pickup: place,
  destination: place,
  pickupAt: at,
  returnAt: at,
  passengers: z.int().min(1).max(2000),
  typeCode: z
    .string()
    .regex(/^[A-Z_]{2,30}$/)
    .optional(),
  buses: z.int().min(1).max(100).optional(),
  promoCode: text(30).optional(),
})

@Controller('customer/v1/charter/requests')
export class CustomerCharterController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
    @Inject(PAYMENT) private readonly gateway: PaymentGateway,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private skipAllowed() {
    return this.config.APP_ENV === 'local' && this.gateway.name === 'DEMO'
  }

  private async items(c: AnyCtx, id?: string) {
    const list = await rows(
      c.trx,
      sql<Omit<z.infer<typeof Charter>, 'statusLabel'>>`
        SELECT id, code, pickup, destination, pickup_at AS "pickupAt", return_at AS "returnAt", passengers, status, created_at AS "createdAt"
        FROM charter.request WHERE customer_id = ${c.userId} AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)
        ORDER BY created_at DESC LIMIT 50`,
    )
    return list.map((x) => ({ ...x, statusLabel: CHARTER[x.status] }))
  }

  // fungsi untuk membaca satu pengajuan; hanya penawaran yang sudah disahkan yang terlihat
  private async one(c: AnyCtx, id: string) {
    const [item] = await this.items(c, id)
    if (!item) throw new RcError('NOT_FOUND')
    const extra = await one(
      c.trx,
      sql<{
        purpose: string
        refundDue: number | null
        refundPaid: boolean
        ahead: boolean
        refund: number
        days: number
        pct: number
        limit: number
      }>`SELECT purpose, refund_due AS "refundDue", refund_paid_at IS NOT NULL AS "refundPaid", pickup_at > now() AS ahead, charter.cancel_refund(id) AS refund,
        core.num('charter.cancel_back_pct')::int AS pct, core.num('charter.cancel_free_days')::int AS days, core.num('charter.max_offers')::int AS "limit" FROM charter.request WHERE id = ${id}`,
    )
    const quote = await one(
      c.trx,
      sql<
        z.infer<typeof Offer>
      >`SELECT ${LINES} AS lines, q.total, q.deposit, q.valid_until AS "validUntil", q.valid_until < current_date AS expired
        FROM charter.quote q WHERE q.request_id = ${id} AND q.status = 'APPROVED' ORDER BY q.version DESC LIMIT 1`,
    )
    const due = await bill(c.trx, id)
    const offered = due ? await offers(c.trx, due.quoteId) : []
    const pending = await one(
      c.trx,
      sql<{
        kind: 'DEPOSIT' | 'BALANCE'
        amount: number
        method: string
        expiresAt: string
        ref: string
      }>`
        SELECT p.kind, p.amount, p.method, p.expires_at AS "expiresAt", p.provider_ref AS ref FROM charter.payment p WHERE p.request_id = ${id} AND p.status = 'PENDING' AND p.expires_at > now()
          AND NOT EXISTS (SELECT 1 FROM charter.payment d WHERE d.request_id = p.request_id AND d.kind = p.kind AND d.status = 'PAID') ORDER BY p.created_at DESC LIMIT 1`,
    )
    const live = ['ACCEPTED', 'CONFIRMED'].includes(item.status) && extra!.ahead
    const payNow =
      !live || !due
        ? null
        : due.deposit > 0 && due.depositPaid === null
          ? { kind: 'DEPOSIT' as const, label: 'Bayar uang muka', amount: due.deposit }
          : due.balance > 0 && due.balancePaid === null
            ? { kind: 'BALANCE' as const, label: 'Lunasi sewa', amount: due.balance }
            : null
    const paid = !!due?.depositPaid
    return {
      ...item,
      purpose: extra!.purpose,
      quote: quote ?? null,
      rental: await rental(c.trx, id),
      bill: due ?? null,
      offer: offered[0] ?? null,
      payment:
        payNow && pending?.kind === payNow.kind
          ? {
              kind: pending.kind,
              amount: pending.amount,
              method: pending.method,
              expiresAt: pending.expiresAt,
              instruction: this.gateway.instruct(pending.method, pending.ref),
            }
          : null,
      paymentMethods: payNow ? await payMethods(c.trx) : [],
      payNow,
      cancelRefund: extra!.refund,
      cancelNote: paid
        ? `Batal lebih dari ${extra!.days} hari sebelum jemput, ${extra!.pct}% uang muka kembali. Setelah itu uang muka hangus.`
        : 'Belum ada pembayaran, jadi batal tidak dikenai biaya.',
      refundDue: extra!.refundDue,
      refundPaid: extra!.refundPaid,
      canOffer:
        ['QUOTED', 'ACCEPTED'].includes(item.status) &&
        !!due &&
        due.depositPaid === null &&
        due.deposit > due.minDeposit &&
        offered.length < extra!.limit &&
        offered[0]?.status !== 'PENDING',
      canSkipPayment: !!payNow && this.skipAllowed(),
      canAccept: item.status === 'QUOTED' && !!quote && !quote.expired,
      canCancel: item.status === 'NEW' || item.status === 'QUOTED' || live,
    }
  }

  @Get()
  @Endpoint({ op: 'listMyCharters', access: { self: true }, response: z.array(Charter) })
  list(@C() c: Ctx) {
    return this.items(c)
  }

  @Post()
  @Endpoint({
    op: 'createMyCharter',
    access: { self: true },
    status: 201,
    idempotent: true,
    body: CharterBody,
    response: CharterDetail,
  })
  async create(@C() c: Ctx<z.infer<typeof CharterBody>>) {
    const b = c.body
    if (Date.parse(b.pickupAt) < Date.now() + 86_400_000)
      throw new RcError('BAD_REQUEST', { pickupAt: 'Paling cepat besok' })
    if (Date.parse(b.returnAt) <= Date.parse(b.pickupAt))
      throw new RcError('BAD_REQUEST', { returnAt: 'Harus setelah waktu jemput' })
    const plan = b.typeCode
      ? await estimate(c, { ...b, typeCode: b.typeCode, userId: c.userId })
      : null
    if (b.promoCode && !plan?.promo?.applied) throw new RcError('PROMO_INVALID')
    await hit(this.db, this.crypto, 'charter-account', c.userId, 5, 86_400)
    const promo = plan?.promo
      ? (await one(
          c.trx,
          sql<{
            id: string | null
          }>`SELECT charter.promo_take(${plan.promo.code}, ${plan.total}, ${c.userId}) AS id`,
        ))!.id
      : null
    if (plan?.promo && !promo) throw new RcError('PROMO_INVALID')
    const row = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO charter.request (code, customer_id, contact_name, company, phone, email, purpose, pickup, destination, pickup_at, return_at, passengers, type_code, buses, estimate, promo_id)
        SELECT ${`SWA-${randomBytes(5).toString('hex').toUpperCase()}`}, id, ${b.contactName}, ${b.company ?? null}, phone, ${b.email}, ${b.purpose},
          ${b.pickup}, ${b.destination}, ${b.pickupAt}, ${b.returnAt}, ${b.passengers}, ${b.typeCode ?? null}, ${plan?.buses ?? null}, ${plan?.total ?? null}, ${promo} FROM iam.app_user WHERE id = ${c.userId} RETURNING id`,
    )
    return this.one(c, row!.id)
  }

  @Get(':id')
  @Endpoint({
    op: 'getMyCharter',
    access: { self: true },
    params: idParams,
    response: CharterDetail,
  })
  detail(@C() c: Ctx) {
    return this.one(c, c.params.id)
  }

  // fungsi untuk memindah status pengajuan; baris dikunci supaya dua ketukan tidak diproses dua kali
  private async locked(c: Ctx<any>, allowed: 'canAccept' | 'canCancel' | 'canOffer') {
    await sql`SELECT 1 FROM charter.request WHERE id = ${c.params.id} AND customer_id = ${c.userId} FOR UPDATE`.execute(
      c.trx,
    )
    const item = await this.one(c, c.params.id)
    if (!item[allowed]) throw new RcError('STATE_INVALID')
    return item
  }
  private async tell(c: Ctx<any>, title: string, extra = '') {
    await sql`SELECT care.staff_notify('charter.manage', branch_id, 'CHARTER', ${title}, code || ${extra}, '/sewa/' || id)
      FROM charter.request WHERE id = ${c.params.id}`.execute(c.trx)
  }

  @Post(':id/accept')
  @Endpoint({
    op: 'acceptMyCharter',
    access: { self: true },
    params: idParams,
    body: empty,
    response: CharterDetail,
  })
  async accept(@C() c: Ctx) {
    const item = await this.locked(c, 'canAccept')
    await sql`UPDATE charter.request SET status = 'ACCEPTED' WHERE id = ${item.id}`.execute(c.trx)
    await this.tell(c, 'Penawaran sewa diterima')
    return this.one(c, item.id)
  }

  // fungsi untuk menawar uang muka; uang muka yang berlaku tetap bisa dibayar selama ditinjau
  @Post(':id/deposit-offers')
  @Endpoint({
    op: 'offerCharterDeposit',
    access: { self: true },
    status: 201,
    params: idParams,
    limit: [10, 3600],
    body: obj({ amount: z.int().min(1), reason: text(200, 5) }),
    response: CharterDetail,
  })
  async offer(@C() c: Ctx<{ amount: number; reason: string }>) {
    const item = await this.locked(c, 'canOffer')
    await sql`INSERT INTO charter.deposit_offer (quote_id, amount, reason) VALUES (${item.bill!.quoteId}, ${c.body.amount}, ${c.body.reason})`.execute(
      c.trx,
    )
    await this.tell(
      c,
      'Tawaran uang muka sewa',
      `: Rp${c.body.amount.toLocaleString('id-ID')} dari Rp${item.bill!.deposit.toLocaleString('id-ID')}`,
    )
    return this.one(c, item.id)
  }

  private async payable(c: Ctx<any>) {
    await sql`SELECT 1 FROM charter.request WHERE id = ${c.params.id} AND customer_id = ${c.userId} FOR UPDATE`.execute(
      c.trx,
    )
    const item = await this.one(c, c.params.id)
    if (!item.payNow) throw new RcError('STATE_INVALID')
    return item.payNow
  }
  private async bookPayment(
    c: Ctx<any>,
    due: { kind: string; amount: number },
    method: string,
    minutes: number,
  ) {
    const ref = `${this.gateway.name}-${randomUUID()}`
    await sql`INSERT INTO charter.payment (request_id, kind, provider, method, provider_ref, amount, expires_at)
      VALUES (${c.params.id}, ${due.kind}, ${this.gateway.name}, ${method}, ${ref}, ${due.amount}, now() + make_interval(mins => ${minutes}))`.execute(
      c.trx,
    )
    return ref
  }

  @Post(':id/payments')
  @Endpoint({
    op: 'payCharter',
    access: { self: true },
    status: 201,
    idempotent: true,
    limit: [20, 3600],
    params: idParams,
    body: obj({ method: z.string().max(20) }),
    response: CharterDetail,
  })
  async pay(@C() c: Ctx<{ method: string }>) {
    const due = await this.payable(c)
    await this.bookPayment(c, due, c.body.method, await payMinutes(c.trx, c.body.method))
    return this.one(c, c.params.id)
  }

  @Post(':id/skip-payment')
  @Endpoint({
    op: 'skipCharterPayment',
    access: { self: true },
    idempotent: true,
    params: idParams,
    body: empty,
    response: CharterDetail,
  })
  async skip(@C() c: Ctx) {
    if (!this.skipAllowed()) throw new RcError('NOT_FOUND')
    const due = await this.payable(c)
    const ref = await this.bookPayment(c, due, 'QRIS', 15)
    await sql`SELECT sales.settle_payment(${this.gateway.name}, ${randomUUID()}, ${ref}, ${due.amount})`.execute(
      c.trx,
    )
    return this.one(c, c.params.id)
  }

  @Post(':id/cancel')
  @Endpoint({
    op: 'cancelMyCharter',
    access: { self: true },
    params: idParams,
    body: empty,
    response: CharterDetail,
  })
  async cancel(@C() c: Ctx) {
    const item = await this.locked(c, 'canCancel')
    await sql`SELECT charter.cancel(${item.id})`.execute(c.trx)
    return this.one(c, item.id)
  }
}
