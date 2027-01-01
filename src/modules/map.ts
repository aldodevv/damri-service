import { Controller, Get, Inject } from '@nestjs/common'
import { z } from 'zod'
import { tile } from '../basemap.js'
import { along, encodePath, routePaths, thin, tripPath } from '../live.js'
import { one, rows, sql, type Db, type Trx } from '../platform/db.js'
import { at, C, Endpoint, idParams, obj, uuid, type Ctx } from '../platform/endpoint.js'
import { DB, type FileOut } from '../platform/pipeline.js'
import { Place } from './catalog.js'
import { RcError } from '../platform/rc.js'
import { keysOf, SERVICES } from '../platform/table.js'
import { CREDIT, ETA, iso, NO_COLOR, STALE_MIN } from './staff-control.js'

const STATE = {
  PASSED: 'Sudah dilewati',
  NEXT: 'Berikutnya',
  AHEAD: 'Belum',
  SKIPPED: 'Tidak berhenti',
} as const
export const Position = obj({
  lat: z.number(),
  lng: z.number(),
  heading: z.int(),
  speedKmh: z.int(),
  recordedAt: at,
  stale: z.boolean(),
  simulated: z.boolean(),
})
export const MapStop = obj({
  seq: z.int(),
  name: z.string(),
  city: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  at,
  timezone: z.string(),
  skipped: z.boolean(),
  state: z.enum(keysOf(STATE)),
  stateLabel: z.string(),
})
export const Journey = {
  credit: z.string(),
  color: z.string(),
  path: z.string().nullable(),
  km: z.int(),
  doneKm: z.int(),
  leftKm: z.int(),
  progressPct: z.int(),
  arriveAt: at,
  nextStop: obj({ name: z.string(), at, timezone: z.string(), minutes: z.int() }).nullable(),
  position: Position.nullable(),
  stops: z.array(MapStop),
}
const JourneyView = obj(Journey)
export type JourneyOut = z.infer<typeof JourneyView>

// Satu perjalanan di peta: jalur jalan, halte, dan posisi. Semua jam dan jarak dihitung di sini, bukan di aplikasi.
export async function journey(trx: Trx, db: Db, id: string): Promise<JourneyOut> {
  type Stop = {
    seq: number
    name: string
    city: string
    lat: number | null
    lng: number | null
    offset: number
    at: string
    timezone: string
    skipped: boolean
    passed: boolean
    left: number
  }
  const t = await one(
    trx,
    sql<{
      route: string
      variant: string | null
      from: number
      status: string
      color: string
      delay: number
      elapsed: number
      total: number
      arriveAt: string
      stops: Stop[]
      lat: number | null
      lng: number
      heading: number
      speed: number
      recordedAt: string
      stale: boolean
      simulated: boolean
    }>`
    SELECT t.route_id AS route, t.variant_id AS variant, t.variant_from AS "from", t.status, COALESCE(h.color, ${NO_COLOR}) AS color, t.delay_min AS delay, extract(epoch FROM now() - t.depart_at)::float8 AS elapsed, extract(epoch FROM t.arrive_at - t.depart_at)::float8 AS total, t.arrive_at + make_interval(mins => t.delay_min) AS "arriveAt",
      (SELECT jsonb_agg(jsonb_build_object('seq', x.seq, 'name', s.name, 'city', s.city, 'lat', s.lat, 'lng', s.lng, 'offset', x.offset_min, 'at', ${iso(ETA)}, 'timezone', s.timezone, 'skipped', x.skipped, 'passed', x.seq = 1 OR ${ETA} <= now(), 'left', GREATEST(0, ceil(extract(epoch FROM ${ETA} - now()) / 60))::int) ORDER BY x.seq) FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = t.id) AS stops,
      p.lat, p.lng, COALESCE(p.heading, 0)::int AS heading, round(COALESCE(p.speed_kmh, 0))::int AS speed, p.recorded_at AS "recordedAt", p.recorded_at < now() - make_interval(mins => ${STALE_MIN}) AS stale, p.source = 'SIMULATED' AS simulated
    FROM ops.trip t LEFT JOIN network.route_path h ON h.route_id = t.route_id LEFT JOIN ops.position_latest p ON p.vehicle_id = t.vehicle_id AND t.status = 'DEPARTED' AND p.trip_id = t.id WHERE t.id = ${id}`,
  )
  if (!t) throw new RcError('NOT_FOUND')
  const going = t.status === 'DEPARTED',
    done = t.status === 'ARRIVED',
    p = tripPath(await routePaths(db), t.route, t.variant, t.from)
  const next = done ? -1 : t.stops.findIndex((s, i) => !s.skipped && (going ? !s.passed : i === 0)),
    km = p ? Math.round(p.d.at(-1)! / 1000) : 0
  const f = done
    ? 1
    : going
      ? Math.max(0, Math.min(0.99, t.elapsed / Math.max(60, t.total + t.delay * 60)))
      : 0
  const doneKm =
      p && going
        ? Math.min(
            km,
            Math.round(
              along(
                p,
                t.stops.map((s) => s.offset),
                (t.elapsed * t.total) / Math.max(60, t.total + t.delay * 60),
              ).metres / 1000,
            ),
          )
        : done
          ? km
          : 0,
    n = t.stops[next]
  return {
    credit: CREDIT,
    color: t.color,
    path: p ? encodePath(thin(p, 12)) : null,
    km,
    doneKm,
    leftKm: km - doneKm,
    progressPct: Math.round(f * 100),
    arriveAt: t.arriveAt,
    nextStop: n ? { name: n.name, at: n.at, timezone: n.timezone, minutes: n.left } : null,
    position:
      t.lat === null
        ? null
        : {
            lat: t.lat,
            lng: t.lng,
            heading: t.heading,
            speedKmh: t.speed,
            recordedAt: t.recordedAt,
            stale: t.stale,
            simulated: t.simulated,
          },
    stops: t.stops.map(({ offset: _, passed, left: _l, ...s }, i) => {
      const state = s.skipped
        ? ('SKIPPED' as const)
        : done || (going && passed)
          ? ('PASSED' as const)
          : i === next
            ? ('NEXT' as const)
            : ('AHEAD' as const)
      return { ...s, state, stateLabel: STATE[state] }
    }),
  }
}

