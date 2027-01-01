// Kelola data dasar: halte, rute, tarif, dan bus. Harga dan kelaikan tetap diputuskan database.
import { Controller, Get, Post, Put } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql, type Trx } from '../platform/db.js'
import {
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
  branchOptions,
  Branches,
  equals,
  freeText,
  keysOf,
  like,
  limit,
  Options,
  options,
  PageInfo,
  pageInfo,
  paging,
  SERVICES,
} from '../platform/table.js'
import { enc, encodePath } from '../live.js'
import { inScope } from './staff-fleet.js'

type AnyCtx = Ctx<any, any, any>
const STOPS = {
  TERMINAL: 'Terminal',
  POOL: 'Pool',
  STATION: 'Stasiun',
  AIRPORT: 'Bandara',
  REST_AREA: 'Rest area',
  PORT: 'Pelabuhan',
  BORDER: 'Perbatasan',
  STOP: 'Halte',
} as const
const FARE = {
  DRAFT: 'Draf',
  PENDING: 'Menunggu persetujuan',
  APPROVED: 'Berlaku',
  REJECTED: 'Ditolak',
  RETIRED: 'Berakhir',
} as const
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{1,39}$/)

const Stop = obj({
  id: uuid,
  code: z.string(),
  name: z.string(),
  kind: z.enum(keysOf(STOPS)),
  kindLabel: z.string(),
  city: z.string(),
  address: z.string().nullable(),
  timezone: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  active: z.boolean(),
  routeCount: z.int(),
})
const StopBody = obj({
  code,
  name: text(80, 3),
  kind: z.enum(keysOf(STOPS)),
  city: text(60, 2),
  address: text(200, 3).optional(),
  timezone: z.enum(['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura', 'Asia/Kuching', 'Asia/Dili']),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  active: z.boolean().default(true),
})
type StopInput = z.infer<typeof StopBody>

const RouteStop = obj({
  stopId: uuid,
  offsetMin: z.int().min(0).max(10_000),
  pickup: z.boolean(),
  dropoff: z.boolean(),
})
const Route = obj({
  id: uuid,
  code: z.string(),
  name: z.string(),
  service: z.enum(keysOf(SERVICES)),
  serviceLabel: z.string(),
  branchId: uuid,
  branch: z.string(),
  distanceKm: z.int().nullable(),
  seatSelection: z.boolean(),
  active: z.boolean(),
  stopCount: z.int(),
  minutes: z.int(),
  fareCount: z.int(),
  upcomingTrips: z.int(),
})
const RouteBody = obj({
  code,
  name: text(120, 3),
  service: z.enum(keysOf(SERVICES)),
  branchId: uuid,
  distanceKm: z.int().min(1).max(10_000).nullable(),
  seatSelection: z.boolean(),
  passportRequired: z.boolean().default(false),
  active: z.boolean().default(true),
  stops: z.array(RouteStop).min(2).max(60),
})
type RouteInput = z.infer<typeof RouteBody>

const Fare = obj({
  id: uuid,
  classCode: z.string(),
  className: z.string(),
  fromStopId: uuid,
  from: z.string(),
  toStopId: uuid,
  to: z.string(),
  amount: rupiah,
  floor: rupiah,
  ceiling: rupiah,
  validFrom: z.iso.date(),
  validTo: z.iso.date().nullable(),
  status: z.enum(keysOf(FARE)),
  statusLabel: z.string(),
  createdBy: z.string(),
  canDecide: z.boolean(),
})
const FareBody = obj({
  classCode: z.string().max(20),
  fromStopId: uuid,
  toStopId: uuid,
  amount: z.int().min(1000).max(100_000_000),
  floor: z.int().min(1000).max(100_000_000),
  ceiling: z.int().min(1000).max(100_000_000),
  validFrom: z.iso.date(),
  validTo: z.iso.date().nullable(),
}).refine((f) => f.floor <= f.amount && f.amount <= f.ceiling, { path: ['amount'] })
type FareInput = z.infer<typeof FareBody>
const RouteDetail = obj({
  route: Route,
  passportRequired: z.boolean(),
  stopsLocked: z.boolean(),
  canEdit: z.boolean(),
  canDraftFare: z.boolean(),
  stops: z.array(
    RouteStop.extend({ seq: z.int(), code: z.string(), name: z.string(), city: z.string() }),
  ),
  fares: z.array(Fare),
  classes: Options,
})
const Query = obj({
  q: freeText,
  branchId: uuid.optional(),
  service: z.enum(keysOf(SERVICES)).optional(),
  ...paging,
})
type ListQuery = z.infer<typeof Query>
const READ = ['network.write', 'trip.assign', 'price.draft']

