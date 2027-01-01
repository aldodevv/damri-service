import { Controller, Get, Inject } from '@nestjs/common'
import { z } from 'zod'
import { along, encodePath, routePaths, thin, tripPath } from '../live.js'
import { one, rows, sql, type Db, type Trx } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  Endpoint,
  idParams,
  obj,
  rupiah,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { DB } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'
import {
  all,
  between,
  branchOptions,
  Branches,
  equals,
  freeText,
  keysOf,
  like,
  range,
  SERVICES,
} from '../platform/table.js'
import { ExpiryReminder, expiryReminders, inScope } from './staff-fleet.js'

const SOURCE = { GPS: 'GPS', DRIVER_APP: 'HP driver', SIMULATED: 'Simulasi' } as const
const AFFECTED = sql`(SELECT count(*) FROM sales.ticket k WHERE k.trip_id = t.id AND k.status IN ('HELD','ISSUED','BOARDED'))::int`
const ACTION = { INSERT: 'Dibuat', UPDATE: 'Diubah', DELETE: 'Dihapus' } as const
export const AuditQuery = obj({
  ...range,
  entity: z
    .string()
    .regex(/^[a-z_.]{1,60}$/)
    .optional(),
  action: z.enum(['INSERT', 'UPDATE', 'DELETE']).optional(),
  q: freeText,
  before: z.coerce.number().int().positive().optional(),
})
export type AuditQ = z.infer<typeof AuditQuery>
const Audit = obj({
  id: z.int(),
  at,
  actor: z.string(),
  action: z.string(),
  entity: z.string(),
  changedFields: z.array(z.string()),
  sealed: z.boolean(),
})
// Hanya nama kolom yang berubah. Isinya bisa memuat data pribadi, jadi tidak dikirim.
export async function auditList(c: Ctx<any, any, any>, q: Partial<AuditQ>, size: number) {
  const sealed = (await one(
    c.trx,
    sql<{ n: number }>`SELECT COALESCE(max(to_id), 0) AS n FROM audit.seal`,
  ))!.n
  const items = await rows(
    c.trx,
    sql<
      Omit<z.infer<typeof Audit>, 'action'> & { action: keyof typeof ACTION }
    >`SELECT l.id, l.at, COALESCE(u.full_name, 'Sistem') AS actor, l.action, l.entity,
      CASE WHEN l.action = 'UPDATE' THEN ARRAY(SELECT n.key FROM jsonb_each(l.after) n WHERE n.value IS DISTINCT FROM l.before -> n.key ORDER BY 1) ELSE '{}'::text[] END AS "changedFields", l.id <= ${sealed} AS sealed
    FROM audit.log l LEFT JOIN iam.app_user u ON u.id = l.actor_id WHERE ${all([equals('l.entity', q.entity), equals('l.action', q.action), between('l.at', q), q.q && sql`u.full_name ILIKE ${like(q.q)}`, q.before && sql`l.id < ${q.before}`])} ORDER BY l.id DESC LIMIT ${size}`,
  )
  return { sealed, items: items.map((x) => ({ ...x, action: ACTION[x.action] })) }
}

export const LATE_MIN = 15,
  STALE_MIN = 2
