// Audit KM dan rute, serta penilaian kelaikan bus. Sistem menghitung dan menandai; orang yang memutuskan.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { z } from 'zod'
import { encodePath, routePaths, thin, tripPath } from '../live.js'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Db } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  Endpoint,
  idParams,
  obj,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { DB, type FileOut } from '../platform/pipeline.js'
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
  limit,
  options,
  Options,
  PageInfo,
  pageInfo,
  paging,
  range,
} from '../platform/table.js'
import { auditRules, readTrack } from '../trip-audit.js'
import { INCIDENT, readPhoto, tellDriver } from './crew.js'
import { GROUPS, inScope } from './staff-fleet.js'

const STATUS = {
  REVIEW: 'Perlu diperiksa',
  ASKED: 'Menunggu penjelasan',
  ACCEPTED: 'Diterima',
  VIOLATION: 'Pelanggaran',
  CLEAR: 'Wajar',
} as const
const EVENT = {
  KM_GAP: 'Selisih KM',
  KM_IDLE: 'KM di luar tugas',
  KM_MISSING: 'Foto KM kurang',
  OFF_ROUTE: 'Keluar jalur',
  MISSED_STOP: 'Halte terlewat',
  LONG_STOP: 'Berhenti lama',
  OVERSPEED: 'Terlalu cepat',
  SIGNAL_GAP: 'Sinyal hilang',
} as const
const EXPENSE = {
  TIRE: 'ban',
  TOLL: 'tol',
  PARKING: 'parkir',
  FUEL: 'bahan bakar',
  REPAIR: 'perbaikan',
  OTHER: 'lainnya',
} as const
type Kind = keyof typeof EVENT
type Status = keyof typeof STATUS
const km = (n: number) => new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 }).format(n),
  mins = (n: number) =>
    n >= 90 ? `${Math.floor(n / 60)} jam ${Math.round(n % 60)} menit` : `${Math.round(n)} menit`
function tell(k: Kind, v: number, place: string | null, long: number | null) {
  const near = place ? ` ${place}` : ''
  switch (k) {
    case 'KM_GAP':
      return `KM driver ${km(Math.abs(v))} km ${v > 0 ? 'lebih banyak' : 'lebih sedikit'} dari GPS`
    case 'KM_IDLE':
      return v < 0
        ? `KM awal ${km(-v)} km lebih kecil dari KM akhir perjalanan sebelumnya`
        : `Bertambah ${km(v)} km sejak perjalanan sebelumnya selesai`
    case 'KM_MISSING':
      return `${place} belum difoto driver`
    case 'OFF_ROUTE':
      return `Keluar jalur ${km(v)} km selama ${mins(long ?? 0)},${near}`
    case 'MISSED_STOP':
      return `Tidak singgah di ${place}, jarak terdekat ${km(v)} km`
    case 'LONG_STOP':
      return `Berhenti ${mins(v)} di luar halte,${near}`
    case 'OVERSPEED':
      return `Mencapai ${km(v)} km/jam selama ${mins(long ?? 0)},${near}`
    case 'SIGNAL_GAP':
      return `Posisi tidak tercatat selama ${mins(v)}${near && `,${near}`}`
  }
}
const Item = obj({
  tripId: uuid,
  code: z.string(),
  route: z.string(),
  branch: z.string(),
  departAt: at,
  arriveAt: at,
  vehicle: obj({ id: uuid, code: z.string() }),
  driver: z.string().nullable(),
  status: z.enum(keysOf(STATUS)),
  statusLabel: z.string(),
  answered: z.boolean(),
  plannedKm: z.number().nullable(),
  gpsKm: z.number().nullable(),
  driverKm: z.int().nullable(),
  marks: z.array(obj({ kind: z.enum(keysOf(EVENT)), label: z.string(), text: z.string() })),
  simulated: z.boolean(),
})
type Raw = Omit<z.infer<typeof Item>, 'statusLabel' | 'marks'> & {
  events: { kind: Kind; value: number; place: string | null; minutes: number | null }[]
}
const SRC = sql`ops.trip_audit a JOIN ops.trip t ON t.id = a.trip_id JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id JOIN fleet.vehicle v ON v.id = a.vehicle_id LEFT JOIN iam.app_user u ON u.id = a.driver_id`
const ListQ = obj({
  status: z.enum(keysOf(STATUS)).optional(),
  kind: z.enum(keysOf(EVENT)).optional(),
  branchId: uuid.optional(),
  q: freeText,
  ...range,
  ...paging,
})
const Point = obj({ name: z.string(), lat: z.number(), lng: z.number(), skipped: z.boolean() })
const Reading = obj({ id: uuid, km: z.int(), at, hasPhoto: z.boolean() })
const Detail = Item.extend({
  analysedAt: at,
  coveragePct: z.int(),
  minCoveragePct: z.int(),
  gpsUsable: z.boolean(),
  maxSpeed: z.int().nullable(),
  speedLimit: z.int(),
  kmTolerance: z.string(),
  readings: obj({
    start: Reading.nullable(),
    end: Reading.nullable(),
    previousEnd: z.int().nullable(),
  }),
  events: z.array(
    obj({
      no: z.int(),
      kind: z.enum(keysOf(EVENT)),
      label: z.string(),
      text: z.string(),
      at: at.nullable(),
      until: at.nullable(),
      lat: z.number().nullable(),
      lng: z.number().nullable(),
    }),
  ),
  context: z.array(obj({ at, title: z.string(), text: z.string() })),
  planned: z.string().nullable(),
  track: z.string().nullable(),
  stops: z.array(Point),
  question: z.string().nullable(),
  askedBy: z.string().nullable(),
  askedAt: at.nullable(),
  explanation: z.string().nullable(),
  explainedAt: at.nullable(),
  decidedBy: z.string().nullable(),
  decidedAt: at.nullable(),
  decisionNote: z.string().nullable(),
  confirmedKm: z.int().nullable(),
  can: obj({ ask: z.boolean(), decide: z.boolean(), setKm: z.boolean() }),
})
const Decision = z.discriminatedUnion('action', [
  obj({ action: z.literal('ASK'), question: text(300, 5) }),
  ...(['ACCEPT', 'VIOLATION'] as const).map((a) =>
    obj({
      action: z.literal(a),
      note: text(300, 5),
      confirmedKm: z.int().min(0).max(3_000_000).optional(),
    }),
  ),
] as const)