const TileParams = obj({
  z: z.coerce.number().int().min(0).max(15),
  x: z.coerce.number().int().min(0),
  y: z.coerce.number().int().min(0),
}).refine((t) => t.x < 2 ** t.z && t.y < 2 ** t.z)
type TileP = z.infer<typeof TileParams>
const Tile = z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body))
async function tileOut(t: TileP): Promise<FileOut> {
  const body = await tile(t.z, t.x, t.y)
  if (!body) throw new RcError('NOT_FOUND')
  return {
    filename: `${t.z}-${t.x}-${t.y}.mvt`,
    contentType: 'application/x-protobuf',
    body,
    cache: 'public, max-age=604800',
  }
}

// Hanya perjalanan reguler yang sedang di jalan. Sewa dan rombongan tidak pernah tampil untuk umum.
const OPEN = sql`t.status = 'DEPARTED' AND t.group_id IS NULL AND r.active AND EXISTS (SELECT 1 FROM core.setting WHERE key = 'map.public_live' AND value = 'true'::jsonb)`
const Bus = obj({
  id: uuid,
  route: z.string(),
  service: z.enum(keysOf(SERVICES)),
  serviceLabel: z.string(),
  color: z.string(),
  lat: z.number(),
  lng: z.number(),
  heading: z.int(),
  speedKmh: z.int(),
  delayMinutes: z.int(),
  stale: z.boolean(),
  nextStop: z.string(),
})

