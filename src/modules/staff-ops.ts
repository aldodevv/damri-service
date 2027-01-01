import { Controller, Get, Inject } from '@nestjs/common'
import { z } from 'zod'
import { Crypto, sha384 } from '../platform/crypto.js'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  Endpoint,
  idParams,
  obj,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import {
  all,
  branchOptions,
  Branches,
  equals,
  freeText,
  keysOf,
  like,
  limit,
  PageInfo,
  pageInfo,
  paging,
  range,
  scopeFilter,
} from '../platform/table.js'
import { BookingService, TICKET } from './booking.js'
import { TITLES } from './catalog.js'
import { inScope } from './staff-fleet.js'

export const TRIP = {
  SCHEDULED: 'Terjadwal',
  BOARDING: 'Naik penumpang',
  DEPARTED: 'Di jalan',
  ARRIVED: 'Tiba',
  CANCELLED: 'Dibatalkan',
} as const
export const TripQuery = obj({
  ...range,
  ...scopeFilter,
  status: z.enum(keysOf(TRIP)).optional(),
  q: freeText,
  sort: z.enum(['depart', 'latest']).default('depart'),
  ...paging,
})
export type TripQ = z.infer<typeof TripQuery>
const Trip = obj({
  id: uuid,
  code: z.string(),
  route: z.string(),
  branch: z.string(),
  departAt: at,
  status: z.enum(keysOf(TRIP)),
  statusLabel: z.string(),
  vehicle: z.string().nullable(),
  blockedReason: z.string().nullable(),
  seatsTotal: z.int(),
  seatsLeft: z.int(),
  seatsFilled: z.int(),
  delayMinutes: z.int(),
  simulated: z.boolean(),
  driver: z.string().nullable(),
  driverConfirmed: z.boolean(),
  canCancel: z.boolean(),
  canAssign: z.boolean(),
})
export async function tripList(c: Ctx<any, any, any>, q: TripQ, scope: string[] | null) {
  const l = q.q && like(q.q),
    src = sql`ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id`
  const where = all([
    inScope('r.branch_id', scope),
    equals('r.branch_id', q.branchId),
    equals('r.service', q.service),
    equals('t.status', q.status),
    q.from && sql`t.service_date >= ${q.from}::date`,
    q.to && sql`t.service_date <= ${q.to}::date`,
    l && sql`(t.code ILIKE ${l} OR r.name ILIKE ${l} OR v.code ILIKE ${l})`,
  ])
  const total = (await one(
      c.trx,
      sql<{ n: number }>`SELECT count(*) AS n FROM ${src} WHERE ${where}`,
    ))!.n,
    stop = c.user.grants.has('trip.cancel'),
    plan = c.user.grants.has('trip.assign')
  const items = await rows(
    c.trx,
    sql<
      Omit<z.infer<typeof Trip>, 'statusLabel' | 'canCancel' | 'canAssign'>
    >`SELECT t.id, t.code, r.name AS route, b.name AS branch, t.depart_at AS "departAt", t.status, v.code AS vehicle, CASE WHEN t.vehicle_id IS NULL THEN 'Bus belum ditentukan' ELSE fleet.block_reason(t.vehicle_id, t.service_date) END AS "blockedReason",
      n.total AS "seatsTotal", n.free AS "seatsLeft", n.total - n.free AS "seatsFilled", t.delay_min AS "delayMinutes", t.is_demo AS simulated, d.name AS driver, COALESCE(d.confirmed, false) AS "driverConfirmed"
    FROM ${src} LEFT JOIN LATERAL (SELECT u.full_name AS name, x.confirmed_at IS NOT NULL AS confirmed FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user u ON u.id = w.user_id WHERE x.trip_id = t.id AND x.active AND x.duty = 'DRIVER') d ON true CROSS JOIN LATERAL ops.seat_count(t.id, 1, (SELECT max(seq) FROM network.route_stop WHERE route_id = r.id)) n WHERE ${where} ORDER BY ${q.sort === 'latest' ? sql`t.depart_at DESC` : sql`t.depart_at`}, t.id ${limit(q)}`,
  )
  return {
    total,
    items: items.map((t) => ({
      ...t,
      statusLabel: TRIP[t.status],
      canCancel: stop && ['SCHEDULED', 'BOARDING', 'DEPARTED'].includes(t.status),
      canAssign: plan && ['SCHEDULED', 'BOARDING', 'DEPARTED'].includes(t.status),
    })),
  }
}

@Controller('staff/v1')
export class StaffOpsController {
  constructor(
    @Inject(Crypto) private readonly crypto: Crypto,
    @Inject(BookingService) private readonly booking: BookingService,
  ) {}