const VERDICT = {
  FIT: 'Layak jalan',
  CONDITIONAL: 'Layak dengan catatan',
  UNFIT: 'Tidak layak',
} as const
const FITNESS = {
  ...VERDICT,
  EXPIRED: 'Penilaian kedaluwarsa',
  REVOKED: 'Perlu dinilai ulang',
} as const
const Verdict = obj({
  id: uuid,
  verdict: z.enum(keysOf(VERDICT)),
  label: z.string(),
  score: z.int(),
  grade: z.string(),
  note: z.string(),
  by: z.string(),
  at,
  validUntil: z.string().nullable(),
})
const Fitness = obj({
  vehicle: obj({
    id: uuid,
    code: z.string(),
    plateNo: z.string(),
    type: z.string(),
    branch: z.string(),
    odometerKm: z.int(),
  }),
  score: z.int(),
  grade: z.string(),
  minScore: z.int(),
  state: z.enum([...keysOf(FITNESS), 'NONE']),
  stateLabel: z.string(),
  current: Verdict.nullable(),
  blockedBy: z.string().nullable(),
  simulated: z.boolean(),
  basis: obj({ checklist: z.string(), at, by: z.string(), resultLabel: z.string() }).nullable(),
  basisDays: z.int(),
  groups: z.array(
    obj({ name: z.string(), score: z.int().nullable(), problem: z.string().nullable() }),
  ),
  options: z.array(
    obj({
      verdict: z.enum(keysOf(VERDICT)),
      label: z.string(),
      hint: z.string(),
      blockers: z.array(z.string()),
    }),
  ),
  history: z.array(Verdict),
  can: obj({ decide: z.boolean(), inspect: z.boolean() }),
  checklists: z.array(
    obj({
      id: uuid,
      name: z.string(),
      items: z.array(
        obj({ id: uuid, section: z.string(), label: z.string(), critical: z.boolean() }),
      ),
    }),
  ),
})
const FitnessBody = obj({ verdict: z.enum(keysOf(VERDICT)), note: text(300, 5) })
const RESULT = { PASS: 'Lulus', MINOR: 'Ada temuan ringan', CRITICAL: 'Ada temuan kritis' } as const