@Controller('public/v1/map')
export class PublicMapController {
  constructor(@Inject(DB) private readonly db: Db) {}
  @Get('tiles/:z/:x/:y')
  @Endpoint({ op: 'getMapTile', access: 'public', params: TileParams, raw: 'file', response: Tile })
  tile(@C() c: Ctx<unknown, unknown, TileP>) {
    return tileOut(c.params)
  }
  // Tanpa kode bus, nomor polisi, nama kru, dan jumlah penumpang.
  @Get('buses')
  @Endpoint({
    op: 'listLiveBuses',
    access: 'public',
    query: obj({ to: Place.optional(), from: Place.optional() }),
    response: obj({
      serverTime: at,
      enabled: z.boolean(),
      simulated: z.boolean(),
      count: z.int(),
      credit: z.string(),
      services: z.array(obj({ code: z.enum(keysOf(SERVICES)), label: z.string(), count: z.int() })),
      items: z.array(Bus),
    }),
  })
  async buses(@C() c: Ctx<unknown, { to?: string; from?: string }>) {
    // fungsi untuk menyaring bus yang masih akan singgah di tempat yang dicari
    const calls = (v: string | undefined, ahead: boolean) =>
      v
        ? sql`EXISTS (SELECT 1 FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = t.id AND NOT x.skipped AND ${ahead ? sql`x.dropoff AND ${ETA} > now()` : sql`x.pickup`}
            AND ${v.startsWith('S:') ? sql`s.code = ${v.slice(2)}` : sql`s.city = ${v.slice(2)}`})`
        : sql`true`
    const on = (await one(
      c.trx,
      sql<{
        on: boolean
      }>`SELECT EXISTS (SELECT 1 FROM core.setting WHERE key = 'map.public_live' AND value = 'true'::jsonb) AS "on"`,
    ))!.on
    const list = await rows(
      c.trx,
      sql<
        Omit<z.infer<typeof Bus>, 'serviceLabel'> & { simulated: boolean }
      >`SELECT t.id, r.name AS route, r.service, COALESCE(h.color, ${NO_COLOR}) AS color, round(p.lat::numeric, 5)::float8 AS lat, round(p.lng::numeric, 5)::float8 AS lng, COALESCE(p.heading, 0)::int AS heading, round(COALESCE(p.speed_kmh, 0))::int AS "speedKmh", t.delay_min AS "delayMinutes", p.recorded_at < now() - make_interval(mins => ${STALE_MIN}) AS stale, p.source = 'SIMULATED' AS simulated,
        (SELECT s.name FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = t.id AND x.seq > 1 AND NOT x.skipped ORDER BY (${ETA} > now()) DESC, CASE WHEN ${ETA} > now() THEN x.seq ELSE -x.seq END LIMIT 1) AS "nextStop"
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN ops.position_latest p ON p.vehicle_id = t.vehicle_id AND p.trip_id = t.id LEFT JOIN network.route_path h ON h.route_id = r.id WHERE ${OPEN} AND ${calls(c.query.to, true)} AND ${calls(c.query.from, false)} ORDER BY r.name, t.id LIMIT 500`,
    )
    return {
      serverTime: new Date().toISOString(),
      enabled: on,
      simulated: list.some((x) => x.simulated),
      count: list.length,
      credit: CREDIT,
      services: keysOf(SERVICES)
        .map((code) => ({
          code,
          label: SERVICES[code],
          count: list.filter((x) => x.service === code).length,
        }))
        .filter((s) => s.count),
      items: list.map(({ simulated: _, ...x }) => ({ ...x, serviceLabel: SERVICES[x.service] })),
    }
  }
  @Get('buses/:id')
  @Endpoint({
    op: 'getLiveBus',
    access: 'public',
    params: idParams,
    response: obj({
      id: uuid,
      route: z.string(),
      serviceLabel: z.string(),
      delayMinutes: z.int(),
      search: obj({
        fromId: z.string(),
        fromName: z.string(),
        toId: z.string(),
        toName: z.string(),
        date: z.iso.date(),
      }).nullable(),
      ...Journey,
    }),
  })
  async bus(@C() c: Ctx) {
    const t = await one(
      c.trx,
      sql<{
        id: string
        route: string
        service: keyof typeof SERVICES
        delayMinutes: number
      }>`SELECT t.id, r.name AS route, r.service, t.delay_min AS "delayMinutes" FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = ${c.params.id} AND ${OPEN}`,
    )
    if (!t) throw new RcError('NOT_FOUND')
    // Jadwal berikutnya di rute yang sama, supaya "Cari jadwal" tidak berakhir kosong.
    const search = await one(
      c.trx,
      sql<{
        fromId: string
        fromName: string
        toId: string
        toName: string
        date: string
      }>`SELECT 'S:' || sa.code AS "fromId", sa.name AS "fromName", 'S:' || sb.code AS "toId", sb.name AS "toName", to_char((n.depart_at + make_interval(mins => a.offset_min)) AT TIME ZONE sa.timezone, 'YYYY-MM-DD') AS date
      FROM ops.trip t JOIN ops.trip n ON n.route_id = t.route_id AND n.status = 'SCHEDULED' AND n.group_id IS NULL AND n.depart_at > now() JOIN LATERAL (SELECT * FROM ops.trip_stop x WHERE x.trip_id = n.id AND x.pickup AND NOT x.skipped ORDER BY x.seq LIMIT 1) a ON true JOIN LATERAL (SELECT * FROM ops.trip_stop x WHERE x.trip_id = n.id AND x.dropoff AND NOT x.skipped ORDER BY x.seq DESC LIMIT 1) b ON b.seq > a.seq JOIN network.stop sa ON sa.id = a.stop_id JOIN network.stop sb ON sb.id = b.stop_id
      WHERE t.id = ${t.id} ORDER BY n.depart_at LIMIT 1`,
    )
    const { service, ...head } = t
    return {
      ...head,
      serviceLabel: SERVICES[service],
      search: search ?? null,
      ...(await journey(c.trx, this.db, t.id)),
    }
  }
}

@Controller('staff/v1/field')
export class FieldMapController {
  constructor(@Inject(DB) private readonly db: Db) {}
  @Get('map/tiles/:z/:x/:y')
  @Endpoint({
    op: 'getFieldMapTile',
    access: { perm: ['trip.operate'] },
    params: TileParams,
    raw: 'file',
    response: Tile,
  })
  tile(@C() c: Ctx<unknown, unknown, TileP>) {
    return tileOut(c.params)
  }
  // Driver hanya melihat jalur perjalanan yang ditugaskan kepadanya.
  @Get('trips/:id/map')
  @Endpoint({
    op: 'getDutyMap',
    access: { perm: ['trip.operate'] },
    params: idParams,
    response: JourneyView,
  })
  async map(@C() c: Ctx) {
    if (
      !(await one(
        c.trx,
        sql`SELECT 1 FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = ${c.params.id} AND x.active AND w.user_id = ${c.userId}`,
      ))
    )
      throw new RcError('NOT_FOUND')
    return journey(c.trx, this.db, c.params.id)
  }
}