// fungsi untuk menggambar garis lurus antar halte bila jalur jalannya belum dihitung
async function straightPath(trx: Trx, routeId: string) {
  const stops = await rows(
    trx,
    sql<{
      lat: number | null
      lng: number | null
      minute: number
    }>`SELECT s.lat, s.lng, x.offset_min AS minute
      FROM network.route_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.route_id = ${routeId} ORDER BY x.seq`,
  )
  if (stops.some((s) => s.lat === null || s.lng === null)) return
  const line = (await one(
    trx,
    sql<{
      n: number
    }>`SELECT COALESCE(max(substr(line_code, 2)::int), 99) + 1 AS n FROM network.route_path WHERE line_code LIKE 'Z%'`,
  ))!.n
  const secs = stops.map((s, i) => enc((s.minute - (stops[i - 1]?.minute ?? 0)) * 60)).join('')
  await sql`INSERT INTO network.route_path (route_id, line_code, color, path, secs, points, stop_idx, source)
    VALUES (${routeId}, ${`Z${Math.max(line, 100)}`}, '#0a66c2', ${encodePath(stops.map((s) => [s.lat!, s.lng!]))}, ${secs}, ${stops.length}, ${stops.map((_, i) => i)}::int[], 'Garis lurus antar halte')`.execute(
    trx,
  )
}

@Controller('staff/v1/network')
export class StaffNetworkController {
  private async stopList(c: AnyCtx, q: Partial<ListQuery>, id?: string) {
    const l = q.q && like(q.q)
    const list = await rows(
      c.trx,
      sql<Omit<z.infer<typeof Stop>, 'kindLabel'> & { total: number }>`
        SELECT s.id, s.code, s.name, s.kind, s.city, s.address, s.timezone, s.lat, s.lng, s.active,
          (SELECT count(*)::int FROM network.route_stop x JOIN network.route r ON r.id = x.route_id AND r.active WHERE x.stop_id = s.id) AS "routeCount", count(*) OVER ()::int AS total
        FROM network.stop s WHERE ${all([equals('s.id', id), l && sql`(s.name ILIKE ${l} OR s.city ILIKE ${l} OR s.code ILIKE ${l})`])}
        ORDER BY s.active DESC, s.city, s.name ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
    )
    return {
      total: list[0]?.total ?? 0,
      items: list.map(({ total: _, ...s }) => ({ ...s, kindLabel: STOPS[s.kind] })),
    }
  }

  @Get('stops')
  @Endpoint({
    op: 'listStops',
    access: { perm: READ },
    query: obj({ q: freeText, ...paging }),
    response: obj({ page: PageInfo, canEdit: z.boolean(), kinds: Options, items: z.array(Stop) }),
  })
  async stops(@C() c: Ctx<unknown, ListQuery>) {
    const { total, items } = await this.stopList(c, c.query)
    return {
      page: pageInfo(c.query, total),
      canEdit: c.user.grants.has('network.write'),
      kinds: options(STOPS),
      items,
    }
  }

  @Post('stops')
  @Endpoint({
    op: 'createStop',
    access: { perm: ['network.write'] },
    status: 201,
    body: StopBody,
    response: Stop,
  })
  async createStop(@C() c: Ctx<StopInput>) {
    const b = c.body
    const row = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO network.stop (code, name, kind, city, address, timezone, lat, lng, active)
        VALUES (${b.code}, ${b.name}, ${b.kind}, ${b.city}, ${b.address ?? null}, ${b.timezone}, ${b.lat}, ${b.lng}, ${b.active}) RETURNING id`,
    )
    return (await this.stopList(c, {}, row!.id)).items[0]
  }