const LIVE = {
  ON_TIME: 'Tepat waktu',
  LATE: 'Terlambat',
  BLOCKED: 'Terkunci',
  STALE: `Posisi lama (> ${STALE_MIN} menit)`,
  IDLE: 'Siap di pool',
} as const
const COMP_STATUS = {
  GOOD: 'Baik',
  MONITOR: 'Pantau',
  WARNING: 'Perhatian',
  CRITICAL: 'Kritis',
} as const
type LiveStatus = keyof typeof LIVE
const Live = obj({
  vehicleId: uuid,
  vehicleCode: z.string(),
  plateNo: z.string(),
  type: z.string(),
  branchId: uuid,
  branch: z.string(),
  lat: z.number(),
  lng: z.number(),
  speedKmh: z.int(),
  heading: z.int(),
  recordedAt: at,
  ageSeconds: z.int(),
  source: z.enum(['GPS', 'DRIVER_APP', 'SIMULATED']),
  sourceLabel: z.string(),
  status: z.enum(keysOf(LIVE)),
  statusLabel: z.string(),
  blockedReason: z.string().nullable(),
  healthScore: z.int(),
  safetyGrade: z.enum(['A', 'B', 'C', 'D']),
  fleetAvgHealth: z.int(),
  operatingWarning: z.boolean(),
  warningSeverity: z.enum(['NONE', 'WARNING', 'CRITICAL']),
  warningSummary: z.string().nullable(),
  componentAlertCount: z.int(),
  trip: obj({
    id: uuid,
    code: z.string(),
    routeCode: z.string(),
    route: z.string(),
    lineCode: z.string(),
    color: z.string(),
    delayMinutes: z.int(),
    arriveAt: at,
    progressPct: z.int(),
    passengers: z.int(),
    nextStop: z.string(),
    nextStopAt: at,
  }).nullable(),
})
const LiveQuery = obj({
  branchId: uuid.optional(),
  route: z
    .string()
    .regex(/^[\w-]{1,40}$/)
    .optional(),
  status: z.enum(keysOf(LIVE)).optional(),
})
type LiveQ = z.infer<typeof LiveQuery>
// queueKey berubah saat antrean Butuh respons berubah, supaya dashboard membacanya lagi saat itu juga.
const Fleet = obj({
  queueKey: z.string(),
  serverTime: at,
  simulated: z.boolean(),
  count: z.int(),
  counts: z.array(obj({ status: z.enum(keysOf(LIVE)), label: z.string(), count: z.int() })),
  items: z.array(Live),
})
export const NO_COLOR = '#475569'
export const iso = (x: ReturnType<typeof sql>) => sql`to_char(${x}, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`
// Perkiraan tiba di halte: jadwal ditambah keterlambatan yang dibagi rata sepanjang jalan.
export const ETA = sql`(t.depart_at + make_interval(secs => x.offset_min * 60 * (1 + t.delay_min * 60 / GREATEST(60, extract(epoch FROM t.arrive_at - t.depart_at)))::float8))`
const STOPS = {
  TERMINAL: 'Terminal',
  POOL: 'Pool DAMRI',
  STATION: 'Stasiun',
  AIRPORT: 'Bandara',
  REST_AREA: 'Tempat istirahat',
  PORT: 'Pelabuhan',
  BORDER: 'Pos lintas batas',
  STOP: 'Titik henti',
} as const
const DUTY = { DRIVER: 'Driver', CO_DRIVER: 'Driver pendamping', ATTENDANT: 'Kru' } as const
const Halt = {
  code: z.string(),
  name: z.string(),
  city: z.string(),
  kind: z.enum(keysOf(STOPS)),
  kindLabel: z.string(),
  lat: z.number(),
  lng: z.number(),
}
const CHECKS = {
  LIST: 'Dicocokkan dengan daftar jalan DAMRI',
  POINTS: 'DAMRI hanya memberi titik awal dan akhir',
  NONE: 'DAMRI belum menulis jalannya',
} as const
export const CREDIT = 'Jalan: © OpenStreetMap contributors (ODbL)'
// posisi ringkas: [id bus, lintang, bujur, km/jam, arah, umur posisi dalam detik]
const Positions = obj({
  serverTime: at,
  positions: z.array(z.tuple([uuid, z.number(), z.number(), z.int(), z.int(), z.int()])),
})
const QUEUE_SIG = (scope: string[] | null) =>
  sql`concat((SELECT string_agg(concat(i.id, i.status, i.help_eta), ',' ORDER BY i.id) FROM ops.incident i JOIN ops.trip t ON t.id = i.trip_id JOIN network.route r ON r.id = t.route_id WHERE i.status <> 'RESOLVED' AND ${inScope('r.branch_id', scope)}), '|', (SELECT string_agg(concat(m.id, m.received_at, m.sent_at < now() - make_interval(mins => core.num('crew.confirm_minutes')::int)), ',' ORDER BY m.id) FROM ops.crew_message m JOIN ops.trip t ON t.id = m.trip_id JOIN network.route r ON r.id = t.route_id WHERE m.handled_at IS NULL AND m.confirmed_at IS NULL AND (m.must_confirm OR m.direction = 'FROM_DRIVER') AND m.sent_at > now() - interval '1 day' AND ${inScope('r.branch_id', scope)}))`
// counts dihitung sebelum disaring status, supaya tombol penyaring tetap menunjukkan jumlahnya.
async function snapshot(
  trx: Trx,
  scope: string[] | null,
  q: LiveQ,
  id?: string,
): Promise<z.infer<typeof Fleet>> {
  const list = await rows(
    trx,
    sql<
      Omit<z.infer<typeof Live>, 'status' | 'statusLabel' | 'speedKmh' | 'sourceLabel'> & {
        speed: number
      }
    >`
    SELECT v.id AS "vehicleId", v.code AS "vehicleCode", v.plate_no AS "plateNo", y.name AS type, v.branch_id AS "branchId", b.name AS branch, p.lat, p.lng, COALESCE(p.speed_kmh, 0) AS speed, COALESCE(p.heading, 0)::int AS heading, p.recorded_at AS "recordedAt", GREATEST(0, extract(epoch FROM now() - p.recorded_at))::int AS "ageSeconds", p.source, fleet.block_reason(v.id, current_date) AS "blockedReason",
      s.health_score AS "healthScore", s.safety_grade AS "safetyGrade", s.fleet_avg_health AS "fleetAvgHealth", s.operating_warning AS "operatingWarning",
      s.warning_severity AS "warningSeverity", s.warning_summary AS "warningSummary", (s.critical_component_count + s.warning_component_count)::int AS "componentAlertCount", t.trip
    FROM ops.position_latest p JOIN fleet.vehicle v ON v.id = p.vehicle_id JOIN maint.v_fleet_safety s ON s.id = v.id JOIN fleet.vehicle_type y ON y.id = v.type_id JOIN iam.branch b ON b.id = v.branch_id LEFT JOIN LATERAL (SELECT r.code, COALESCE(h.line_code, r.code) AS line, jsonb_build_object('id', t.id, 'code', t.code, 'routeCode', r.code, 'route', r.name, 'lineCode', COALESCE(h.line_code, r.code), 'color', COALESCE(h.color, ${NO_COLOR}), 'delayMinutes', t.delay_min, 'arriveAt', ${iso(sql`t.arrive_at + make_interval(mins => t.delay_min)`)},
        'progressPct', GREATEST(0, LEAST(99, round(100 * extract(epoch FROM now() - t.depart_at) / extract(epoch FROM t.arrive_at + make_interval(mins => t.delay_min) - t.depart_at))))::int, 'passengers', (SELECT count(*) FROM sales.ticket k WHERE k.trip_id = t.id AND k.status IN ('ISSUED','BOARDED')), 'nextStop', n.name, 'nextStopAt', ${iso(sql`n.eta`)}) AS trip
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id LEFT JOIN network.route_path h ON h.route_id = r.id CROSS JOIN LATERAL (SELECT s.name, ${ETA} AS eta FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = t.id AND x.seq > 1 AND NOT x.skipped ORDER BY (${ETA} > now()) DESC, CASE WHEN ${ETA} > now() THEN x.seq ELSE -x.seq END LIMIT 1) n
      WHERE t.vehicle_id = v.id AND t.status = 'DEPARTED' ORDER BY t.depart_at DESC LIMIT 1) t ON true
    WHERE v.status = 'ACTIVE' AND ${inScope('v.branch_id', scope)} AND ${all([equals('v.branch_id', q.branchId), q.route && sql`${q.route} IN (t.code, t.line)`, id && sql`v.id = ${id}`])} ORDER BY v.code LIMIT 1000`,
  )
  const items = list.map(({ speed, ...v }) => {
    const status: LiveStatus = v.blockedReason
      ? 'BLOCKED'
      : v.ageSeconds > STALE_MIN * 60
        ? 'STALE'
        : !v.trip
          ? 'IDLE'
          : v.trip.delayMinutes > LATE_MIN
            ? 'LATE'
            : 'ON_TIME'
    return {
      ...v,
      speedKmh: Math.round(speed),
      sourceLabel: SOURCE[v.source],
      status,
      statusLabel: LIVE[status],
    }
  })
  const queueKey = (await one(trx, sql<{ k: string }>`SELECT md5(${QUEUE_SIG(scope)}) AS k`))!.k
  return {
    queueKey,
    serverTime: new Date().toISOString(),
    simulated: items.some((i) => i.source === 'SIMULATED'),
    count: items.length,
    counts: keysOf(LIVE).map((status) => ({
      status,
      label: LIVE[status],
      count: items.filter((i) => i.status === status).length,
    })),
    items: q.status ? items.filter((i) => i.status === q.status) : items,
  }
}

