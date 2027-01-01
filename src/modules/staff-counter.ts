import { Controller, Get, Inject, Post } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  Endpoint,
  empty,
  idParams,
  mayDecide,
  obj,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import {
  all,
  between,
  branchOptions,
  Branches,
  equals,
  freeText,
  like,
  limit,
  PageInfo,
  pageInfo,
  paging,
  range,
} from '../platform/table.js'
import { BookingService, CreateBody, k, Ticket, TICKET } from './booking.js'
import {
  CatalogService,
  num,
  PassengerPick,
  Place,
  Quote,
  SeatMap,
  Segment,
  StopTime,
  TITLES,
  TripList,
} from './catalog.js'

// Selama kas terbuka, kasir tidak melihat uang seharusnya. Ia menghitung dulu, baru sistem membandingkan.
const CashSession = obj({
  id: uuid,
  counterName: z.string(),
  cashierName: z.string(),
  openedAt: at,
  closedAt: at.nullable(),
  openingCash: rupiah,
  bookingCount: z.int(),
  ticketCount: z.int(),
  expectedCash: rupiah.nullable(),
  countedCash: rupiah.nullable(),
  difference: z.int().nullable(),
  note: z.string().nullable(),
  status: z.enum(['OPEN', 'WAITING', 'APPROVED']),
  statusLabel: z.string(),
  approvedBy: z.string().nullable(),
  approvedAt: at.nullable(),
  actions: obj({ canClose: z.boolean(), canApprove: z.boolean() }),
})
const CASH = { OPEN: 'Terbuka', WAITING: 'Menunggu persetujuan', APPROVED: 'Disetujui' } as const
const cash = rupiah.max(1_000_000_000)
const SellBody = CreateBody.omit({ promoCode: true }).extend({ cashReceived: cash })
const CounterBooking = obj({
  id: uuid,
  code: z.string(),
  soldAt: at,
  cashierName: z.string(),
  counterName: z.string(),
  contactName: z.string(),
  trip: obj({ id: uuid, code: z.string(), className: z.string(), from: StopTime, to: StopTime }),
  fareTotal: rupiah,
  addonTotal: rupiah,
  total: rupiah,
  cashReceived: rupiah,
  change: rupiah,
  tickets: z.array(Ticket.extend({ status: z.enum(k(TICKET)), qr: z.string().nullable() })),
})
const QuoteBody = obj({
  fromSeq: z.int().min(1),
  toSeq: z.int().min(2),
  passengers: z.array(PassengerPick).min(1).max(20),
})

