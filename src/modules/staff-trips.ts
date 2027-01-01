// Papan Perjalanan: melihat, mengubah, dan mengelompokkan perjalanan.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  Endpoint,
  idParams,
  obj,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { isPgError, RC, rcFromPg, RcError } from '../platform/rc.js'
import {
  all,
  branchOptions,
  Branches,
  equals,
  freeText,
  keysOf,
  like,
  SERVICES,
} from '../platform/table.js'
import { BookingService } from './booking.js'
import { num } from './catalog.js'
import { LATE_MIN } from './staff-control.js'
import { inScope } from './staff-fleet.js'
import { TRIP } from './staff-ops.js'
import { tellDriver, type MessageKind } from './crew.js'
import { setDriver, type Slot } from './staff-drivers.js'

const GROUP = {
  ACTION: 'Perlu tindakan',
  SOON: 'Akan berangkat',
  ROAD: 'Di jalan',
  DONE: 'Selesai hari ini',
} as const
const HALT = {
  PASSED: 'Sudah dilewati',
  NEXT: 'Berikutnya',
  AHEAD: 'Belum',
  SKIPPED: 'Tidak berhenti',
} as const
const BODY = ['BIG_BUS', 'MEDIUM_BUS', 'MICRO_BUS', 'SHUTTLE', 'TRUCK'] as const
const EVENT: Record<string, string> = {
  TRIP_CREATED: 'Perjalanan dibuat',
  DRIVER_CHANGED: 'Driver diganti',
  VEHICLE_CHANGED: 'Bus diganti',
  ROUTE_CHANGED: 'Jalur diubah',
  STOPS_CHANGED: 'Halte diatur',
  SEATS_CHANGED: 'Kursi diatur',
  PRICE_CHANGED: 'Harga diubah',
  DELAYED: 'Jam diubah',
  SEAT_MOVED: 'Penumpang pindah kursi',
  GUESTS_CHANGED: 'Daftar rombongan diubah',
  CANCELLED: 'Dibatalkan',
  DUTY_DECLINED: 'Driver menolak tugas',
  STOP_ARRIVED: 'Tiba di halte',
  REST_START: 'Mulai istirahat',
  REST_END: 'Selesai istirahat',
  HELP_SENT: 'Bantuan dikirim',
  BOARDING: 'Mulai naik penumpang',
  DEPARTED: 'Berangkat',
  ARRIVED: 'Tiba',
}
const ACTIVE = sql`('HELD','ISSUED','BOARDED')`
const iso = (e: ReturnType<typeof sql>) =>
  sql`to_char(${e} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`
// Sama dengan peta langsung: keterlambatan dibagi rata sepanjang jalan bila bus sudah berangkat.
const ETA = sql`(t.depart_at + make_interval(secs => (CASE WHEN t.status = 'DEPARTED' THEN x.offset_min * 60 * (1 + t.delay_min * 60 / GREATEST(60, extract(epoch FROM t.arrive_at - t.depart_at))) ELSE (x.offset_min + t.delay_min) * 60 END)::float8))`
const Halt = obj({
  seq: z.int(),
  name: z.string(),
  city: z.string(),
  kind: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  offsetMin: z.int(),
  planAt: at,
  at,
  timezone: z.string(),
  state: z.enum(keysOf(HALT)),
  stateLabel: z.string(),
})
const Card = obj({
  id: uuid,
  code: z.string(),
  routeCode: z.string(),
  service: z.enum(keysOf(SERVICES)),
  group: z.enum(keysOf(GROUP)),
  problems: z.array(z.string()),
  route: z.string(),
  serviceLabel: z.string(),
  branch: z.string(),
  timezone: z.string(),
  departAt: at,
  arriveAt: at,
  delayMinutes: z.int(),
  status: z.enum(keysOf(TRIP)),
  statusLabel: z.string(),
  body: z.enum(BODY),
  type: z.string(),
  className: z.string().nullable(),
  vehicleId: uuid.nullable(),
  vehicle: z.string().nullable(),
  vehiclePlateNo: z.string().nullable(),
  vehicleHealthScore: z.int().nullable(),
  vehicleSafetyGrade: z.enum(['A', 'B', 'C', 'D']).nullable(),
  driverId: uuid.nullable(),
  driver: z.string().nullable(),
  driverConfirmed: z.boolean(),
  driverHoursToday: z.number().nullable(),
  driverMaxHours: z.number().nullable(),
  driverLicenceClass: z.string().nullable(),
  driverLicenceState: z.enum(['OK', 'SOON', 'EXPIRED']).nullable(),
  seatsTotal: z.int(),
  seatsFilled: z.int(),
  seatsLeft: z.int(),
  sales: rupiah,
  progressPct: z.int(),
  stops: z.array(Halt),
  detour: z.string().nullable(),
  priceNote: z.string().nullable(),
  convoy: obj({ id: uuid, code: z.string(), name: z.string() }).nullable(),
  simulated: z.boolean(),
  can: obj({
    route: z.boolean(),
    stops: z.boolean(),
    seats: z.boolean(),
    price: z.boolean(),
    delay: z.boolean(),
    driver: z.boolean(),
    vehicle: z.boolean(),
    extraBus: z.boolean(),
    cancel: z.boolean(),
    manifest: z.boolean(),
  }),
})
type CardT = z.infer<typeof Card>
type Head = { id: string; group: CardT['group']; problems: string[] }
const BoardQ = obj({
  branchId: uuid.optional(),
  service: z.enum(keysOf(SERVICES)).optional(),
  q: freeText,
  group: z.enum(keysOf(GROUP)).optional(),
})

const reason = text(200, 5)
const Change = z.discriminatedUnion('kind', [
  obj({ kind: z.literal('ROUTE'), variantId: uuid.nullable() }),
  obj({ kind: z.literal('STOPS'), skip: z.array(z.int().min(1).max(200)).max(100) }),
  obj({
    kind: z.literal('SEATS'),
    closed: z.array(z.string().regex(/^[\w-]{1,6}$/)).max(100),
    count: z.int().min(0).max(100),
  }),
  obj({
    kind: z.literal('PRICE'),
    mode: z.enum(['PERCENT', 'AMOUNT', 'NONE']),
    value: z.int().min(-10_000_000).max(10_000_000),
  }),
  obj({ kind: z.literal('DELAY'), minutes: z.int().min(0).max(10_000) }),
  obj({
    kind: z.literal('VEHICLE'),
    vehicleId: uuid,
    meetingPoint: text(120, 3).optional(),
    minutes: z.int().min(0).max(10_000).optional(),
  }),
  obj({ kind: z.literal('DRIVER'), driverId: uuid }),
  obj({ kind: z.literal('CANCEL') }),
])
type ChangeT = z.infer<typeof Change>
const EVENT_OF = {
  ROUTE: 'ROUTE_CHANGED',
  STOPS: 'STOPS_CHANGED',
  SEATS: 'SEATS_CHANGED',
  PRICE: 'PRICE_CHANGED',
  DELAY: 'DELAYED',
  VEHICLE: 'VEHICLE_CHANGED',
  DRIVER: 'DRIVER_CHANGED',
  CANCEL: 'CANCELLED',
} as const
const NEED = {
  ROUTE: 'trip.assign',
  STOPS: 'trip.assign',
  SEATS: 'trip.assign',
  PRICE: 'trip.price',
  DELAY: 'trip.assign',
  VEHICLE: 'trip.assign',
  DRIVER: 'trip.assign',
  CANCEL: 'trip.cancel',
} as const
const money = new Intl.NumberFormat('id-ID')
const Impact = obj({
  blocked: z.string().nullable(),
  notes: z.array(z.string()),
  warnings: z.array(z.string()),
  passengers: z.int(),
  notified: z.int(),
  driverMustConfirm: z.boolean(),
  timezone: z.string(),
  arriveBefore: at,
  arriveAfter: at,
  laterMinutes: z.int(),
  seatsBefore: z.int(),
  seatsAfter: z.int(),
  stops: z.array(obj({ name: z.string(), before: at, after: at, skipped: z.boolean() })),
  prices: z.array(obj({ segment: z.string(), before: rupiah, after: rupiah, capped: z.boolean() })),
})
interface Facts {
  arrive: string
  free: number
  stops: { seq: number; name: string; at: string; skipped: boolean }[]
  prices: { segment: string; total: number; capped: boolean }[]
}
interface Row {
  id: string
  status: keyof typeof TRIP
  route_id: string
  seat_selection: boolean
  tz: string
  last: number
  vehicle_id: string | null
  group_id: string | null
}
const same = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x) => b.includes(x))