@Controller('staff/v1')
export class StaffTripAuditController {
  constructor(
    @Inject(Crypto) private readonly crypto: Crypto,
    @Inject(DB) private readonly db: Db,
  ) {}
  private scope(
    c: Ctx<any, any, any>,
    perm: 'tripaudit.read' | 'tripaudit.decide' = 'tripaudit.read',
  ) {
    return inScope('r.branch_id', branchScope(c.user, perm))
  }
  private async find(c: Ctx<any, any, any>, where: ReturnType<typeof sql>, tail = sql``) {
    const list = await rows(
      c.trx,
      sql<Raw>`SELECT a.trip_id AS "tripId", t.code, r.name AS route, b.name AS branch, a.start_at AS "departAt", a.end_at AS "arriveAt", jsonb_build_object('id', v.id, 'code', v.code) AS vehicle, u.full_name AS driver, a.status, a.explanation IS NOT NULL AS answered, a.planned_km::float8 AS "plannedKm", a.gps_km::float8 AS "gpsKm", a.driver_km AS "driverKm", t.is_demo AS simulated,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', e.kind, 'value', e.value, 'place', e.place, 'minutes', extract(epoch FROM e.until - e.at) / 60) ORDER BY e.no) FROM ops.trip_audit_event e WHERE e.trip_id = a.trip_id), '[]') AS events FROM ${SRC} WHERE ${where} ORDER BY array_position(ARRAY['REVIEW','ASKED','VIOLATION','ACCEPTED','CLEAR'], a.status), (a.explanation IS NOT NULL) DESC, a.end_at DESC, a.trip_id ${tail}`,
    )
    return list.map(({ events, ...a }): z.infer<typeof Item> => ({
      ...a,
      statusLabel: a.status === 'ASKED' && a.answered ? 'Sudah dijelaskan' : STATUS[a.status],
      marks: events.map((e) => ({
        kind: e.kind,
        label: EVENT[e.kind],
        text: tell(e.kind, e.value, e.place, e.minutes),
      })),
    }))
  }
  @Get('ops/trip-audits')
  @Endpoint({
    op: 'listTripAudits',
    access: { perm: ['tripaudit.read'] },
    query: ListQ,
    response: obj({
      page: PageInfo,
      branches: Branches,
      kinds: Options,
      counts: z.array(obj({ code: z.enum(keysOf(STATUS)), label: z.string(), count: z.int() })),
      items: z.array(Item),
    }),
  })
  async list(@C() c: Ctx<unknown, z.infer<typeof ListQ>>) {
    const q = c.query,
      l = q.q && like(q.q),
      base = all([
        this.scope(c),
        equals('r.branch_id', q.branchId),
        between('a.end_at', q),
        q.kind &&
          sql`EXISTS (SELECT 1 FROM ops.trip_audit_event e WHERE e.trip_id = a.trip_id AND e.kind = ${q.kind})`,
        l &&
          sql`(u.full_name ILIKE ${l} OR t.code ILIKE ${l} OR v.code ILIKE ${l} OR r.name ILIKE ${l})`,
      ])
    const n = await rows(
        c.trx,
        sql<{
          status: Status
          n: number
        }>`SELECT a.status, count(*)::int AS n FROM ${SRC} WHERE ${base} GROUP BY 1`,
      ),
      counts = keysOf(STATUS).map((code) => ({
        code,
        label: STATUS[code],
        count: n.find((x) => x.status === code)?.n ?? 0,
      }))
    return {
      page: pageInfo(
        q,
        counts.filter((x) => !q.status || x.code === q.status).reduce((s, x) => s + x.count, 0),
      ),
      branches: await branchOptions(c.trx, branchScope(c.user, 'tripaudit.read')),
      kinds: options(EVENT),
      counts,
      items: await this.find(c, all([base, equals('a.status', q.status)]), limit(q)),
    }
  }
  @Get('ops/trip-audits/:id')
  @Endpoint({
    op: 'getTripAudit',
    access: { perm: ['tripaudit.read'] },
    params: idParams,
    response: Detail,
  })
  async get(@C() c: Ctx): Promise<z.infer<typeof Detail>> {
    const id = c.params.id,
      item = (await this.find(c, sql`a.trip_id = ${id} AND ${this.scope(c)}`))[0]
    if (!item) throw new RcError('NOT_FOUND')
    const a = (await one(
      c.trx,
      sql<{
        driver: string | null
        vehicle: string
        start: string
        end: string
        analysedAt: string
        coveragePct: number
        maxSpeed: number | null
        route: string
        variant: string | null
        from: number
        question: string | null
        askedBy: string | null
        askedAt: string | null
        explanation: string | null
        explainedAt: string | null
        decidedBy: string | null
        decidedAt: string | null
        decisionNote: string | null
        confirmedKm: number | null
      }>`SELECT a.driver_id AS driver, a.vehicle_id AS vehicle, a.start_at AS start, a.end_at AS "end", a.analysed_at AS "analysedAt", a.coverage_pct AS "coveragePct", a.max_speed AS "maxSpeed", t.route_id AS route, t.variant_id AS variant, t.variant_from AS "from", a.question, q.full_name AS "askedBy", a.asked_at AS "askedAt", a.explanation, a.explained_at AS "explainedAt", d.full_name AS "decidedBy", a.decided_at AS "decidedAt", a.decision_note AS "decisionNote", a.confirmed_km AS "confirmedKm"
      FROM ops.trip_audit a JOIN ops.trip t ON t.id = a.trip_id LEFT JOIN iam.app_user q ON q.id = a.asked_by LEFT JOIN iam.app_user d ON d.id = a.decided_by WHERE a.trip_id = ${id}`,
    ))!
    const events = await rows(
      c.trx,
      sql<{
        no: number
        kind: Kind
        at: string | null
        until: string | null
        lat: number | null
        lng: number | null
        value: number
        place: string | null
        minutes: number | null
      }>`SELECT no, kind, at, until, lat, lng, value::float8 AS value, place, (extract(epoch FROM until - at) / 60)::float8 AS minutes FROM ops.trip_audit_event WHERE trip_id = ${id} ORDER BY no`,
    )
    const read = await rows(
        c.trx,
        sql<{
          id: string
          phase: string
          km: number
          at: string
          hasPhoto: boolean
        }>`SELECT id, phase, km, at, photo_id IS NOT NULL AS "hasPhoto" FROM ops.odometer_reading WHERE trip_id = ${id} AND vehicle_id = ${a.vehicle}`,
      ),
      reading = (p: string) => {
        const r = read.find((x) => x.phase === p)
        return r ? { id: r.id, km: r.km, at: r.at, hasPhoto: r.hasPhoto } : null
      },
      start = reading('START'),
      end = reading('END')
    const prev = await one(
      c.trx,
      sql<{
        km: number
      }>`SELECT km FROM ops.odometer_reading WHERE vehicle_id = ${a.vehicle} AND trip_id <> ${id} AND phase = 'END' AND at < COALESCE(${start?.at ?? null}::timestamptz, ${a.start}::timestamptz) ORDER BY at DESC LIMIT 1`,
    )
    const rules = await auditRules(c.trx),
      path = tripPath(await routePaths(this.db), a.route, a.variant, a.from),
      fixes = await readTrack(c.trx, a.vehicle, a.start, a.end)
    const line =
      fixes.length > 1
        ? thin(
            {
              lat: fixes.map((f) => f.lat),
              lng: fixes.map((f) => f.lng),
              s: [],
              d: [],
              stops: [0, fixes.length - 1],
            },
            25,
          )
        : null
    const stops = await rows(
      c.trx,
      sql<
        z.infer<typeof Point>
      >`SELECT p.name, p.lat, p.lng, x.skipped FROM ops.trip_stop x JOIN network.stop p ON p.id = x.stop_id WHERE x.trip_id = ${id} ORDER BY x.seq`,
    )
    const open = ['REVIEW', 'ASKED'].includes(item.status),
      mine = a.driver === c.userId,
      decide =
        open &&
        !mine &&
        c.user.grants.has('tripaudit.decide') &&
        !!(await one(
          c.trx,
          sql`SELECT 1 FROM ${SRC} WHERE a.trip_id = ${id} AND ${this.scope(c, 'tripaudit.decide')}`,
        ))
    return {
      ...item,
      analysedAt: a.analysedAt,
      coveragePct: a.coveragePct,
      minCoveragePct: rules.minCoverage,
      gpsUsable: item.gpsKm !== null && a.coveragePct >= rules.minCoverage,
      maxSpeed: a.maxSpeed,
      speedLimit: rules.maxSpeed,
      kmTolerance: `${km(rules.kmPct)} persen, paling sedikit ${km(rules.kmMin)} km`,
      readings: { start, end, previousEnd: prev?.km ?? null },
      events: events.map(({ value, place, minutes, ...e }) => ({
        ...e,
        label: EVENT[e.kind],
        text: tell(e.kind, value, place, minutes),
      })),
      context: await this.context(c, id),
      planned: path ? encodePath(thin(path, 25)) : null,
      track: line && encodePath(line),
      stops,
      question: a.question,
      askedBy: a.askedBy,
      askedAt: a.askedAt,
      explanation: a.explanation,
      explainedAt: a.explainedAt,
      decidedBy: a.decidedBy,
      decidedAt: a.decidedAt,
      decisionNote: a.decisionNote,
      confirmedKm: a.confirmedKm,
      can: {
        ask: decide && item.status === 'REVIEW' && !!a.driver,
        decide,
        setKm: decide && item.marks.some((m) => m.kind.startsWith('KM')),
      },
    }
  }
  // Hal yang sudah tercatat dan bisa menjelaskan penyimpangan: perintah kantor, laporan driver, istirahat, dan biaya.
  private async context(c: Ctx<any, any, any>, id: string) {
    const list = await rows(
      c.trx,
      sql<{ at: string; type: string; kind: string; text: string | null }>`
      SELECT at, 'INCIDENT' AS type, kind, concat_ws('. ', description, resolution) AS text FROM ops.incident WHERE trip_id = ${id}
      UNION ALL SELECT at, 'EVENT', kind, data ->> 'reason' FROM ops.trip_event WHERE trip_id = ${id} AND kind IN ('REST_START','REST_END','HELP_SENT','ROUTE_CHANGED','STOPS_CHANGED','DELAYED')
      UNION ALL SELECT claimed_at, 'EXPENSE', kind, note FROM ops.expense_claim WHERE trip_id = ${id} AND status <> 'REJECTED'
      UNION ALL SELECT t.vehicle_since, 'BUS', '', 'Jarak dihitung sejak bus pengganti dipakai' FROM ops.trip t WHERE t.id = ${id} AND t.vehicle_since IS NOT NULL ORDER BY 1`,
    )
    const EV: Record<string, string> = {
      REST_START: 'Mulai istirahat',
      REST_END: 'Selesai istirahat',
      HELP_SENT: 'Bantuan dikirim',
      ROUTE_CHANGED: 'Kantor mengubah jalur',
      STOPS_CHANGED: 'Kantor mengatur halte',
      DELAYED: 'Kantor mengubah jam',
    }
    return list.map((x) => ({
      at: x.at,
      title:
        x.type === 'INCIDENT'
          ? `Laporan driver: ${INCIDENT[x.kind as keyof typeof INCIDENT]}`
          : x.type === 'EVENT'
            ? EV[x.kind]!
            : x.type === 'EXPENSE'
              ? `Biaya ${EXPENSE[x.kind as keyof typeof EXPENSE]} diajukan`
              : 'Bus diganti di jalan',
      text: x.text ?? '',
    }))
  }
  @Get('ops/odometer-readings/:id/photo')
  @Endpoint({
    op: 'getOdometerPhoto',
    access: { perm: ['tripaudit.read'] },
    params: idParams,
    raw: 'file',
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  async photo(@C() c: Ctx): Promise<FileOut> {
    return readPhoto(
      c,
      this.crypto,
      (
        await one(
          c.trx,
          sql<{
            photo_id: string | null
          }>`SELECT o.photo_id FROM ops.odometer_reading o JOIN ops.trip t ON t.id = o.trip_id JOIN network.route r ON r.id = t.route_id WHERE o.id = ${c.params.id} AND ${this.scope(c)}`,
        )
      )?.photo_id,
      'odometer',
    )
  }
  @Post('ops/trip-audits/:id/decision')
  @Endpoint({
    op: 'decideTripAudit',
    access: { perm: ['tripaudit.decide'] },
    params: idParams,
    body: Decision,
    response: Detail,
  })
  async decide(@C() c: Ctx<z.infer<typeof Decision>>) {
    const b = c.body,
      id = c.params.id,
      a = await one(
        c.trx,
        sql<{
          status: Status
          driver_id: string | null
          vehicle_id: string
          end_at: string
          code: string
        }>`SELECT a.status, a.driver_id, a.vehicle_id, a.end_at, t.code FROM ops.trip_audit a JOIN ops.trip t ON t.id = a.trip_id JOIN network.route r ON r.id = t.route_id WHERE a.trip_id = ${id} AND ${this.scope(c, 'tripaudit.decide')} FOR UPDATE OF a`,
      )
    if (!a) throw new RcError('NOT_FOUND')
    if (a.driver_id === c.userId) throw new RcError('SELF_APPROVAL')
    if (b.action === 'ASK') {
      if (a.status !== 'REVIEW' || !a.driver_id) throw new RcError('STATE_INVALID')
      await sql`UPDATE ops.trip_audit SET status = 'ASKED', question = ${b.question}, asked_by = ${c.userId}, asked_at = now() WHERE trip_id = ${id}`.execute(
        c.trx,
      )
      await tellDriver(c, {
        trip: id,
        driver: a.driver_id,
        kind: 'TEXT',
        body: `Auditor bertanya tentang ${a.code}: ${b.question} Jawab di menu Tugas.`,
        confirm: false,
      })
    } else {
      if (a.status !== 'REVIEW' && a.status !== 'ASKED') throw new RcError('STATE_INVALID')
      if (b.confirmedKm !== undefined) {
        const bad = await one(
          c.trx,
          sql`SELECT 1 FROM ops.odometer_reading o WHERE o.vehicle_id = ${a.vehicle_id} AND o.trip_id <> ${id} AND ((o.phase = 'END' AND o.at < ${a.end_at}::timestamptz AND o.km > ${b.confirmedKm}) OR (o.phase = 'START' AND o.at > ${a.end_at}::timestamptz AND o.km < ${b.confirmedKm})) AND NOT EXISTS (SELECT 1 FROM ops.trip_audit x WHERE x.trip_id = o.trip_id AND x.confirmed_km IS NOT NULL)`,
        )
        if (bad)
          throw new RcError('ODOMETER_INVALID', {
            confirmedKm: 'Tidak cocok dengan KM perjalanan sebelum atau sesudahnya',
          })
      }
      await sql`UPDATE ops.trip_audit SET status = ${b.action === 'ACCEPT' ? 'ACCEPTED' : 'VIOLATION'}, decision_note = ${b.note}, confirmed_km = ${b.confirmedKm ?? null}, decided_by = ${c.userId}, decided_at = now() WHERE trip_id = ${id}`.execute(
        c.trx,
      )
    }
    return this.get(c as unknown as Ctx)
  }

  // ===== kelaikan =====
  private async bus(c: Ctx<any, any, any>, perm: 'inspection.read' | 'fitness.decide') {
    const v = await one(
      c.trx,
      sql<{
        id: string
      }>`SELECT v.id FROM fleet.vehicle v WHERE v.id = ${c.params.id} AND ${inScope('v.branch_id', branchScope(c.user, perm))}`,
    )
    if (!v) throw new RcError('NOT_FOUND')
    return v.id
  }
  @Get('vehicles/:id/fitness')
  @Endpoint({
    op: 'getFitness',
    access: { perm: ['inspection.read'] },
    params: idParams,
    response: Fitness,
  })
  async fitness(@C() c: Ctx): Promise<z.infer<typeof Fitness>> {
    const id = await this.bus(c, 'inspection.read'),
      g = c.user.grants
    const v = (await one(
      c.trx,
      sql<{
        code: string
        plate: string
        type: string
        branch: string
        branch_id: string
        odo: number
        score: number
        grade: string
        min: number
        blocked: string | null
        state: keyof typeof FITNESS | null
        days: number
        fit: number
        conditional: number
        demo: boolean
        active: boolean
      }>`SELECT v.code, v.plate_no AS plate, y.name AS type, b.name AS branch, v.branch_id, v.odometer_km AS odo, s.health_score AS score, s.safety_grade AS grade, s.min_health_score AS min, s.blocked_by AS blocked, f.state, core.num('audit.inspection_days')::int AS days, core.num('audit.fit_days')::int AS fit, core.num('fleet.audit_due_days')::int AS conditional, v.is_demo AS demo, v.status = 'ACTIVE' AS active
      FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id JOIN iam.branch b ON b.id = v.branch_id JOIN maint.v_fleet_safety s ON s.id = v.id LEFT JOIN maint.v_fitness f ON f.vehicle_id = v.id WHERE v.id = ${id}`,
    ))!
    const history = (
      await rows(
        c.trx,
        sql<{
          id: string
          verdict: keyof typeof VERDICT
          score: number
          grade: string
          note: string
          by: string
          at: string
          validUntil: string | null
        }>`SELECT f.id, f.verdict, f.score, f.grade, f.note, u.full_name AS by, f.decided_at AS at, f.valid_until AS "validUntil" FROM maint.fitness_verdict f JOIN iam.app_user u ON u.id = f.decided_by WHERE f.vehicle_id = ${id} ORDER BY f.decided_at DESC LIMIT 10`,
      )
    ).map((x) => ({ ...x, label: VERDICT[x.verdict] }))
    const basis = await one(
      c.trx,
      sql<{
        checklist: string
        at: string
        by: string
        result: keyof typeof RESULT
      }>`SELECT k.name AS checklist, i.submitted_at AS at, u.full_name AS by, i.result FROM maint.inspection i JOIN maint.checklist k ON k.id = i.checklist_id JOIN iam.app_user u ON u.id = i.inspector_id WHERE i.id = maint.fitness_basis(${id})`,
    )
    const inside = (p: string) => {
        const s = branchScope(c.user, p)
        return g.has(p) && (s === null || s.includes(v.branch_id))
      },
      decide = v.active && inside('fitness.decide'),
      inspect = v.active && inside('inspection.submit')
    const groups = await rows(
      c.trx,
      sql<{
        grp: keyof typeof GROUPS
        score: number | null
        critical: number
        warning: number
        open: number
      }>`SELECT grp, score, critical, warning, open_findings AS open FROM fleet.v_vehicle_group WHERE vehicle_id = ${id} ORDER BY score NULLS LAST, seq`,
    )
    const HINT = {
        FIT: `Berlaku ${v.fit} hari`,
        CONDITIONAL: `Berlaku ${v.conditional} hari, lalu diperiksa lagi`,
        UNFIT: 'Bus langsung dikunci',
      },
      choices: z.infer<typeof Fitness>['options'] = []
    for (const k of keysOf(VERDICT))
      choices.push({
        verdict: k,
        label: VERDICT[k],
        hint: HINT[k],
        blockers: basis
          ? (await one(
              c.trx,
              sql<{ b: string[] }>`SELECT maint.fitness_blockers(${id}, ${k}) AS b`,
            ))!.b
          : ['Periksa bus dulu'],
      })
    return {
      vehicle: {
        id,
        code: v.code,
        plateNo: v.plate,
        type: v.type,
        branch: v.branch,
        odometerKm: v.odo,
      },
      score: v.score,
      grade: v.grade,
      minScore: v.min,
      state: v.state ?? 'NONE',
      stateLabel: v.state ? FITNESS[v.state] : 'Belum dinilai',
      current: history[0] ?? null,
      blockedBy: v.blocked,
      simulated: v.demo,
      basis: basis
        ? {
            checklist: basis.checklist,
            at: basis.at,
            by: basis.by,
            resultLabel: RESULT[basis.result],
          }
        : null,
      basisDays: v.days,
      groups: groups.map((x) => ({
        name: GROUPS[x.grp],
        score: x.score,
        problem:
          [
            x.critical && `${x.critical} melewati batas aman`,
            x.warning && `${x.warning} perlu dipantau`,
            x.open && `${x.open} temuan terbuka`,
          ]
            .filter(Boolean)
            .join(', ') || null,
      })),
      options: choices,
      history,
      can: { decide, inspect },
      checklists: inspect
        ? await rows(
            c.trx,
            sql<
              z.infer<typeof Fitness>['checklists'][number]
            >`SELECT k.id, k.name, (SELECT jsonb_agg(jsonb_build_object('id', i.id, 'section', i.section, 'label', i.label, 'critical', i.critical) ORDER BY i.seq) FROM maint.checklist_item i WHERE i.checklist_id = k.id) AS items FROM maint.checklist k WHERE k.active AND k.kind IN ('AUDIT','WEEKLY','MONTHLY') ORDER BY k.kind`,
          )
        : [],
    }
  }
  // Syaratnya dijaga trigger maint.fitness_guard; "tidak layak" langsung mengunci bus.
  @Post('vehicles/:id/fitness')
  @Endpoint({
    op: 'judgeFitness',
    access: { perm: ['fitness.decide'] },
    params: idParams,
    body: FitnessBody,
    response: Fitness,
  })
  async judge(@C() c: Ctx<z.infer<typeof FitnessBody>>) {
    const id = await this.bus(c, 'fitness.decide')
    if (
      !(await one(
        c.trx,
        sql`SELECT 1 FROM fleet.vehicle WHERE id = ${id} AND status = 'ACTIVE' FOR UPDATE`,
      ))
    )
      throw new RcError('STATE_INVALID')
    await sql`INSERT INTO maint.fitness_verdict (vehicle_id, verdict, note, decided_by) VALUES (${id}, ${c.body.verdict}, ${c.body.note}, ${c.userId})`.execute(
      c.trx,
    )
    return this.fitness(c as unknown as Ctx)
  }
}

@Controller('staff/v1/field/trips')
export class FieldTripAuditController {
  @Post(':id/odometer')
  @Endpoint({
    op: 'recordOdometer',
    access: { perm: ['trip.operate'] },
    status: 201,
    limit: [60, 3600],
    params: idParams,
    body: obj({
      clientUuid: uuid,
      phase: z.enum(['START', 'END']),
      km: z.int().min(0).max(3_000_000),
      photoKey: z.string().regex(/^[0-9a-f-]{36}\.jpg$/),
    }),
    response: obj({ id: uuid, message: z.string() }),
  })
  async odometer(
    @C() c: Ctx<{ clientUuid: string; phase: 'START' | 'END'; km: number; photoKey: string }>,
  ) {
    const b = c.body,
      trip = c.params.id,
      old = () =>
        one(
          c.trx,
          sql<{
            id: string
            driver_id: string
            trip_id: string
          }>`SELECT id, driver_id, trip_id FROM ops.odometer_reading WHERE client_uuid = ${b.clientUuid}`,
        )
    if (!(await old())) {
      const t = await one(
        c.trx,
        sql<{
          vehicle_id: string
        }>`SELECT t.vehicle_id FROM ops.trip t JOIN ops.trip_crew x ON x.trip_id = t.id AND x.until IS NULL AND x.declined_reason IS NULL JOIN ops.crew w ON w.id = x.crew_id WHERE t.id = ${trip} AND w.user_id = ${c.userId} AND t.vehicle_id IS NOT NULL FOR UPDATE OF t`,
      )
      if (!t) throw new RcError('NOT_FOUND')
      if (
        await one(
          c.trx,
          sql`SELECT 1 FROM ops.odometer_reading WHERE trip_id = ${trip} AND vehicle_id = ${t.vehicle_id} AND phase = ${b.phase}`,
        )
      )
        throw new RcError('LOCKED')
      await sql`INSERT INTO ops.odometer_reading (client_uuid, trip_id, vehicle_id, driver_id, phase, km, photo_id) VALUES (${b.clientUuid}, ${trip}, ${t.vehicle_id}, ${c.userId}, ${b.phase}, ${b.km}, ${b.photoKey.slice(0, 36)})`.execute(
        c.trx,
      )
    }
    const r = await old()
    if (r?.driver_id !== c.userId || r.trip_id !== trip) throw new RcError('IDEMPOTENCY_REUSED')
    return {
      id: r.id,
      message:
        b.phase === 'START'
          ? 'KM awal tersimpan. Selamat bertugas.'
          : 'KM akhir tersimpan. Terima kasih.',
    }
  }
  @Post(':id/explanation')
  @Endpoint({
    op: 'explainTrip',
    access: { perm: ['trip.operate'] },
    params: idParams,
    body: obj({ text: text(500, 5) }),
    response: obj({ message: z.string() }),
  })
  async explain(@C() c: Ctx<{ text: string }>) {
    const a = await one(
        c.trx,
        sql<{
          status: Status
          explanation: string | null
        }>`SELECT status, explanation FROM ops.trip_audit WHERE trip_id = ${c.params.id} AND driver_id = ${c.userId} FOR UPDATE`,
      ),
      message = 'Penjelasan terkirim ke Auditor.'
    if (!a) throw new RcError('NOT_FOUND')
    if (a.explanation === c.body.text) return { message } // antrean offline boleh mengirim ulang
    if (a.explanation || a.status !== 'ASKED') throw new RcError('LOCKED')
    await sql`UPDATE ops.trip_audit SET explanation = ${c.body.text}, explained_at = now() WHERE trip_id = ${c.params.id}`.execute(
      c.trx,
    )
    return { message }
  }
}
