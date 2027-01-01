import { Controller, Get, Inject, Post } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  Endpoint,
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
  codeText,
  equals,
  limit,
  PageInfo,
  pageInfo,
  paging,
  range,
} from '../platform/table.js'
import { k, TICKET } from './booking.js'
import { inScope } from './staff-fleet.js'

const STATUS = {
  REQUESTED: 'Menunggu persetujuan',
  APPROVED: 'Disetujui, belum ditransfer',
  PAID: 'Sudah ditransfer',
  REJECTED: 'Ditolak',
} as const
const CHANNEL = { APP: 'Aplikasi', WEB: 'Web', COUNTER: 'Loket', PARTNER: 'Mitra' } as const
const BANKS = {
  BCA: 'BCA',
  BNI: 'BNI',
  BRI: 'BRI',
  MANDIRI: 'Mandiri',
  BSI: 'BSI',
  BTN: 'BTN',
  CIMB: 'CIMB Niaga',
  DANAMON: 'Danamon',
  PERMATA: 'Permata',
} as const
const Found = obj({
  id: uuid,
  bookingCode: z.string(),
  channelLabel: z.string(),
  passengerName: z.string(),
  phoneMasked: z.string(),
  seatNo: z.string().nullable(),
  route: z.string(),
  departAt: at,
  timezone: z.string(),
  price: rupiah,
  status: z.enum(k(TICKET)),
  statusLabel: z.string(),
})
const Refund = obj({
  id: uuid,
  ticketId: uuid,
  bookingCode: z.string(),
  passengerName: z.string(),
  route: z.string(),
  departAt: at,
  timezone: z.string(),
  price: rupiah,
  deduction: rupiah,
  fee: rupiah,
  amount: rupiah,
  reason: z.string(),
  bankName: z.string(),
  accountMasked: z.string(),
  status: z.enum(k(STATUS)),
  statusLabel: z.string(),
  requestedBy: z.string(),
  requestedAt: at,
  decidedBy: z.string().nullable(),
  decidedAt: at.nullable(),
  decisionNote: z.string().nullable(),
  transferRef: z.string().nullable(),
  paidAt: at.nullable(),
  actions: obj({ canDecide: z.boolean(), canPay: z.boolean(), waitingOther: z.boolean() }),
})
const RequestBody = obj({
  ticketId: uuid,
  expectedAmount: rupiah,
  reason: text(200, 5),
  bankCode: z.enum(k(BANKS)),
  accountNumber: z.string().regex(/^\d{8,20}$/),
})
// Tanpa kata cari, tanggal wajib diisi, supaya data penumpang tidak bisa ditelusuri tanpa tujuan.
const FindBody = obj({
  q: text(60, 4).optional(),
  ...range,
  status: z.enum(k(TICKET)).optional(),
  channel: z.enum(k(CHANNEL)).optional(),
  branchId: uuid.optional(),
  ...paging,
}).refine((v) => v.q || v.from, { path: ['q'] })
// Bagian harga yang tidak kembali karena ketentuan atau promo, di luar biaya admin.
const cut = (price: number, q: { fee: number; amount: number }) =>
  q.amount ? Math.max(0, price - q.fee - q.amount) : 0
type Head = Omit<z.infer<typeof Found>, 'channelLabel' | 'statusLabel'> & {
  channel: keyof typeof CHANNEL
}