@Controller('staff/v1/ops')
export class StaffTripsController {
  constructor(@Inject(BookingService) private readonly booking: BookingService) {}

  // ===== papan =====
  // Semua perjalanan di papan beserta alasan perlu ditindak. Rinciannya dibaca terpisah, hanya untuk kartu yang tampil.
  private async heads(c: Ctx<any, any, any>, q: z.infer<typeof BoardQ>, id?: string) {
    const l = q.q && like(q.q)
    return rows(
      c.trx,
      sql<Head>`SELECT z.id, z.problems, CASE WHEN z.status IN ('ARRIVED','CANCELLED') THEN 'DONE' WHEN cardinality(z.problems) > 0 THEN 'ACTION' WHEN z.status = 'DEPARTED' THEN 'ROAD' ELSE 'SOON' END AS "group" FROM (
      SELECT t.id, t.status, t.depart_at, array_remove(CASE WHEN t.status IN ('SCHEDULED','BOARDING') THEN ARRAY[
          CASE WHEN t.vehicle_id IS NULL THEN 'Bus belum ditentukan' ELSE fleet.block_reason(t.vehicle_id, t.service_date) END,
          CASE WHEN d.trip_id IS NULL THEN 'Driver belum ada' WHEN d.confirmed_at IS NULL AND t.depart_at < now() + interval '3 hours' THEN 'Driver belum konfirmasi' END,
          CASE WHEN t.depart_at + make_interval(mins => t.delay_min) < now() THEN 'Lewat jam berangkat' END,
          CASE WHEN t.group_id IS NULL AND NOT EXISTS (SELECT 1 FROM pricing.fare f WHERE f.route_id = t.route_id AND f.class_code = y.class_code AND f.status = 'APPROVED' AND f.valid @> t.service_date) THEN 'Harga belum ada' END]
        WHEN t.status = 'DEPARTED' THEN ARRAY[fleet.block_reason(t.vehicle_id, t.service_date), CASE WHEN t.delay_min > ${LATE_MIN} THEN 'Terlambat ' || t.delay_min || ' menit' END,
          (SELECT 'Laporan driver: ' || left(i.description, 80) FROM ops.incident i WHERE i.trip_id = t.id AND i.status <> 'RESOLVED' ORDER BY i.at DESC LIMIT 1),
          CASE WHEN NOT EXISTS (SELECT 1 FROM ops.position_latest p WHERE p.vehicle_id = t.vehicle_id AND p.recorded_at > now() - interval '15 minutes') THEN 'Sinyal bus hilang' END]
        ELSE ARRAY[]::text[] END, NULL) AS problems
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id LEFT JOIN ops.trip_crew d ON d.trip_id = t.id AND d.active AND d.duty = 'DRIVER'
      WHERE ${inScope('r.branch_id', branchScope(c.user, 'trip.read'))} AND ${id ? sql`t.id = ${id}` : sql`(t.status = 'DEPARTED' OR (t.status IN ('SCHEDULED','BOARDING') AND t.depart_at BETWEEN now() - interval '1 day' AND now() + interval '3 days') OR (t.status IN ('ARRIVED','CANCELLED') AND t.arrive_at BETWEEN now() - interval '18 hours' AND now() + interval '1 day'))`}
        AND ${all([equals('r.branch_id', q.branchId), equals('r.service', q.service), l && sql`(t.code ILIKE ${l} OR r.name ILIKE ${l} OR v.code ILIKE ${l})`])}) z
      ORDER BY CASE WHEN z.status IN ('ARRIVED','CANCELLED') THEN -extract(epoch FROM z.depart_at) ELSE extract(epoch FROM z.depart_at) END, z.id`,
    )
  }
  private async cards(c: Ctx<any, any, any>, heads: Head[]): Promise<CardT[]> {
    if (!heads.length) return []
    const g = c.user.grants,
      inBranch = (perm: string, b: string) =>
        g.has(perm) && (g.get(perm) === null || g.get(perm)!.has(b))
    const maxHours = await num(c.trx, 'driver.max_hours_per_day'),
      warnDays = await num(c.trx, 'driver.licence_warn_days')
    type R = Omit<
      CardT,
      'group' | 'problems' | 'statusLabel' | 'serviceLabel' | 'can' | 'stops' | 'driverMaxHours'
    > & {
      branch_id: string
      stops: {
        seq: number
        name: string
        city: string
        kind: string
        lat: number | null
        lng: number | null
        offsetMin: number
        planAt: string
        at: string
        timezone: string
        skipped: boolean
        passed: boolean
      }[]
    }
    const list = await rows(
      c.trx,
      sql<R>`SELECT t.id, t.code, COALESCE(h.line_code, r.code) AS "routeCode", r.name AS route, r.service, r.branch_id, b.name AS branch, b.timezone, t.depart_at AS "departAt", t.arrive_at + make_interval(mins => t.delay_min) AS "arriveAt", t.delay_min AS "delayMinutes", t.status, y.body, y.name AS type, sc.name AS "className",
        v.id AS "vehicleId", v.code AS vehicle, v.plate_no AS "vehiclePlateNo", s.health_score AS "vehicleHealthScore", s.safety_grade AS "vehicleSafetyGrade",
        d.id AS "driverId", d.name AS driver, COALESCE(d.ok, false) AS "driverConfirmed", d.hours AS "driverHoursToday", d.licence_class AS "driverLicenceClass", d.licence_state AS "driverLicenceState",
        CASE WHEN t.group_id IS NULL THEN n.total ELSE y.capacity END AS "seatsTotal", CASE WHEN t.group_id IS NULL THEN k.n ELSE gu.n END AS "seatsFilled", CASE WHEN t.group_id IS NULL THEN n.free ELSE y.capacity - gu.n END AS "seatsLeft", k.amount AS sales, t.is_demo AS simulated,
        CASE t.status WHEN 'DEPARTED' THEN GREATEST(0, LEAST(99, round(100 * extract(epoch FROM now() - t.depart_at) / extract(epoch FROM t.arrive_at + make_interval(mins => t.delay_min) - t.depart_at))))::int WHEN 'ARRIVED' THEN 100 ELSE 0 END AS "progressPct",
        (SELECT jsonb_agg(jsonb_build_object('seq', x.seq, 'name', s2.name, 'city', s2.city, 'kind', s2.kind, 'lat', s2.lat, 'lng', s2.lng, 'offsetMin', x.offset_min, 'planAt', ${iso(sql`(t.depart_at + make_interval(mins => x.offset_min))`)}, 'timezone', s2.timezone, 'skipped', x.skipped, 'at', ${iso(ETA)}, 'passed', t.status = 'ARRIVED' OR (t.status = 'DEPARTED' AND (x.seq = 1 OR ${ETA} <= now()))) ORDER BY x.seq) FROM ops.trip_stop x JOIN network.stop s2 ON s2.id = x.stop_id WHERE x.trip_id = t.id) AS stops,
        (SELECT w.name FROM network.route_variant w WHERE w.id = t.variant_id) AS detour, (SELECT p.public_label FROM pricing.trip_price p WHERE p.trip_id = t.id) AS "priceNote", (SELECT jsonb_build_object('id', q.id, 'code', q.code, 'name', q.name) FROM ops.trip_group q WHERE q.id = t.group_id) AS convoy
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id LEFT JOIN network.route_path h ON h.route_id = r.id JOIN iam.branch b ON b.id = r.branch_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id LEFT JOIN maint.v_fleet_safety s ON s.id = v.id JOIN fleet.vehicle_type y ON y.id = COALESCE(v.type_id, t.vehicle_type_id) LEFT JOIN fleet.service_class sc ON sc.code = y.class_code
        LEFT JOIN LATERAL (SELECT w.id, u.full_name AS name, x.confirmed_at IS NOT NULL AS ok, ops.driver_hours(w.id, (now() AT TIME ZONE b.timezone)::date)::float8 AS hours, w.licence_class, CASE WHEN w.licence_expires_on < (now() AT TIME ZONE b.timezone)::date THEN 'EXPIRED' WHEN w.licence_expires_on < (now() AT TIME ZONE b.timezone)::date + ${warnDays}::int THEN 'SOON' ELSE 'OK' END AS licence_state FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user u ON u.id = w.user_id WHERE x.trip_id = t.id AND x.active AND x.duty = 'DRIVER') d ON true
        CROSS JOIN LATERAL (SELECT count(*)::int AS n, COALESCE(sum(price) FILTER (WHERE status <> 'HELD'), 0)::bigint AS amount FROM sales.ticket WHERE trip_id = t.id AND status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW')) k CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM ops.trip_guest WHERE trip_id = t.id) gu
        CROSS JOIN LATERAL ops.seat_count(t.id, 1, (SELECT max(seq) FROM network.route_stop WHERE route_id = r.id)) n
      WHERE t.id = ANY (${heads.map((h) => h.id)}::uuid[])`,
    )
    const by = new Map(list.map((x) => [x.id, x]))
    return heads.flatMap((h) => {
      const x = by.get(h.id)
      if (!x) return []
      const { branch_id: b, stops, ...t } = x,
        next = stops.findIndex((s) => !s.passed && !s.skipped),
        early = t.status === 'SCHEDULED' || t.status === 'BOARDING',
        live = early || t.status === 'DEPARTED',
        plan = inBranch('trip.assign', b)
      return [
        {
          ...t,
          driverMaxHours: maxHours,
          group: h.group,
          problems: h.problems,
          statusLabel: TRIP[t.status],
          serviceLabel: SERVICES[t.service],
          stops: stops.map(({ skipped, passed, ...s }, i) => {
            const state = skipped
              ? ('SKIPPED' as const)
              : passed
                ? ('PASSED' as const)
                : live && i === next
                  ? ('NEXT' as const)
                  : ('AHEAD' as const)
            return { ...s, state, stateLabel: HALT[state] }
          }),
          can: {
            route: plan && live,
            stops: plan && live && stops.length > 2,
            seats: plan && early && !t.convoy,
            price: inBranch('trip.price', b) && early && !t.convoy,
            delay: plan && live,
            driver: plan && live,
            vehicle: plan && live,
            extraBus: plan && early && !t.convoy,
            cancel: inBranch('trip.cancel', b) && live,
            manifest: inBranch('trip.operate', b) && t.status !== 'CANCELLED',
          },
        },
      ]
    })
  }
  @Get('trip-board')
  @Endpoint({
    op: 'tripBoard',
    access: { perm: ['trip.read'] },
    query: BoardQ,
    response: obj({
      serverTime: at,
      simulated: z.boolean(),
      branches: Branches,
      canCreate: z.boolean(),
      columns: z.array(
        obj({
          code: z.enum(keysOf(GROUP)),
          label: z.string(),
          count: z.int(),
          more: z.int(),
          items: z.array(Card),
        }),
      ),
      convoys: z.array(
        obj({
          id: uuid,
          code: z.string(),
          name: z.string(),
          route: z.string(),
          departAt: at,
          timezone: z.string(),
          buses: z.int(),
          passengers: z.int(),
          ready: z.boolean(),
        }),
      ),
    }),
  })
  async board(@C() c: Ctx<unknown, z.infer<typeof BoardQ>>) {
    const scope = branchScope(c.user, 'trip.read'),
      heads = await this.heads(c, c.query),
      size = c.query.group ? 60 : 6
    const shown = keysOf(GROUP)
      .map((g) => ({ g, of: heads.filter((h) => h.group === g) }))
      .filter((x) => !c.query.group || x.g === c.query.group)
    const cards = await this.cards(
      c,
      shown.flatMap((x) => x.of.slice(0, size)),
    )
    const convoys = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        name: string
        route: string
        departAt: string
        timezone: string
        buses: number
        passengers: number
        ready: boolean
      }>`SELECT g.id, g.code, g.name, min(r.name) AS route, min(t.depart_at) AS "departAt", b.timezone, count(*)::int AS buses, sum((SELECT count(*) FROM ops.trip_guest x WHERE x.trip_id = t.id))::int AS passengers,
        bool_and(EXISTS (SELECT 1 FROM ops.trip_crew x WHERE x.trip_id = t.id AND x.active AND x.duty = 'DRIVER')) AS ready
      FROM ops.trip_group g JOIN iam.branch b ON b.id = g.branch_id JOIN ops.trip t ON t.group_id = g.id AND t.status IN ('SCHEDULED','BOARDING','DEPARTED') JOIN network.route r ON r.id = t.route_id WHERE g.cancelled_at IS NULL AND ${inScope('g.branch_id', scope)} AND ${all([equals('g.branch_id', c.query.branchId)])} GROUP BY g.id, b.timezone ORDER BY min(t.depart_at) LIMIT 12`,
    )
    return {
      serverTime: new Date().toISOString(),
      simulated: cards.some((x) => x.simulated),
      branches: await branchOptions(c.trx, scope),
      canCreate: c.user.grants.has('trip.assign'),
      convoys,
      columns: keysOf(GROUP).map((code) => {
        const count = heads.filter((h) => h.group === code).length,
          items = cards.filter((x) => x.group === code)
        return { code, label: GROUP[code], count, more: count - items.length, items }
      }),
    }
  }

  // ===== satu perjalanan =====
  @Get('trips/:id')
  @Endpoint({
    op: 'getTrip',
    access: { perm: ['trip.read'] },
    params: idParams,
    response: obj({
      trip: Card,
      detours: z.array(
        obj({
          id: uuid,
          name: z.string(),
          distanceKm: z.int(),
          extraMinutes: z.int(),
          current: z.boolean(),
          startsAt: z.string(),
        }),
      ),
      mainKm: z.int().nullable(),
      halts: z.array(
        obj({
          seq: z.int(),
          name: z.string(),
          at,
          timezone: z.string(),
          up: z.int(),
          down: z.int(),
          skipped: z.boolean(),
          locked: z.string().nullable(),
        }),
      ),
      seatSelection: z.boolean(),
      seatsClosed: z.int(),
      seats: z.array(
        obj({
          deck: z.int(),
          row: z.int(),
          col: z.int(),
          kind: z.string(),
          no: z.string().nullable(),
          state: z.enum(['FREE', 'TAKEN', 'HELD', 'CLOSED', 'BROKEN']).nullable(),
        }),
      ),
      price: obj({
        kind: z.enum(['PERCENT', 'AMOUNT']),
        value: z.number(),
        label: z.string(),
      }).nullable(),
      fares: z.array(obj({ segment: z.string(), now: rupiah, floor: rupiah, ceiling: rupiah })),
      maxDelay: z.int(),
      extraBus: obj({ routeId: uuid, departLocal: z.string() }),
      guests: z.array(z.string()),
      capacity: z.int(),
      vehicleCheckedAt: at.nullable(),
      events: z.array(
        obj({ at, label: z.string(), actor: z.string(), reason: z.string().nullable() }),
      ),
    }),
  })
  async get(@C() c: Ctx) {
    const trip = (await this.cards(c, await this.heads(c, {}, c.params.id)))[0]
    if (!trip) throw new RcError('NOT_FOUND')
    const t = (await one(
      c.trx,
      sql<{
        route_id: string
        km: number | null
        closed: number
        variant_id: string | null
        seat_selection: boolean
        nx: number | null
        from: number
        last: number
        local: string
        capacity: number
      }>`SELECT t.route_id, r.distance_km AS km, t.seats_closed AS closed, t.variant_id, r.seat_selection, ops.next_seq(t.id) AS nx, t.variant_from AS "from", (SELECT max(seq) FROM network.route_stop WHERE route_id = r.id) AS last, to_char(t.depart_at AT TIME ZONE b.timezone, 'YYYY-MM-DD"T"HH24:MI') AS local, y.capacity
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id JOIN fleet.vehicle_type y ON y.id = COALESCE(v.type_id, t.vehicle_type_id) WHERE t.id = ${trip.id}`,
    ))!
    const detours = (
      await rows(
        c.trx,
        sql<{
          id: string
          name: string
          distanceKm: number
          extraMinutes: number
          startsAt: string
        }>`SELECT w.id, w.name, w.distance_km AS "distanceKm", w.extra_min[${t.last}::int] - w.extra_min[f.seq] AS "extraMinutes", s.name AS "startsAt"
      FROM network.route_variant w CROSS JOIN LATERAL (SELECT CASE WHEN w.id = ${t.variant_id}::uuid THEN ${t.from}::int ELSE COALESCE(${t.nx}::int, ${t.last}::int) END AS seq) f JOIN network.route_stop x ON x.route_id = w.route_id AND x.seq = f.seq JOIN network.stop s ON s.id = x.stop_id WHERE w.route_id = ${t.route_id} AND w.active ORDER BY w.name`,
      )
    )
      .map((w) => ({ ...w, current: w.id === t.variant_id }))
      .filter((w) => w.current || w.extraMinutes > 0)
    const people = await rows(
      c.trx,
      sql<{
        seq: number
        up: number
        down: number
      }>`SELECT x.seq, count(*) FILTER (WHERE k.from_seq = x.seq)::int AS up, count(*) FILTER (WHERE k.to_seq = x.seq)::int AS down FROM ops.trip_stop x LEFT JOIN sales.ticket k ON k.trip_id = x.trip_id AND k.status IN ${ACTIVE} AND x.seq IN (k.from_seq, k.to_seq) WHERE x.trip_id = ${trip.id} GROUP BY x.seq`,
    )
    const halts = trip.stops.map((s) => {
      const p = people.find((x) => x.seq === s.seq)!
      return {
        seq: s.seq,
        name: s.name,
        at: s.at,
        timezone: s.timezone,
        up: p.up,
        down: p.down,
        skipped: s.state === 'SKIPPED',
        locked:
          s.seq === 1
            ? 'Halte awal'
            : s.seq === t.last
              ? 'Halte akhir'
              : t.nx === null || s.seq < t.nx
                ? 'Sudah dilewati'
                : p.up + p.down > 0
                  ? `${p.up + p.down} penumpang di sini`
                  : null,
      }
    })
    const seats = t.seat_selection
      ? await rows(
          c.trx,
          sql<{
            deck: number
            row: number
            col: number
            kind: string
            no: string | null
            state: 'FREE' | 'TAKEN' | 'HELD' | 'CLOSED' | 'BROKEN' | null
          }>`SELECT s.deck, s.row_no AS row, s.col_no AS col, s.kind, s.seat_no AS no, CASE WHEN s.state = 'CLOSED' AND NOT EXISTS (SELECT 1 FROM ops.trip_seat_block b WHERE b.trip_id = ${trip.id} AND b.seat_no = s.seat_no) THEN 'BROKEN' ELSE s.state END AS state FROM ops.seat_state(${trip.id}, 1, ${t.last}) s ORDER BY 1, 2, 3`,
        )
      : []
    const events = (
      await rows(
        c.trx,
        sql<{
          at: string
          kind: string
          actor: string
          reason: string | null
        }>`SELECT e.at, e.kind, COALESCE(u.full_name, 'Sistem') AS actor, e.data ->> 'reason' AS reason FROM ops.trip_event e LEFT JOIN iam.app_user u ON u.id = e.by_user WHERE e.trip_id = ${trip.id} ORDER BY e.at DESC, e.id DESC LIMIT 30`,
      )
    ).map(({ kind, ...e }) => ({ ...e, label: EVENT[kind] ?? 'Catatan perjalanan' }))
    const checked = trip.vehicleId
      ? ((
          await one(
            c.trx,
            sql<{
              at: string
            }>`SELECT submitted_at AS at FROM maint.inspection WHERE vehicle_id = ${trip.vehicleId} AND submitted_at IS NOT NULL ORDER BY submitted_at DESC LIMIT 1`,
          )
        )?.at ?? null)
      : null
    return {
      trip,
      detours,
      mainKm: t.km,
      halts,
      seatSelection: t.seat_selection,
      seatsClosed: t.closed,
      seats,
      maxDelay: await num(c.trx, 'trip.max_delay_minutes'),
      extraBus: { routeId: t.route_id, departLocal: t.local },
      capacity: t.capacity,
      vehicleCheckedAt: checked,
      events,
      price:
        (await one(
          c.trx,
          sql<{
            kind: 'PERCENT' | 'AMOUNT'
            value: number
            label: string
          }>`SELECT kind, value::float8 AS value, public_label AS label FROM pricing.trip_price WHERE trip_id = ${trip.id}`,
        )) ?? null,
      fares: await rows(
        c.trx,
        sql<{
          segment: string
          now: number
          floor: number
          ceiling: number
        }>`SELECT sa.name || ' - ' || sb.name AS segment, q.total AS now, f.floor_amount AS floor, f.ceiling_amount AS ceiling ${this.segments(trip.id)}`,
      ),
      guests: (
        await rows(
          c.trx,
          sql<{
            name: string
          }>`SELECT name FROM ops.trip_guest WHERE trip_id = ${trip.id} ORDER BY no`,
        )
      ).map((x) => x.name),
    }
  }
  // Harga tiap ruas yang punya tarif, selalu lewat pricing.quote.
  private segments(id: string) {
    return sql`FROM ops.trip t JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id JOIN pricing.fare f ON f.route_id = t.route_id AND f.class_code = y.class_code AND f.status = 'APPROVED' AND f.valid @> t.service_date JOIN ops.trip_stop a ON a.trip_id = t.id AND a.stop_id = f.from_stop JOIN ops.trip_stop b ON b.trip_id = t.id AND b.stop_id = f.to_stop AND b.seq > a.seq
      JOIN network.stop sa ON sa.id = a.stop_id JOIN network.stop sb ON sb.id = b.stop_id CROSS JOIN LATERAL pricing.quote(t.id, a.seq, b.seq) q WHERE t.id = ${id} AND a.pickup AND b.dropoff ORDER BY a.seq, b.seq`
  }

  // ===== perubahan dan dampaknya =====
  private async lock(c: Ctx<any, any, any>, perm: string) {
    if (!c.user.grants.has(perm)) throw new RcError('FORBIDDEN')
    const t = await one(
      c.trx,
      sql<Row>`SELECT t.id, t.status, t.route_id, r.seat_selection, b.timezone AS tz, (SELECT max(seq) FROM network.route_stop WHERE route_id = r.id) AS last, t.vehicle_id, t.group_id FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id
      WHERE t.id = ${c.params.id} AND ${inScope('r.branch_id', branchScope(c.user, perm))} FOR UPDATE OF t`,
    )
    if (!t) throw new RcError('NOT_FOUND')
    return t
  }
  private event(c: Ctx<any, any, any>, trip: string, kind: string, data: object) {
    return sql`INSERT INTO ops.trip_event (trip_id, kind, by_user, data) VALUES (${trip}, ${kind}, ${c.userId}, ${JSON.stringify(data)}::jsonb)`.execute(
      c.trx,
    )
  }
  // Menulis perubahan. Semua larangan ada di trigger database; di sini hanya isinya yang berbeda yang ditulis.
  private async write(c: Ctx<any, any, any>, t: Row, x: ChangeT, why: string) {
    const trx = c.trx,
      now = (await one(
        trx,
        sql<{
          variant_id: string | null
          delay_min: number
          seats_closed: number
        }>`SELECT variant_id, delay_min, seats_closed FROM ops.trip WHERE id = ${t.id}`,
      ))!,
      none = () => {
        throw new RcError('STATE_INVALID')
      }
    if (!['SCHEDULED', 'BOARDING', 'DEPARTED'].includes(t.status)) none()
    if (t.group_id && (x.kind === 'SEATS' || x.kind === 'PRICE')) none()
    if (x.kind === 'ROUTE') {
      if (now.variant_id === x.variantId) none()
      await sql`UPDATE ops.trip SET variant_id = ${x.variantId} WHERE id = ${t.id}`.execute(trx)
    } else if (x.kind === 'DELAY') {
      if (now.delay_min === x.minutes) none()
      await sql`UPDATE ops.trip SET delay_min = ${x.minutes} WHERE id = ${t.id}`.execute(trx)
    } else if (x.kind === 'VEHICLE') {
      if (t.vehicle_id === x.vehicleId) none()
      if (!(await one(trx, sql`SELECT 1 FROM fleet.vehicle WHERE id = ${x.vehicleId}`)))
        throw new RcError('NOT_FOUND')
      await sql`UPDATE ops.trip SET vehicle_id = ${x.vehicleId}, delay_min = ${x.minutes ?? now.delay_min} WHERE id = ${t.id}`.execute(
        trx,
      )
    } else if (x.kind === 'DRIVER') {
      if (
        await one(
          trx,
          sql`SELECT 1 FROM ops.trip_crew WHERE trip_id = ${t.id} AND crew_id = ${x.driverId} AND active AND duty = 'DRIVER'`,
        )
      )
        none()
      const s = (await one(
        trx,
        sql<Slot>`SELECT CASE WHEN t.status = 'DEPARTED' THEN GREATEST(now(), t.depart_at) ELSE t.depart_at END AS "from", CASE WHEN t.status = 'DEPARTED' THEN GREATEST(t.arrive_at, now() + interval '1 hour') ELSE t.arrive_at END AS "to", b.timezone AS tz, r.branch_id AS branch, t.vehicle_id AS vehicle, t.status = 'DEPARTED' AS running FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id WHERE t.id = ${t.id}`,
      ))!
      await setDriver(c, t.id, s, x.driverId)
    } else if (x.kind === 'CANCEL') {
      await sql`UPDATE ops.trip SET status = 'CANCELLED' WHERE id = ${t.id}`.execute(trx)
    } else if (x.kind === 'STOPS') {
      const old = (
          await rows(
            trx,
            sql<{ seq: number }>`SELECT seq FROM ops.trip_stop_skip WHERE trip_id = ${t.id}`,
          )
        ).map((s) => s.seq),
        want = [...new Set(x.skip)],
        add = want.filter((s) => !old.includes(s)),
        drop = old.filter((s) => !want.includes(s))
      if (!add.length && !drop.length) none()
      if (drop.length)
        await sql`DELETE FROM ops.trip_stop_skip WHERE trip_id = ${t.id} AND seq = ANY (${drop}::int[])`.execute(
          trx,
        )
      if (add.length)
        await sql`INSERT INTO ops.trip_stop_skip (trip_id, seq, reason, by_user) SELECT ${t.id}, s, ${why}, ${c.userId} FROM unnest(${add}::int[]) s`.execute(
          trx,
        )
    } else if (x.kind === 'SEATS') {
      if (!t.seat_selection) {
        if (x.closed.length) throw new RcError('SEAT_INVALID')
        if (now.seats_closed === x.count) none()
        await sql`UPDATE ops.trip SET seats_closed = ${x.count} WHERE id = ${t.id}`.execute(trx)
      } else {
        const old = (
            await rows(
              trx,
              sql<{
                seat_no: string
              }>`SELECT seat_no FROM ops.trip_seat_block WHERE trip_id = ${t.id}`,
            )
          ).map((s) => s.seat_no),
          want = [...new Set(x.closed)]
        if (same(old, want)) none()
        const drop = old.filter((s) => !want.includes(s)),
          add = want.filter((s) => !old.includes(s))
        if (drop.length)
          await sql`DELETE FROM ops.trip_seat_block WHERE trip_id = ${t.id} AND seat_no = ANY (${drop}::text[])`.execute(
            trx,
          )
        if (add.length)
          await sql`INSERT INTO ops.trip_seat_block (trip_id, seat_no, reason, by_user) SELECT ${t.id}, s, ${why}, ${c.userId} FROM unnest(${add}::text[]) s`.execute(
            trx,
          )
      }
    } else if (x.mode === 'NONE') {
      if (
        !(await one(
          trx,
          sql`DELETE FROM pricing.trip_price WHERE trip_id = ${t.id} RETURNING trip_id`,
        ))
      )
        none()
    } else {
      if (!x.value) throw new RcError('BAD_REQUEST', { value: 'Isi besar perubahannya' })
      if (x.mode === 'PERCENT' && (x.value < -90 || x.value > 300))
        throw new RcError('BAD_REQUEST', { value: 'Antara -90 dan 300 persen' })
      await sql`INSERT INTO pricing.trip_price (trip_id, kind, value, public_label, reason, set_by) VALUES (${t.id}, ${x.mode}, ${x.value}, ${x.value > 0 ? 'Penyesuaian harga perjalanan ini' : 'Potongan harga perjalanan ini'}, ${why}, ${c.userId})
        ON CONFLICT (trip_id) DO UPDATE SET kind = EXCLUDED.kind, value = EXCLUDED.value, public_label = EXCLUDED.public_label, reason = EXCLUDED.reason, set_by = EXCLUDED.set_by, at = now()`.execute(
        trx,
      )
    }
    // Jalur, halte, atau bus berubah sebelum berangkat, atau busnya diganti di jalan: driver harus membaca dan mengonfirmasi lagi.
    if (
      ((x.kind === 'ROUTE' || x.kind === 'STOPS') && t.status !== 'DEPARTED') ||
      x.kind === 'VEHICLE'
    )
      await sql`UPDATE ops.trip_crew SET confirmed_at = NULL WHERE trip_id = ${t.id} AND active`.execute(
        trx,
      )
  }
  private driverOf(c: Ctx<any, any, any>, trip: string) {
    return one(
      c.trx,
      sql<{
        id: string
      }>`SELECT w.user_id AS id FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = ${trip} AND x.active AND x.duty = 'DRIVER'`,
    )
  }
  // Kabar untuk driver ditulis dari keadaan sesudah perubahan, jadi tidak bisa berbeda dari yang tersimpan.
  private async tell(
    c: Ctx<any, any, any>,
    t: Row,
    x: ChangeT,
    why: string,
    old: string | undefined,
  ) {
    if (x.kind === 'SEATS' || x.kind === 'PRICE') return
    const n = (await one(
      c.trx,
      sql<{
        code: string
        route: string
        bus: string | null
        detour: string | null
        start: string | null
        skipped: string | null
        delay: number
        hour: string
      }>`SELECT t.code, r.name AS route, v.code AS bus, w.name AS detour, (SELECT s.name FROM network.route_stop y JOIN network.stop s ON s.id = y.stop_id WHERE y.route_id = t.route_id AND y.seq = t.variant_from) AS start, (SELECT string_agg(s.name, ', ' ORDER BY y.seq) FROM ops.trip_stop y JOIN network.stop s ON s.id = y.stop_id WHERE y.trip_id = t.id AND y.skipped) AS skipped, t.delay_min AS delay, to_char(t.depart_at AT TIME ZONE ${t.tz}, 'DD/MM HH24:MI') AS hour
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id LEFT JOIN network.route_variant w ON w.id = t.variant_id WHERE t.id = ${t.id}`,
    ))!
    const late = n.delay ? `Mundur ${n.delay} menit dari jadwal.` : 'Kembali sesuai jadwal.',
      send = (kind: MessageKind, body: string, to: string | undefined) =>
        to
          ? tellDriver(c, {
              trip: t.id,
              driver: to,
              kind,
              body: `${body} Alasan: ${why}`,
              confirm: true,
            })
          : undefined
    if (x.kind === 'DRIVER') {
      await send('DRIVER', `Tugas ${n.route} diserahkan ke driver lain.`, old)
      await send(
        'DRIVER',
        `Tugas baru: ${n.route}, bus ${n.bus ?? 'belum ditentukan'}, berangkat ${n.hour}.`,
        (await this.driverOf(c, t.id))?.id,
      )
      return
    }
    await send(
      x.kind,
      x.kind === 'ROUTE'
        ? n.detour
          ? `Jalur diubah. Lewat ${n.detour} mulai ${n.start}.`
          : 'Kembali ke jalur utama.'
        : x.kind === 'STOPS'
          ? n.skipped
            ? `Tidak berhenti di ${n.skipped}.`
            : 'Berhenti di semua halte.'
          : x.kind === 'DELAY'
            ? late
            : x.kind === 'VEHICLE'
              ? `Bus diganti menjadi ${n.bus}.${x.meetingPoint ? ` Temui di ${x.meetingPoint}.` : ''} Periksa bus itu sebelum jalan.`
              : `Perjalanan ${n.route} dibatalkan.${t.status === 'DEPARTED' ? ' Berhenti di tempat aman dan tunggu kabar kantor.' : ''}`,
      old,
    )
  }
  private async facts(c: Ctx<any, any, any>, t: Row): Promise<Facts> {
    const h = (await one(
      c.trx,
      sql<{
        arrive: string
        free: number
      }>`SELECT t.arrive_at + make_interval(mins => t.delay_min) AS arrive, n.free FROM ops.trip t CROSS JOIN LATERAL ops.seat_count(t.id, 1, ${t.last}) n WHERE t.id = ${t.id}`,
    ))!
    return {
      ...h,
      stops: await rows(
        c.trx,
        sql<
          Facts['stops'][number]
        >`SELECT x.seq, s.name, ${ETA} AS at, x.skipped FROM ops.trip_stop x JOIN ops.trip t ON t.id = x.trip_id JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = ${t.id} ORDER BY x.seq`,
      ),
      prices: t.group_id
        ? []
        : await rows(
            c.trx,
            sql<
              Facts['prices'][number]
            >`SELECT sa.name || ' - ' || sb.name AS segment, q.total, (q.detail ->> 'capped')::boolean AS capped ${this.segments(t.id)}`,
          ),
    }
  }
  // Yang sudah telanjur memakai halte atau kursi itu, supaya admin tahu siapa yang harus diurus dulu.
  private async conflicts(c: Ctx<any, any, any>, t: Row, x: ChangeT) {
    if (x.kind === 'STOPS' && x.skip.length)
      return (
        await rows(
          c.trx,
          sql<{
            v: string
          }>`SELECT s.name || ': ' || count(*) || ' penumpang naik atau turun di sini' AS v FROM sales.ticket k JOIN network.route_stop r ON r.route_id = ${t.route_id} AND r.seq IN (k.from_seq, k.to_seq) JOIN network.stop s ON s.id = r.stop_id WHERE k.trip_id = ${t.id} AND k.status IN ${ACTIVE} AND r.seq = ANY (${x.skip}::int[]) GROUP BY s.name, r.seq ORDER BY r.seq`,
        )
      ).map((r) => r.v)
    if (x.kind === 'SEATS' && x.closed.length)
      return (
        await rows(
          c.trx,
          sql<{
            v: string
          }>`SELECT 'Kursi ' || k.seat_no || CASE WHEN bool_or(k.status = 'HELD') THEN ' sedang dipesan' ELSE ' terisi, pindahkan penumpangnya dulu' END AS v FROM sales.ticket k WHERE k.trip_id = ${t.id} AND k.status IN ${ACTIVE} AND k.seat_no = ANY (${x.closed}::text[]) GROUP BY k.seat_no ORDER BY length(k.seat_no), k.seat_no`,
        )
      ).map((r) => r.v)
    return []
  }
  // Bus dan driver yang tugas berikutnya tersenggol oleh jam tiba baru.
  private async clashes(c: Ctx<any, any, any>, t: Row) {
    return (
      await rows(
        c.trx,
        sql<{
          v: string
        }>`SELECT DISTINCT ON (z.who) z.who || ' punya perjalanan berikutnya ' || z.code || ' sebelum sempat tiba' AS v FROM (
        SELECT 'Bus' AS who, n.code, n.depart_at FROM ops.trip t JOIN ops.trip n ON n.vehicle_id = t.vehicle_id AND n.id <> t.id AND n.status IN ('SCHEDULED','BOARDING') AND n.depart_at + make_interval(mins => n.delay_min) >= t.depart_at AND n.depart_at + make_interval(mins => n.delay_min) < t.arrive_at + make_interval(mins => t.delay_min) WHERE t.id = ${t.id}
        UNION ALL SELECT 'Driver', n.code, n.depart_at FROM ops.trip t JOIN ops.trip_crew a ON a.trip_id = t.id AND a.active AND a.duty = 'DRIVER' JOIN ops.trip_crew b ON b.crew_id = a.crew_id AND b.active AND b.trip_id <> t.id JOIN ops.trip n ON n.id = b.trip_id AND n.status IN ('SCHEDULED','BOARDING') AND n.depart_at + make_interval(mins => n.delay_min) >= t.depart_at AND n.depart_at + make_interval(mins => n.delay_min) < t.arrive_at + make_interval(mins => t.delay_min) WHERE t.id = ${t.id}) z ORDER BY z.who, z.depart_at`,
      )
    ).map((r) => r.v)
  }
  // Dampak = perubahan yang sama dijalankan sungguhan, dibandingkan, lalu dibatalkan bila hanya melihat. Jadi angkanya tidak bisa berbeda dari hasil simpan.
  private async run(
    c: Ctx<any, any, any>,
    x: ChangeT,
    why: string,
    keep: boolean,
  ): Promise<z.infer<typeof Impact>> {
    const t = await this.lock(c, NEED[x.kind]),
      old = (await this.driverOf(c, t.id))?.id,
      before = await this.facts(c, t),
      notes = await this.conflicts(c, t, x)
    let blocked: string | null = null
    if (!keep) await sql`SAVEPOINT dampak`.execute(c.trx)
    try {
      await this.write(c, t, x, why)
      await this.tell(c, t, x, why, old)
    } catch (e) {
      const key = e instanceof RcError ? e.key : isPgError(e) ? rcFromPg(e) : null
      if (keep || !key || ['INTERNAL', 'BUSY', 'BAD_REQUEST'].includes(key)) throw e
      await sql`ROLLBACK TO SAVEPOINT dampak`.execute(c.trx)
      blocked =
        key === 'STATE_INVALID'
          ? 'Tidak ada yang berubah'
          : key === 'VEHICLE_BUSY' || key === 'CREW_BUSY'
            ? 'Bus atau driver ini sudah punya tugas lain di jam itu'
            : RC[key][2]
    }
    const after = blocked || x.kind === 'CANCEL' ? before : await this.facts(c, t),
      time = x.kind === 'ROUTE' || x.kind === 'DELAY' || x.kind === 'VEHICLE',
      warnings = time && !blocked ? await this.clashes(c, t) : []
    const n = (await one(
      c.trx,
      sql<{
        people: number
        buyers: number
        driver: boolean
      }>`SELECT (SELECT count(*) FROM sales.ticket WHERE trip_id = ${t.id} AND status IN ${ACTIVE})::int AS people, (SELECT count(DISTINCT b.customer_id) FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id JOIN ops.trip z ON z.id = k.trip_id WHERE k.trip_id = ${t.id} AND k.status IN ('ISSUED','BOARDED') AND k.to_seq >= COALESCE(z.cancelled_seq, 0))::int AS buyers, EXISTS (SELECT 1 FROM ops.trip_crew WHERE trip_id = ${t.id} AND active) AS driver`,
    ))!
    if (x.kind === 'CANCEL' && !blocked) {
      const f = (await one(
        c.trx,
        sql<{
          n: number
          total: number
        }>`SELECT count(*)::int AS n, COALESCE(sum(q.amount), 0)::bigint AS total FROM sales.ticket k CROSS JOIN LATERAL sales.refund_quote(k.id) q WHERE k.trip_id = ${t.id} AND k.status IN ('ISSUED','BOARDED') AND q.eligible`,
      ))!
      notes.push(
        f.n
          ? `${f.n} tiket berhak dana kembali, seluruhnya Rp${money.format(f.total)}`
          : 'Tidak ada tiket yang perlu dikembalikan dananya',
      )
      if (t.status === 'DEPARTED')
        warnings.push(
          'Bus sudah di jalan. Pastikan penumpang punya bus pengganti atau tempat menunggu yang aman',
        )
    }
    if (x.kind === 'VEHICLE' && !blocked) {
      notes.push('Nomor kursi penumpang tetap sama')
      if (t.status === 'DEPARTED')
        warnings.push(
          'Penumpang pindah bus di jalan. Driver diminta memeriksa bus pengganti sebelum jalan',
        )
    }
    if (x.kind === 'DRIVER' && !blocked && t.status === 'DEPARTED')
      warnings.push('Bus harus berhenti di tempat aman sampai driver pengganti tiba')
    if (!keep) {
      await sql`ROLLBACK TO SAVEPOINT dampak`.execute(c.trx)
    } else await this.event(c, t.id, EVENT_OF[x.kind], { ...x, reason: why })
    if (x.kind === 'PRICE' && n.people)
      notes.push(`${n.people} tiket yang sudah dipesan tetap memakai harga lama`)
    if (x.kind === 'PRICE' && after.prices.some((p) => p.capped))
      warnings.push('Harga dihentikan di batas tarif yang disahkan')
    if (x.kind === 'PRICE' && !after.prices.length)
      warnings.push('Rute dan kelas bus ini belum punya tarif, jadi tidak ada harga yang berubah')
    if (x.kind === 'ROUTE' && x.variantId)
      warnings.push('Pastikan jalannya boleh dan aman untuk bus sebesar ini')
    const shift = (s: Facts['stops'][number]) => {
      const a = after.stops.find((y) => y.seq === s.seq)!
      return {
        name: s.name,
        before: s.at,
        after: a.at,
        skipped: a.skipped,
        changed: a.at !== s.at || a.skipped !== s.skipped,
      }
    }
    return {
      blocked,
      notes,
      warnings,
      passengers: n.people,
      notified:
        blocked ||
        !(
          x.kind === 'ROUTE' ||
          x.kind === 'VEHICLE' ||
          x.kind === 'CANCEL' ||
          (x.kind === 'DELAY' && x.minutes > 0)
        )
          ? 0
          : n.buyers,
      driverMustConfirm: !blocked && n.driver && !['SEATS', 'PRICE', 'CANCEL'].includes(x.kind),
      timezone: t.tz,
      arriveBefore: before.arrive,
      arriveAfter: after.arrive,
      laterMinutes: Math.round((Date.parse(after.arrive) - Date.parse(before.arrive)) / 60_000),
      seatsBefore: before.free,
      seatsAfter: after.free,
      stops: before.stops
        .map(shift)
        .filter((s) => s.changed)
        .map(({ changed: _, ...s }) => s),
      prices: before.prices
        .map((p, i) => ({
          segment: p.segment,
          before: p.total,
          after: after.prices[i]?.total ?? p.total,
          capped: after.prices[i]?.capped ?? false,
        }))
        .filter((p) => p.before !== p.after || (x.kind === 'PRICE' && p.capped)),
    }
  }
  @Post('trips/:id/changes/preview')
  @Endpoint({
    op: 'previewTripChange',
    access: { perm: ['trip.assign', 'trip.price', 'trip.cancel'] },
    params: idParams,
    body: obj({ change: Change }),
    response: Impact,
  })
  preview(@C() c: Ctx<{ change: ChangeT }>) {
    return this.run(c, c.body.change, 'Lihat dampak', false)
  }
  @Post('trips/:id/changes')
  @Endpoint({
    op: 'changeTrip',
    access: { perm: ['trip.assign', 'trip.price', 'trip.cancel'] },
    idempotent: true,
    params: idParams,
    body: obj({ change: Change, reason }),
    response: Impact,
  })
  change(@C() c: Ctx<{ change: ChangeT; reason: string }>) {
    return this.run(c, c.body.change, c.body.reason, true)
  }

  // Penumpang pindah kursi = tiket baru dengan harga yang sama. Tiket lama tidak berlaku lagi.
  @Post('trips/:id/seat-moves')
  @Endpoint({
    op: 'moveSeat',
    access: { perm: ['trip.assign'] },
    idempotent: true,
    params: idParams,
    body: obj({
      fromSeat: z.string().regex(/^[\w-]{1,6}$/),
      toSeat: z.string().regex(/^[\w-]{1,6}$/),
      reason,
    }),
    response: obj({ moved: z.int(), notified: z.int() }),
  })
  async move(@C() c: Ctx<{ fromSeat: string; toSeat: string; reason: string }>) {
    const t = await this.lock(c, 'trip.assign'),
      b = c.body
    if (!['SCHEDULED', 'BOARDING'].includes(t.status) || b.fromSeat === b.toSeat)
      throw new RcError('STATE_INVALID')
    const r = await this.booking.moveSeat(c.trx, t.id, b.fromSeat, b.toSeat)
    await this.event(c, t.id, 'SEAT_MOVED', { from: b.fromSeat, to: b.toSeat, reason: b.reason })
    return r
  }

  // ===== rombongan =====
  private readonly groupView = async (c: Ctx<any, any, any>, id: string) => {
    const g = await one(
      c.trx,
      sql<{
        id: string
        code: string
        name: string
        branch: string
        cancelled: boolean
        createdBy: string
        charter: { code: string; id: string; customer: string; total: number | null } | null
      }>`SELECT g.id, g.code, g.name, b.name AS branch, g.cancelled_at IS NOT NULL AS cancelled, u.full_name AS "createdBy", CASE WHEN x.id IS NOT NULL THEN jsonb_build_object('id', x.id, 'code', x.code, 'customer', COALESCE(x.company, x.contact_name), 'total', (SELECT q.total FROM charter.quote q WHERE q.request_id = x.id AND q.status = 'APPROVED' ORDER BY q.version DESC LIMIT 1)) END AS charter
      FROM ops.trip_group g JOIN iam.branch b ON b.id = g.branch_id JOIN iam.app_user u ON u.id = g.created_by LEFT JOIN charter.request x ON x.id = g.charter_request_id WHERE g.id = ${id} AND ${inScope('g.branch_id', branchScope(c.user, 'trip.read'))}`,
    )
    if (!g) throw new RcError('NOT_FOUND')
    const ids = await rows(
        c.trx,
        sql<{ id: string }>`SELECT id FROM ops.trip WHERE group_id = ${id} ORDER BY code`,
      ),
      buses = (
        await Promise.all(ids.map(async (t) => this.cards(c, await this.heads(c, {}, t.id))))
      ).flat()
    return {
      ...g,
      passengers: buses.reduce((s, b) => s + b.seatsFilled, 0),
      seats: buses.reduce((s, b) => s + b.seatsTotal, 0),
      canManage: !g.cancelled && c.user.grants.has('trip.assign'),
      canCancel:
        !g.cancelled &&
        c.user.grants.has('trip.cancel') &&
        buses.some((b) => b.can.cancel) &&
        buses.every((b) => b.status !== 'DEPARTED' && b.status !== 'ARRIVED'),
      buses,
    }
  }
  @Get('trip-groups/:id')
  @Endpoint({
    op: 'getTripGroup',
    access: { perm: ['trip.read'] },
    params: idParams,
    response: obj({
      id: uuid,
      code: z.string(),
      name: z.string(),
      branch: z.string(),
      cancelled: z.boolean(),
      createdBy: z.string(),
      charter: obj({
        id: uuid,
        code: z.string(),
        customer: z.string(),
        total: rupiah.nullable(),
      }).nullable(),
      passengers: z.int(),
      seats: z.int(),
      canManage: z.boolean(),
      canCancel: z.boolean(),
      buses: z.array(Card),
    }),
  })
  group(@C() c: Ctx) {
    return this.groupView(c, c.params.id)
  }
  @Post('trips/:id/guests')
  @Endpoint({
    op: 'setTripGuests',
    access: { perm: ['trip.assign'] },
    params: idParams,
    body: obj({ names: z.array(text(80, 2)).max(100) }),
    response: obj({ count: z.int() }),
  })
  async guests(@C() c: Ctx<{ names: string[] }>) {
    const t = await this.lock(c, 'trip.assign')
    if (!t.group_id) throw new RcError('STATE_INVALID')
    await sql`DELETE FROM ops.trip_guest WHERE trip_id = ${t.id}`.execute(c.trx)
    await sql`INSERT INTO ops.trip_guest (trip_id, no, name) SELECT ${t.id}, n, name FROM unnest(${c.body.names}::text[]) WITH ORDINALITY x(name, n)`.execute(
      c.trx,
    )
    await this.event(c, t.id, 'GUESTS_CHANGED', { count: c.body.names.length })
    return { count: c.body.names.length }
  }
  @Post('trip-groups/:id/cancel')
  @Endpoint({
    op: 'cancelTripGroup',
    access: { perm: ['trip.cancel'] },
    params: idParams,
    body: obj({ reason }),
    response: obj({ cancelled: z.int() }),
  })
  async cancelGroup(@C() c: Ctx<{ reason: string }>) {
    const g = await one(
      c.trx,
      sql<{
        id: string
        cancelled_at: string | null
      }>`SELECT id, cancelled_at FROM ops.trip_group WHERE id = ${c.params.id} AND ${inScope('branch_id', branchScope(c.user, 'trip.cancel'))} FOR UPDATE`,
    )
    if (!g) throw new RcError('NOT_FOUND')
    // Satu bus saja yang sudah berangkat membuat rombongan tidak bisa dibatalkan sekaligus.
    if (
      g.cancelled_at ||
      (await one(
        c.trx,
        sql`SELECT 1 FROM ops.trip WHERE group_id = ${g.id} AND status IN ('DEPARTED','ARRIVED')`,
      ))
    )
      throw new RcError('STATE_INVALID')
    const done = await rows(
      c.trx,
      sql<{
        id: string
      }>`UPDATE ops.trip SET status = 'CANCELLED' WHERE group_id = ${g.id} AND status IN ('SCHEDULED','BOARDING') RETURNING id`,
    )
    for (const t of done) await this.event(c, t.id, 'CANCELLED', { reason: c.body.reason })
    await sql`UPDATE ops.trip_group SET cancelled_at = now() WHERE id = ${g.id}`.execute(c.trx)
    return { cancelled: done.length }
  }
}