  @Get('stops/:id')
  @Endpoint({
    op: 'getStop',
    access: { perm: ['network.write'] },
    params: idParams,
    response: Stop,
  })
  async stop(@C() c: Ctx) {
    const item = (await this.stopList(c, {}, c.params.id)).items[0]
    if (!item) throw new RcError('NOT_FOUND')
    return item
  }

  @Put('stops/:id')
  @Endpoint({
    op: 'updateStop',
    access: { perm: ['network.write'] },
    params: idParams,
    body: StopBody,
    response: Stop,
  })
  async updateStop(@C() c: Ctx<StopInput>) {
    const b = c.body
    const before = (await this.stopList(c, {}, c.params.id)).items[0]
    if (!before) throw new RcError('NOT_FOUND')
    if (!b.active && before.routeCount > 0)
      throw new RcError('BAD_REQUEST', { active: 'Halte masih dipakai rute' })
    await sql`UPDATE network.stop SET code = ${b.code}, name = ${b.name}, kind = ${b.kind}, city = ${b.city}, address = ${b.address ?? null},
      timezone = ${b.timezone}, lat = ${b.lat}, lng = ${b.lng}, active = ${b.active} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return (await this.stopList(c, {}, c.params.id)).items[0]
  }

  private async routeList(c: AnyCtx, q: Partial<ListQuery>, id?: string) {
    const l = q.q && like(q.q)
    const list = await rows(
      c.trx,
      sql<Omit<z.infer<typeof Route>, 'serviceLabel'> & { total: number }>`
        SELECT r.id, r.code, r.name, r.service, r.branch_id AS "branchId", b.name AS branch, r.distance_km AS "distanceKm", r.seat_selection AS "seatSelection", r.active,
          x.n AS "stopCount", x.m AS minutes, (SELECT count(*)::int FROM pricing.fare f WHERE f.route_id = r.id AND f.status = 'APPROVED' AND (upper(f.valid) IS NULL OR upper(f.valid) > current_date)) AS "fareCount",
          (SELECT count(*)::int FROM ops.trip t WHERE t.route_id = r.id AND t.status = 'SCHEDULED' AND t.depart_at > now()) AS "upcomingTrips", count(*) OVER ()::int AS total
        FROM network.route r JOIN iam.branch b ON b.id = r.branch_id
          CROSS JOIN LATERAL (SELECT count(*)::int AS n, COALESCE(max(offset_min), 0)::int AS m FROM network.route_stop WHERE route_id = r.id) x
        WHERE ${inScope('r.branch_id', branchScope(c.user, ...READ))} AND ${all([
          equals('r.id', id),
          equals('r.branch_id', q.branchId),
          equals('r.service', q.service),
          l && sql`(r.name ILIKE ${l} OR r.code ILIKE ${l})`,
        ])}
        ORDER BY r.active DESC, r.name, r.code ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
    )
    return {
      total: list[0]?.total ?? 0,
      items: list.map(({ total: _, ...r }) => ({ ...r, serviceLabel: SERVICES[r.service] })),
    }
  }

  @Get('routes')
  @Endpoint({
    op: 'listNetworkRoutes',
    access: { perm: READ },
    query: Query,
    response: obj({
      page: PageInfo,
      canEdit: z.boolean(),
      branches: Branches,
      services: Options,
      items: z.array(Route),
    }),
  })
  async routes(@C() c: Ctx<unknown, ListQuery>) {
    const { total, items } = await this.routeList(c, c.query)
    return {
      page: pageInfo(c.query, total),
      canEdit: c.user.grants.has('network.write'),
      branches: await branchOptions(c.trx, branchScope(c.user, ...READ)),
      services: options(SERVICES),
      items,
    }
  }

  private async detail(c: AnyCtx, id: string): Promise<z.infer<typeof RouteDetail>> {
    const route = (await this.routeList(c, {}, id)).items[0]
    if (!route) throw new RcError('NOT_FOUND')
    const extra = (await one(
      c.trx,
      sql<{
        passport: boolean
        locked: boolean
      }>`SELECT passport_required AS passport, EXISTS (SELECT 1 FROM ops.trip WHERE route_id = r.id) AS locked FROM network.route r WHERE id = ${id}`,
    ))!
    const fares = await rows(
      c.trx,
      sql<Omit<z.infer<typeof Fare>, 'statusLabel' | 'canDecide'> & { owner: string }>`
        SELECT f.id, f.class_code AS "classCode", k.name AS "className", f.from_stop AS "fromStopId", a.name AS "from", f.to_stop AS "toStopId", b.name AS "to", f.amount, f.floor_amount AS floor,
          f.ceiling_amount AS ceiling, lower(f.valid) AS "validFrom", (upper(f.valid) - 1) AS "validTo", f.status, u.full_name AS "createdBy", f.created_by AS owner
        FROM pricing.fare f JOIN fleet.service_class k ON k.code = f.class_code JOIN network.stop a ON a.id = f.from_stop JOIN network.stop b ON b.id = f.to_stop JOIN iam.app_user u ON u.id = f.created_by
        WHERE f.route_id = ${id} ORDER BY (f.status = 'PENDING') DESC, (f.status = 'APPROVED') DESC, k.rank, lower(f.valid) DESC LIMIT 200`,
    )
    return {
      route,
      passportRequired: extra.passport,
      stopsLocked: extra.locked,
      canEdit: this.inBranch(c, 'network.write', route.branchId),
      canDraftFare: this.inBranch(c, 'price.draft', route.branchId),
      stops: await rows(
        c.trx,
        sql<
          z.infer<typeof RouteDetail>['stops'][number]
        >`SELECT x.seq, x.stop_id AS "stopId", x.offset_min AS "offsetMin", x.pickup, x.dropoff, s.code, s.name, s.city
          FROM network.route_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.route_id = ${id} ORDER BY x.seq`,
      ),
      fares: fares.map(({ owner, ...f }) => ({
        ...f,
        statusLabel: FARE[f.status],
        canDecide:
          f.status === 'PENDING' &&
          this.inBranch(c, 'price.approve', route.branchId) &&
          mayDecide(c, owner),
      })),
      classes: await rows(
        c.trx,
        sql<{
          code: string
          label: string
        }>`SELECT code, name AS label FROM fleet.service_class ORDER BY rank, name`,
      ),
    }
  }

  private inBranch(c: AnyCtx, perm: string, branch: string) {
    const scope = c.user.grants.get(perm)
    return scope === null || !!scope?.has(branch)
  }

  // fungsi untuk memeriksa urutan halte dan wewenang cabang sebelum rute disimpan
  private async checkRoute(c: AnyCtx, b: RouteInput) {
    if (!this.inBranch(c, 'network.write', b.branchId))
      throw new RcError('BAD_REQUEST', { branchId: 'Cabang tidak dikenal' })
    const ids = b.stops.map((s) => s.stopId)
    if (new Set(ids).size !== ids.length)
      throw new RcError('BAD_REQUEST', { stops: 'Halte tidak boleh berulang' })
    const ordered = b.stops.every((s, i) =>
      i === 0 ? s.offsetMin === 0 : s.offsetMin > b.stops[i - 1]!.offsetMin,
    )
    if (!ordered) throw new RcError('BAD_REQUEST', { stops: 'Waktu tiba harus berurutan' })
    const known = await one(
      c.trx,
      sql<{
        n: number
      }>`SELECT count(*)::int AS n FROM network.stop WHERE active AND id = ANY (${ids}::uuid[])`,
    )
    if (known!.n !== ids.length)
      throw new RcError('BAD_REQUEST', { stops: 'Ada halte yang tidak aktif' })
  }

  private async saveStops(trx: Trx, id: string, stops: RouteInput['stops']) {
    await sql`DELETE FROM network.route_path WHERE route_id = ${id}`.execute(trx)
    await sql`DELETE FROM network.route_stop WHERE route_id = ${id}`.execute(trx)
    await sql`INSERT INTO network.route_stop (route_id, seq, stop_id, offset_min, pickup, dropoff)
      SELECT ${id}, x.seq, x.stop, x.minute, x.pickup, x.dropoff
      FROM jsonb_to_recordset(${JSON.stringify(stops.map((s, i) => ({ seq: i + 1, stop: s.stopId, minute: s.offsetMin, pickup: s.pickup, dropoff: s.dropoff })))}::jsonb)
        x(seq int, stop uuid, minute int, pickup boolean, dropoff boolean)`.execute(trx)
    await straightPath(trx, id)
  }

  @Get('routes/:id')
  @Endpoint({
    op: 'getNetworkRoute',
    access: { perm: READ },
    params: idParams,
    response: RouteDetail,
  })
  route(@C() c: Ctx) {
    return this.detail(c, c.params.id)
  }

  @Post('routes')
  @Endpoint({
    op: 'createRoute',
    access: { perm: ['network.write'] },
    status: 201,
    body: RouteBody,
    response: RouteDetail,
  })
  async createRoute(@C() c: Ctx<RouteInput>) {
    const b = c.body
    await this.checkRoute(c, b)
    const row = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO network.route (code, name, service, branch_id, distance_km, seat_selection, passport_required, active)
        VALUES (${b.code}, ${b.name}, ${b.service}, ${b.branchId}, ${b.distanceKm}, ${b.seatSelection}, ${b.passportRequired}, ${b.active}) RETURNING id`,
    )
    await this.saveStops(c.trx, row!.id, b.stops)
    return this.detail(c, row!.id)
  }

  // fungsi untuk mengubah rute; urutan halte hanya disentuh bila memang berbeda
  @Put('routes/:id')
  @Endpoint({
    op: 'updateRoute',
    access: { perm: ['network.write'] },
    params: idParams,
    body: RouteBody,
    response: RouteDetail,
  })
  async updateRoute(@C() c: Ctx<RouteInput>) {
    const b = c.body
    const before = await this.detail(c, c.params.id)
    if (!before.canEdit) throw new RcError('NOT_FOUND')
    await this.checkRoute(c, b)
    const plain = (s: RouteInput['stops'][number]) =>
      [s.stopId, s.offsetMin, s.pickup, s.dropoff].join()
    const changed = before.stops.map(plain).join('|') !== b.stops.map(plain).join('|')
    if (changed && before.stopsLocked) throw new RcError('LOCKED')
    if (!b.active && before.route.upcomingTrips > 0)
      throw new RcError('BAD_REQUEST', { active: 'Rute masih punya jadwal' })
    await sql`UPDATE network.route SET code = ${b.code}, name = ${b.name}, service = ${b.service}, branch_id = ${b.branchId}, distance_km = ${b.distanceKm},
      seat_selection = ${b.seatSelection}, passport_required = ${b.passportRequired}, active = ${b.active} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    if (changed) await this.saveStops(c.trx, c.params.id, b.stops)
    return this.detail(c, c.params.id)
  }

  // fungsi untuk mengajukan tarif; baru dipakai menjual setelah disahkan
  @Post('routes/:id/fares')
  @Endpoint({
    op: 'draftFare',
    access: { perm: ['price.draft'] },
    status: 201,
    params: idParams,
    body: FareBody,
    response: RouteDetail,
  })
  async draftFare(@C() c: Ctx<FareInput>) {
    const b = c.body
    const d = await this.detail(c, c.params.id)
    if (!d.canDraftFare) throw new RcError('NOT_FOUND')
    const from = d.stops.find((s) => s.stopId === b.fromStopId)
    const to = d.stops.find((s) => s.stopId === b.toStopId)
    if (!from || !to || from.seq >= to.seq) throw new RcError('STOP_INVALID')
    if (!d.classes.some((k) => k.code === b.classCode))
      throw new RcError('BAD_REQUEST', { classCode: 'Kelas tidak dikenal' })
    if (b.validTo && b.validTo < b.validFrom)
      throw new RcError('BAD_REQUEST', { validTo: 'Harus setelah tanggal mulai' })
    await sql`INSERT INTO pricing.fare (route_id, class_code, from_stop, to_stop, amount, floor_amount, ceiling_amount, valid, status, created_by)
      VALUES (${c.params.id}, ${b.classCode}, ${b.fromStopId}, ${b.toStopId}, ${b.amount}, ${b.floor}, ${b.ceiling},
        daterange(${b.validFrom}::date, ${b.validTo}::date, '[]'), 'PENDING', ${c.userId})`.execute(
      c.trx,
    )
    return this.detail(c, c.params.id)
  }

  // fungsi untuk mengesahkan tarif; tarif lama pada ruas dan kelas yang sama diakhiri sehari sebelumnya
  @Post('fares/:id/decision')
  @Endpoint({
    op: 'decideFare',
    access: { perm: ['price.approve'] },
    params: idParams,
    body: obj({ approve: z.boolean() }),
    response: RouteDetail,
  })
  async decideFare(@C() c: Ctx<{ approve: boolean }>) {
    const f = await one(
      c.trx,
      sql<{
        route_id: string
        status: string
        created_by: string
      }>`SELECT f.route_id, f.status, f.created_by FROM pricing.fare f JOIN network.route r ON r.id = f.route_id
        WHERE f.id = ${c.params.id} AND ${inScope('r.branch_id', branchScope(c.user, 'price.approve'))} FOR UPDATE OF f`,
    )
    if (!f) throw new RcError('NOT_FOUND')
    if (f.status !== 'PENDING') throw new RcError('STATE_INVALID')
    if (!mayDecide(c, f.created_by)) throw new RcError('SELF_APPROVAL')
    await sql`UPDATE pricing.fare SET status = ${c.body.approve ? 'APPROVED' : 'REJECTED'}, approved_by = ${c.body.approve ? c.userId : null} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return this.detail(c, f.route_id)
  }

  @Post('fares/:id/retire')
  @Endpoint({
    op: 'retireFare',
    access: { perm: ['price.approve'] },
    params: idParams,
    body: obj({}),
    response: RouteDetail,
  })
  async retireFare(@C() c: Ctx) {
    const f = await one(
      c.trx,
      sql<{ route_id: string }>`UPDATE pricing.fare f SET status = 'RETIRED' FROM network.route r
        WHERE r.id = f.route_id AND f.id = ${c.params.id} AND f.status = 'APPROVED' AND ${inScope('r.branch_id', branchScope(c.user, 'price.approve'))} RETURNING f.route_id`,
    )
    if (!f) throw new RcError('NOT_FOUND')
    return this.detail(c, f.route_id)
  }
}

const FUEL = { DIESEL: 'Diesel', EV: 'Listrik', HYBRID: 'Hibrida', CNG: 'Gas (CNG)' } as const
const DOCS = {
  STNK: 'STNK',
  BLUE: 'Uji berkala',
  KPS: 'Kartu Pengawasan',
  INSURANCE: 'Asuransi',
} as const
const PARTS = {
  TIRE: 'Ban',
  BRAKE: 'Rem',
  ENGINE: 'Mesin',
  STEERING: 'Kemudi',
  SUSPENSION: 'Suspensi',
  ELECTRICAL: 'Kelistrikan',
  SAFETY: 'Keselamatan',
  BODY: 'Bodi dan kabin',
  OTHER: 'Lainnya',
} as const
const optional = (max: number) => text(max, 2).optional()
const VehicleBody = obj({
  code,
  plateNo: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{1,2} \d{1,4} [A-Z]{1,3}$/),
  typeId: uuid,
  branchId: uuid,
  yearMade: z.int().min(1990).max(2100),
  odometerKm: z.int().min(0).max(5_000_000),
  fuelType: z.enum(keysOf(FUEL)).default('DIESEL'),
  chassisNo: optional(40),
  engineNo: optional(40),
  gpsDeviceId: optional(40),
  chassisBrand: optional(60),
  chassisModel: optional(60),
  bodyBuilder: optional(60),
})
type VehicleInput = z.infer<typeof VehicleBody>
const DocBody = obj({
  kind: z.enum(keysOf(DOCS)),
  number: text(60, 3),
  issuedOn: z.iso.date(),
  expiresOn: z.iso.date(),
})
const Part = obj({
  category: z.enum(keysOf(PARTS)),
  position: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_]{2,40}$/),
  name: text(80, 2),
  brand: text(60, 2),
  partNumber: text(60, 2),
  specSize: text(80, 1),
  installedOn: z.iso.date(),
  installedKm: z.int().min(0),
  maxLifeKm: z.int().min(1).max(2_000_000).optional(),
  maxLifeDays: z.int().min(1).max(10_000).optional(),
  measured: z.number().min(0).max(100_000).optional(),
  unit: text(20, 1).optional(),
  minSafe: z.number().min(0).max(100_000).optional(),
})
const VehicleForm = obj({
  id: uuid,
  code: z.string(),
  plateNo: z.string(),
  typeId: uuid,
  branchId: uuid,
  yearMade: z.int(),
  odometerKm: z.int(),
  fuelType: z.enum(keysOf(FUEL)),
  chassisNo: z.string().nullable(),
  engineNo: z.string().nullable(),
  gpsDeviceId: z.string().nullable(),
  chassisBrand: z.string().nullable(),
  chassisModel: z.string().nullable(),
  bodyBuilder: z.string().nullable(),
  readyReason: z.string().nullable(),
})

@Controller('staff/v1/fleet')
export class StaffVehicleController {
  private async form(c: AnyCtx, id: string) {
    const v = await one(
      c.trx,
      sql`SELECT v.id, v.code, v.plate_no AS "plateNo", v.type_id AS "typeId", v.branch_id AS "branchId", v.year_made AS "yearMade", v.odometer_km AS "odometerKm", v.fuel_type AS "fuelType",
          v.chassis_no AS "chassisNo", v.engine_no AS "engineNo", v.gps_device_id AS "gpsDeviceId", v.chassis_brand AS "chassisBrand", v.chassis_model AS "chassisModel", v.body_builder AS "bodyBuilder",
          fleet.block_reason(v.id, current_date) AS "readyReason"
        FROM fleet.vehicle v WHERE v.id = ${id} AND ${inScope('v.branch_id', branchScope(c.user, 'fleet.write'))}`,
    )
    if (!v) throw new RcError('NOT_FOUND')
    return v
  }

  private async checkPlace(c: AnyCtx, b: VehicleInput) {
    const branches = await branchOptions(c.trx, branchScope(c.user, 'fleet.write'))
    if (!branches.some((x) => x.id === b.branchId))
      throw new RcError('BAD_REQUEST', { branchId: 'Cabang tidak dikenal' })
    if (!(await one(c.trx, sql`SELECT 1 FROM fleet.vehicle_type WHERE id = ${b.typeId}`)))
      throw new RcError('BAD_REQUEST', { typeId: 'Jenis bus tidak dikenal' })
  }

  @Get('form-options')
  @Endpoint({
    op: 'vehicleFormOptions',
    access: { perm: ['fleet.write'] },
    response: obj({
      branches: Branches,
      types: z.array(
        obj({ id: uuid, name: z.string(), className: z.string().nullable(), capacity: z.int() }),
      ),
      fuels: Options,
      documents: Options,
      categories: Options,
    }),
  })
  async options(@C() c: Ctx) {
    return {
      branches: await branchOptions(c.trx, branchScope(c.user, 'fleet.write')),
      types: await rows(
        c.trx,
        sql<{
          id: string
          name: string
          className: string | null
          capacity: number
        }>`SELECT y.id, y.name, k.name AS "className", y.capacity FROM fleet.vehicle_type y LEFT JOIN fleet.service_class k ON k.code = y.class_code ORDER BY y.capacity DESC, y.name`,
      ),
      fuels: options(FUEL),
      documents: options(DOCS),
      categories: options(PARTS),
    }
  }

  // fungsi untuk mendaftarkan bus; belum bisa dijadwalkan sampai dokumen wajibnya lengkap
  @Post('vehicles')
  @Endpoint({
    op: 'createVehicle',
    access: { perm: ['fleet.write'] },
    status: 201,
    body: VehicleBody.extend({ documents: z.array(DocBody).max(4).default([]) }),
    response: VehicleForm,
  })
  async create(@C() c: Ctx<VehicleInput & { documents: z.infer<typeof DocBody>[] }>) {
    const b = c.body
    await this.checkPlace(c, b)
    const row = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO fleet.vehicle (code, plate_no, type_id, branch_id, year_made, odometer_km, fuel_type, chassis_no, engine_no, gps_device_id, chassis_brand, chassis_model, body_builder, commissioned_on)
        VALUES (${b.code}, ${b.plateNo}, ${b.typeId}, ${b.branchId}, ${b.yearMade}, ${b.odometerKm}, ${b.fuelType}, ${b.chassisNo ?? null}, ${b.engineNo ?? null}, ${b.gpsDeviceId ?? null},
          ${b.chassisBrand ?? null}, ${b.chassisModel ?? null}, ${b.bodyBuilder ?? null}, current_date) RETURNING id`,
    )
    for (const d of b.documents) {
      if (d.expiresOn <= d.issuedOn)
        throw new RcError('BAD_REQUEST', { documents: 'Tanggal habis harus setelah terbit' })
      await sql`INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on) VALUES (${row!.id}, ${d.kind}, ${d.number}, ${d.issuedOn}, ${d.expiresOn})`.execute(
        c.trx,
      )
    }
    return this.form(c, row!.id)
  }

  @Get('vehicles/:id')
  @Endpoint({
    op: 'getVehicleForm',
    access: { perm: ['fleet.write'] },
    params: idParams,
    response: VehicleForm,
  })
  get(@C() c: Ctx) {
    return this.form(c, c.params.id)
  }

  // fungsi untuk mengubah data bus; pindah cabang, KM, dan pensiun lewat tindakan bus supaya ada alasannya
  @Put('vehicles/:id')
  @Endpoint({
    op: 'updateVehicle',
    access: { perm: ['fleet.write'] },
    params: idParams,
    body: VehicleBody,
    response: VehicleForm,
  })
  async update(@C() c: Ctx<VehicleInput>) {
    const b = c.body
    const before = (await this.form(c, c.params.id)) as z.infer<typeof VehicleForm>
    await this.checkPlace(c, b)
    if (b.branchId !== before.branchId)
      throw new RcError('BAD_REQUEST', { branchId: 'Pakai tindakan Pindah cabang' })
    if (b.odometerKm !== before.odometerKm)
      throw new RcError('BAD_REQUEST', { odometerKm: 'KM berubah lewat pemeriksaan' })
    const busy =
      b.typeId !== before.typeId &&
      (await one(
        c.trx,
        sql`SELECT 1 FROM ops.trip WHERE vehicle_id = ${before.id} AND status IN ('SCHEDULED','BOARDING','DEPARTED') LIMIT 1`,
      ))
    if (busy) throw new RcError('VEHICLE_IN_USE')
    await sql`UPDATE fleet.vehicle SET code = ${b.code}, plate_no = ${b.plateNo}, type_id = ${b.typeId}, year_made = ${b.yearMade}, fuel_type = ${b.fuelType}, chassis_no = ${b.chassisNo ?? null},
      engine_no = ${b.engineNo ?? null}, gps_device_id = ${b.gpsDeviceId ?? null}, chassis_brand = ${b.chassisBrand ?? null}, chassis_model = ${b.chassisModel ?? null}, body_builder = ${b.bodyBuilder ?? null}
      WHERE id = ${before.id}`.execute(c.trx)
    return this.form(c, before.id)
  }

  // fungsi untuk mencatat komponen terpasang saat bus baru didaftarkan
  @Post('vehicles/:id/components')
  @Endpoint({
    op: 'addVehicleComponents',
    access: { perm: ['fleet.write'] },
    status: 201,
    params: idParams,
    body: obj({ items: z.array(Part).min(1).max(30) }),
    response: obj({ added: z.int(), total: z.int() }),
  })
  async components(@C() c: Ctx<{ items: z.infer<typeof Part>[] }>) {
    await this.form(c, c.params.id)
    for (const p of c.body.items) {
      if (
        await one(
          c.trx,
          sql`SELECT 1 FROM fleet.vehicle_component WHERE vehicle_id = ${c.params.id} AND category = ${p.category} AND position = ${p.position}`,
        )
      )
        throw new RcError('CODE_USED')
      await sql`INSERT INTO fleet.vehicle_component (vehicle_id, category, position, name, brand, part_number, spec_size, installed_on, installed_km, max_life_km, max_life_days, measured_value, measured_unit, min_safe_value)
        VALUES (${c.params.id}, ${p.category}, ${p.position}, ${p.name}, ${p.brand}, ${p.partNumber}, ${p.specSize}, ${p.installedOn}, ${p.installedKm}, ${p.maxLifeKm ?? null}, ${p.maxLifeDays ?? null},
          ${p.measured ?? null}, ${p.unit ?? null}, ${p.minSafe ?? null})`.execute(c.trx)
    }
    const total = await one(
      c.trx,
      sql<{
        n: number
      }>`SELECT count(*)::int AS n FROM fleet.vehicle_component WHERE vehicle_id = ${c.params.id}`,
    )
    return { added: c.body.items.length, total: total!.n }
  }
}