export const RefundQuery = obj({
  ...range,
  branchId: uuid.optional(),
  status: z.enum(k(STATUS)).optional(),
  q: codeText,
  ...paging,
})
export type RefundQ = z.infer<typeof RefundQuery>
export async function refundList(
  c: Ctx<any, any, any>,
  q: Partial<RefundQ>,
  scope: string[] | null,
  id?: string,
) {
  const boss = branchScope(c.user, 'refund.approve')
  const list = await rows(
    c.trx,
    sql<
      Omit<
        z.infer<typeof Refund>,
        'statusLabel' | 'actions' | 'deduction' | 'bankName' | 'accountMasked'
      > & {
        bank: keyof typeof BANKS
        last4: string
        owner: string | null
        boss: boolean
        total: number
      }
    >`
      SELECT f.id, f.ticket_id AS "ticketId", b.code AS "bookingCode", k.passenger_name AS "passengerName", r.name AS route, t.depart_at + make_interval(mins => a.offset_min + t.delay_min) AS "departAt", s.timezone, k.price, f.fee, f.amount, f.reason,
        f.bank_code AS bank, f.account_last4 AS last4, f.status, COALESCE(q.full_name, 'Sistem') AS "requestedBy", f.requested_by AS owner, f.created_at AS "requestedAt", d.full_name AS "decidedBy", f.decided_at AS "decidedAt", f.decision_note AS "decisionNote", f.transfer_ref AS "transferRef", f.paid_at AS "paidAt",
        COALESCE(${inScope('r.branch_id', boss)}, false) AS boss, count(*) OVER ()::int AS total
      FROM sales.refund f JOIN sales.ticket k ON k.id = f.ticket_id JOIN sales.booking b ON b.id = k.booking_id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id JOIN ops.trip_stop a ON a.trip_id = t.id AND a.seq = k.from_seq JOIN network.stop s ON s.id = a.stop_id
        LEFT JOIN iam.app_user q ON q.id = f.requested_by LEFT JOIN iam.app_user d ON d.id = f.approved_by
      WHERE ${inScope('r.branch_id', scope)} AND ${all([equals('f.id', id), equals('r.branch_id', q.branchId), equals('f.status', q.status), equals('b.code', q.q?.toUpperCase()), between('f.created_at', q)])} ORDER BY array_position(ARRAY['REQUESTED','APPROVED','PAID','REJECTED'], f.status), f.created_at DESC, f.id ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
  )
  return {
    total: list[0]?.total ?? 0,
    items: list.map(({ bank, last4, owner, boss: own, total: _, ...f }) => ({
      ...f,
      deduction: cut(f.price, f),
      bankName: BANKS[bank] ?? bank,
      accountMasked: `****${last4}`,
      statusLabel: STATUS[f.status],
      actions: {
        canDecide: own && f.status === 'REQUESTED' && mayDecide(c, owner),
        canPay: own && f.status === 'APPROVED',
        waitingOther: f.status === 'REQUESTED' && !mayDecide(c, owner),
      },
    })),
  }
}

@Controller('staff/v1/admin')
export class StaffRefundController {
  constructor(@Inject(Crypto) private readonly crypto: Crypto) {}
  private where(scope: string[] | null) {
    return sql`(${scope}::uuid[] IS NULL OR r.branch_id = ANY (${scope}::uuid[]))`
  }
  private async tickets(
    c: Ctx,
    scope: string[] | null,
    cond: ReturnType<typeof sql>,
    page = { page: 1, size: 1 },
  ) {
    const list = await rows(
      c.trx,
      sql<
        Head & { total: number }
      >`SELECT count(*) OVER ()::int AS total, k.id, b.code AS "bookingCode", b.channel, k.passenger_name AS "passengerName", left(b.contact_phone, 5) || '****' || right(b.contact_phone, 3) AS "phoneMasked", k.seat_no AS "seatNo", r.name AS route,
        t.depart_at + make_interval(mins => a.offset_min + t.delay_min) AS "departAt", s.timezone, k.price, k.status
      FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id JOIN ops.trip_stop a ON a.trip_id = t.id AND a.seq = k.from_seq JOIN network.stop s ON s.id = a.stop_id
      WHERE ${this.where(scope)} AND ${cond} ORDER BY t.depart_at DESC, k.seat_no, k.id ${limit(page)}`,
    )
    return {
      total: list[0]?.total ?? 0,
      list: list.map(({ channel, total: _, ...x }) => ({
        ...x,
        channelLabel: CHANNEL[channel],
        statusLabel: TICKET[x.status],
      })),
    }
  }

  // POST supaya nama dan nomor HP tidak tertulis di alamat, log proxy, atau riwayat browser.
  @Post('tickets/search')
  @Endpoint({
    op: 'findTickets',
    access: { perm: ['ticket.read'] },
    readOnly: true,
    limit: [60, 600],
    body: FindBody,
    response: obj({ count: z.int(), page: PageInfo, items: z.array(Found) }),
  })
  async find(@C() c: Ctx<z.infer<typeof FindBody>>) {
    const b = c.body,
      q = b.q ?? '',
      like = `%${q.replace(/[\\%_]/g, '\\$&')}%`,
      digits = q.replace(/[\s-]/g, '').replace(/^0/, '+62').replace(/^62/, '+62')
    const items = await this.tickets(
      c,
      branchScope(c.user, 'ticket.read'),
      all([
        b.q &&
          sql`(b.code = ${q.toUpperCase()} OR b.contact_phone = ${digits} OR k.passenger_name ILIKE ${like})`,
        equals('k.status', b.status),
        equals('r.branch_id', b.branchId),
        equals('b.channel', b.channel),
        b.from && sql`t.service_date >= ${b.from}::date`,
        b.to && sql`t.service_date <= ${b.to}::date`,
      ]),
      b,
    )
    return { count: items.total, page: pageInfo(b, items.total), items: items.list }
  }

  @Get('tickets/:id')
  @Endpoint({
    op: 'getTicketForStaff',
    access: { perm: ['refund.request'] },
    params: idParams,
    response: obj({
      ticket: Found,
      quote: obj({
        eligible: z.boolean(),
        reason: z.string(),
        price: rupiah,
        deduction: rupiah,
        fee: rupiah,
        amount: rupiah,
      }),
      refundId: uuid.nullable(),
      canRequest: z.boolean(),
      banks: z.array(obj({ code: z.string(), label: z.string() })),
    }),
  })
  async ticket(@C() c: Ctx) {
    const {
      list: [ticket],
    } = await this.tickets(c, branchScope(c.user, 'refund.request'), sql`k.id = ${c.params.id}`)
    if (!ticket) throw new RcError('NOT_FOUND')
    const q = (await one(
      c.trx,
      sql<{
        eligible: boolean
        reason: string
        fee: number
        amount: number
      }>`SELECT eligible, reason, fee, amount FROM sales.refund_quote(${ticket.id})`,
    ))!
    const old = await one(
      c.trx,
      sql<{
        id: string
      }>`SELECT id FROM sales.refund WHERE ticket_id = ${ticket.id} AND status <> 'REJECTED'`,
    )
    return {
      ticket,
      quote: { ...q, price: ticket.price, deduction: cut(ticket.price, q) },
      refundId: old?.id ?? null,
      canRequest: q.eligible && !old,
      banks: Object.entries(BANKS).map(([code, label]) => ({ code, label })),
    }
  }

  @Get('refunds')
  @Endpoint({
    op: 'listRefunds',
    access: { perm: ['refund.approve', 'refund.request'] },
    query: RefundQuery,
    response: obj({
      page: PageInfo,
      branches: Branches,
      waitingCount: z.int(),
      unpaidCount: z.int(),
      items: z.array(Refund),
    }),
  })
  async list(@C() c: Ctx<unknown, RefundQ>) {
    const scope = this.scope(c),
      { total, items } = await refundList(c, c.query, scope)
    const n = (await one(
      c.trx,
      sql<{
        waiting: number
        unpaid: number
      }>`SELECT count(*) FILTER (WHERE f.status = 'REQUESTED') AS waiting, count(*) FILTER (WHERE f.status = 'APPROVED') AS unpaid FROM sales.refund f JOIN sales.ticket k ON k.id = f.ticket_id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id WHERE ${this.where(scope)}`,
    ))!
    return {
      waitingCount: n.waiting,
      unpaidCount: n.unpaid,
      page: pageInfo(c.query, total),
      branches: await branchOptions(c.trx, scope),
      items,
    }
  }
  private scope(c: Ctx<any, any, any>) {
    return branchScope(c.user, 'refund.request', 'refund.approve')
  }
  private async one(c: Ctx<any, any, any>, id: string) {
    return (await refundList(c, {}, this.scope(c), id)).items[0]
  }
  @Get('refunds/:id')
  @Endpoint({
    op: 'getRefund',
    access: { perm: ['refund.approve', 'refund.request'] },
    params: idParams,
    response: Refund,
  })
  async get(@C() c: Ctx) {
    const f = await this.one(c, c.params.id)
    if (!f) throw new RcError('NOT_FOUND')
    return f
  }

  @Post('refunds')
  @Endpoint({
    op: 'requestRefundForCustomer',
    access: { perm: ['refund.request'] },
    status: 201,
    idempotent: true,
    limit: [60, 600],
    body: RequestBody,
    response: Refund,
  })
  async request(@C() c: Ctx<z.infer<typeof RequestBody>>) {
    const b = c.body,
      {
        list: [t],
      } = await this.tickets(c, branchScope(c.user, 'refund.request'), sql`k.id = ${b.ticketId}`)
    if (!t) throw new RcError('NOT_FOUND')
    const id = randomUUID()
    // Jumlah diisi database dari sales.refund_quote; angka 1 di sini selalu ditimpa.
    const r = await one(
      c.trx,
      sql<{
        amount: number
      }>`INSERT INTO sales.refund (id, ticket_id, amount, fee, reason, bank_code, account_enc, account_last4, requested_by)
      VALUES (${id}, ${b.ticketId}, 1, 0, ${b.reason}, ${b.bankCode}, ${this.crypto.encrypt(`sales.refund.account:${id}`, b.accountNumber)}, ${b.accountNumber.slice(-4)}, ${c.userId}) RETURNING amount`,
    )
    if (r!.amount !== b.expectedAmount) throw new RcError('PRICE_CHANGED')
    return await this.one(c, id)
  }

  private async lock(c: Ctx, status: string) {
    const scope = branchScope(c.user, 'refund.approve')
    const f = await one(
      c.trx,
      sql<{
        status: string
        requested_by: string | null
        account_enc: Buffer
        bank_code: keyof typeof BANKS
      }>`SELECT f.status, f.requested_by, f.account_enc, f.bank_code FROM sales.refund f JOIN sales.ticket k ON k.id = f.ticket_id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id
      WHERE f.id = ${c.params.id} AND ${this.where(scope)} FOR UPDATE OF f`,
    )
    if (!f) throw new RcError('NOT_FOUND')
    if (f.status !== status) throw new RcError('STATE_INVALID')
    return f
  }
  private async tell(c: Ctx, title: string, body: string) {
    await sql`INSERT INTO care.notification (user_id, title, body, link) SELECT b.customer_id, ${title}, 'Pesanan ' || b.code || '. ' || ${body}, '/bookings/' || b.id FROM sales.refund f JOIN sales.ticket k ON k.id = f.ticket_id JOIN sales.booking b ON b.id = k.booking_id WHERE f.id = ${c.params.id} AND b.customer_id IS NOT NULL`.execute(
      c.trx,
    )
  }
  @Post('refunds/:id/decision')
  @Endpoint({
    op: 'decideRefund',
    access: { perm: ['refund.approve'] },
    params: idParams,
    body: obj({ approve: z.boolean(), note: text(200, 5).optional() }).refine(
      (b) => b.approve || !!b.note,
      { path: ['note'] },
    ),
    response: Refund,
  })
  async decide(@C() c: Ctx<{ approve: boolean; note?: string }>) {
    const f = await this.lock(c, 'REQUESTED')
    if (!mayDecide(c, f.requested_by)) throw new RcError('SELF_APPROVAL')
    await sql`UPDATE sales.refund SET status = ${c.body.approve ? 'APPROVED' : 'REJECTED'}, approved_by = ${c.userId}, decision_note = ${c.body.note ?? null} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    await (c.body.approve
      ? this.tell(c, 'Refund disetujui', 'Dana akan ditransfer ke rekening Anda.')
      : this.tell(c, 'Refund ditolak', 'Tiket Anda tetap berlaku.'))
    return await this.one(c, c.params.id)
  }
  // Nomor lengkap hanya saat akan ditransfer. Siapa yang membuka selalu tercatat.
  @Post('refunds/:id/account')
  @Endpoint({
    op: 'revealRefundAccount',
    access: { perm: ['refund.approve'] },
    limit: [60, 3600],
    params: idParams,
    body: obj({}),
    response: obj({ bankName: z.string(), accountNumber: z.string() }),
  })
  async account(@C() c: Ctx) {
    const f = await this.lock(c, 'APPROVED')
    await sql`INSERT INTO sales.refund_account_view (refund_id, viewer_id) VALUES (${c.params.id}, ${c.userId})`.execute(
      c.trx,
    )
    return {
      bankName: BANKS[f.bank_code] ?? f.bank_code,
      accountNumber: this.crypto.decrypt(`sales.refund.account:${c.params.id}`, f.account_enc),
    }
  }
  @Post('refunds/:id/paid')
  @Endpoint({
    op: 'markRefundPaid',
    access: { perm: ['refund.approve'] },
    params: idParams,
    body: obj({
      transferRef: z
        .string()
        .trim()
        .regex(/^[\w./-]{6,40}$/),
    }),
    response: Refund,
  })
  async paid(@C() c: Ctx<{ transferRef: string }>) {
    await this.lock(c, 'APPROVED')
    await sql`UPDATE sales.refund SET status = 'PAID', paid_at = now(), paid_by = ${c.userId}, transfer_ref = ${c.body.transferRef} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    await this.tell(c, 'Dana refund dikirim', 'Cek rekening Anda.')
    return await this.one(c, c.params.id)
  }
}