  @Get('ops/trips')
  @Endpoint({
    op: 'listTrips',
    access: { perm: ['trip.read'] },
    query: TripQuery,
    response: obj({ count: z.int(), page: PageInfo, branches: Branches, items: z.array(Trip) }),
  })
  async trips(@C() c: Ctx<unknown, TripQ>) {
    const scope = branchScope(c.user, 'trip.read'),
      { total, items } = await tripList(c, c.query, scope)
    return {
      count: total,
      page: pageInfo(c.query, total),
      branches: await branchOptions(c.trx, scope),
      items,
    }
  }
  @Get('ops/trips/:id/manifest')
  @Endpoint({
    op: 'getTripManifest',
    access: { perm: ['trip.operate'] },
    params: idParams,
    response: obj({
      printedAt: at,
      printedBy: z.string(),
      trip: obj({
        id: uuid,
        code: z.string(),
        route: z.string(),
        branch: z.string(),
        departAt: at,
        timezone: z.string(),
        vehicle: z.string().nullable(),
        plateNo: z.string().nullable(),
        statusLabel: z.string(),
        simulated: z.boolean(),
      }),
      crew: z.array(obj({ name: z.string(), duty: z.string() })),
      count: z.int(),
      guests: z.array(obj({ no: z.int(), name: z.string() })),
      items: z.array(
        obj({
          seatNo: z.string().nullable(),
          name: z.string(),
          titleLabel: z.string(),
          from: z.string(),
          to: z.string(),
          bookingCode: z.string(),
          statusLabel: z.string(),
        }),
      ),
    }),
  })
  async tripManifest(@C() c: Ctx) {
    const trip = await one(
      c.trx,
      sql<{
        id: string
        status: keyof typeof TRIP
      }>`SELECT t.id, t.code, r.name AS route, b.name AS branch, t.depart_at + make_interval(mins => t.delay_min) AS "departAt", b.timezone, v.code AS vehicle, v.plate_no AS "plateNo", t.status, t.is_demo AS simulated
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id WHERE t.id = ${c.params.id} AND ${inScope('r.branch_id', branchScope(c.user, 'trip.operate'))}`,
    )
    if (!trip) throw new RcError('NOT_FOUND')
    const { status, ...t } = trip
    const crew = await rows(
      c.trx,
      sql<{
        name: string
        duty: string
      }>`SELECT u.full_name AS name, CASE x.duty WHEN 'DRIVER' THEN 'Driver' WHEN 'CO_DRIVER' THEN 'Driver pendamping' ELSE 'Kru' END AS duty FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user u ON u.id = w.user_id WHERE x.trip_id = ${t.id} AND x.active ORDER BY x.duty DESC`,
    )
    const list = await rows(
      c.trx,
      sql<{
        seatNo: string | null
        name: string
        title: keyof typeof TITLES
        status: keyof typeof TICKET
        from: string
        to: string
        bookingCode: string
      }>`SELECT k.seat_no AS "seatNo", k.passenger_name AS name, k.title, k.status, sa.name AS "from", sb.name AS "to", b.code AS "bookingCode"
      FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id JOIN ops.trip t ON t.id = k.trip_id JOIN ops.trip_stop a ON a.trip_id = t.id AND a.seq = k.from_seq JOIN network.stop sa ON sa.id = a.stop_id JOIN ops.trip_stop z ON z.trip_id = t.id AND z.seq = k.to_seq JOIN network.stop sb ON sb.id = z.stop_id
      WHERE k.trip_id = ${t.id} AND k.status IN ('ISSUED','BOARDED','COMPLETED','NO_SHOW') ORDER BY length(k.seat_no), k.seat_no, k.id`,
    )
    const guests = await rows(
      c.trx,
      sql<{
        no: number
        name: string
      }>`SELECT no, name FROM ops.trip_guest WHERE trip_id = ${t.id} ORDER BY no`,
    )
    return {
      printedAt: new Date().toISOString(),
      printedBy: c.user.name,
      trip: { ...t, statusLabel: TRIP[status] },
      crew,
      count: list.length + guests.length,
      guests,
      items: list.map(({ title, status: x, ...k }) => ({
        ...k,
        titleLabel: TITLES[title],
        statusLabel: TICKET[x],
      })),
    }
  }

  @Get('field/trips/:id/manifest')
  @Endpoint({
    op: 'getManifest',
    access: { perm: ['ticket.scan'] },
    params: idParams,
    response: obj({
      passengerCount: z.int(),
      payload: z.string(),
      signature: z.string(),
      algorithm: z.literal('ML-DSA-65'),
      keyId: z.string(),
      publicKey: z.string(),
    }),
  })
  async manifest(@C() c: Ctx) {
    const scope = branchScope(c.user, 'ticket.scan')
    const t = await one(
      c.trx,
      sql<{
        id: string
        code: string
        now: string
      }>`SELECT t.id, t.code, now() AS now FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = ${c.params.id} AND (${scope === null} OR r.branch_id = ANY (${scope ?? []}::uuid[]))`,
    )
    if (!t) throw new RcError('NOT_FOUND') // cabang lain = tidak ada
    const list = await rows(
      c.trx,
      sql<{
        id: string
        name: string
        seat: string | null
        title: string
        status: string
        from: number
        to: number
      }>`SELECT id, passenger_name AS name, seat_no AS seat, title, status, from_seq AS "from", to_seq AS "to"
      FROM sales.ticket WHERE trip_id = ${t.id} AND status IN ('ISSUED','BOARDED') ORDER BY seat_no, id`,
    )
    const payload = JSON.stringify({
      v: 1,
      tripId: t.id,
      tripCode: t.code,
      issuedAt: t.now,
      passengers: list.map((p) => ({ ...p, qrHash: sha384(this.booking.qrSecret(p.id)) })),
    })
    return {
      passengerCount: list.length,
      payload,
      signature: this.crypto.sign('damri/manifest/v1', payload).toString('base64'),
      algorithm: 'ML-DSA-65' as const,
      keyId: this.crypto.signId,
      publicKey: this.crypto.signPublicKey(),
    }
  }
}
