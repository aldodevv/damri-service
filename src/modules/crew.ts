// Kantor dan kru bus: antrean Butuh respons, pesan dua arah, laporan driver, dan kabar tugas.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { along, passes, routePaths, tripPath } from '../live.js'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Db } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  empty,
  Endpoint,
  idParams,
  obj,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { DB } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'
import { all, equals, keysOf, options, Options, wibText } from '../platform/table.js'
import type { FileOut } from '../platform/pipeline.js'
import { num } from './catalog.js'
import { LATE_MIN } from './staff-control.js'
import { inScope } from './staff-fleet.js'
import { TRIP } from './staff-ops.js'

export const INCIDENT = {
  SOS: 'SOS',
  BREAKDOWN: 'Bus bermasalah',
  ACCIDENT: 'Kecelakaan',
  MEDICAL: 'Penumpang sakit',
  SECURITY: 'Gangguan keamanan',
  ROAD_CLOSED: 'Jalan tertutup',
  TRAFFIC: 'Macet',
  WEATHER: 'Cuaca buruk',
  LOST_ITEM: 'Barang tertinggal',
  OTHER: 'Lainnya',
} as const
const SEVERITY = { LOW: 'Ringan', HIGH: 'Penting', EMERGENCY: 'Darurat' } as const
const STATUS = {
  OPEN: 'Belum ditangani',
  HANDLING: 'Sedang ditangani',
  RESOLVED: 'Selesai',
} as const
const MESSAGE = {
  TEXT: 'Pesan',
  ROUTE: 'Ubah jalur',
  STOPS: 'Atur halte',
  DELAY: 'Ubah jam',
  VEHICLE: 'Ganti bus',
  DRIVER: 'Tugas driver',
  CANCEL: 'Perjalanan batal',
  HELP: 'Bantuan',
  DECLINE: 'Tugas ditolak',
} as const
export type MessageKind = keyof typeof MESSAGE
const QUEUE = {
  SOS: 'SOS',
  BUS: 'Bus bermasalah',
  ROAD: 'Jalan tertutup',
  MESSAGE: 'Pesan driver',
  UNCONFIRMED: 'Belum dikonfirmasi',
  REPORT: 'Laporan lain',
  LATE: 'Terlambat',
  SIGNAL: 'Sinyal hilang',
} as const
const SHOWN: Record<keyof typeof QUEUE, number> = {
  SOS: 50,
  BUS: 20,
  ROAD: 20,
  MESSAGE: 20,
  UNCONFIRMED: 10,
  REPORT: 10,
  LATE: 5,
  SIGNAL: 5,
}
const SIGNAL_MIN = 15,
  POLL_SECONDS = 5
const OFFICE_REPLIES = [
  'Laporkan posisi dan kondisi bus',
  'Jalan di depan macet, hati-hati',
  'Hubungi kantor saat bus berhenti',
  'Istirahat di tempat istirahat berikutnya',
  'Boleh, utamakan keselamatan',
]
const DRIVER_REPLIES = [
  'Macet, mungkin terlambat',
  'Minta ditelepon kantor',
  'Penumpang perlu bantuan',
  'Butuh istirahat',
  'Sudah aman, lanjut jalan',
]
const DONE = { done: true as const },
  Done = obj({ done: z.literal(true) })

interface Tell {
  trip: string
  driver: string
  kind: MessageKind
  body: string
  confirm: boolean
  broadcast?: string
}
// Pesan kantor ke satu driver. Bus diambil dari perjalanannya saat itu.
export async function tellDriver(c: Ctx<any, any, any>, m: Tell) {
  await sql`INSERT INTO ops.crew_message (broadcast_id, trip_id, vehicle_id, driver_id, direction, kind, body, must_confirm, sent_by) SELECT ${m.broadcast ?? null}, id, vehicle_id, ${m.driver}, 'TO_DRIVER', ${m.kind}, ${m.body.slice(0, 500)}, ${m.confirm}, ${c.userId} FROM ops.trip WHERE id = ${m.trip}`.execute(
    c.trx,
  )
}
// Perjalanan yang sedang atau segera dijalani driver ini.
const myTrip = (c: Ctx<any, any, any>) =>
  one(
    c.trx,
    sql<{
      id: string
      vehicle_id: string | null
      status: keyof typeof TRIP
      route: string
    }>`SELECT t.id, t.vehicle_id, t.status, r.name AS route FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN ops.trip t ON t.id = x.trip_id JOIN network.route r ON r.id = t.route_id
  WHERE w.user_id = ${c.userId} AND x.active AND t.status IN ('SCHEDULED','BOARDING','DEPARTED') AND t.depart_at < now() + interval '36 hours' ORDER BY (t.status = 'DEPARTED') DESC, (t.status = 'BOARDING') DESC, t.depart_at LIMIT 1`,
  )
async function event(
  c: Ctx<any, any, any>,
  trip: string,
  kind: string,
  data: object,
  client?: string,
  when?: string,
) {
  await sql`INSERT INTO ops.trip_event (client_uuid, trip_id, kind, at, by_user, data) VALUES (${client ?? null}, ${trip}, ${kind}, LEAST(now(), COALESCE(${when ?? null}::timestamptz, now())), ${c.userId}, ${JSON.stringify(data)}::jsonb) ON CONFLICT (client_uuid) DO NOTHING`.execute(
    c.trx,
  )
}