@Controller('staff/v1')
export class StaffControlController {
  constructor(@Inject(DB) private readonly db: Db) {}
  @Get('ops/attention')
  @Endpoint({
    op: 'tripsNeedingAttention',
    access: { perm: ['trip.read'] },
    response: obj({
      serverTime: at,
      count: z.int(),
      passengersAffected: z.int(),
      items: z.array(
        obj({
          id: uuid,
          code: z.string(),
          route: z.string(),
          branch: z.string(),
          departAt: at,
          vehicle: z.string().nullable(),
          reason: z.string(),
          passengers: z.int(),
          canReplace: z.boolean(),
        }),
      ),
    }),
  })
  async attention(@C() c: Ctx) {
    const canReplace = c.user.grants.has('trip.assign'),
      items = (
        await rows(
          c.trx,
          sql<{
            id: string
            passengers: number
          }>`SELECT t.id, t.code, r.name AS route, b.name AS branch, t.depart_at AS "departAt", v.code AS vehicle, x.reason, ${AFFECTED} AS passengers
      FROM ops.v_trip_attention x JOIN ops.trip t ON t.id = x.id JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id WHERE ${inScope('r.branch_id', branchScope(c.user, 'trip.read'))} ORDER BY t.depart_at LIMIT 100`,
        )
      ).map((x) => ({ ...x, canReplace }))
    return {
      serverTime: new Date().toISOString(),
      count: items.length,
      passengersAffected: items.reduce((s, i) => s + i.passengers, 0),
      items,
    }
  }
  @Get('ops/safety-warnings')
  @Endpoint({
    op: 'operatingSafetyWarnings',
    access: { perm: ['map.read'] },
    response: obj({
      count: z.int(),
      fleetAvgHealth: z.int(),
      minHealthScore: z.int(),
      items: z.array(
        obj({
          vehicleId: uuid,
          vehicleCode: z.string(),
          plateNo: z.string(),
          branch: z.string(),
          type: z.string(),
          chassisBrand: z.string().nullable(),
          healthScore: z.int(),
          safetyGrade: z.enum(['A', 'B', 'C', 'D']),
          fleetAvgHealth: z.int(),
          minHealthScore: z.int(),
          warningSeverity: z.enum(['NONE', 'WARNING', 'CRITICAL']),
          warningSummary: z.string().nullable(),
          componentAlertCount: z.int(),
          openFindingsCount: z.int(),
          tripId: uuid.nullable(),
          tripCode: z.string().nullable(),
          routeName: z.string().nullable(),
          passengers: z.int(),
        }),
      ),
    }),
  })
  async safetyWarnings(@C() c: Ctx) {
    const scope = branchScope(c.user, 'map.read')
    const meta = await one(
      c.trx,
      sql<{
        avg: number
        min: number
      }>`SELECT COALESCE(max(fleet_avg_health), 0)::int AS avg, COALESCE(max(min_health_score), 60)::int AS min FROM maint.v_fleet_safety WHERE ${inScope('branch_id', scope)}`,
    )
    const items = await rows(
      c.trx,
      sql`
      SELECT s.id AS "vehicleId", s.code AS "vehicleCode", s.plate_no AS "plateNo", b.name AS branch, y.name AS type, v.chassis_brand AS "chassisBrand",
        s.health_score AS "healthScore", s.safety_grade AS "safetyGrade", s.fleet_avg_health AS "fleetAvgHealth", s.min_health_score AS "minHealthScore",
        s.warning_severity AS "warningSeverity", s.warning_summary AS "warningSummary",
        (s.critical_component_count + s.warning_component_count)::int AS "componentAlertCount",
        s.open_findings_count AS "openFindingsCount",
        s.active_trip_id AS "tripId", s.active_trip_code AS "tripCode", s.active_route_name AS "routeName", s.active_passengers AS passengers
      FROM maint.v_fleet_safety s
      JOIN fleet.vehicle v ON v.id = s.id
      JOIN fleet.vehicle_type y ON y.id = v.type_id
      JOIN iam.branch b ON b.id = s.branch_id
      WHERE s.operating_warning AND ${inScope('s.branch_id', scope)}
      ORDER BY (s.warning_severity = 'CRITICAL') DESC, s.health_score ASC, s.code
      LIMIT 50`,
    )
    return {
      count: items.length,
      fleetAvgHealth: meta?.avg ?? 0,
      minHealthScore: meta?.min ?? 60,
      items,
    }
  }