export const CashQuery = obj({
  ...range,
  branchId: uuid.optional(),
  status: z.enum(k(CASH)).optional(),
  q: freeText,
  ...paging,
})
export type CashQ = z.infer<typeof CashQuery>
export async function cashList(
  c: Ctx<any, any, any>,
  q: Partial<CashQ> = {},
  id?: string,
  scope?: string[] | null,
) {
  const approve = branchScope(c.user, 'cash.approve'),
    sell = c.user.grants.has('ticket.sell')
  const list = await rows(
    c.trx,
    sql<{
      id: string
      counterName: string
      cashierName: string
      cashier_id: string
      openedAt: string
      closedAt: string | null
      openingCash: number
      bookingCount: number
      ticketCount: number
      expectedCash: number | null
      countedCash: number | null
      note: string | null
      approvedBy: string | null
      approvedAt: string | null
      mine_to_approve: boolean
      total: number
    }>`
      SELECT s.id, n.name AS "counterName", u.full_name AS "cashierName", s.cashier_id, s.opened_at AS "openedAt", s.closed_at AS "closedAt", s.opening_cash AS "openingCash", s.expected_cash AS "expectedCash", s.counted_cash AS "countedCash", s.note,
        (SELECT count(*)::int FROM sales.booking b WHERE b.cash_session_id = s.id) AS "bookingCount", (SELECT count(*)::int FROM sales.booking b JOIN sales.ticket t ON t.booking_id = b.id WHERE b.cash_session_id = s.id) AS "ticketCount",
        a.full_name AS "approvedBy", s.approved_at AS "approvedAt", COALESCE(${approve}::uuid[] IS NULL OR n.branch_id = ANY (${approve}::uuid[]), false) AS mine_to_approve, count(*) OVER ()::int AS total
      FROM sales.cash_session s JOIN network.counter n ON n.id = s.counter_id JOIN iam.app_user u ON u.id = s.cashier_id LEFT JOIN iam.app_user a ON a.id = s.approved_by
      WHERE ${all([equals('s.id', id), equals('n.branch_id', q.branchId), scope !== undefined && sql`(${scope}::uuid[] IS NULL OR n.branch_id = ANY (${scope}::uuid[]))`, between('s.opened_at', q), q.q && sql`n.name ILIKE ${like(q.q)}`, q.status && { OPEN: sql`s.closed_at IS NULL`, WAITING: sql`(s.closed_at IS NOT NULL AND s.approved_by IS NULL)`, APPROVED: sql`s.approved_by IS NOT NULL` }[q.status]])} AND ((${sell} AND s.cashier_id = ${c.userId}) OR ${approve}::uuid[] IS NULL OR n.branch_id = ANY (${approve}::uuid[]))
      ORDER BY (s.closed_at IS NOT NULL AND s.approved_by IS NULL) DESC, s.opened_at DESC, s.id ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
  )
  return {
    total: list[0]?.total ?? 0,
    items: list.map(({ cashier_id, mine_to_approve, total: _, ...s }) => {
      const status = !s.closedAt
          ? ('OPEN' as const)
          : s.approvedAt
            ? ('APPROVED' as const)
            : ('WAITING' as const),
        own = cashier_id === c.userId
      return {
        ...s,
        difference:
          s.countedCash === null || s.expectedCash === null ? null : s.countedCash - s.expectedCash,
        status,
        statusLabel: CASH[status],
        actions: {
          canClose: status === 'OPEN' && own && sell,
          canApprove: status === 'WAITING' && mine_to_approve && mayDecide(c, cashier_id),
        },
      }
    }),
  }
}

@Controller('staff/v1/counter')
export class StaffCounterController {
  constructor(
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(BookingService) private readonly booking: BookingService,
  ) {}

  private async openSession(c: Ctx) {
    return one(
      c.trx,
      sql<{
        id: string
      }>`SELECT id FROM sales.cash_session WHERE cashier_id = ${c.userId} AND closed_at IS NULL`,
    )
  }
  // Perjalanan cabang lain dianggap tidak ada.
  private async inBranch(c: Ctx, tripId: string) {
    const scope = branchScope(c.user, 'ticket.sell')
    if (
      !(await one(
        c.trx,
        sql`SELECT 1 FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = ${tripId} AND (${scope}::uuid[] IS NULL OR r.branch_id = ANY (${scope}::uuid[]))`,
      ))
    )
      throw new RcError('NOT_FOUND')
  }

  @Get('desk')
  @Endpoint({
    op: 'getCounterDesk',
    access: { perm: ['ticket.sell'] },
    response: obj({
      serverTime: at,
      today: z.iso.date(),
      session: CashSession.nullable(),
      counters: z.array(obj({ id: uuid, name: z.string(), city: z.string() })),
      places: z.array(obj({ id: z.string(), name: z.string(), city: z.string() })),
      maxPassengers: z.int(),
      nikLength: z.int(),
      titles: z.array(obj({ code: z.string(), label: z.string() })),
      addons: z.array(
        obj({
          code: z.string(),
          name: z.string(),
          unit: z.string(),
          price: rupiah,
          maxPerPassenger: z.int(),
        }),
      ),
    }),
  })
  async desk(@C() c: Ctx) {
    const scope = branchScope(c.user, 'ticket.sell'),
      s = await this.openSession(c),
      t = (await one(
        c.trx,
        sql<{
          now: string
          today: string
        }>`SELECT now() AS now, (now() AT TIME ZONE 'Asia/Jakarta')::date AS today`,
      ))!
    return {
      serverTime: t.now,
      today: t.today,
      session: s ? await this.session(c, s.id) : null,
      maxPassengers: await num(c.trx, 'booking.max_passengers'),
      nikLength: 16,
      titles: Object.entries(TITLES).map(([code, label]) => ({ code, label })),
      counters: await rows(
        c.trx,
        sql`SELECT id, name, city FROM network.counter WHERE active AND branch_id IS NOT NULL AND (${scope}::uuid[] IS NULL OR branch_id = ANY (${scope}::uuid[])) ORDER BY name`,
      ),
      places: await rows(
        c.trx,
        sql`SELECT DISTINCT 'S:' || s.code AS id, s.name, s.city FROM network.route r JOIN network.route_stop x ON x.route_id = r.id JOIN network.stop s ON s.id = x.stop_id WHERE r.active AND s.active AND (${scope}::uuid[] IS NULL OR r.branch_id = ANY (${scope}::uuid[])) ORDER BY 2`,
      ),
      addons: await rows(
        c.trx,
        sql`SELECT code, name, unit, price, max_per_ticket AS "maxPerPassenger" FROM pricing.addon WHERE active ORDER BY name`,
      ),
    }
  }

  @Get('sessions')
  @Endpoint({
    op: 'listCashSessions',
    access: { perm: ['ticket.sell', 'cash.approve'] },
    query: CashQuery,
    response: obj({
      page: PageInfo,
      branches: Branches,
      waitingCount: z.int(),
      items: z.array(CashSession),
    }),
  })
  async list(@C() c: Ctx<unknown, CashQ>) {
    const { total, items } = await cashList(c, c.query),
      scope = branchScope(c.user, 'cash.approve')
    const n = await one(
      c.trx,
      sql<{
        n: number
      }>`SELECT count(*) AS n FROM sales.cash_session s JOIN network.counter n ON n.id = s.counter_id WHERE s.closed_at IS NOT NULL AND s.approved_by IS NULL AND (${c.user.selfApprove} OR s.cashier_id <> ${c.userId}) AND (${scope}::uuid[] IS NULL OR n.branch_id = ANY (${scope}::uuid[]))`,
    )
    return {
      waitingCount: n!.n,
      page: pageInfo(c.query, total),
      branches: await branchOptions(c.trx, branchScope(c.user, 'cash.approve', 'ticket.sell')),
      items,
    }
  }
  private async session(c: Ctx<any, any, any>, id: string) {
    return (await cashList(c, {}, id)).items[0]
  }

  @Post('sessions')
  @Endpoint({
    op: 'openCashSession',
    access: { perm: ['ticket.sell'] },
    status: 201,
    body: obj({ counterId: uuid, openingCash: cash }),
    response: CashSession,
  })
  async open(@C() c: Ctx<{ counterId: string; openingCash: number }>) {
    const scope = branchScope(c.user, 'ticket.sell')
    const n = await one(
      c.trx,
      sql`SELECT 1 FROM network.counter WHERE id = ${c.body.counterId} AND active AND branch_id IS NOT NULL AND (${scope}::uuid[] IS NULL OR branch_id = ANY (${scope}::uuid[]))`,
    )
    if (!n) throw new RcError('NOT_FOUND')
    const s = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO sales.cash_session (counter_id, cashier_id, opening_cash) VALUES (${c.body.counterId}, ${c.userId}, ${c.body.openingCash}) RETURNING id`,
    )
    return await this.session(c, s!.id)
  }
  @Post('sessions/:id/close')
  @Endpoint({
    op: 'closeCashSession',
    access: { perm: ['ticket.sell'] },
    params: idParams,
    body: obj({ countedCash: cash, note: text(200, 5).optional() }),
    response: CashSession,
  })
  async close(@C() c: Ctx<{ countedCash: number; note?: string }>) {
    const s = await one(
      c.trx,
      sql<{
        closed: boolean
      }>`SELECT closed_at IS NOT NULL AS closed FROM sales.cash_session WHERE id = ${c.params.id} AND cashier_id = ${c.userId} FOR UPDATE`,
    )
    if (!s) throw new RcError('NOT_FOUND')
    if (s.closed) throw new RcError('STATE_INVALID')
    await sql`UPDATE sales.cash_session SET closed_at = now(), counted_cash = ${c.body.countedCash}, note = ${c.body.note ?? null} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return await this.session(c, c.params.id)
  }
  @Post('sessions/:id/approve')
  @Endpoint({
    op: 'approveCashSession',
    access: { perm: ['cash.approve'] },
    params: idParams,
    body: empty,
    response: CashSession,
  })
  async approve(@C() c: Ctx) {
    await sql`SELECT 1 FROM sales.cash_session WHERE id = ${c.params.id} FOR UPDATE`.execute(c.trx)
    const s = await this.session(c, c.params.id)
    if (!s) throw new RcError('NOT_FOUND')
    if (s.status !== 'WAITING') throw new RcError('STATE_INVALID')
    if (!s.actions.canApprove) throw new RcError('SELF_APPROVAL')
    await sql`UPDATE sales.cash_session SET approved_by = ${c.userId} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return await this.session(c, c.params.id)
  }

  @Get('trips')
  @Endpoint({
    op: 'searchCounterTrips',
    access: { perm: ['ticket.sell'] },
    query: obj({ from: Place, to: Place, date: z.iso.date() }),
    response: TripList,
  })
  async trips(@C() c: Ctx<unknown, { from: string; to: string; date: string }>) {
    const items = await this.catalog.search(c.trx, c.query, branchScope(c.user, 'ticket.sell'))
    return {
      date: c.query.date,
      count: items.length,
      bookableCount: items.filter((t) => t.canBook).length,
      items,
    }
  }
  @Get('trips/:id/seats')
  @Endpoint({
    op: 'counterSeatMap',
    access: { perm: ['ticket.sell'] },
    params: idParams,
    query: Segment,
    response: SeatMap,
  })
  async seats(@C() c: Ctx<unknown, { fromSeq: number; toSeq: number }>) {
    await this.inBranch(c, c.params.id)
    return this.catalog.seatMap(c.trx, c.params.id, c.query.fromSeq, c.query.toSeq)
  }
  @Post('trips/:id/quote')
  @Endpoint({
    op: 'counterQuote',
    access: { perm: ['ticket.sell'] },
    readOnly: true,
    params: idParams,
    body: QuoteBody,
    response: Quote,
  })
  async quote(@C() c: Ctx<z.infer<typeof QuoteBody>>) {
    await this.inBranch(c, c.params.id)
    return (await this.catalog.price(c.trx, { tripId: c.params.id, ...c.body })).quote
  }

  // Tunai diterima dan tiket terbit dalam satu transaksi: tidak ada tiket tanpa uang, tidak ada uang tanpa tiket.
  @Post('bookings')
  @Endpoint({
    op: 'sellAtCounter',
    access: { perm: ['ticket.sell'] },
    status: 201,
    idempotent: true,
    limit: [120, 600],
    body: SellBody,
    response: CounterBooking,
  })
  async sell(@C() c: Ctx<z.infer<typeof SellBody>>) {
    const b = c.body,
      trx = c.trx,
      s = await this.openSession(c)
    if (!s) throw new RcError('CASH_SESSION_REQUIRED')
    await this.inBranch(c, b.tripId)
    const p = await this.catalog.price(trx, {
      tripId: b.tripId,
      fromSeq: b.fromSeq,
      toSeq: b.toSeq,
      passengers: b.passengers,
    })
    if (p.card.seatSelection && b.passengers.some((x) => !x.seatNo))
      throw new RcError('SEAT_INVALID')
    if (p.quote.total !== b.expectedTotal) throw new RcError('PRICE_CHANGED')
    if (b.cashReceived < p.quote.total) throw new RcError('CASH_SHORT')
    const id = await this.booking.insert(c, {
        channel: 'COUNTER',
        customerId: null,
        cashSessionId: s.id,
        holdMinutes: 5,
        promoId: null,
        ...p,
      }),
      ref = `COUNTER-${id}`
    await sql`INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount, cash_received) VALUES (${id}, 'COUNTER', 'CASH', ${ref}, ${p.quote.total}, ${b.cashReceived})`.execute(
      trx,
    )
    const r = await one(
      trx,
      sql<{
        res: string
      }>`SELECT sales.confirm_payment('COUNTER', ${randomUUID()}, ${ref}, ${p.quote.total}) AS res`,
    )
    if (r!.res !== 'PAID') throw new RcError('INTERNAL')
    return this.receipt(c, id)
  }
  @Get('bookings/:id')
  @Endpoint({
    op: 'getCounterBooking',
    access: { perm: ['ticket.sell'] },
    params: idParams,
    response: CounterBooking,
  })
  get(@C() c: Ctx) {
    return this.receipt(c, c.params.id)
  }

  private async receipt(c: Ctx, id: string) {
    const scope = branchScope(c.user, 'ticket.sell')
    const h = await one(
      c.trx,
      sql<{
        soldAt: string
        cashierName: string
        counterName: string
        contactName: string
        cashReceived: number
        change: number
      }>`SELECT y.paid_at AS "soldAt", u.full_name AS "cashierName", n.name AS "counterName", b.contact_name AS "contactName", y.cash_received AS "cashReceived", y.cash_received - y.amount AS change
      FROM sales.booking b JOIN sales.cash_session s ON s.id = b.cash_session_id JOIN network.counter n ON n.id = s.counter_id JOIN iam.app_user u ON u.id = s.cashier_id JOIN sales.payment y ON y.booking_id = b.id AND y.status = 'PAID'
      WHERE b.id = ${id} AND b.channel = 'COUNTER' AND (${scope}::uuid[] IS NULL OR n.branch_id = ANY (${scope}::uuid[]))`,
    )
    if (!h) throw new RcError('NOT_FOUND')
    const v = await this.booking.view(c.trx, id, null)
    return {
      ...h,
      id: v.id,
      code: v.code,
      trip: v.trip,
      fareTotal: v.fareTotal,
      addonTotal: v.addonTotal,
      total: v.total,
      tickets: v.tickets.map((t) => ({
        ...t,
        qr: t.status === 'ISSUED' ? `D1.${t.id}.${this.booking.qrSecret(t.id)}` : null,
      })),
    }
  }
}