const Item = obj({
  id: z.string(),
  kind: z.enum(keysOf(QUEUE)),
  kindLabel: z.string(),
  title: z.string(),
  detail: z.string(),
  at,
  handling: z.boolean(),
  tripId: uuid,
  vehicleId: uuid.nullable(),
  vehicle: z.string().nullable(),
  driver: z.string().nullable(),
  incidentId: uuid.nullable(),
  messageId: uuid.nullable(),
  needsDriver: z.boolean(),
  simulated: z.boolean(),
})
type ItemT = z.infer<typeof Item>
const Person = obj({ name: z.string(), phone: z.string().nullable() })
const Message = obj({
  id: uuid,
  fromDriver: z.boolean(),
  kind: z.enum(keysOf(MESSAGE)),
  kindLabel: z.string(),
  body: z.string(),
  by: z.string(),
  at,
  stateLabel: z.string(),
  waiting: z.boolean(),
})
const SendBody = obj({
  target: z.discriminatedUnion('kind', [
    obj({ kind: z.literal('VEHICLE'), vehicleId: uuid }),
    obj({ kind: z.literal('ROUTE'), route: z.string().regex(/^[\w-]{1,40}$/) }),
    obj({ kind: z.literal('BRANCH'), branchId: uuid }),
  ]),
  body: text(300, 2),
  mustConfirm: z.boolean(),
})
const HandleBody = z.discriminatedUnion('action', [
  obj({ action: z.literal('TAKE') }),
  obj({ action: z.literal('HELP'), name: text(80, 3), etaMinutes: z.int().min(1).max(1440) }),
  obj({ action: z.literal('RESOLVE'), resolution: text(300, 5) }),
])
const Affected = obj({
  tripId: uuid,
  code: z.string(),
  route: z.string(),
  vehicle: z.string().nullable(),
  driver: z.string().nullable(),
  statusLabel: z.string(),
  departAt: at,
  kmAhead: z.int(),
  canReroute: z.boolean(),
})
const Incident = obj({
  id: uuid,
  kind: z.enum(keysOf(INCIDENT)),
  kindLabel: z.string(),
  severityLabel: z.string(),
  status: z.enum(keysOf(STATUS)),
  statusLabel: z.string(),
  description: z.string(),
  at,
  reporter: Person,
  passengers: z.int(),
  hasPhoto: z.boolean(),
  trip: obj({
    id: uuid,
    code: z.string(),
    route: z.string(),
    statusLabel: z.string(),
    live: z.boolean(),
    departed: z.boolean(),
  }),
  vehicle: obj({ id: uuid, code: z.string() }).nullable(),
  place: obj({
    lat: z.number(),
    lng: z.number(),
    near: z.string(),
    simulated: z.boolean(),
  }).nullable(),
  handledBy: z.string().nullable(),
  handledAt: at.nullable(),
  help: obj({ name: z.string(), eta: at }).nullable(),
  resolution: z.string().nullable(),
  closure: obj({ radiusMetres: z.int(), hours: z.int(), affected: z.array(Affected) }).nullable(),
  can: obj({
    take: z.boolean(),
    help: z.boolean(),
    resolve: z.boolean(),
    change: z.boolean(),
    cancel: z.boolean(),
  }),
})
// Bus yang dipegang cabang ini, atau sedang menjalankan rute cabang ini.
const seesBus = (scope: string[] | null) =>
  sql`(${inScope('v.branch_id', scope)} OR EXISTS (SELECT 1 FROM ops.trip q JOIN network.route qr ON qr.id = q.route_id WHERE q.vehicle_id = v.id AND q.status IN ('BOARDING','DEPARTED') AND ${inScope('qr.branch_id', scope)}))`