  // Bus yang sudah di jalan diganti mulai sekarang, bukan sejak berangkat.
  private async slot(c: Ctx) {
    const t = await one(
      c.trx,
      sql<{
        id: string
        status: string
        vehicle_id: string | null
        type_id: string
        rank: number
        depart_at: string
        arrive_at: string
      }>`SELECT t.id, t.status, t.vehicle_id, t.vehicle_type_id AS type_id, sc.rank, CASE WHEN t.status = 'DEPARTED' THEN GREATEST(now(), t.depart_at) ELSE t.depart_at END AS depart_at, CASE WHEN t.status = 'DEPARTED' THEN GREATEST(t.arrive_at, now() + interval '1 hour') ELSE t.arrive_at END AS arrive_at
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id JOIN fleet.service_class sc ON sc.code = y.class_code WHERE t.id = ${c.params.id} AND ${inScope('r.branch_id', branchScope(c.user, 'trip.assign'))}`,
    )
    if (!t) throw new RcError('NOT_FOUND')
    if (!['SCHEDULED', 'BOARDING', 'DEPARTED'].includes(t.status))
      throw new RcError('STATE_INVALID')
    return t
  }
  @Get('ops/trips/:id/replacement-vehicles')
  @Endpoint({
    op: 'findReplacementVehicles',
    access: { perm: ['trip.assign'] },
    params: idParams,
    response: obj({
      passengers: z.int(),
      count: z.int(),
      items: z.array(
        obj({
          id: uuid,
          code: z.string(),
          plateNo: z.string(),
          type: z.string(),
          branch: z.string(),
          capacity: z.int(),
          riskScore: z.int(),
          classChange: z.enum(['SAME', 'UPGRADE', 'DOWNGRADE']),
          classLabel: z.string(),
          recommended: z.boolean(),
        }),
      ),
    }),
  })
  async replacements(@C() c: Ctx) {
    const t = await this.slot(c)
    const list = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        plateNo: string
        type: string
        branch: string
        capacity: number
        riskScore: number
        rank: number
      }>`SELECT v.id, v.code, v.plate_no AS "plateNo", y.name AS type, b.name AS branch, y.capacity, k.score AS "riskScore", sc.rank
      FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id JOIN fleet.service_class sc ON sc.code = y.class_code JOIN iam.branch b ON b.id = v.branch_id JOIN maint.v_vehicle_risk k ON k.id = v.id
      WHERE v.id IS DISTINCT FROM ${t.vehicle_id}::uuid AND fleet.block_reason(v.id, (${t.arrive_at}::timestamptz AT TIME ZONE b.timezone)::date) IS NULL
        AND NOT EXISTS (SELECT 1 FROM fleet.vehicle_assignment a WHERE a.vehicle_id = v.id AND a.trip_id IS DISTINCT FROM ${t.id}::uuid AND a.during && tstzrange(${t.depart_at}, ${t.arrive_at}))
        AND y.capacity >= (SELECT count(*) FROM sales.ticket s WHERE s.trip_id = ${t.id} AND s.status IN ('HELD','ISSUED','BOARDED'))
        AND NOT EXISTS (SELECT 1 FROM sales.ticket s WHERE s.trip_id = ${t.id} AND s.seat_no IS NOT NULL AND s.status IN ('HELD','ISSUED','BOARDED') AND (NOT EXISTS (SELECT 1 FROM fleet.seat_layout_cell l WHERE l.layout_id = y.layout_id AND l.seat_no = s.seat_no)
          OR EXISTS (SELECT 1 FROM fleet.seat_block x WHERE x.vehicle_id = v.id AND x.seat_no = s.seat_no AND x.released_at IS NULL)))
        AND (y.layout_id IS NULL) = ((SELECT layout_id FROM fleet.vehicle_type WHERE id = ${t.type_id}) IS NULL)
      ORDER BY (sc.rank = ${t.rank}) DESC, (sc.rank > ${t.rank}) DESC, k.score, v.code LIMIT 20`,
    )
    const n = await one(
      c.trx,
      sql<{ n: number }>`SELECT ${AFFECTED} AS n FROM ops.trip t WHERE t.id = ${t.id}`,
    )
    return {
      passengers: n!.n,
      count: list.length,
      items: list.map(({ rank, ...v }, i) => {
        const classChange =
          rank === t.rank
            ? ('SAME' as const)
            : rank > t.rank
              ? ('UPGRADE' as const)
              : ('DOWNGRADE' as const)
        return {
          ...v,
          classChange,
          classLabel: { SAME: 'Kelas sama', UPGRADE: 'Kelas naik', DOWNGRADE: 'Kelas turun' }[
            classChange
          ],
          recommended: i === 0 && classChange !== 'DOWNGRADE',
        }
      }),
    }
  }
  @Get('ops/live')
  @Endpoint({
    op: 'liveFleet',
    access: { perm: ['map.read'] },
    query: LiveQuery,
    response: Fleet.extend({
      branches: Branches,
      lines: z.array(
        obj({
          code: z.string(),
          name: z.string(),
          service: z.enum(keysOf(SERVICES)),
          serviceLabel: z.string(),
        }),
      ),
    }),
  })
  async live(@C() c: Ctx<unknown, LiveQ>) {
    const scope = branchScope(c.user, 'map.read')
    const lines = (
      await rows(
        c.trx,
        sql<{
          code: string
          name: string
          service: keyof typeof SERVICES
        }>`SELECT DISTINCT ON (COALESCE(h.line_code, r.code)) COALESCE(h.line_code, r.code) AS code, r.name, r.service FROM network.route r LEFT JOIN network.route_path h ON h.route_id = r.id
      WHERE r.active AND ${inScope('r.branch_id', scope)} ORDER BY 1, r.code`,
      )
    ).map((x) => ({ ...x, serviceLabel: SERVICES[x.service] }))
    return {
      ...(await snapshot(c.trx, scope, c.query)),
      branches: await branchOptions(c.trx, scope),
      lines,
    }
  }
  @Get('ops/network')
  @Endpoint({
    op: 'networkMap',
    access: { perm: ['map.read'] },
    response: obj({
      credit: z.string(),
      count: z.int(),
      stopCount: z.int(),
      totalKm: z.int(),
      corridors: z.array(obj({ id: z.int(), path: z.string() })),
      lines: z.array(
        obj({
          code: z.string(),
          name: z.string(),
          service: z.enum(keysOf(SERVICES)),
          serviceLabel: z.string(),
          branchId: uuid,
          branch: z.string(),
          color: z.string(),
          km: z.int(),
          minutes: z.int(),
          path: z.string(),
          back: z.string().nullable(),
          corridors: z.array(z.array(z.int())),
          roads: z.array(z.string()),
          stops: z.array(obj(Halt)),
          check: obj({
            source: z.enum(keysOf(CHECKS)),
            label: z.string(),
            listed: z.int(),
            found: z.int(),
            missing: z.array(z.string()),
          }),
        }),
      ),
    }),
  })
  async network(@C() c: Ctx) {
    const scope = branchScope(c.user, 'map.read'),
      paths = await routePaths(this.db)
    const list = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        name: string
        service: keyof typeof SERVICES
        branchId: string
        branch: string
        color: string
        minutes: number
        back: string | null
        corridors: number[][]
        roads: string[]
        source: keyof typeof CHECKS
        listed: number
        found: number
        missing: string[]
        stops: {
          code: string
          name: string
          city: string
          kind: keyof typeof STOPS
          lat: number
          lng: number
        }[]
      }>`
      SELECT DISTINCT ON (h.line_code) r.id, k.id AS back, jsonb_build_array(h.corridors, COALESCE(k.corridors, '{}')) AS corridors, h.roads, h.check_source AS source, h.check_listed AS listed, h.check_found AS found, h.check_missing AS missing, h.line_code AS code, r.name, r.service, b.id AS "branchId", b.name AS branch, h.color, s.minutes, s.stops FROM network.route_path h JOIN network.route r ON r.id = h.route_id JOIN iam.branch b ON b.id = r.branch_id
      LEFT JOIN LATERAL (SELECT z.route_id AS id, z.corridors FROM network.route_path z WHERE z.line_code = h.line_code AND z.route_id <> h.route_id LIMIT 1) k ON true
      CROSS JOIN LATERAL (SELECT max(x.offset_min) AS minutes, jsonb_agg(jsonb_build_object('code', p.code, 'name', p.name, 'city', p.city, 'kind', p.kind, 'lat', p.lat, 'lng', p.lng) ORDER BY x.seq) AS stops FROM network.route_stop x JOIN network.stop p ON p.id = x.stop_id WHERE x.route_id = r.id) s
      WHERE r.active AND ${inScope('r.branch_id', scope)} ORDER BY h.line_code, r.code`,
    )
    const lines = list.map(({ id, back, source, listed, found, missing, ...x }) => {
      const p = paths.get(id)!,
        q = back ? paths.get(back) : undefined
      return {
        ...x,
        serviceLabel: SERVICES[x.service],
        km: Math.round(p.d.at(-1)! / 1000),
        path: encodePath(thin(p, 25)),
        back: q ? encodePath(thin(q, 25)) : null,
        stops: x.stops.map((h) => ({ ...h, kindLabel: STOPS[h.kind] })),
        check: { source, label: CHECKS[source], listed, found, missing },
      }
    })
    const used = [...new Set(lines.flatMap((l) => l.corridors.flat().map(Math.abs)))]
    const corridors = used.length
      ? await rows(
          c.trx,
          sql<{
            id: number
            path: string
          }>`SELECT id, path FROM network.corridor WHERE id = ANY(${used}::int[]) ORDER BY id`,
        )
      : []
    return {
      credit: CREDIT,
      count: lines.length,
      stopCount: new Set(lines.flatMap((l) => l.stops.map((h) => h.code))).size,
      totalKm: lines.reduce((n, l) => n + l.km, 0),
      corridors,
      lines,
    }
  }
  @Get('ops/live/vehicles/:id')
  @Endpoint({
    op: 'liveVehicle',
    access: { perm: ['map.read'] },
    params: idParams,
    response: Live.extend({
      capacity: z.int(),
      amenities: z.array(z.string()),
      odometerKm: z.int(),
      yearMade: z.int(),
      simulated: z.boolean(),
      credit: z.string(),
      chassisBrand: z.string().nullable(),
      chassisModel: z.string().nullable(),
      bodyBuilder: z.string().nullable(),
      fuelType: z.enum(['DIESEL', 'EV', 'HYBRID', 'CNG']),
      openFindingsCount: z.int(),
      warningComponents: z.array(
        obj({
          name: z.string(),
          position: z.string(),
          brand: z.string(),
          measuredValue: z.number().nullable(),
          measuredUnit: z.string().nullable(),
          minSafeValue: z.number().nullable(),
          status: z.enum(['GOOD', 'MONITOR', 'WARNING', 'CRITICAL']),
          statusLabel: z.string(),
        }),
      ),
      journey: obj({
        serviceLabel: z.string(),
        departAt: at,
        arriveAt: at,
        km: z.int(),
        doneKm: z.int(),
        leftKm: z.int(),
        occupancyPct: z.int(),
        boarded: z.int(),
        path: z.string().nullable(),
        stops: z.array(
          obj({
            ...Halt,
            planAt: at,
            estimateAt: at,
            state: z.enum(['PASSED', 'NEXT', 'AHEAD', 'SKIPPED']),
            stateLabel: z.string(),
          }),
        ),
        crew: z.array(obj({ name: z.string(), duty: z.string() })),
        checkedAt: at.nullable(),
      }).nullable(),
    }),
  })
  async liveOne(@C() c: Ctx) {
    const v = (await snapshot(c.trx, branchScope(c.user, 'map.read'), {}, c.params.id!)).items[0]
    if (!v) throw new RcError('NOT_FOUND')
    const more = (await one(
      c.trx,
      sql<{
        capacity: number
        amenities: string[]
        odometerKm: number
        yearMade: number
        chassisBrand: string | null
        chassisModel: string | null
        bodyBuilder: string | null
        fuelType: 'DIESEL' | 'EV' | 'HYBRID' | 'CNG'
        openFindingsCount: number
      }>`SELECT y.capacity, y.amenities, v.odometer_km AS "odometerKm", v.year_made AS "yearMade",
      v.chassis_brand AS "chassisBrand", v.chassis_model AS "chassisModel", v.body_builder AS "bodyBuilder", v.fuel_type AS "fuelType",
      (SELECT count(*) FROM maint.finding f WHERE f.vehicle_id = v.id AND f.status <> 'VERIFIED')::int AS "openFindingsCount"
      FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id WHERE v.id = ${v.vehicleId}`,
    ))!
    const warnComps = (
      await rows(
        c.trx,
        sql<{
          name: string
          position: string
          brand: string
          measuredValue: number | null
          measuredUnit: string | null
          minSafeValue: number | null
          status: keyof typeof COMP_STATUS
        }>`SELECT name, position, brand, measured_value::float8 AS "measuredValue", measured_unit AS "measuredUnit", min_safe_value::float8 AS "minSafeValue", effective_status AS status
      FROM fleet.v_vehicle_component WHERE vehicle_id = ${v.vehicleId} AND effective_status IN ('WARNING','CRITICAL')
      ORDER BY (effective_status = 'CRITICAL') DESC, life_used_pct DESC LIMIT 6`,
      )
    ).map((x) => ({ ...x, statusLabel: COMP_STATUS[x.status] }))
    const base = {
      ...v,
      ...more,
      warningComponents: warnComps,
      simulated: v.source === 'SIMULATED',
      credit: CREDIT,
    }
    if (!v.trip) return { ...base, journey: null }
    const t = (await one(
      c.trx,
      sql<{
        routeId: string
        variant: string | null
        variantFrom: number
        service: keyof typeof SERVICES
        departAt: string
        arriveAt: string
        boarded: number
        elapsed: number
        total: number
        checkedAt: string | null
        stops: {
          code: string
          name: string
          city: string
          kind: keyof typeof STOPS
          lat: number
          lng: number
          offset: number
          planAt: string
          estimateAt: string
          skipped: boolean
          passed: boolean
        }[]
        crew: { name: string; duty: keyof typeof DUTY }[]
      }>`
      SELECT t.route_id AS "routeId", t.variant_id AS variant, t.variant_from AS "variantFrom", r.service, t.depart_at AS "departAt", t.arrive_at + make_interval(mins => t.delay_min) AS "arriveAt", (SELECT count(*) FROM sales.ticket k WHERE k.trip_id = t.id AND k.status = 'BOARDED')::int AS boarded, extract(epoch FROM now() - t.depart_at)::float8 AS elapsed, extract(epoch FROM t.arrive_at - t.depart_at)::float8 AS total,
        (SELECT max(i.started_at) FROM maint.inspection i JOIN maint.checklist k ON k.id = i.checklist_id WHERE i.trip_id = t.id AND k.kind = 'PRE_TRIP') AS "checkedAt",
        (SELECT jsonb_agg(jsonb_build_object('code', s.code, 'name', s.name, 'city', s.city, 'kind', s.kind, 'lat', s.lat, 'lng', s.lng, 'offset', x.offset_min, 'planAt', ${iso(sql`t.depart_at + make_interval(mins => x.offset_min)`)}, 'estimateAt', ${iso(ETA)}, 'skipped', x.skipped, 'passed', x.seq = 1 OR ${ETA} <= now()) ORDER BY x.seq) FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = t.id) AS stops,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', u.full_name, 'duty', w.duty) ORDER BY w.duty DESC), '[]') FROM ops.trip_crew w JOIN ops.crew g ON g.id = w.crew_id JOIN iam.app_user u ON u.id = g.user_id WHERE w.trip_id = t.id AND w.active) AS crew
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = ${v.trip.id}`,
    ))!
    const p = tripPath(await routePaths(this.db), t.routeId, t.variant, t.variantFrom),
      next = t.stops.findIndex((s) => !s.passed && !s.skipped),
      km = p ? p.d.at(-1)! / 1000 : 0
    const done = p
      ? along(
          p,
          t.stops.map((s) => s.offset),
          (t.elapsed * t.total) / Math.max(60, t.total + v.trip.delayMinutes * 60),
        ).metres / 1000
      : 0
    return {
      ...base,
      journey: {
        serviceLabel: SERVICES[t.service],
        departAt: t.departAt,
        arriveAt: t.arriveAt,
        km: Math.round(km),
        doneKm: Math.round(done),
        leftKm: Math.round(km) - Math.round(done),
        occupancyPct: Math.round((100 * v.trip.passengers) / Math.max(1, more.capacity)),
        boarded: t.boarded,
        checkedAt: t.checkedAt,
        path: p ? encodePath(p.lat.map((la, i) => [la, p.lng[i]!])) : null,
        stops: t.stops.map(({ passed, skipped, offset: _, ...s }, i) => {
          const state = skipped
            ? ('SKIPPED' as const)
            : passed
              ? ('PASSED' as const)
              : i === next
                ? ('NEXT' as const)
                : ('AHEAD' as const)
          return {
            ...s,
            kindLabel: STOPS[s.kind],
            state,
            stateLabel: {
              PASSED: i ? 'Sudah dilewati' : 'Berangkat',
              NEXT: 'Halte berikutnya',
              AHEAD: 'Belum',
              SKIPPED: 'Tidak berhenti',
            }[state],
          }
        }),
        crew: t.crew.map((w) => ({ name: w.name, duty: DUTY[w.duty] })),
      },
    }
  }
  // fungsi untuk posisi semua bus tiap dua detik; daftar lengkapnya cukup dikirim lebih jarang
  @Get('ops/live/positions')
  @Endpoint({ op: 'liveFleetPositions', access: { perm: ['map.read'] }, response: Positions })
  async positions(@C() c: Ctx) {
    const list = await rows(
      c.trx,
      sql<{ id: string; lat: number; lng: number; speed: number; heading: number; age: number }>`
      SELECT v.id, round(p.lat::numeric, 6)::float8 AS lat, round(p.lng::numeric, 6)::float8 AS lng, round(COALESCE(p.speed_kmh, 0))::int AS speed,
        round(COALESCE(p.heading, 0))::int AS heading, GREATEST(0, extract(epoch FROM now() - p.recorded_at))::int AS age
      FROM ops.position_latest p JOIN fleet.vehicle v ON v.id = p.vehicle_id
      WHERE v.status = 'ACTIVE' AND ${inScope('v.branch_id', branchScope(c.user, 'map.read'))} ORDER BY v.code LIMIT 1000`,
    )
    return {
      serverTime: new Date().toISOString(),
      positions: list.map((x): [string, number, number, number, number, number] => [
        x.id,
        x.lat,
        x.lng,
        x.speed,
        x.heading,
        x.age,
      ]),
    }
  }
  // fungsi untuk potret armada yang dikirim terus lewat WebSocket; tanpa daftar cabang dan jalur supaya ringan
  @Get('ops/live/snapshot')
  @Endpoint({
    op: 'liveFleetSnapshot',
    access: { perm: ['map.read'] },
    query: LiveQuery,
    response: Fleet,
  })
  snapshot(@C() c: Ctx<unknown, LiveQ>) {
    return snapshot(c.trx, branchScope(c.user, 'map.read'), c.query)
  }

  @Get('admin/dashboard')
  @Endpoint({
    op: 'executiveDashboard',
    access: { perm: ['report.read'] },
    response: obj({
      serverTime: at,
      scopeLabel: z.string(),
      simulated: z.boolean(),
      revenue: obj({
        total: rupiah,
        refunded: rupiah,
        days: z.array(obj({ date: z.iso.date(), amount: rupiah, tickets: z.int() })),
      }),
      ticketsSold: z.int(),
      occupancy: obj({ pct: z.int(), filled: z.int(), seats: z.int(), trips: z.int() }),
      onTime: obj({
        pct: z.int().nullable(),
        onTime: z.int(),
        total: z.int(),
        toleranceMinutes: z.int(),
      }),
      fleet: obj({ ready: z.int(), total: z.int(), blocked: z.int() }),
      safety: obj({
        criticalFindings: z.int(),
        documentsExpiring: z.int(),
        documentsExpired: z.int(),
        tripsNeedAction: z.int(),
      }),
      pendingPrices: z.int(),
      reminders: z.array(ExpiryReminder),
      routes: z.array(obj({ name: z.string(), filled: z.int(), seats: z.int(), pct: z.int() })),
    }),
  })
  async dashboard(@C() c: Ctx) {
    const scope = branchScope(c.user, 'report.read'),
      R = inScope('r.branch_id', scope),
      V = inScope('v.branch_id', scope),
      pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : 0)
    const days = await rows(
      c.trx,
      sql<{
        date: string
        amount: number
        tickets: number
      }>`SELECT d::date AS date, COALESCE(sum(x.amount), 0)::bigint AS amount, COALESCE(sum(x.n), 0)::int AS tickets FROM generate_series(current_date - 6, current_date, interval '1 day') d
      LEFT JOIN (SELECT (y.paid_at AT TIME ZONE 'Asia/Jakarta')::date AS day, y.amount, (SELECT count(*) FROM sales.ticket k WHERE k.booking_id = y.booking_id) AS n FROM sales.payment y WHERE y.status = 'PAID'
        AND EXISTS (SELECT 1 FROM sales.ticket k JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id WHERE k.booking_id = y.booking_id AND ${R})) x ON x.day = d::date GROUP BY d ORDER BY d`,
    )
    const routes = (
      await rows(
        c.trx,
        sql<{
          name: string
          filled: number
          seats: number
          trips: number
        }>`SELECT r.name, sum(n.total - n.free)::int AS filled, sum(n.total)::int AS seats, count(*)::int AS trips FROM ops.trip t JOIN network.route r ON r.id = t.route_id
      CROSS JOIN LATERAL ops.seat_count(t.id, 1, (SELECT max(seq) FROM network.route_stop WHERE route_id = r.id)) n WHERE t.status IN ('SCHEDULED','BOARDING') AND t.depart_at BETWEEN now() AND now() + interval '7 days' AND ${R} GROUP BY r.name ORDER BY 2 DESC, 1`,
      )
    ).map((x) => ({ ...x, pct: pct(x.filled, x.seats) }))
    const m = (await one(
      c.trx,
      sql<
        Record<string, number> & { sim: boolean }
      >`SELECT (SELECT count(*) FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.status IN ('DEPARTED','ARRIVED') AND t.depart_at > now() - interval '30 days' AND ${R}) AS gone,
      (SELECT count(*) FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.status IN ('DEPARTED','ARRIVED') AND t.depart_at > now() - interval '30 days' AND t.delay_min <= 15 AND ${R}) AS ontime,
      (SELECT count(*) FROM fleet.vehicle v WHERE v.status = 'ACTIVE' AND ${V}) AS vehicles, (SELECT count(*) FROM fleet.vehicle v WHERE v.status = 'ACTIVE' AND ${V} AND fleet.block_reason(v.id, current_date) IS NULL) AS ready,
      (SELECT count(*) FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id WHERE f.severity = 'CRITICAL' AND f.status <> 'VERIFIED' AND ${V}) AS critical,
      (SELECT count(*) FROM (SELECT max(d.expires_on) AS x FROM fleet.vehicle_document d JOIN fleet.vehicle v ON v.id = d.vehicle_id WHERE v.status = 'ACTIVE' AND ${V} GROUP BY d.vehicle_id, d.kind) z WHERE x BETWEEN current_date AND current_date + 30) AS expiring,
      (SELECT count(*) FROM (SELECT max(d.expires_on) AS x FROM fleet.vehicle_document d JOIN fleet.vehicle v ON v.id = d.vehicle_id WHERE v.status = 'ACTIVE' AND ${V} GROUP BY d.vehicle_id, d.kind) z WHERE x < current_date) AS expired,
      (SELECT count(*) FROM ops.v_trip_attention x JOIN ops.trip t ON t.id = x.id JOIN network.route r ON r.id = t.route_id WHERE ${R}) AS attention, (SELECT count(*) FROM pricing.rule WHERE status = 'PENDING') AS pending,
      (SELECT COALESCE(sum(f.amount), 0) FROM sales.refund f JOIN sales.ticket k ON k.id = f.ticket_id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id WHERE f.status IN ('APPROVED','PAID') AND (f.decided_at AT TIME ZONE 'Asia/Jakarta')::date >= current_date - 6 AND ${R})::bigint AS refunded, EXISTS (SELECT 1 FROM ops.trip WHERE is_demo) AS sim`,
    ))!
    const filled = routes.reduce((s, r) => s + r.filled, 0),
      seats = routes.reduce((s, r) => s + r.seats, 0)
    const branch =
      scope &&
      (await rows(
        c.trx,
        sql<{
          name: string
        }>`SELECT name FROM iam.branch WHERE id = ANY (${scope}::uuid[]) ORDER BY name`,
      ))
    return {
      serverTime: new Date().toISOString(),
      scopeLabel: branch ? branch.map((b) => b.name).join(', ') : 'Semua cabang',
      simulated: m.sim,
      revenue: { refunded: m.refunded!, total: days.reduce((s, d) => s + d.amount, 0), days },
      ticketsSold: days.reduce((s, d) => s + d.tickets, 0),
      occupancy: {
        pct: pct(filled, seats),
        filled,
        seats,
        trips: routes.reduce((s, r) => s + r.trips, 0),
      },
      onTime: {
        pct: m.gone ? pct(m.ontime!, m.gone) : null,
        onTime: m.ontime!,
        total: m.gone!,
        toleranceMinutes: 15,
      },
      fleet: { ready: m.ready!, total: m.vehicles!, blocked: m.vehicles! - m.ready! },
      safety: {
        criticalFindings: m.critical!,
        documentsExpiring: m.expiring!,
        documentsExpired: m.expired!,
        tripsNeedAction: m.attention!,
      },
      pendingPrices: m.pending!,
      reminders: await expiryReminders(c, scope, undefined, 10),
      routes: routes.map(({ trips: _, ...r }) => r),
    }
  }

  @Get('admin/audit-logs')
  @Endpoint({
    op: 'listAuditLogs',
    access: { perm: ['audit.read'] },
    query: AuditQuery,
    response: obj({
      nextBefore: z.int().nullable(),
      sealedUntil: z.int(),
      entities: z.array(z.string()),
      items: z.array(Audit),
    }),
  })
  async audit(@C() c: Ctx<unknown, AuditQ>) {
    const { sealed, items } = await auditList(c, c.query, 50)
    return {
      nextBefore: items.length === 50 ? items[49]!.id : null,
      sealedUntil: sealed,
      entities: (
        await rows(c.trx, sql<{ e: string }>`SELECT DISTINCT entity AS e FROM audit.log ORDER BY 1`)
      ).map((x) => x.e),
      items,
    }
  }
}
