import { Controller, Get, Inject, Injectable, Param, Post } from '@nestjs/common'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { PAYMENT, type PaymentGateway } from '../connectors/payment.js'
import type { Config } from '../platform/config.js'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Trx } from '../platform/db.js'
import {
  at,
  C,
  empty,
  Endpoint,
  idParams,
  obj,
  phone,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { log } from '../platform/log.js'
import { CONFIG } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'
import { CatalogService, num, PassengerPick, StopTime, TITLES } from './catalog.js'
import { PayMethod, payMethods, payMinutes } from './pay-methods.js'

const STATUS = {
  PENDING: 'Menunggu pembayaran',
  PAID: 'Lunas',
  EXPIRED: 'Waktu habis',
  CANCELLED: 'Dibatalkan',
} as const
export const TICKET = {
  HELD: 'Menunggu pembayaran',
  ISSUED: 'Aktif',
  BOARDED: 'Sudah naik',
  COMPLETED: 'Selesai',
  NO_SHOW: 'Tidak naik',
  RESCHEDULED: 'Dijadwal ulang',
  REFUNDED: 'Dana dikembalikan',
  CANCELLED: 'Dibatalkan',
} as const
export const k = <T extends Record<string, unknown>>(o: T) =>
  Object.keys(o) as [keyof T & string, ...(keyof T & string)[]]

export const CreateBody = obj({
  tripId: uuid,
  fromSeq: z.int().min(1),
  toSeq: z.int().min(2),
  promoCode: text(30).optional(),
  expectedTotal: rupiah,
  contact: obj({ name: text(80, 2), phone, email: z.email().max(120).optional() }),
  passengers: z
    .array(
      PassengerPick.extend({
        name: text(80, 2),
        title: z.enum(k(TITLES)),
        nik: z
          .string()
          .regex(/^\d{16}$/)
          .optional(),
        savedId: uuid.optional(),
        self: z.boolean().optional(),
        disability: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(20),
})
// Penumpang tidak wajib mengetik kontak: nama dan nomor diambil dari akunnya.
const CustomerBody = CreateBody.extend({
  contact: obj({
    name: text(80, 2).optional(),
    phone: phone.optional(),
    email: z.email().max(120).optional(),
  }).default({}),
})
// Tahap pesanan dari sudut pandang penumpang; dipakai untuk saringan di halaman Tiket.
const STAGE = {
  UNPAID: ['ACTIVE', 'Menunggu dibayar'],
  UPCOMING: ['ACTIVE', 'Akan berangkat'],
  ONBOARD: ['ACTIVE', 'Di perjalanan'],
  DONE: ['DONE', 'Sudah dipakai'],
  MISSED: ['EXPIRED', 'Tidak dipakai'],
  EXPIRED: ['EXPIRED', 'Waktu bayar habis'],
  CANCELLED: ['CANCELLED', 'Dibatalkan'],
} as const
const GROUPS = {
  ACTIVE: 'Aktif',
  DONE: 'Selesai',
  EXPIRED: 'Kedaluwarsa',
  CANCELLED: 'Batal',
} as const
const NEW_HOURS = 24

export const Ticket = obj({
  id: uuid,
  passengerName: z.string(),
  title: z.string(),
  seatNo: z.string().nullable(),
  nikMasked: z.string().nullable(),
  price: rupiah,
  status: z.enum(k(TICKET)),
  statusLabel: z.string(),
  disability: z.boolean(),
  addons: z.array(obj({ code: z.string(), name: z.string(), qty: z.int(), amount: rupiah })),
})
const Payment = obj({
  id: uuid,
  method: z.string(),
  amount: rupiah,
  status: z.enum(['PENDING', 'PAID', 'PAID_LATE', 'FAILED', 'EXPIRED']),
  instruction: obj({ simulated: z.boolean(), title: z.string(), code: z.string() }),
})
const BookingView = obj({
  id: uuid,
  code: z.string(),
  status: z.enum(k(STATUS)),
  statusLabel: z.string(),
  stage: z.enum(k(STAGE)),
  stageLabel: z.string(),
  group: z.enum(k(GROUPS)),
  isNew: z.boolean(),
  createdAt: at,
  serverTime: at,
  expiresAt: at,
  remainingSeconds: z.int().nonnegative(),
  trip: obj({ id: uuid, code: z.string(), className: z.string(), from: StopTime, to: StopTime }),
  passengerCount: z.int(),
  fareTotal: rupiah,
  addonTotal: rupiah,
  discount: rupiah,
  total: rupiah,
  tickets: z.array(Ticket),
  payment: Payment.nullable(),
  actions: obj({ canPay: z.boolean(), canCancel: z.boolean(), canSkipPayment: z.boolean() }),
  paymentMethods: z.array(PayMethod),
})
export type View = z.infer<typeof BookingView>

@Injectable()
export class BookingService {
  constructor(
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(Crypto) private readonly crypto: Crypto,
    @Inject(PAYMENT) private readonly gateway: PaymentGateway,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  // Melewati pembayaran hanya untuk melihat tiket jadi di komputer pengembang; di server lain jalurnya tidak ada.
  get canSkip() {
    return this.config.APP_ENV === 'local' && this.gateway.name === 'DEMO'
  }

  async createMine(c: Ctx<z.infer<typeof CustomerBody>>) {
    const me = (await one(
      c.trx,
      sql<{ name: string; phone: string | null }>`
        SELECT full_name AS name, phone FROM iam.app_user WHERE id = ${c.userId}`,
    ))!
    const contact = {
      ...c.body.contact,
      name: c.body.contact.name ?? me.name,
      phone: c.body.contact.phone ?? me.phone ?? '',
    }
    return this.create({ ...c, body: { ...c.body, contact } })
  }

  async create(c: Ctx<z.infer<typeof CreateBody>>) {
    const b = c.body,
      trx = c.trx
    await this.fillSaved(c)
    await sql`SELECT 1 FROM iam.app_user WHERE id = ${c.userId} FOR NO KEY UPDATE`.execute(trx) // satu akun, satu pesanan pada satu waktu
    const pending = await one(
      trx,
      sql<{
        n: number
      }>`SELECT count(*) AS n FROM sales.booking WHERE customer_id = ${c.userId} AND status = 'PENDING' AND expires_at > now()`,
    )
    if (pending!.n >= (await num(trx, 'booking.max_pending'))) throw new RcError('PENDING_LIMIT')

    const { quote, card, addons, detail } = await this.catalog.price(trx, {
      tripId: b.tripId,
      fromSeq: b.fromSeq,
      toSeq: b.toSeq,
      passengers: b.passengers,
      promoCode: b.promoCode,
      userId: c.userId,
    })
    if (card.seatSelection && b.passengers.some((p) => !p.seatNo)) throw new RcError('SEAT_INVALID')
    if (quote.promo && !quote.promo.applied) throw new RcError('PROMO_INVALID')
    if (quote.total !== b.expectedTotal) throw new RcError('PRICE_CHANGED')
    if (quote.total <= 0) throw new RcError('PROMO_INVALID')
    let promoId: string | null = null
    if (b.promoCode) {
      const t = (await one(
        trx,
        sql<{
          promo_id: string | null
          discount: number
        }>`SELECT promo_id, discount FROM pricing.promo_take(${b.promoCode}, ${quote.fareTotal + quote.addonTotal}, ${c.userId}, ${b.tripId})`,
      ))!
      if (!t.promo_id || t.discount !== quote.discount) throw new RcError('PROMO_INVALID')
      promoId = t.promo_id
    }
    const id = await this.insert(c, {
      channel: 'APP',
      customerId: c.userId,
      cashSessionId: null,
      holdMinutes: await num(trx, 'booking.hold_minutes'),
      promoId,
      addons,
      quote,
      detail,
    })
    return this.view(trx, id, c.userId)
  }

  // fungsi untuk mengisi NIK dari penumpang tersimpan; NIK tidak pernah dikirim balik ke aplikasi
  private async fillSaved(c: Ctx<z.infer<typeof CreateBody>>) {
    for (const p of c.body.passengers) {
      if (p.self && !p.nik) {
        const me = await one(
          c.trx,
          sql<{
            nik_enc: Buffer | null
          }>`SELECT nik_enc FROM iam.profile WHERE user_id = ${c.userId}`,
        )
        if (me?.nik_enc) p.nik = this.crypto.decrypt(`iam.profile.nik:${c.userId}`, me.nik_enc)
      }
      if (!p.savedId || p.nik) continue
      const saved = await one(
        c.trx,
        sql<{
          nik_enc: Buffer | null
        }>`SELECT nik_enc FROM iam.saved_passenger WHERE id = ${p.savedId} AND owner_id = ${c.userId}`,
      )
      if (!saved)
        throw new RcError('BAD_REQUEST', { passengers: 'Penumpang tersimpan tidak ditemukan' })
      if (saved.nik_enc)
        p.nik = this.crypto.decrypt(`iam.saved_passenger.nik:${p.savedId}`, saved.nik_enc)
    }
  }

  // Menulis pesanan dan tiket. Dipakai aplikasi, web, dan loket, jadi perlakuannya sama.
  async insert(
    c: Ctx<z.infer<typeof CreateBody>>,
    o: {
      channel: 'APP' | 'COUNTER'
      customerId: string | null
      cashSessionId: string | null
      holdMinutes: number
      promoId: string | null
    } & Pick<Awaited<ReturnType<CatalogService['price']>>, 'addons' | 'quote' | 'detail'>,
  ) {
    const b = c.body,
      trx = c.trx,
      { quote, addons, detail } = o
    const id = randomUUID(),
      code =
        'DMR' +
        Array.from({ length: 8 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(32)]).join('')
    const key = createHash('sha384')
      .update(`${c.userId}:${String(c.req.headers['idempotency-key'])}`)
      .digest('base64url')
    await sql`INSERT INTO sales.booking (id, code, customer_id, channel, cash_session_id, contact_name, contact_phone, contact_email, fare_total, addon_total, discount, promo_id, expires_at, idempotency_key)
      VALUES (${id}, ${code}, ${o.customerId}, ${o.channel}, ${o.cashSessionId}, ${b.contact.name}, ${b.contact.phone}, ${b.contact.email ?? null}, ${quote.fareTotal}, ${quote.addonTotal}, ${quote.discount}, ${o.promoId},
        now() + make_interval(mins => ${o.holdMinutes}), ${key})`.execute(trx)
    for (const [i, p] of b.passengers.entries()) {
      const tid = randomUUID()
      await sql`INSERT INTO sales.ticket (id, booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, nik_enc, nik_last4, disability, price, price_detail)
        VALUES (${tid}, ${id}, ${b.tripId}, ${b.fromSeq}, ${b.toSeq}, ${p.seatNo ?? null}, ${p.name}, ${p.title}, ${p.nik ? this.crypto.encrypt(`sales.ticket.nik:${tid}`, p.nik) : null}, ${p.nik?.slice(-4) ?? null}, ${p.disability},
          ${quote.farePerPassenger}, ${JSON.stringify(detail)}::jsonb)`.execute(trx)
      for (const a of addons[i]!) {
        await sql`INSERT INTO sales.ticket_addon (ticket_id, addon_id, qty, unit_price) VALUES (${tid}, ${a.id}, ${a.qty}, ${a.price})`.execute(
          trx,
        )
        const s = await one(
          trx,
          sql<{
            ok: boolean
          }>`UPDATE pricing.addon_stock SET sold = sold + ${a.qty} WHERE trip_id = ${b.tripId} AND addon_id = ${a.id} AND sold + ${a.qty} <= qty RETURNING true AS ok`,
        )
        if (
          !s &&
          (await one(
            trx,
            sql`SELECT 1 FROM pricing.addon_stock WHERE trip_id = ${b.tripId} AND addon_id = ${a.id}`,
          ))
        )
          throw new RcError('ADDON_LIMIT')
      }
    }
    return id
  }

  // userId null hanya untuk loket, setelah cabangnya diperiksa.
  async view(trx: Trx, id: string, userId: string | null): Promise<View> {
    const b = await one(
      trx,
      sql<{
        id: string
        code: string
        status: keyof typeof STATUS
        now: string
        created_at: string
        fresh: boolean
        expires_at: string
        remain: number
        fare_total: number
        addon_total: number
        discount: number
        total: number
        trip_id: string
        from_seq: number
        to_seq: number
      }>`
      SELECT b.id, b.code, CASE WHEN b.status = 'PENDING' AND b.expires_at <= now() THEN 'EXPIRED' ELSE b.status END AS status, now() AS now, b.created_at, b.created_at > now() - make_interval(hours => ${NEW_HOURS}) AS fresh, b.expires_at,
        GREATEST(0, floor(extract(epoch FROM b.expires_at - now())))::int AS remain, b.fare_total, b.addon_total, b.discount, b.total, k.trip_id, k.from_seq, k.to_seq
      FROM sales.booking b CROSS JOIN LATERAL (SELECT trip_id, from_seq, to_seq FROM sales.ticket WHERE booking_id = b.id ORDER BY (status = 'RESCHEDULED') LIMIT 1) k WHERE b.id = ${id} AND (${userId}::uuid IS NULL OR b.customer_id = ${userId}::uuid)`,
    )
    if (!b) throw new RcError('NOT_FOUND') // milik orang lain = tidak ada
    const trip = await this.catalog.card(trx, b.trip_id, b.from_seq, b.to_seq, true)
    const tickets = await rows(
      trx,
      sql<{
        id: string
        passenger_name: string
        title: keyof typeof TITLES
        seat_no: string | null
        nik_last4: string | null
        price: number
        status: keyof typeof TICKET
        disability: boolean
        addons: { code: string; name: string; qty: number; amount: number }[]
      }>`
      SELECT k.id, k.passenger_name, k.title, k.seat_no, k.nik_last4, k.price, k.status, k.disability, COALESCE((SELECT jsonb_agg(jsonb_build_object('code', a.code, 'name', a.name, 'qty', x.qty, 'amount', x.qty * x.unit_price) ORDER BY a.name)
        FROM sales.ticket_addon x JOIN pricing.addon a ON a.id = x.addon_id WHERE x.ticket_id = k.id), '[]') AS addons FROM sales.ticket k WHERE k.booking_id = ${id} AND k.status <> 'RESCHEDULED' ORDER BY k.seat_no, k.id`,
    )
    const pay = await one(
      trx,
      sql<{
        id: string
        method: string
        amount: number
        status: NonNullable<View['payment']>['status']
        provider_ref: string
      }>`SELECT id, method, amount, status, provider_ref FROM sales.payment WHERE booking_id = ${id}
      ORDER BY (status = 'PAID') DESC, created_at DESC LIMIT 1`,
    )
    const open = b.status === 'PENDING'
    const has = (...s: (keyof typeof TICKET)[]) => tickets.some((t) => s.includes(t.status))
    const stage: keyof typeof STAGE = open
      ? 'UNPAID'
      : b.status === 'EXPIRED' || b.status === 'CANCELLED'
        ? b.status
        : has('BOARDED')
          ? 'ONBOARD'
          : has('ISSUED')
            ? Date.parse(trip.to.at) < Date.parse(b.now)
              ? 'MISSED'
              : 'UPCOMING'
            : has('COMPLETED')
              ? 'DONE'
              : has('NO_SHOW')
                ? 'MISSED'
                : 'CANCELLED'
    return {
      id: b.id,
      code: b.code,
      status: b.status,
      statusLabel: STATUS[b.status],
      stage,
      stageLabel: STAGE[stage][1],
      group: STAGE[stage][0],
      isNew: b.fresh && stage === 'UPCOMING',
      createdAt: b.created_at,
      serverTime: b.now,
      expiresAt: b.expires_at,
      remainingSeconds: open ? b.remain : 0,
      trip: {
        id: trip.id,
        code: trip.code,
        className: trip.className,
        from: trip.from,
        to: trip.to,
      },
      passengerCount: tickets.length,
      fareTotal: b.fare_total,
      addonTotal: b.addon_total,
      discount: b.discount,
      total: b.total,
      tickets: tickets.map((t) => ({
        id: t.id,
        passengerName: t.passenger_name,
        title: TITLES[t.title],
        seatNo: t.seat_no,
        nikMasked: t.nik_last4 ? `************${t.nik_last4}` : null,
        price: t.price,
        status: t.status,
        statusLabel: TICKET[t.status],
        disability: t.disability,
        addons: t.addons,
      })),
      payment: pay
        ? {
            id: pay.id,
            method: pay.method,
            amount: pay.amount,
            status: pay.status,
            instruction: this.gateway.instruct(pay.method, pay.provider_ref),
          }
        : null,
      actions: { canPay: open, canCancel: open, canSkipPayment: open && this.canSkip },
      paymentMethods: open ? await payMethods(trx) : [],
    }
  }

  private async lock(c: Ctx) {
    const b = await one(
      c.trx,
      sql<{
        status: string
        live: boolean
        total: number
      }>`SELECT status, expires_at > now() AS live, total FROM sales.booking WHERE id = ${c.params.id} AND customer_id = ${c.userId} FOR UPDATE`,
    )
    if (!b) throw new RcError('NOT_FOUND')
    if (b.status === 'EXPIRED' || (b.status === 'PENDING' && !b.live))
      throw new RcError('BOOKING_EXPIRED')
    if (b.status !== 'PENDING') throw new RcError('STATE_INVALID')
    return b
  }
  async cancel(c: Ctx) {
    await this.lock(c)
    await sql`UPDATE sales.booking SET status = 'CANCELLED' WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    await sql`UPDATE sales.ticket SET status = 'CANCELLED' WHERE booking_id = ${c.params.id} AND status = 'HELD'`.execute(
      c.trx,
    )
    await sql`UPDATE sales.payment SET status = 'EXPIRED' WHERE booking_id = ${c.params.id} AND status = 'PENDING'`.execute(
      c.trx,
    )
    return this.view(c.trx, c.params.id, c.userId)
  }
  async pay(c: Ctx<{ method: string }>) {
    const b = await this.lock(c),
      minutes = await payMinutes(c.trx, c.body.method)
    const n = await one(
      c.trx,
      sql<{ n: number }>`SELECT count(*) AS n FROM sales.payment WHERE booking_id = ${c.params.id}`,
    )
    if (n!.n >= 3) throw new RcError('PAYMENT_LIMIT')
    const ref = `${this.gateway.name}-${randomUUID()}`
    await sql`INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount) VALUES (${c.params.id}, ${this.gateway.name}, ${c.body.method}, ${ref}, ${b.total})`.execute(
      c.trx,
    )
    await sql`UPDATE sales.booking SET expires_at = LEAST(now() + make_interval(mins => ${minutes}), created_at + make_interval(mins => ${await num(c.trx, 'booking.max_hold_minutes')})) WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return this.view(c.trx, c.params.id, c.userId)
  }

  // fungsi untuk menganggap pesanan sudah dibayar; lewat pencatatan yang sama dengan pembayaran sungguhan
  async skip(c: Ctx) {
    if (!this.canSkip) throw new RcError('NOT_FOUND')
    const b = await this.lock(c)
    const ref = `${this.gateway.name}-${randomUUID()}`
    await sql`INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount) VALUES (${c.params.id}, ${this.gateway.name}, 'QRIS', ${ref}, ${b.total})`.execute(
      c.trx,
    )
    await sql`SELECT sales.settle_payment(${this.gateway.name}, ${randomUUID()}, ${ref}, ${b.total})`.execute(
      c.trx,
    )
    return this.view(c.trx, c.params.id, c.userId)
  }
  // Tiket aktif di satu kursi diganti tiket baru di kursi lain. NIK dienkripsi ulang karena terikat pada nomor tiketnya.
  async moveSeat(trx: Trx, tripId: string, from: string, to: string) {
    const old = await rows(
      trx,
      sql<{
        id: string
        booking_id: string
        customer_id: string | null
        status: string
        nik_enc: Buffer | null
        refund: boolean
      }>`SELECT k.id, k.booking_id, b.customer_id, k.status, k.nik_enc, EXISTS (SELECT 1 FROM sales.refund f WHERE f.ticket_id = k.id AND f.status <> 'REJECTED') AS refund
      FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE k.trip_id = ${tripId} AND k.seat_no = ${from} AND k.status IN ('HELD','ISSUED','BOARDED') ORDER BY k.from_seq FOR UPDATE OF k`,
    )
    if (!old.length) throw new RcError('SEAT_INVALID')
    if (old.some((k) => k.status !== 'ISSUED' || k.refund)) throw new RcError('STATE_INVALID') // belum dibayar, sudah naik, atau sedang refund
    for (const k of old) {
      const id = randomUUID()
      await sql`UPDATE sales.ticket SET status = 'RESCHEDULED' WHERE id = ${k.id}`.execute(trx)
      await sql`INSERT INTO sales.ticket (id, booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, phone, nik_enc, nik_last4, price, price_detail, status, replaces)
        SELECT ${id}, booking_id, trip_id, from_seq, to_seq, ${to}, passenger_name, title, phone, ${k.nik_enc ? this.crypto.encrypt(`sales.ticket.nik:${id}`, this.crypto.decrypt(`sales.ticket.nik:${k.id}`, k.nik_enc)) : null}, nik_last4, price, price_detail, 'ISSUED', id FROM sales.ticket WHERE id = ${k.id}`.execute(
        trx,
      )
      await sql`UPDATE sales.ticket_addon SET ticket_id = ${id} WHERE ticket_id = ${k.id}`.execute(
        trx,
      )
    }
    const told = await rows(
      trx,
      sql`INSERT INTO care.notification (user_id, title, body, link) SELECT DISTINCT b.customer_id, 'Nomor kursi Anda diganti', ${`Kursi ${from} menjadi ${to}. Buka tiket `} || b.code || ' untuk QR yang baru.', '/bookings/' || b.id FROM sales.booking b WHERE b.id = ANY (${old.map((k) => k.booking_id)}::uuid[]) AND b.customer_id IS NOT NULL RETURNING id`,
    )
    return { moved: old.length, notified: told.length }
  }

  // Isi QR: rahasia per tiket. Petugas mencocokkan hash-nya dengan manifes bertanda tangan ML-DSA, juga tanpa internet.
  qrSecret(ticketId: string) {
    return this.crypto.hmac('ticket-qr', ticketId).subarray(0, 32).toString('base64url')
  }
}

const BookingParams = { params: idParams, response: BookingView }
@Controller('customer/v1')
export class BookingController {
  constructor(@Inject(BookingService) private readonly s: BookingService) {}
  @Post('bookings')
  @Endpoint({
    op: 'createBooking',
    access: { self: true },
    status: 201,
    idempotent: true,
    limit: [20, 600],
    body: CustomerBody,
    response: BookingView,
  })
  create(@C() c: Ctx<z.infer<typeof CustomerBody>>) {
    return this.s.createMine(c)
  }
  @Get('bookings')
  @Endpoint({ op: 'listMyBookings', access: { self: true }, response: z.array(BookingView) })
  async list(@C() c: Ctx) {
    const out: View[] = []
    for (const b of await rows(
      c.trx,
      sql<{
        id: string
      }>`SELECT id FROM sales.booking WHERE customer_id = ${c.userId} ORDER BY created_at DESC LIMIT 30`,
    ))
      out.push(await this.s.view(c.trx, b.id, c.userId))
    return out
  }
  @Get('bookings/:id')
  @Endpoint({ op: 'getBooking', access: { self: true }, ...BookingParams })
  get(@C() c: Ctx) {
    return this.s.view(c.trx, c.params.id, c.userId)
  }
  @Post('bookings/:id/cancel')
  @Endpoint({
    op: 'cancelPendingBooking',
    access: { self: true },
    idempotent: true,
    body: empty,
    ...BookingParams,
  })
  cancel(@C() c: Ctx) {
    return this.s.cancel(c)
  }
  @Post('bookings/:id/payments')
  @Endpoint({
    op: 'startPayment',
    access: { self: true },
    status: 201,
    idempotent: true,
    limit: [20, 600],
    body: obj({ method: z.string().max(20) }),
    ...BookingParams,
  })
  pay(@C() c: Ctx<{ method: string }>) {
    return this.s.pay(c)
  }

  @Post('bookings/:id/skip-payment')
  @Endpoint({
    op: 'skipPayment',
    access: { self: true },
    idempotent: true,
    body: empty,
    ...BookingParams,
  })
  skip(@C() c: Ctx) {
    return this.s.skip(c)
  }

  @Get('tickets/:id')
  @Endpoint({
    op: 'getTicket',
    access: { self: true },
    params: idParams,
    response: obj({
      id: uuid,
      bookingId: uuid,
      bookingCode: z.string(),
      passengerName: z.string(),
      seatNo: z.string().nullable(),
      status: z.enum(k(TICKET)),
      statusLabel: z.string(),
      qr: z.string().nullable(),
    }),
  })
  async ticket(@C() c: Ctx) {
    const t = await this.owned(c)
    return {
      id: t.id,
      bookingId: t.booking_id,
      bookingCode: t.code,
      passengerName: t.passenger_name,
      seatNo: t.seat_no,
      status: t.status,
      statusLabel: TICKET[t.status],
      qr: t.status === 'ISSUED' ? `D1.${t.id}.${this.s.qrSecret(t.id)}` : null,
    }
  }
  @Get('tickets/:id/refund-quote')
  @Endpoint({
    op: 'quoteRefund',
    access: { self: true },
    params: idParams,
    response: obj({
      eligible: z.boolean(),
      reason: z.string(),
      price: rupiah,
      fee: rupiah,
      amount: rupiah,
    }),
  })
  async refund(@C() c: Ctx) {
    const t = await this.owned(c),
      q = await one(
        c.trx,
        sql<{
          eligible: boolean
          reason: string
          fee: number
          amount: number
        }>`SELECT eligible, reason, fee, amount FROM sales.refund_quote(${t.id})`,
      )
    return { ...q!, price: t.price }
  }
  private async owned(c: Ctx) {
    const t = await one(
      c.trx,
      sql<{
        id: string
        booking_id: string
        code: string
        passenger_name: string
        seat_no: string | null
        status: keyof typeof TICKET
        price: number
      }>`SELECT k.id, k.booking_id, b.code, k.passenger_name, k.seat_no, k.status, k.price
      FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE k.id = ${c.params.id} AND b.customer_id = ${c.userId}`,
    )
    if (!t) throw new RcError('NOT_FOUND')
    return t
  }
}

@Controller('webhook/v1')
export class WebhookController {
  constructor(@Inject(PAYMENT) private readonly gateway: PaymentGateway) {}
  @Post('payments/:provider')
  @Endpoint({
    op: 'paymentWebhook',
    access: 'signature',
    params: obj({ provider: z.string().max(20) }),
    body: z.looseObject({}),
    response: obj({ received: z.literal(true) }),
  })
  async hook(@C() c: Ctx, @Param('provider') provider: string) {
    const e =
      provider.toUpperCase() === this.gateway.name && c.req.rawBody
        ? this.gateway.readWebhook(c.req.rawBody, c.req.headers)
        : null
    if (!e) {
      log.warn('webhook ditolak', { requestId: c.requestId, ip: c.ip })
      throw new RcError('SIGNATURE_INVALID')
    }
    if (e.paid) {
      const r = await one(
        c.trx,
        sql<{
          res: string
        }>`SELECT sales.settle_payment(${this.gateway.name}, ${e.eventId}, ${e.reference}, ${e.amount}) AS res`,
      )
      ;(['UNKNOWN', 'AMOUNT_MISMATCH', 'PAID_LATE'].includes(r!.res) ? log.warn : log.info)(
        'pembayaran',
        { requestId: c.requestId, outcome: r!.res },
      )
    }
    return { received: true as const }
  }
}