@Controller('staff/v1/ops')
export class StaffCrewController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}

  @Get('queue')
  @Endpoint({
    op: 'responseQueue',
    access: { perm: ['incident.manage'] },
    query: obj({ branchId: uuid.optional() }),
    response: obj({
      serverTime: at,
      count: z.int(),
      urgentCount: z.int(),
      counts: z.array(
        obj({ kind: z.enum(keysOf(QUEUE)), label: z.string(), count: z.int(), more: z.int() }),
      ),
      items: z.array(Item),
    }),
  })
  async queue(@C() c: Ctx<unknown, { branchId?: string }>) {
    const wait = await num(c.trx, 'crew.confirm_minutes'),
      R = all([
        inScope('r.branch_id', branchScope(c.user, 'incident.manage')),
        equals('r.branch_id', c.query.branchId),
      ])
    const list = await rows(
      c.trx,
      sql<Omit<ItemT, 'kindLabel'> & { total: number }>`WITH q AS (
        SELECT CASE WHEN i.kind = 'SOS' THEN 'SOS' WHEN i.kind IN ('BREAKDOWN','ACCIDENT','MEDICAL','SECURITY') THEN 'BUS' WHEN i.kind = 'ROAD_CLOSED' THEN 'ROAD' ELSE 'REPORT' END AS kind, i.id::text AS id, i.description AS title, i.at, i.status = 'HANDLING' AS handling, i.trip_id, COALESCE(i.vehicle_id, t.vehicle_id) AS vehicle_id, i.reported_by AS who, i.id AS incident_id, NULL::uuid AS message_id
          FROM ops.incident i JOIN ops.trip t ON t.id = i.trip_id JOIN network.route r ON r.id = t.route_id WHERE i.status <> 'RESOLVED' AND ${R}
        UNION ALL SELECT CASE WHEN m.direction = 'FROM_DRIVER' THEN 'MESSAGE' ELSE 'UNCONFIRMED' END, m.id::text, m.body, m.sent_at, false, m.trip_id, m.vehicle_id, m.driver_id, NULL, m.id
          FROM ops.crew_message m JOIN ops.trip t ON t.id = m.trip_id JOIN network.route r ON r.id = t.route_id WHERE m.handled_at IS NULL AND m.confirmed_at IS NULL AND m.sent_at > now() - interval '1 day' AND (m.direction = 'FROM_DRIVER' OR (m.must_confirm AND m.sent_at < now() - make_interval(mins => ${wait}::int))) AND ${R}
        UNION ALL SELECT 'LATE', 'late:' || t.id, 'Terlambat ' || t.delay_min || ' menit', t.depart_at, false, t.id, t.vehicle_id, NULL, NULL, NULL FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.status = 'DEPARTED' AND t.delay_min > ${LATE_MIN} AND ${R}
        UNION ALL SELECT 'SIGNAL', 'signal:' || t.id, 'Tidak ada posisi lebih dari ${sql.raw(String(SIGNAL_MIN))} menit', COALESCE(p.recorded_at, t.depart_at), false, t.id, t.vehicle_id, NULL, NULL, NULL FROM ops.trip t JOIN network.route r ON r.id = t.route_id LEFT JOIN ops.position_latest p ON p.vehicle_id = t.vehicle_id WHERE t.status = 'DEPARTED' AND (p.recorded_at IS NULL OR p.recorded_at < now() - make_interval(mins => ${SIGNAL_MIN})) AND ${R}
      ), n AS (SELECT q.*, count(*) OVER (PARTITION BY q.kind)::int AS total, row_number() OVER (PARTITION BY q.kind ORDER BY q.handling, CASE WHEN q.kind IN ('SOS','BUS','ROAD','MESSAGE') THEN q.at END, q.title DESC, q.id) AS k FROM q)
      SELECT n.id, n.kind, n.title, r.name AS detail, n.at, n.handling, n.trip_id AS "tripId", n.vehicle_id AS "vehicleId", v.code AS vehicle, COALESCE(u.full_name, d.name) AS driver, n.incident_id AS "incidentId", n.message_id AS "messageId", n.kind = 'MESSAGE' AND n.title LIKE 'Menolak tugas %' AND d.name IS NULL AND t.status IN ('SCHEDULED','BOARDING') AS "needsDriver", t.is_demo AS simulated, n.total
      FROM n JOIN ops.trip t ON t.id = n.trip_id JOIN network.route r ON r.id = t.route_id LEFT JOIN fleet.vehicle v ON v.id = n.vehicle_id LEFT JOIN iam.app_user u ON u.id = n.who LEFT JOIN LATERAL (SELECT y.full_name AS name FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user y ON y.id = w.user_id WHERE x.trip_id = t.id AND x.active AND x.duty = 'DRIVER') d ON true
      WHERE n.k <= (${JSON.stringify(SHOWN)}::jsonb ->> n.kind)::int ORDER BY n.handling, array_position(${keysOf(QUEUE)}::text[], n.kind), n.k`,
    )
    const counts = keysOf(QUEUE).map((kind) => {
      const of = list.filter((x) => x.kind === kind),
        count = of[0]?.total ?? 0
      return { kind, label: QUEUE[kind], count, more: count - of.length }
    })
    return {
      serverTime: new Date().toISOString(),
      count: counts.reduce((s, x) => s + x.count, 0),
      urgentCount: list.filter((x) => (x.kind === 'SOS' || x.kind === 'BUS') && !x.handling).length,
      counts,
      items: list.map(({ total: _, ...x }) => ({ ...x, kindLabel: QUEUE[x.kind] })),
    }
  }

  // ===== pesan =====
  @Get('vehicles/:id/crew')
  @Endpoint({
    op: 'getCrewThread',
    access: { perm: ['incident.manage'] },
    params: idParams,
    response: obj({
      vehicle: obj({ id: uuid, code: z.string(), plateNo: z.string() }),
      trip: obj({
        id: uuid,
        code: z.string(),
        route: z.string(),
        statusLabel: z.string(),
        departed: z.boolean(),
      }).nullable(),
      driver: Person.nullable(),
      moving: z.boolean(),
      confirmMinutes: z.int(),
      templates: z.array(z.string()),
      messages: z.array(Message),
    }),
  })
  async thread(@C() c: Ctx) {
    const v = await one(
      c.trx,
      sql<{
        id: string
        code: string
        plateNo: string
        moving: boolean
      }>`SELECT v.id, v.code, v.plate_no AS "plateNo", EXISTS (SELECT 1 FROM ops.position_latest p WHERE p.vehicle_id = v.id AND p.speed_kmh > core.num('crew.moving_kmh') AND p.recorded_at > now() - interval '2 minutes') AS moving FROM fleet.vehicle v WHERE v.id = ${c.params.id} AND ${seesBus(branchScope(c.user, 'incident.manage'))}`,
    )
    if (!v) throw new RcError('NOT_FOUND')
    const [t] = await this.crews(c, sql`t.vehicle_id = ${v.id}`, true)
    const list = await rows(
      c.trx,
      sql<{
        id: string
        direction: string
        kind: MessageKind
        body: string
        by: string
        at: string
        must: boolean
        received: string | null
        confirmed: string | null
        handled: string | null
      }>`SELECT m.id, m.direction, m.kind, m.body, u.full_name AS by, m.sent_at AS at, m.must_confirm AS must, m.received_at AS received, m.confirmed_at AS confirmed, m.handled_at AS handled FROM ops.crew_message m JOIN iam.app_user u ON u.id = m.sent_by WHERE m.vehicle_id = ${v.id} ORDER BY m.sent_at DESC, m.id DESC LIMIT 50`,
    )
    const { moving, ...vehicle } = v
    return {
      vehicle,
      moving,
      trip: t
        ? {
            id: t.trip,
            code: t.code,
            route: t.route,
            statusLabel: TRIP[t.status],
            departed: t.status === 'DEPARTED',
          }
        : null,
      driver: t ? { name: t.name, phone: t.phone } : null,
      confirmMinutes: await num(c.trx, 'crew.confirm_minutes'),
      templates: OFFICE_REPLIES,
      messages: list.reverse().map((m) => {
        const fromDriver = m.direction === 'FROM_DRIVER'
        return {
          id: m.id,
          fromDriver,
          kind: m.kind,
          kindLabel: MESSAGE[m.kind],
          body: m.body,
          by: m.by,
          at: m.at,
          waiting: !m.handled && !m.confirmed && (fromDriver || m.must),
          stateLabel: fromDriver
            ? m.handled
              ? 'Sudah ditangani'
              : 'Menunggu jawaban'
            : m.confirmed
              ? 'Dijawab Siap'
              : m.handled
                ? 'Ditangani lewat cara lain'
                : m.received
                  ? m.must
                    ? 'Diterima, belum dijawab'
                    : 'Diterima'
                  : 'Belum diterima HP driver',
        }
      }),
    }
  }
  // Driver yang bertugas sekarang; `next` ikut menghitung tugas berikutnya.
  private crews(c: Ctx<any, any, any>, where: ReturnType<typeof sql>, next: boolean) {
    return rows(
      c.trx,
      sql<{
        trip: string
        code: string
        route: string
        status: keyof typeof TRIP
        user: string
        name: string
        phone: string | null
      }>`SELECT t.id AS trip, t.code, r.name AS route, t.status, u.id AS user, u.full_name AS name, u.phone FROM ops.trip t JOIN network.route r ON r.id = t.route_id LEFT JOIN network.route_path h ON h.route_id = r.id JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active AND x.duty = 'DRIVER' JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user u ON u.id = w.user_id
      WHERE ${where} AND (t.status IN ('BOARDING','DEPARTED') OR (${next} AND t.status = 'SCHEDULED' AND t.depart_at < now() + interval '36 hours')) ORDER BY (t.status = 'DEPARTED') DESC, (t.status = 'BOARDING') DESC, t.depart_at`,
    )
  }
  @Post('crew-messages')
  @Endpoint({
    op: 'sendCrewMessage',
    access: { perm: ['incident.manage'] },
    status: 201,
    idempotent: true,
    limit: [120, 600],
    body: SendBody,
    response: obj({ sent: z.int(), message: z.string() }),
  })
  async send(@C() c: Ctx<z.infer<typeof SendBody>>) {
    const { target: t, body, mustConfirm } = c.body,
      scope = branchScope(c.user, 'incident.manage'),
      single = t.kind === 'VEHICLE'
    if (
      single &&
      !(await one(
        c.trx,
        sql`SELECT 1 FROM fleet.vehicle v WHERE v.id = ${t.vehicleId} AND ${seesBus(scope)}`,
      ))
    )
      throw new RcError('NOT_FOUND')
    if (t.kind === 'BRANCH' && scope && !scope.includes(t.branchId)) throw new RcError('NOT_FOUND')
    const found = await this.crews(
        c,
        single
          ? sql`t.vehicle_id = ${t.vehicleId}`
          : all([
              inScope('r.branch_id', scope),
              t.kind === 'ROUTE'
                ? sql`${t.route} IN (r.code, h.line_code)`
                : sql`r.branch_id = ${t.branchId}`,
            ]),
        single,
      ),
      to = single ? found.slice(0, 1) : found
    if (!to.length) throw new RcError('NO_DRIVER')
    const broadcast = single ? undefined : randomUUID()
    for (const d of to)
      await tellDriver(c, {
        trip: d.trip,
        driver: d.user,
        kind: 'TEXT',
        body,
        confirm: mustConfirm,
        broadcast,
      })
    // Membalas satu bus berarti pesan driver itu sudah dijawab.
    if (single)
      await sql`UPDATE ops.crew_message SET handled_at = now(), handled_by = ${c.userId} WHERE driver_id = ${to[0]!.user} AND direction = 'FROM_DRIVER' AND kind = 'TEXT' AND handled_at IS NULL`.execute(
        c.trx,
      )
    return {
      sent: to.length,
      message: single ? `Terkirim ke ${to[0]!.name}.` : `Terkirim ke ${to.length} driver.`,
    }
  }
  @Post('crew-messages/:id/handled')
  @Endpoint({
    op: 'handleCrewMessage',
    access: { perm: ['incident.manage'] },
    params: idParams,
    body: empty,
    response: Done,
  })
  async handled(@C() c: Ctx) {
    const m = await one(
      c.trx,
      sql<{
        id: string
      }>`SELECT m.id FROM ops.crew_message m JOIN ops.trip t ON t.id = m.trip_id JOIN network.route r ON r.id = t.route_id WHERE m.id = ${c.params.id} AND ${inScope('r.branch_id', branchScope(c.user, 'incident.manage'))} FOR UPDATE OF m`,
    )
    if (!m) throw new RcError('NOT_FOUND')
    await sql`UPDATE ops.crew_message SET handled_at = now(), handled_by = ${c.userId} WHERE id = ${m.id} AND handled_at IS NULL`.execute(
      c.trx,
    )
    return DONE
  }

  // ===== laporan driver =====
  private readonly scoped = (c: Ctx<any, any, any>, lock = false) =>
    one(
      c.trx,
      sql<{
        id: string
        status: keyof typeof STATUS
        trip_id: string
        reported_by: string
        photo_id: string | null
        description: string
      }>`SELECT i.id, i.status, i.trip_id, i.reported_by, i.photo_id, i.description FROM ops.incident i JOIN ops.trip t ON t.id = i.trip_id JOIN network.route r ON r.id = t.route_id WHERE i.id = ${c.params.id} AND ${inScope('r.branch_id', branchScope(c.user, 'incident.manage'))} ${lock ? sql`FOR UPDATE OF i` : sql``}`,
    )
  private async view(c: Ctx<any, any, any>): Promise<z.infer<typeof Incident>> {
    if (!(await this.scoped(c))) throw new RcError('NOT_FOUND')
    const i = (await one(
      c.trx,
      sql<{
        id: string
        kind: keyof typeof INCIDENT
        severity: keyof typeof SEVERITY
        status: keyof typeof STATUS
        description: string
        at: string
        reporter: string
        phone: string | null
        passengers: number
        photo: boolean
        trip_id: string
        code: string
        route: string
        trip_status: keyof typeof TRIP
        vehicle_id: string | null
        vehicle: string | null
        lat: number | null
        lng: number | null
        near: string | null
        demo: boolean
        by: string | null
        handled: string | null
        help_name: string | null
        help_eta: string | null
        resolution: string | null
      }>`
      SELECT i.id, i.kind, i.severity, i.status, i.description, i.at, u.full_name AS reporter, u.phone, (SELECT count(*) FROM sales.ticket k WHERE k.trip_id = t.id AND k.status IN ('ISSUED','BOARDED'))::int AS passengers, i.photo_id IS NOT NULL AS photo, t.id AS trip_id, t.code, r.name AS route, t.status AS trip_status, v.id AS vehicle_id, v.code AS vehicle, i.lat, i.lng, n.name AS near, t.is_demo AS demo, h.full_name AS by, i.handled_at AS handled, i.help_name, i.help_eta, i.resolution
      FROM ops.incident i JOIN ops.trip t ON t.id = i.trip_id JOIN network.route r ON r.id = t.route_id JOIN iam.app_user u ON u.id = i.reported_by LEFT JOIN iam.app_user h ON h.id = i.handled_by LEFT JOIN fleet.vehicle v ON v.id = COALESCE(i.vehicle_id, t.vehicle_id) LEFT JOIN LATERAL (SELECT s.name FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = t.id ORDER BY power(s.lat - i.lat, 2) + power(s.lng - i.lng, 2) LIMIT 1) n ON i.lat IS NOT NULL WHERE i.id = ${c.params.id}`,
    ))!
    const live = i.status !== 'RESOLVED',
      running = ['SCHEDULED', 'BOARDING', 'DEPARTED'].includes(i.trip_status)
    return {
      id: i.id,
      kind: i.kind,
      kindLabel: INCIDENT[i.kind],
      severityLabel: SEVERITY[i.severity],
      status: i.status,
      statusLabel: STATUS[i.status],
      description: i.description,
      at: i.at,
      reporter: { name: i.reporter, phone: i.phone },
      passengers: i.passengers,
      hasPhoto: i.photo,
      trip: {
        id: i.trip_id,
        code: i.code,
        route: i.route,
        statusLabel: TRIP[i.trip_status],
        live: running,
        departed: i.trip_status === 'DEPARTED',
      },
      vehicle: i.vehicle_id ? { id: i.vehicle_id, code: i.vehicle! } : null,
      place:
        i.lat !== null && i.lng !== null
          ? { lat: i.lat, lng: i.lng, near: i.near ?? '', simulated: i.demo }
          : null,
      handledBy: i.by,
      handledAt: i.handled,
      help: i.help_name ? { name: i.help_name, eta: i.help_eta! } : null,
      resolution: i.resolution,
      closure:
        i.kind === 'ROAD_CLOSED' && live && i.lat !== null
          ? await this.closure(c, i.lat, i.lng!, i.trip_id)
          : null,
      can: {
        take: i.status === 'OPEN',
        help: live,
        resolve: live,
        change: live && running && c.user.grants.has('trip.assign'),
        cancel: live && running && c.user.grants.has('trip.cancel'),
      },
    }
  }
  // Bus lain yang jalurnya masih akan melewati titik itu. Yang sudah lewat tidak ikut.
  private async closure(c: Ctx<any, any, any>, lat: number, lng: number, own: string) {
    const radius = await num(c.trx, 'road.closure_radius_m'),
      hours = await num(c.trx, 'road.closure_hours'),
      paths = await routePaths(this.db)
    const list = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        route: string
        vehicle: string | null
        driver: string | null
        status: keyof typeof TRIP
        departAt: string
        route_id: string
        variant: string | null
        variant_from: number
        elapsed: number
        total: number
        delay: number
        offsets: number[]
        reroute: boolean
      }>`SELECT t.id, t.code, r.name AS route, v.code AS vehicle, d.name AS driver, t.status, t.depart_at AS "departAt", t.route_id, t.variant_id AS variant, t.variant_from, extract(epoch FROM now() - t.depart_at)::float8 AS elapsed, extract(epoch FROM t.arrive_at - t.depart_at)::float8 AS total, t.delay_min * 60 AS delay,
        (SELECT array_agg(x.offset_min ORDER BY x.seq) FROM ops.trip_stop x WHERE x.trip_id = t.id) AS offsets, EXISTS (SELECT 1 FROM network.route_variant w WHERE w.route_id = t.route_id AND w.active AND w.id IS DISTINCT FROM t.variant_id) AS reroute
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id LEFT JOIN LATERAL (SELECT u.full_name AS name FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user u ON u.id = w.user_id WHERE x.trip_id = t.id AND x.active AND x.duty = 'DRIVER') d ON true
      WHERE t.id <> ${own} AND ${inScope('r.branch_id', branchScope(c.user, 'incident.manage'))} AND (t.status = 'DEPARTED' OR (t.status IN ('SCHEDULED','BOARDING') AND t.depart_at < now() + make_interval(hours => ${hours}::int)))`,
    )
    const may = c.user.grants.has('trip.assign'),
      affected = list
        .flatMap((t) => {
          const p = tripPath(paths, t.route_id, t.variant, t.variant_from)
          if (!p) return []
          const now =
              t.status === 'DEPARTED'
                ? along(p, t.offsets, (t.elapsed * t.total) / Math.max(60, t.total + t.delay))
                    .metres
                : 0,
            m = passes(p, lat, lng, radius, now)
          return m === null
            ? []
            : [
                {
                  tripId: t.id,
                  code: t.code,
                  route: t.route,
                  vehicle: t.vehicle,
                  driver: t.driver,
                  statusLabel: TRIP[t.status],
                  departAt: t.departAt,
                  kmAhead: Math.round((m - now) / 1000),
                  canReroute: may && t.reroute,
                  on: t.status === 'DEPARTED',
                },
              ]
        })
        .sort(
          (a, b) =>
            Number(b.on) - Number(a.on) ||
            a.kmAhead - b.kmAhead ||
            a.departAt.localeCompare(b.departAt),
        )
        .map(({ on: _, ...x }) => x)
    return { radiusMetres: radius, hours, affected }
  }
  @Get('incidents/:id')
  @Endpoint({
    op: 'getIncident',
    access: { perm: ['incident.manage'] },
    params: idParams,
    response: Incident,
  })
  incident(@C() c: Ctx) {
    return this.view(c)
  }
  @Get('incidents/:id/photo')
  @Endpoint({
    op: 'getIncidentPhoto',
    access: { perm: ['incident.manage'] },
    params: idParams,
    raw: 'file',
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  async photo(@C() c: Ctx): Promise<FileOut> {
    return readPhoto(c, this.crypto, (await this.scoped(c))?.photo_id, 'laporan')
  }
  @Post('incidents/:id/handle')
  @Endpoint({
    op: 'handleIncident',
    access: { perm: ['incident.manage'] },
    params: idParams,
    body: HandleBody,
    response: Incident,
  })
  async handle(@C() c: Ctx<z.infer<typeof HandleBody>>) {
    const i = await this.scoped(c, true),
      b = c.body
    if (!i) throw new RcError('NOT_FOUND')
    if (i.status === 'RESOLVED' || (b.action === 'TAKE' && i.status !== 'OPEN'))
      throw new RcError('STATE_INVALID')
    const say = (kind: MessageKind, body: string, confirm: boolean) =>
      tellDriver(c, { trip: i.trip_id, driver: i.reported_by, kind, body, confirm })
    if (b.action === 'TAKE') {
      await sql`UPDATE ops.incident SET status = 'HANDLING', handled_by = ${c.userId}, handled_at = now() WHERE id = ${i.id}`.execute(
        c.trx,
      )
      await say('HELP', `Laporan Anda sedang ditangani ${c.user.name}.`, false)
    } else if (b.action === 'HELP') {
      const r = (await one(
        c.trx,
        sql<{
          eta: string
        }>`UPDATE ops.incident SET status = 'HANDLING', handled_by = COALESCE(handled_by, ${c.userId}), handled_at = COALESCE(handled_at, now()), help_name = ${b.name}, help_eta = now() + make_interval(mins => ${b.etaMinutes}::int) WHERE id = ${i.id} RETURNING help_eta AS eta`,
      ))!
      await event(c, i.trip_id, 'HELP_SENT', { reason: `${b.name}, sekitar ${b.etaMinutes} menit` })
      await say(
        'HELP',
        `Bantuan dalam perjalanan: ${b.name}. Perkiraan tiba ${wibText(r.eta)}.`,
        true,
      )
    } else {
      await sql`UPDATE ops.incident SET status = 'RESOLVED', handled_by = COALESCE(handled_by, ${c.userId}), handled_at = COALESCE(handled_at, now()), resolved_by = ${c.userId}, resolved_at = now(), resolution = ${b.resolution} WHERE id = ${i.id}`.execute(
        c.trx,
      )
    }
    return this.view(c)
  }
}
export async function readPhoto(
  c: Ctx<any, any, any>,
  crypto: Crypto,
  id: string | null | undefined,
  name: string,
): Promise<FileOut> {
  const p = id
    ? await one(
        c.trx,
        sql<{ body_enc: Buffer }>`SELECT body_enc FROM maint.inspection_photo WHERE id = ${id}`,
      )
    : undefined
  if (!p) throw new RcError('NOT_FOUND')
  return {
    filename: `${name}-${c.params.id}.jpg`,
    contentType: 'image/jpeg',
    body: Buffer.from(crypto.decrypt(`maint.inspection_photo:${id}`, p.body_enc), 'base64'),
  }
}

@Controller('staff/v1/field')
export class FieldCrewController {
  // Dibaca berkala oleh aplikasi driver. Pesan yang terkirim di sini dicatat sebagai diterima.
  @Get('inbox')
  @Endpoint({
    op: 'fieldInbox',
    access: { perm: ['trip.operate'] },
    writes: true,
    response: obj({
      serverTime: at,
      pollSeconds: z.int(),
      moving: z.boolean(),
      canSend: z.boolean(),
      replies: z.array(z.string()),
      incidentKinds: Options,
      messages: z.array(
        obj({
          id: uuid,
          fromOffice: z.boolean(),
          kindLabel: z.string(),
          body: z.string(),
          at,
          needsReply: z.boolean(),
          stateLabel: z.string(),
        }),
      ),
    }),
  })
  async inbox(@C() c: Ctx) {
    await sql`UPDATE ops.crew_message SET received_at = now() WHERE driver_id = ${c.userId} AND direction = 'TO_DRIVER' AND received_at IS NULL`.execute(
      c.trx,
    )
    const t = await myTrip(c),
      moving =
        !!t?.vehicle_id &&
        !!(await one(
          c.trx,
          sql`SELECT 1 FROM ops.position_latest WHERE vehicle_id = ${t.vehicle_id} AND speed_kmh > core.num('crew.moving_kmh') AND recorded_at > now() - interval '2 minutes'`,
        ))
    const list = await rows(
      c.trx,
      sql<{
        id: string
        direction: string
        kind: MessageKind
        body: string
        at: string
        must: boolean
        confirmed: string | null
        handled: string | null
      }>`SELECT id, direction, kind, body, sent_at AS at, must_confirm AS must, confirmed_at AS confirmed, handled_at AS handled FROM ops.crew_message WHERE driver_id = ${c.userId} AND sent_at > now() - interval '3 days' ORDER BY sent_at DESC, id DESC LIMIT 30`,
    )
    return {
      serverTime: new Date().toISOString(),
      pollSeconds: POLL_SECONDS,
      moving,
      canSend: !!t,
      replies: DRIVER_REPLIES,
      incidentKinds: options(
        Object.fromEntries(Object.entries(INCIDENT).filter(([k]) => k !== 'SOS')),
      ),
      messages: list.map((m) => {
        const fromOffice = m.direction === 'TO_DRIVER'
        return {
          id: m.id,
          fromOffice,
          kindLabel: MESSAGE[m.kind],
          body: m.body,
          at: m.at,
          needsReply: fromOffice && m.must && !m.confirmed,
          stateLabel: fromOffice
            ? m.confirmed
              ? 'Sudah dijawab'
              : m.must
                ? 'Perlu dijawab'
                : ''
            : m.handled
              ? 'Sudah dibaca kantor'
              : 'Terkirim',
        }
      }),
    }
  }
  @Post('messages')
  @Endpoint({
    op: 'sendFieldMessage',
    access: { perm: ['trip.operate'] },
    status: 201,
    limit: [60, 600],
    body: obj({ clientUuid: uuid, body: text(300, 2) }),
    response: obj({ id: uuid }),
  })
  async send(@C() c: Ctx<{ clientUuid: string; body: string }>) {
    const old = () =>
      one(
        c.trx,
        sql<{
          id: string
          driver_id: string
        }>`SELECT id, driver_id FROM ops.crew_message WHERE client_uuid = ${c.body.clientUuid}`,
      )
    if (!(await old())) {
      const t = await myTrip(c)
      if (!t) throw new RcError('NOT_FOUND')
      await sql`INSERT INTO ops.crew_message (client_uuid, trip_id, vehicle_id, driver_id, direction, body, sent_by) VALUES (${c.body.clientUuid}, ${t.id}, ${t.vehicle_id}, ${c.userId}, 'FROM_DRIVER', ${c.body.body}, ${c.userId}) ON CONFLICT (client_uuid) DO NOTHING`.execute(
        c.trx,
      )
    }
    const m = await old()
    if (m?.driver_id !== c.userId) throw new RcError('IDEMPOTENCY_REUSED')
    return { id: m.id }
  }
  // Siap: pesannya dijawab, dan bila menyangkut tugas, tugasnya ikut dikonfirmasi.
  @Post('messages/:id/confirm')
  @Endpoint({
    op: 'confirmFieldMessage',
    access: { perm: ['trip.operate'] },
    params: idParams,
    body: empty,
    response: Done,
  })
  async confirm(@C() c: Ctx) {
    const m = await one(
      c.trx,
      sql<{
        id: string
        kind: MessageKind
        trip_id: string
      }>`SELECT id, kind, trip_id FROM ops.crew_message WHERE id = ${c.params.id} AND driver_id = ${c.userId} AND direction = 'TO_DRIVER' FOR UPDATE`,
    )
    if (!m) throw new RcError('NOT_FOUND')
    await sql`UPDATE ops.crew_message SET received_at = COALESCE(received_at, now()), confirmed_at = now() WHERE id = ${m.id} AND confirmed_at IS NULL`.execute(
      c.trx,
    )
    if (
      ['ROUTE', 'STOPS', 'VEHICLE', 'DRIVER'].includes(m.kind) &&
      !(await one(
        c.trx,
        sql`SELECT 1 FROM ops.crew_message WHERE trip_id = ${m.trip_id} AND driver_id = ${c.userId} AND must_confirm AND confirmed_at IS NULL AND kind IN ('ROUTE','STOPS','VEHICLE','DRIVER')`,
      ))
    )
      await sql`UPDATE ops.trip_crew x SET confirmed_at = COALESCE(x.confirmed_at, now()) FROM ops.crew w WHERE w.id = x.crew_id AND w.user_id = ${c.userId} AND x.trip_id = ${m.trip_id} AND x.active`.execute(
        c.trx,
      )
    return DONE
  }
  private async mine(c: Ctx<any>, status: string[]) {
    const t = await one(
      c.trx,
      sql<{
        id: string
        crew: string
        vehicle_id: string | null
        status: string
        route: string
      }>`SELECT t.id, x.crew_id AS crew, t.vehicle_id, t.status, r.name AS route FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active JOIN ops.crew w ON w.id = x.crew_id WHERE t.id = ${c.params.id} AND w.user_id = ${c.userId} FOR UPDATE OF t`,
    )
    if (!t) throw new RcError('NOT_FOUND')
    if (!status.includes(t.status)) throw new RcError('STATE_INVALID')
    return t
  }
  // Driver boleh menolak sebelum berangkat. Kantor langsung melihatnya di antrean dan memilih pengganti.
  @Post('trips/:id/decline')
  @Endpoint({
    op: 'declineDuty',
    access: { perm: ['trip.operate'] },
    params: idParams,
    body: obj({ reason: text(200, 5) }),
    response: Done,
  })
  async decline(@C() c: Ctx<{ reason: string }>) {
    const t = await this.mine(c, ['SCHEDULED', 'BOARDING'])
    await sql`SELECT ops.crew_end(${t.id}, ${t.crew}, ${c.body.reason})`.execute(c.trx)
    await sql`INSERT INTO ops.crew_message (trip_id, vehicle_id, driver_id, direction, kind, body, sent_by) VALUES (${t.id}, ${t.vehicle_id}, ${c.userId}, 'FROM_DRIVER', 'DECLINE', ${`Menolak tugas ${t.route}: ${c.body.reason}`.slice(0, 500)}, ${c.userId})`.execute(
      c.trx,
    )
    await event(c, t.id, 'DUTY_DECLINED', { reason: c.body.reason })
    return DONE
  }
  @Post('trips/:id/events')
  @Endpoint({
    op: 'addTripEvent',
    access: { perm: ['trip.operate'] },
    params: idParams,
    limit: [120, 3600],
    body: obj({
      clientUuid: uuid,
      kind: z.enum(['STOP_ARRIVED', 'REST_START', 'REST_END']),
      stopSeq: z.int().min(2).max(200).optional(),
      at,
    }).refine((b) => (b.kind === 'STOP_ARRIVED') === (b.stopSeq !== undefined), {
      path: ['stopSeq'],
    }),
    response: Done,
  })
  async add(@C() c: Ctx<{ clientUuid: string; kind: string; stopSeq?: number; at: string }>) {
    const t = await this.mine(c, ['DEPARTED']),
      b = c.body
    const stop =
      b.stopSeq &&
      (await one(
        c.trx,
        sql<{
          name: string
        }>`SELECT s.name FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = ${t.id} AND x.seq = ${b.stopSeq} AND NOT x.skipped`,
      ))
    if (b.stopSeq && !stop) throw new RcError('STOP_INVALID')
    await event(
      c,
      t.id,
      b.kind,
      stop ? { seq: b.stopSeq, reason: stop.name } : {},
      b.clientUuid,
      b.at,
    )
    return DONE
  }
}
