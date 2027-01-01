import { Controller, Get, Inject, Post } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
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
import type { FileOut } from '../platform/pipeline.js'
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
  PageInfo,
  pageInfo,
  paging,
  range,
} from '../platform/table.js'

const DOC = {
  STNK: 'STNK',
  BLUE: 'Uji berkala',
  KPS: 'Kartu Pengawasan',
  INSURANCE: 'Asuransi',
} as const
const FINDING = {
  OPEN: 'Belum ditangani',
  IN_PROGRESS: 'Sedang dikerjakan',
  FIXED: 'Menunggu pengesahan',
  VERIFIED: 'Selesai',
} as const
const RISK = { LOW: 'Baik', MEDIUM: 'Perlu dipantau', HIGH: 'Perlu tindakan' } as const
const FUEL = { DIESEL: 'Diesel', EV: 'Listrik (EV)', HYBRID: 'Hibrida', CNG: 'BBG (CNG)' } as const
const COMP_CAT = {
  TIRE: 'Ban & Roda',
  BRAKE: 'Sistem Rem',
  ENGINE: 'Mesin & Pelumas',
  SUSPENSION: 'Suspensi',
  ELECTRICAL: 'Kelistrikan',
  SAFETY: 'Keselamatan Kabin',
  BODY: 'Bodi',
  STEERING: 'Kemudi',
} as const
const COMP_STATUS = {
  GOOD: 'Baik',
  MONITOR: 'Pantau',
  WARNING: 'Perhatian',
  CRITICAL: 'Kritis',
} as const
const WO_STATUS = {
  OPEN: 'Terbuka',
  IN_PROGRESS: 'Dikerjakan',
  WAITING_PART: 'Menunggu part',
  DONE: 'Selesai',
  CANCELLED: 'Dibatalkan',
} as const
const WO_KIND = { CORRECTIVE: 'Perbaikan', PREVENTIVE: 'Berkala' } as const
export const STATE = {
  READY: 'Siap',
  RUNNING: 'Beroperasi',
  SERVICE: 'Servis',
  PARKED: 'Tidak beroperasi',
  LOCKED: 'Terkunci',
  RETIRED: 'Pensiun',
} as const
export const GROUPS = {
  TIRE: 'Ban',
  BRAKE: 'Rem',
  ENGINE: 'Mesin',
  CHASSIS: 'Kemudi dan suspensi',
  ELECTRICAL: 'Kelistrikan',
  SAFETY: 'Keselamatan',
  BODY: 'Bodi dan kabin',
  OTHER: 'Lainnya',
} as const
const GROUP_STATE = {
  OK: 'Baik',
  WARN: 'Perlu perhatian',
  BAD: 'Perlu tindakan',
  NONE: 'Belum ada data',
} as const
export const BODIES = ['BIG_BUS', 'MEDIUM_BUS', 'MICRO_BUS', 'SHUTTLE', 'TRUCK'] as const
const ANSWER = { OK: 'Lulus', NOT_OK: 'Bermasalah', NA: 'Tidak berlaku' } as const
const STAGE = { BEFORE: 'Sebelum', AFTER: 'Sesudah' } as const
const level = (score: number, blocked: string | null): keyof typeof RISK =>
  blocked || score >= 50 ? 'HIGH' : score >= 30 ? 'MEDIUM' : 'LOW'
// Potongan WHERE: hanya cabang yang boleh dilihat.
export const inScope = (col: string, scope: string[] | null) =>
  sql`(${scope === null} OR ${sql.ref(col)} = ANY (${scope ?? []}::uuid[]))`

const Vehicle = obj({
  id: uuid,
  code: z.string(),
  plateNo: z.string(),
  type: z.string(),
  className: z.string().nullable(),
  capacity: z.int(),
  branch: z.string(),
  yearMade: z.int(),
  odometerKm: z.int(),
  simulated: z.boolean(),
  ready: z.boolean(),
  blockedReason: z.string().nullable(),
  riskScore: z.int(),
  riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  riskLabel: z.string(),
  riskReasons: z.array(obj({ label: z.string(), points: z.int(), max: z.int() })),
  nextDocument: obj({ label: z.string(), expiresOn: z.iso.date(), daysLeft: z.int() }).nullable(),
  healthScore: z.int(),
  safetyGrade: z.enum(['A', 'B', 'C', 'D']),
  fleetAvgHealth: z.int(),
  minHealthScore: z.int(),
  belowAverage: z.boolean(),
  belowSafetyMin: z.boolean(),
  isOperating: z.boolean(),
  operatingWarning: z.boolean(),
  warningSeverity: z.enum(['NONE', 'WARNING', 'CRITICAL']),
  warningSummary: z.string().nullable(),
  componentAlertCount: z.int(),
  chassisBrand: z.string().nullable(),
  chassisModel: z.string().nullable(),
  bodyBuilder: z.string().nullable(),
  fuelType: z.enum(['DIESEL', 'EV', 'HYBRID', 'CNG']),
  chassisNo: z.string().nullable(),
  engineNo: z.string().nullable(),
  body: z.enum(BODIES),
  state: z.enum(keysOf(STATE)),
  stateLabel: z.string(),
  driver: z.string().nullable(),
  place: z.string(),
  problem: z.string().nullable(),
  hasPhoto: z.boolean(),
  auditRequested: z.boolean(),
})
type V = z.infer<typeof Vehicle>
const Media = obj({
  id: uuid,
  stage: z.enum(['BEFORE', 'AFTER']),
  stageLabel: z.string(),
  mediaType: z.enum(['IMAGE', 'VIDEO']),
  contentType: z.string(),
  caption: z.string(),
  durationSec: z.int().nullable(),
  uploadedBy: z.string(),
  createdAt: at,
  simulated: z.boolean(),
})
const Finding = obj({
  id: uuid,
  vehicleId: uuid,
  vehicleCode: z.string(),
  severity: z.enum(['MINOR', 'CRITICAL']),
  severityLabel: z.string(),
  description: z.string(),
  subsystem: z.string().nullable(),
  recommendedAction: z.string().nullable(),
  fixNote: z.string().nullable(),
  dueOn: z.iso.date().nullable(),
  status: z.enum(['OPEN', 'IN_PROGRESS', 'FIXED', 'VERIFIED']),
  statusLabel: z.string(),
  createdAt: at,
  fixedAt: at.nullable(),
  verifiedAt: at.nullable(),
  reportedBy: z.string().nullable(),
  fixedBy: z.string().nullable(),
  verifiedBy: z.string().nullable(),
  hasPhoto: z.boolean(),
  group: z.enum(keysOf(GROUPS)),
  media: z.array(Media),
  actions: obj({ canFix: z.boolean(), canVerify: z.boolean(), canAddMedia: z.boolean() }),
})
const ComponentItem = obj({
  id: uuid,
  category: z.enum([
    'TIRE',
    'BRAKE',
    'ENGINE',
    'SUSPENSION',
    'ELECTRICAL',
    'SAFETY',
    'BODY',
    'STEERING',
  ]),
  categoryLabel: z.string(),
  group: z.enum(keysOf(GROUPS)),
  position: z.string(),
  name: z.string(),
  brand: z.string(),
  partNumber: z.string(),
  specSize: z.string(),
  installedOn: z.iso.date(),
  installedKm: z.int(),
  maxLifeKm: z.int().nullable(),
  maxLifeDays: z.int().nullable(),
  usedKm: z.int(),
  remainingKm: z.int().nullable(),
  ageDays: z.int(),
  remainingDays: z.int().nullable(),
  lifeUsedPct: z.int(),
  measuredValue: z.number().nullable(),
  measuredUnit: z.string().nullable(),
  minSafeValue: z.number().nullable(),
  measuredBelowSafe: z.boolean(),
  retreadCount: z.int(),
  status: z.enum(['GOOD', 'MONITOR', 'WARNING', 'CRITICAL']),
  statusLabel: z.string(),
  notes: z.string().nullable(),
})
const InspectionAnswer = obj({
  itemId: uuid,
  section: z.string(),
  label: z.string(),
  critical: z.boolean(),
  answer: z.enum(['OK', 'NOT_OK', 'NA']),
  answerLabel: z.string(),
  note: z.string().nullable(),
  hasPhoto: z.boolean(),
})
const InspectionDetail = obj({
  id: uuid,
  checklist: z.string(),
  inspector: z.string(),
  submittedAt: at,
  odometerKm: z.int(),
  result: z.enum(['PASS', 'MINOR', 'CRITICAL']),
  resultLabel: z.string(),
  okCount: z.int(),
  notOkCount: z.int(),
  totalCount: z.int(),
  answers: z.array(InspectionAnswer),
})
export const VehicleQuery = obj({
  q: freeText,
  branchId: uuid.optional(),
  state: z.enum(['READY', 'BLOCKED', 'WARNING']).optional(),
  status: z.enum(['READY', 'RUNNING', 'SERVICE', 'PARKED', 'LOCKED']).optional(),
  risk: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
  sort: z.enum(['risk', 'code', 'age']).default('risk'),
  ...paging,
})
export type VehicleQ = z.infer<typeof VehicleQuery>
const pick = (q: Partial<VehicleQ>, state = true) =>
  all([
    equals('v.branch_id', q.branchId),
    q.q &&
      sql`(v.code ILIKE ${like(q.q)} OR v.plate_no ILIKE ${like(q.q)} OR y.name ILIKE ${like(q.q)} OR COALESCE(v.chassis_brand, '') ILIKE ${like(q.q)} OR COALESCE(v.body_builder, '') ILIKE ${like(q.q)})`,
    state &&
      q.state &&
      (q.state === 'READY'
        ? sql`r.blocked_by IS NULL`
        : q.state === 'BLOCKED'
          ? sql`r.blocked_by IS NOT NULL`
          : sql`(s.operating_warning OR s.below_safety_min OR s.critical_component_count > 0)`),
    state && q.status && sql`x.state = ${q.status}`,
    state &&
      q.risk &&
      {
        HIGH: sql`(r.blocked_by IS NOT NULL OR r.score >= 50)`,
        MEDIUM: sql`(r.blocked_by IS NULL AND r.score >= 30 AND r.score < 50)`,
        LOW: sql`(r.blocked_by IS NULL AND r.score < 30)`,
      }[q.risk],
  ])
export const vehicles = async (
  c: Ctx<any, any, any>,
  q: Partial<VehicleQ>,
  scope: string[] | null,
  id?: string,
): Promise<V[]> => {
  const list = await rows(
    c.trx,
    sql<
      Omit<
        V,
        | 'ready'
        | 'stateLabel'
        | 'problem'
        | 'riskLevel'
        | 'riskLabel'
        | 'riskReasons'
        | 'nextDocument'
      > & {
        pts: number[]
        doc: { kind: keyof typeof DOC; expiresOn: string; daysLeft: number } | null
      }
    >`
    SELECT v.id, v.code, v.plate_no AS "plateNo", y.name AS type, sc.name AS "className", y.capacity, b.name AS branch, v.year_made AS "yearMade", v.odometer_km AS "odometerKm", v.is_demo AS simulated, r.blocked_by AS "blockedReason", r.score AS "riskScore",
      ARRAY[round(r.age_pts), round(r.odo_pts), round(r.finding_pts), r.doc_pts, r.service_pts]::int[] AS pts,
      (SELECT jsonb_build_object('kind', d.kind, 'expiresOn', d.x, 'daysLeft', d.x - current_date) FROM (SELECT kind, max(expires_on) AS x FROM fleet.vehicle_document WHERE vehicle_id = v.id GROUP BY kind) d ORDER BY d.x LIMIT 1) AS doc,
      s.health_score AS "healthScore", s.safety_grade AS "safetyGrade", s.fleet_avg_health AS "fleetAvgHealth", s.min_health_score AS "minHealthScore",
      s.below_average AS "belowAverage", s.below_safety_min AS "belowSafetyMin", s.is_operating AS "isOperating", s.operating_warning AS "operatingWarning",
      s.warning_severity AS "warningSeverity", s.warning_summary AS "warningSummary", (s.critical_component_count + s.warning_component_count)::int AS "componentAlertCount",
      v.chassis_brand AS "chassisBrand", v.chassis_model AS "chassisModel", v.body_builder AS "bodyBuilder", v.fuel_type AS "fuelType",
      v.chassis_no AS "chassisNo", v.engine_no AS "engineNo", y.body, x.state,
      COALESCE(run.driver, (SELECT u.full_name FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id WHERE c.default_vehicle_id = v.id AND c.active ORDER BY u.full_name LIMIT 1)) AS driver, COALESCE(run.route, b.name) AS place,
      EXISTS (SELECT 1 FROM fleet.vehicle_photo f WHERE f.vehicle_id = v.id) AS "hasPhoto", EXISTS (SELECT 1 FROM maint.audit_request a WHERE a.vehicle_id = v.id AND a.inspection_id IS NULL AND NOT a.surprise) AS "auditRequested"
    FROM fleet.vehicle v
    JOIN fleet.v_vehicle_state x ON x.id = v.id
    LEFT JOIN LATERAL (SELECT n.name AS route, (SELECT u.full_name FROM ops.trip_crew k JOIN ops.crew c ON c.id = k.crew_id JOIN iam.app_user u ON u.id = c.user_id WHERE k.trip_id = t.id AND k.active AND k.duty = 'DRIVER' LIMIT 1) AS driver
      FROM ops.trip t JOIN network.route n ON n.id = t.route_id WHERE t.vehicle_id = v.id AND t.status IN ('BOARDING','DEPARTED') ORDER BY t.depart_at DESC LIMIT 1) run ON true
    JOIN maint.v_vehicle_risk r ON r.id = v.id
    JOIN maint.v_fleet_safety s ON s.id = v.id
    JOIN fleet.vehicle_type y ON y.id = v.type_id
    LEFT JOIN fleet.service_class sc ON sc.code = y.class_code
    JOIN iam.branch b ON b.id = v.branch_id
    WHERE ${inScope('v.branch_id', scope)} AND ${pick(q)} AND (${id ?? null}::uuid IS NULL OR v.id = ${id ?? null}::uuid)
    ORDER BY ${q.sort === 'code' ? sql`v.code` : q.sort === 'age' ? sql`v.year_made, v.code` : sql`s.operating_warning DESC, r.score DESC, v.code`} ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
  )
  const names = [
    ['Usia bus', 25],
    ['Jarak tempuh', 15],
    ['Temuan terbuka', 25],
    ['Dokumen', 20],
    ['Servis berkala', 15],
  ] as const
  return list.map(({ pts, doc, ...v }) => {
    const l = level(v.riskScore, v.blockedReason)
    // Satu masalah terpenting untuk kartu. Status servis dan parkir sudah terlihat dari labelnya.
    const problem =
      v.blockedReason ??
      v.warningSummary ??
      (v.auditRequested
        ? 'Menunggu audit'
        : doc && doc.daysLeft <= 30
          ? `${DOC[doc.kind]} habis ${doc.daysLeft} hari lagi`
          : v.belowSafetyMin
            ? `Nilai kelaikan di bawah ${v.minHealthScore}`
            : null)
    return {
      ...v,
      stateLabel: STATE[v.state],
      problem,
      ready: v.blockedReason === null,
      riskLevel: l,
      riskLabel: RISK[l],
      riskReasons: names.map(([label, max], i) => ({ label, points: pts[i]!, max })),
      nextDocument: doc && {
        label: DOC[doc.kind],
        expiresOn: doc.expiresOn,
        daysLeft: doc.daysLeft,
      },
    }
  })
}
export const vehicleCounts = async (
  c: Ctx<any, any, any>,
  q: Partial<VehicleQ>,
  scope: string[] | null,
) =>
  (await one(
    c.trx,
    sql<{
      all: number
      ready: number
      attention: number
      total: number
      opWarn: number
      lowHealth: number
      avgHealth: number
      minHealth: number
      docSoon: number
      states: Record<'READY' | 'RUNNING' | 'SERVICE' | 'PARKED' | 'LOCKED', number>
    }>`SELECT count(*) AS all,
  count(*) FILTER (WHERE r.blocked_by IS NULL) AS ready,
  count(*) FILTER (WHERE r.blocked_by IS NOT NULL OR r.score >= 30) AS attention,
  count(*) FILTER (WHERE ${pick(q)}) AS total,
  count(*) FILTER (WHERE s.operating_warning) AS "opWarn",
  count(*) FILTER (WHERE s.below_safety_min OR s.critical_component_count > 0) AS "lowHealth",
  COALESCE(round(avg(s.health_score)), 0)::int AS "avgHealth",
  COALESCE(max(s.min_health_score), 60)::int AS "minHealth",
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM (SELECT kind, max(expires_on) AS x FROM fleet.vehicle_document d WHERE d.vehicle_id = v.id GROUP BY kind) z
    WHERE z.x BETWEEN current_date AND current_date + 30
  )) AS "docSoon", jsonb_build_object('READY', count(*) FILTER (WHERE x.state = 'READY'), 'RUNNING', count(*) FILTER (WHERE x.state = 'RUNNING'), 'SERVICE', count(*) FILTER (WHERE x.state = 'SERVICE'), 'PARKED', count(*) FILTER (WHERE x.state = 'PARKED'), 'LOCKED', count(*) FILTER (WHERE x.state = 'LOCKED')) AS states
  FROM fleet.vehicle v
  JOIN fleet.v_vehicle_state x ON x.id = v.id
  JOIN maint.v_vehicle_risk r ON r.id = v.id
  JOIN maint.v_fleet_safety s ON s.id = v.id
  JOIN fleet.vehicle_type y ON y.id = v.type_id
  WHERE ${inScope('v.branch_id', scope)} AND ${pick(q, false)}`,
  ))!

export const FindingQuery = obj({
  open: z.enum(['true', 'false']).default('true'),
  ...range,
  q: freeText,
  branchId: uuid.optional(),
  severity: z.enum(['MINOR', 'CRITICAL']).optional(),
  status: z.enum(['OPEN', 'IN_PROGRESS', 'FIXED', 'VERIFIED']).optional(),
  ...paging,
})
export type FindingQ = z.infer<typeof FindingQuery>
const pickFinding = (q: Partial<FindingQ>, vehicleId?: string) =>
  all([
    equals('v.id', vehicleId),
    equals('v.branch_id', q.branchId),
    equals('f.severity', q.severity),
    equals('f.status', q.status),
    between('f.created_at', q),
    q.open === 'true' && sql`f.status <> 'VERIFIED'`,
    q.q &&
      sql`(v.code ILIKE ${like(q.q)} OR f.description ILIKE ${like(q.q)} OR COALESCE(f.subsystem, '') ILIKE ${like(q.q)})`,
  ])
export const findingCounts = async (c: Ctx<any, any, any>, q: FindingQ, scope: string[] | null) =>
  (await one(
    c.trx,
    sql<{
      total: number
      critical: number
      waiting: number
    }>`SELECT count(*) AS total, count(*) FILTER (WHERE f.severity = 'CRITICAL' AND f.status <> 'VERIFIED') AS critical, count(*) FILTER (WHERE f.status = 'FIXED') AS waiting
  FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id WHERE ${inScope('v.branch_id', scope)} AND ${pickFinding(q)}`,
  ))!
export const findings = async (
  c: Ctx<any, any, any>,
  q: Partial<FindingQ>,
  scope: string[] | null,
  vehicleId?: string,
) => {
  const list = await rows(
    c.trx,
    sql<{
      id: string
      vehicleId: string
      vehicleCode: string
      severity: 'MINOR' | 'CRITICAL'
      description: string
      subsystem: string | null
      recommendedAction: string | null
      fixNote: string | null
      dueOn: string | null
      status: keyof typeof FINDING
      createdAt: string
      fixedAt: string | null
      verifiedAt: string | null
      reportedBy: string | null
      fixedBy: string | null
      verifiedBy: string | null
      hasPhoto: boolean
      group: keyof typeof GROUPS
      fixer: string | null
      media: {
        id: string
        stage: 'BEFORE' | 'AFTER'
        mediaType: 'IMAGE' | 'VIDEO'
        contentType: string
        caption: string
        durationSec: number | null
        uploadedBy: string
        createdAt: string
      }[]
    }>`
    SELECT f.id, v.id AS "vehicleId", v.code AS "vehicleCode", f.severity, f.description, f.subsystem, f.recommended_action AS "recommendedAction",
      f.fix_note AS "fixNote", f.due_on AS "dueOn", f.status, f.created_at AS "createdAt", f.fixed_at AS "fixedAt", f.verified_at AS "verifiedAt",
      COALESCE(ir.full_name, (SELECT full_name FROM iam.app_user WHERE id = f.reported_by)) AS "reportedBy", fleet.group_of(f.category) AS "group", fx.full_name AS "fixedBy", vf.full_name AS "verifiedBy",
      EXISTS (SELECT 1 FROM maint.inspection_answer a WHERE a.inspection_id = f.inspection_id AND a.item_id = f.item_id AND a.photo_key IS NOT NULL) AS "hasPhoto",
      f.fixed_by AS fixer,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', m.id, 'stage', m.stage, 'mediaType', m.media_type, 'contentType', m.content_type,
        'caption', m.caption, 'durationSec', m.duration_sec, 'uploadedBy', mu.full_name, 'simulated', m.is_demo,
        'createdAt', to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      ) ORDER BY (m.stage = 'AFTER'), m.created_at)
      FROM maint.finding_media m JOIN iam.app_user mu ON mu.id = m.uploaded_by WHERE m.finding_id = f.id), '[]'::jsonb) AS media
    FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id LEFT JOIN maint.inspection i ON i.id = f.inspection_id LEFT JOIN iam.app_user ir ON ir.id = i.inspector_id LEFT JOIN iam.app_user fx ON fx.id = f.fixed_by LEFT JOIN iam.app_user vf ON vf.id = f.verified_by
    WHERE ${inScope('v.branch_id', scope)} AND ${pickFinding(q, vehicleId)}
    ORDER BY (f.status = 'VERIFIED'), (f.severity = 'CRITICAL') DESC, f.created_at DESC, f.id ${limit({ page: q.page ?? 1, size: q.size ?? 200 })}`,
  )
  return list.map(({ fixer, media, ...f }) => ({
    ...f,
    severityLabel: f.severity === 'CRITICAL' ? 'Kritis' : 'Ringan',
    statusLabel: FINDING[f.status],
    media: media.map((m) => ({ ...m, stageLabel: STAGE[m.stage] })),
    actions: {
      canFix: c.user.grants.has('workorder.write') && ['OPEN', 'IN_PROGRESS'].includes(f.status),
      canVerify: c.user.grants.has('finding.verify') && f.status === 'FIXED' && fixer !== c.userId,
      canAddMedia:
        f.status !== 'VERIFIED' &&
        (c.user.grants.has('workorder.write') || c.user.grants.has('inspection.submit')),
    },
  }))
}
const Done = obj({ done: z.literal(true) })
const mediaMagicOk = (contentType: string, b: Buffer): boolean => {
  if (b.length < 12) return false
  if (contentType === 'image/jpeg') return b.readUIntBE(0, 3) === 0xffd8ff
  if (contentType === 'image/png')
    return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  if (contentType === 'video/mp4') return b.subarray(4, 8).toString('ascii') === 'ftyp'
  if (contentType === 'video/webm')
    return b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
  return false
}
const mediaExt = (contentType: string) =>
  ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4', 'video/webm': 'webm' })[
    contentType
  ] ?? 'bin'

export const ExpiryReminder = obj({
  id: uuid,
  targetKind: z.enum(['VEHICLE_DOC', 'DRIVER_LICENCE']),
  tierDays: z.int(),
  tierLabel: z.string(),
  docKind: z.string(),
  docLabel: z.string(),
  subjectCode: z.string(),
  subjectName: z.string(),
  branch: z.string(),
  expiresOn: z.iso.date(),
  daysLeft: z.int(),
  vehicleId: uuid.nullable(),
  driverId: uuid.nullable(),
})
export async function expiryReminders(
  c: Ctx<any, any, any>,
  scope: string[] | null,
  targetKind?: 'VEHICLE_DOC' | 'DRIVER_LICENCE',
  max = 10,
) {
  const list = await rows(
    c.trx,
    sql<{
      id: string
      targetKind: 'VEHICLE_DOC' | 'DRIVER_LICENCE'
      tierDays: number
      docKind: string
      subjectCode: string
      subjectName: string
      branch: string
      expiresOn: string
      daysLeft: number
      vehicleId: string | null
      driverId: string | null
    }>`
    SELECT r.id, r.target_kind AS "targetKind", r.tier_days AS "tierDays", r.doc_kind AS "docKind",
      COALESCE(v.code, u.employee_no) AS "subjectCode",
      COALESCE(v.plate_no, u.full_name) AS "subjectName",
      b.name AS branch, r.expires_on AS "expiresOn", (r.expires_on - current_date)::int AS "daysLeft",
      r.vehicle_id AS "vehicleId", r.driver_id AS "driverId"
    FROM maint.expiry_reminder r
    JOIN iam.branch b ON b.id = r.branch_id
    LEFT JOIN fleet.vehicle v ON v.id = r.vehicle_id
    LEFT JOIN ops.crew cr ON cr.id = r.driver_id
    LEFT JOIN iam.app_user u ON u.id = cr.user_id
    WHERE r.resolved_at IS NULL
      AND ${inScope('r.branch_id', scope)}
      AND (${targetKind ?? null}::text IS NULL OR r.target_kind = ${targetKind ?? null}::text)
    ORDER BY r.expires_on ASC, r.tier_days ASC, "subjectCode" ASC
    LIMIT ${max}`,
  )
  return list.map((x) => ({
    ...x,
    tierLabel: x.daysLeft < 0 ? 'Lewat' : x.tierDays === 0 ? 'Hari ini' : `H-${x.tierDays}`,
    docLabel:
      x.targetKind === 'DRIVER_LICENCE' ? 'SIM' : (DOC[x.docKind as keyof typeof DOC] ?? x.docKind),
  }))
}

const mediaIdParams = obj({ id: uuid, mediaId: uuid })

@Controller('staff/v1')
export class StaffFleetController {
  constructor(@Inject(Crypto) private readonly crypto: Crypto) {}
  @Get('vehicles')
  @Endpoint({
    op: 'listVehicles',
    access: { perm: ['fleet.read'] },
    query: VehicleQuery,
    response: obj({
      count: z.int(),
      page: PageInfo,
      branches: Branches,
      readyCount: z.int(),
      blockedCount: z.int(),
      attentionCount: z.int(),
      fleetAvgHealth: z.int(),
      minHealthScore: z.int(),
      operatingWarningCount: z.int(),
      lowHealthCount: z.int(),
      docExpiringCount: z.int(),
      states: z.array(
        obj({
          code: z.enum(['READY', 'RUNNING', 'SERVICE', 'PARKED', 'LOCKED']),
          label: z.string(),
          count: z.int(),
        }),
      ),
      docReminders: z.array(ExpiryReminder),
      items: z.array(Vehicle),
    }),
  })
  async list(@C() c: Ctx<unknown, VehicleQ>) {
    const scope = branchScope(c.user, 'fleet.read'),
      n = await vehicleCounts(c, c.query, scope)
    return {
      count: n.all,
      readyCount: n.ready,
      blockedCount: n.all - n.ready,
      attentionCount: n.attention,
      fleetAvgHealth: n.avgHealth,
      minHealthScore: n.minHealth,
      operatingWarningCount: n.opWarn,
      lowHealthCount: n.lowHealth,
      docExpiringCount: n.docSoon,
      states: (['READY', 'RUNNING', 'SERVICE', 'PARKED', 'LOCKED'] as const).map((code) => ({
        code,
        label: STATE[code],
        count: n.states[code],
      })),
      docReminders: await expiryReminders(c, scope, 'VEHICLE_DOC', 10),
      page: pageInfo(c.query, n.total),
      branches: await branchOptions(c.trx, scope),
      items: await vehicles(c, c.query, scope),
    }
  }
  @Get('vehicles/:id')
  @Endpoint({
    op: 'getVehicle',
    access: { perm: ['fleet.read'] },
    params: idParams,
    response: obj({
      vehicle: Vehicle,
      specs: obj({
        chassisBrand: z.string().nullable(),
        chassisModel: z.string().nullable(),
        bodyBuilder: z.string().nullable(),
        engineSpec: z.string().nullable(),
        transmission: z.string().nullable(),
        fuelType: z.enum(['DIESEL', 'EV', 'HYBRID', 'CNG']),
        fuelLabel: z.string(),
        tankOrBatterySpec: z.string().nullable(),
        dimensionsMm: z.string().nullable(),
        gvwrKg: z.int().nullable(),
        commissionedOn: z.iso.date().nullable(),
        chassisNo: z.string().nullable(),
        engineNo: z.string().nullable(),
        gpsDeviceId: z.string().nullable(),
        amenities: z.array(z.string()),
      }),
      documents: z.array(
        obj({
          id: uuid,
          label: z.string(),
          expiresOn: z.iso.date(),
          daysLeft: z.int(),
          status: z.enum(['VALID', 'SOON', 'EXPIRED']),
          statusLabel: z.string(),
        }),
      ),
      hold: obj({
        id: uuid,
        reason: z.string(),
        openedAt: at,
        canRelease: z.boolean(),
        pendingFindings: z.int(),
      }).nullable(),
      components: z.array(ComponentItem),
      partSpecs: z.array(
        obj({
          id: uuid,
          subsystem: z.string(),
          partName: z.string(),
          specDetail: z.string(),
          oemCode: z.string().nullable(),
          replaceInterval: z.string().nullable(),
        }),
      ),
      serviceHistory: z.array(
        obj({
          planName: z.string(),
          everyKm: z.int().nullable(),
          everyDays: z.int().nullable(),
          lastDoneOn: z.iso.date().nullable(),
          lastOdometerKm: z.int().nullable(),
          nextDueDate: z.iso.date().nullable(),
          nextDueKm: z.int().nullable(),
          overdue: z.boolean(),
        }),
      ),
      workOrders: z.array(
        obj({
          id: uuid,
          code: z.string(),
          kindLabel: z.string(),
          description: z.string(),
          status: z.string(),
          statusLabel: z.string(),
          mechanic: z.string().nullable(),
          createdAt: at,
          doneAt: at.nullable(),
          laborCost: z.int(),
          parts: z.array(
            obj({
              name: z.string(),
              sku: z.string(),
              qty: z.int(),
              unit: z.string(),
              unitCost: z.int(),
            }),
          ),
        }),
      ),
      findings: z.array(Finding),
      inspections: z.array(InspectionDetail),
      groups: z.array(
        obj({
          code: z.enum(keysOf(GROUPS)),
          label: z.string(),
          score: z.int().nullable(),
          state: z.enum(keysOf(GROUP_STATE)),
          stateLabel: z.string(),
          alerts: z.int(),
          openFindings: z.int(),
          cost: rupiah,
        }),
      ),
      costs: obj({ months: z.int(), parts: rupiah, workshop: rupiah, total: rupiah }),
      driverId: uuid.nullable(),
      activeTripId: uuid.nullable(),
      recentTrips: z.array(
        obj({
          id: uuid,
          code: z.string(),
          route: z.string(),
          departAt: at,
          arriveAt: at,
          timezone: z.string(),
          driverId: uuid.nullable(),
          driverName: z.string().nullable(),
          status: z.enum(['SCHEDULED', 'BOARDING', 'DEPARTED', 'ARRIVED', 'CANCELLED']),
          statusLabel: z.string(),
          passengers: z.int(),
          delayMinutes: z.int(),
        }),
      ),
      timeline: z.array(
        obj({
          at,
          kind: z.enum(['ACTION', 'TRIP', 'INSPECTION', 'FINDING', 'SERVICE', 'PART']),
          title: z.string(),
          detail: z.string().nullable(),
          actor: z.string().nullable(),
          refId: uuid.nullable(),
        }),
      ),
    }),
  })
  async detail(@C() c: Ctx) {
    const scope = branchScope(c.user, 'fleet.read')
    const [vehicle] = await vehicles(c, {}, scope, c.params.id)
    if (!vehicle) throw new RcError('NOT_FOUND')
    const specs = (await one(
      c.trx,
      sql<{
        typeId: string
        chassisBrand: string | null
        chassisModel: string | null
        bodyBuilder: string | null
        engineSpec: string | null
        transmission: string | null
        fuelType: keyof typeof FUEL
        tankOrBatterySpec: string | null
        dimensionsMm: string | null
        gvwrKg: number | null
        commissionedOn: string | null
        chassisNo: string | null
        engineNo: string | null
        gpsDeviceId: string | null
        amenities: string[]
      }>`SELECT v.type_id AS "typeId", v.chassis_brand AS "chassisBrand", v.chassis_model AS "chassisModel", v.body_builder AS "bodyBuilder",
      v.engine_spec AS "engineSpec", v.transmission, v.fuel_type AS "fuelType", v.tank_or_battery_spec AS "tankOrBatterySpec",
      v.dimensions_mm AS "dimensionsMm", v.gvwr_kg AS "gvwrKg", v.commissioned_on AS "commissionedOn",
      v.chassis_no AS "chassisNo", v.engine_no AS "engineNo", v.gps_device_id AS "gpsDeviceId", y.amenities
      FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id WHERE v.id = ${vehicle.id}`,
    ))!
    const docs = await rows(
      c.trx,
      sql<{
        id: string
        kind: keyof typeof DOC
        expiresOn: string
        daysLeft: number
      }>`SELECT DISTINCT ON (kind) id, kind, expires_on AS "expiresOn", expires_on - current_date AS "daysLeft" FROM fleet.vehicle_document WHERE vehicle_id = ${vehicle.id} ORDER BY kind, expires_on DESC`,
    )
    const hold = await one(
      c.trx,
      sql<{
        id: string
        reason: string
        openedAt: string
        pendingFindings: number
      }>`SELECT h.id, h.reason, h.opened_at AS "openedAt", (SELECT count(*) FROM maint.finding f WHERE (f.inspection_id = h.inspection_id OR f.id = h.finding_id) AND f.severity = 'CRITICAL' AND f.status <> 'VERIFIED') AS "pendingFindings"
      FROM fleet.vehicle_hold h WHERE h.vehicle_id = ${vehicle.id} AND h.released_at IS NULL ORDER BY h.opened_at LIMIT 1`,
    )
    const comps = await rows(
      c.trx,
      sql<
        Omit<z.infer<typeof ComponentItem>, 'categoryLabel' | 'statusLabel'> & {
          category: keyof typeof COMP_CAT
          status: keyof typeof COMP_STATUS
        }
      >`
      SELECT id, category, fleet.group_of(category) AS "group", position, name, brand, part_number AS "partNumber", spec_size AS "specSize",
        installed_on AS "installedOn", installed_km AS "installedKm", max_life_km AS "maxLifeKm", max_life_days AS "maxLifeDays",
        used_km AS "usedKm", remaining_km AS "remainingKm", age_days AS "ageDays", remaining_days AS "remainingDays", life_used_pct AS "lifeUsedPct",
        measured_value::float8 AS "measuredValue", measured_unit AS "measuredUnit", min_safe_value::float8 AS "minSafeValue", measured_below_safe AS "measuredBelowSafe",
        retread_count AS "retreadCount", effective_status AS status, notes
      FROM fleet.v_vehicle_component WHERE vehicle_id = ${vehicle.id}
      ORDER BY (effective_status = 'CRITICAL') DESC, (effective_status = 'WARNING') DESC, category, position`,
    )
    const partSpecs = await rows(
      c.trx,
      sql<{
        id: string
        subsystem: string
        partName: string
        specDetail: string
        oemCode: string | null
        replaceInterval: string | null
      }>`
      SELECT id, subsystem, part_name AS "partName", spec_detail AS "specDetail", oem_code AS "oemCode", replace_interval AS "replaceInterval"
      FROM fleet.type_part_spec WHERE vehicle_type_id = ${specs.typeId} ORDER BY seq, subsystem, part_name`,
    )
    const serviceHistory = await rows(
      c.trx,
      sql<{
        planName: string
        everyKm: number | null
        everyDays: number | null
        lastDoneOn: string | null
        lastOdometerKm: number | null
        nextDueDate: string | null
        nextDueKm: number | null
        overdue: boolean
      }>`
      SELECT p.name AS "planName", p.every_km AS "everyKm", p.every_days AS "everyDays", l.done_on AS "lastDoneOn", l.odometer_km AS "lastOdometerKm",
        CASE WHEN l.done_on IS NOT NULL AND p.every_days IS NOT NULL THEN (l.done_on + p.every_days) END AS "nextDueDate",
        CASE WHEN l.odometer_km IS NOT NULL AND p.every_km IS NOT NULL THEN (l.odometer_km + p.every_km)::int END AS "nextDueKm",
        (l.done_on IS NULL OR (p.every_days IS NOT NULL AND l.done_on + p.every_days < current_date) OR (p.every_km IS NOT NULL AND l.odometer_km + p.every_km < v.odometer_km)) AS overdue
      FROM fleet.vehicle v
      JOIN maint.service_plan p ON p.vehicle_type_id = v.type_id
      LEFT JOIN LATERAL (SELECT done_on, odometer_km FROM maint.service_record r WHERE r.vehicle_id = v.id AND r.plan_id = p.id ORDER BY done_on DESC LIMIT 1) l ON true
      WHERE v.id = ${vehicle.id} ORDER BY overdue DESC, p.name`,
    )
    const workOrders = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        kind: keyof typeof WO_KIND
        description: string
        status: keyof typeof WO_STATUS
        mechanic: string | null
        createdAt: string
        doneAt: string | null
        laborCost: number
        parts: { name: string; sku: string; qty: number; unit: string; unitCost: number }[]
      }>`
      SELECT w.id, w.code, w.kind, w.description, w.status, u.full_name AS mechanic, w.created_at AS "createdAt", w.done_at AS "doneAt", w.labor_cost::int AS "laborCost",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('name', p.name, 'sku', p.sku, 'qty', wp.qty, 'unit', p.unit, 'unitCost', wp.unit_cost::int))
          FROM maint.work_order_part wp JOIN maint.part p ON p.id = wp.part_id WHERE wp.work_order_id = w.id), '[]'::jsonb) AS parts
      FROM maint.work_order w LEFT JOIN iam.app_user u ON u.id = w.mechanic_id
      WHERE w.vehicle_id = ${vehicle.id} ORDER BY w.created_at DESC LIMIT 10`,
    )
    const ins = await rows(
      c.trx,
      sql<{
        id: string
        checklist: string
        inspector: string
        submittedAt: string
        odometerKm: number
        result: 'PASS' | 'MINOR' | 'CRITICAL'
        answers: {
          itemId: string
          section: string
          label: string
          critical: boolean
          answer: keyof typeof ANSWER
          note: string | null
          hasPhoto: boolean
        }[]
      }>`
      SELECT i.id, k.name AS checklist, u.full_name AS inspector, i.submitted_at AS "submittedAt", i.odometer_km AS "odometerKm", i.result,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'itemId', ci.id, 'section', ci.section, 'label', ci.label, 'critical', ci.critical,
          'answer', a.answer, 'note', a.note, 'hasPhoto', (a.photo_key IS NOT NULL)
        ) ORDER BY ci.seq)
        FROM maint.inspection_answer a JOIN maint.checklist_item ci ON ci.id = a.item_id WHERE a.inspection_id = i.id), '[]'::jsonb) AS answers
      FROM maint.inspection i JOIN maint.checklist k ON k.id = i.checklist_id JOIN iam.app_user u ON u.id = i.inspector_id
      WHERE i.vehicle_id = ${vehicle.id} AND i.submitted_at IS NOT NULL ORDER BY i.submitted_at DESC LIMIT 10`,
    )
    const { typeId: _, ...specOut } = specs,
      months = 12
    const groups = await rows(
      c.trx,
      sql<{
        code: keyof typeof GROUPS
        score: number | null
        state: keyof typeof GROUP_STATE
        alerts: number
        openFindings: number
        cost: number
      }>`SELECT g.grp AS code, g.score, g.state, g.critical + g.warning AS alerts, g.open_findings AS "openFindings",
        COALESCE((SELECT sum(x.cost) FROM fleet.component_replacement x JOIN fleet.vehicle_component k ON k.id = x.component_id WHERE x.vehicle_id = g.vehicle_id AND fleet.group_of(k.category) = g.grp AND x.at > now() - make_interval(months => ${months})), 0)::bigint AS cost
      FROM fleet.v_vehicle_group g WHERE g.vehicle_id = ${vehicle.id} AND (g.grp <> 'OTHER' OR g.findings > 0) ORDER BY g.seq`,
    )
    const costs = (await one(
      c.trx,
      sql<{
        parts: number
        workshop: number
        total: number
      }>`SELECT parts, workshop, parts + workshop AS total FROM (SELECT COALESCE((SELECT sum(cost) FROM fleet.component_replacement WHERE vehicle_id = ${vehicle.id} AND at > now() - make_interval(months => ${months})), 0)::bigint AS parts,
        COALESCE((SELECT sum(w.labor_cost + COALESCE((SELECT sum(p.qty * p.unit_cost) FROM maint.work_order_part p WHERE p.work_order_id = w.id), 0)) FROM maint.work_order w WHERE w.vehicle_id = ${vehicle.id} AND w.status = 'DONE' AND w.done_at > now() - make_interval(months => ${months})), 0)::bigint AS workshop) z`,
    ))!
    const driverRow = await one(
      c.trx,
      sql<{
        id: string
      }>`SELECT COALESCE((SELECT k.crew_id FROM ops.trip t JOIN ops.trip_crew k ON k.trip_id = t.id AND k.active AND k.duty = 'DRIVER' WHERE t.vehicle_id = ${vehicle.id} AND t.status IN ('BOARDING','DEPARTED') ORDER BY t.depart_at DESC LIMIT 1), (SELECT c.id FROM ops.crew c WHERE c.default_vehicle_id = ${vehicle.id} AND c.active LIMIT 1)) AS id`,
    )
    const activeTripRow = await one(
      c.trx,
      sql<{
        id: string
      }>`SELECT id FROM ops.trip WHERE vehicle_id = ${vehicle.id} AND status IN ('BOARDING','DEPARTED') ORDER BY depart_at DESC LIMIT 1`,
    )
    const tripStatusLabel: Record<string, string> = {
      SCHEDULED: 'Terjadwal',
      BOARDING: 'Naik penumpang',
      DEPARTED: 'Di jalan',
      ARRIVED: 'Tiba',
      CANCELLED: 'Dibatalkan',
    }
    const recentTripsRaw = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        route: string
        departAt: string
        arriveAt: string
        timezone: string
        driverId: string | null
        driverName: string | null
        status: 'SCHEDULED' | 'BOARDING' | 'DEPARTED' | 'ARRIVED' | 'CANCELLED'
        passengers: number
        delayMinutes: number
      }>`
      SELECT t.id, t.code, r.name AS route, t.depart_at AS "departAt", t.arrive_at + make_interval(mins => t.delay_min) AS "arriveAt", b.timezone,
        d.id AS "driverId", d.name AS "driverName", t.status, t.delay_min AS "delayMinutes",
        (SELECT count(*)::int FROM sales.ticket k WHERE k.trip_id = t.id AND k.status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW')) AS passengers
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id
      LEFT JOIN LATERAL (SELECT w.id, u.full_name AS name FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user u ON u.id = w.user_id WHERE x.trip_id = t.id AND x.active AND x.duty = 'DRIVER' LIMIT 1) d ON true
      WHERE t.vehicle_id = ${vehicle.id} ORDER BY t.depart_at DESC LIMIT 15`,
    )
    const recentTrips = recentTripsRaw.map((t) => ({
      ...t,
      statusLabel: tripStatusLabel[t.status] ?? t.status,
    }))
    const timeline = await rows(
      c.trx,
      sql<{
        at: string
        kind: 'ACTION' | 'TRIP' | 'INSPECTION' | 'FINDING' | 'SERVICE' | 'PART'
        title: string
        detail: string | null
        actor: string | null
        refId: string | null
      }>`SELECT * FROM (
        SELECT e.at, 'ACTION' AS kind, e.detail AS title, e.reason AS detail, u.full_name AS actor, NULL::uuid AS "refId" FROM fleet.vehicle_event e JOIN iam.app_user u ON u.id = e.by_user WHERE e.vehicle_id = ${vehicle.id} AND e.kind <> 'COMPONENT'
        UNION ALL (SELECT t.depart_at, 'TRIP', 'Jalan ' || r.name, t.code, (SELECT u.full_name FROM ops.trip_crew k JOIN ops.crew w ON w.id = k.crew_id JOIN iam.app_user u ON u.id = w.user_id WHERE k.trip_id = t.id AND k.active AND k.duty = 'DRIVER' LIMIT 1), t.id FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.vehicle_id = ${vehicle.id} AND t.status IN ('DEPARTED','ARRIVED') ORDER BY t.depart_at DESC LIMIT 10)
        UNION ALL (SELECT i.submitted_at, 'INSPECTION', k.name || ': ' || CASE i.result WHEN 'PASS' THEN 'lulus' WHEN 'MINOR' THEN 'temuan ringan' ELSE 'temuan kritis' END, i.odometer_km || ' km', u.full_name, NULL::uuid FROM maint.inspection i JOIN maint.checklist k ON k.id = i.checklist_id JOIN iam.app_user u ON u.id = i.inspector_id WHERE i.vehicle_id = ${vehicle.id} AND i.submitted_at IS NOT NULL ORDER BY i.submitted_at DESC LIMIT 10)
        UNION ALL (SELECT f.created_at, 'FINDING', 'Temuan: ' || f.description, NULL, u.full_name, NULL::uuid FROM maint.finding f LEFT JOIN maint.inspection i ON i.id = f.inspection_id LEFT JOIN iam.app_user u ON u.id = COALESCE(f.reported_by, i.inspector_id) WHERE f.vehicle_id = ${vehicle.id} ORDER BY f.created_at DESC LIMIT 10)
        UNION ALL (SELECT s.done_on::timestamptz, 'SERVICE', p.name || ' selesai', s.odometer_km || ' km', NULL, NULL::uuid FROM maint.service_record s JOIN maint.service_plan p ON p.id = s.plan_id WHERE s.vehicle_id = ${vehicle.id} ORDER BY s.done_on DESC LIMIT 10)
        UNION ALL (SELECT x.at, 'PART', 'Ganti ' || k.name, x.old_brand || ' (' || x.old_used_km || ' km) → ' || x.new_brand, u.full_name, NULL::uuid FROM fleet.component_replacement x JOIN fleet.vehicle_component k ON k.id = x.component_id JOIN iam.app_user u ON u.id = x.by_user WHERE x.vehicle_id = ${vehicle.id} ORDER BY x.at DESC LIMIT 10)
      ) z(at, kind, title, detail, actor, "refId") ORDER BY at DESC LIMIT 25`,
    )
    return {
      vehicle,
      driverId: driverRow?.id ?? null,
      activeTripId: activeTripRow?.id ?? null,
      recentTrips,
      costs: { months, ...costs },
      timeline,
      groups: groups.map((g) => ({
        ...g,
        label: GROUPS[g.code],
        stateLabel: GROUP_STATE[g.state],
      })),
      specs: { ...specOut, fuelLabel: FUEL[specOut.fuelType] },
      documents: docs.map(({ kind, ...d }) => {
        const status =
          d.daysLeft < 0
            ? ('EXPIRED' as const)
            : d.daysLeft <= 30
              ? ('SOON' as const)
              : ('VALID' as const)
        return {
          ...d,
          label: DOC[kind],
          status,
          statusLabel: { EXPIRED: 'Sudah lewat', SOON: 'Segera habis', VALID: 'Berlaku' }[status],
        }
      }),
      hold: hold
        ? { ...hold, canRelease: hold.pendingFindings === 0 && c.user.grants.has('hold.release') }
        : null,
      components: comps.map((x) => ({
        ...x,
        categoryLabel: COMP_CAT[x.category],
        statusLabel: COMP_STATUS[x.status],
      })),
      partSpecs,
      serviceHistory,
      workOrders: workOrders.map(({ kind, status, ...w }) => ({
        ...w,
        kindLabel: WO_KIND[kind],
        status,
        statusLabel: WO_STATUS[status],
      })),
      findings: await findings(c, {}, scope, vehicle.id),
      inspections: ins.map((i) => ({
        ...i,
        resultLabel:
          { PASS: 'Lulus', MINOR: 'Temuan ringan', CRITICAL: 'Temuan kritis' }[i.result] ??
          i.result,
        okCount: i.answers.filter((a) => a.answer === 'OK').length,
        notOkCount: i.answers.filter((a) => a.answer === 'NOT_OK').length,
        totalCount: i.answers.length,
        answers: i.answers.map((a) => ({ ...a, answerLabel: ANSWER[a.answer] })),
      })),
    }
  }

  @Get('inspections/:id')
  @Endpoint({
    op: 'getInspectionDetail',
    access: { perm: ['inspection.read'] },
    params: idParams,
    response: InspectionDetail,
  })
  async inspectionDetail(@C() c: Ctx) {
    const scope = branchScope(c.user, 'inspection.read')
    const i = await one(
      c.trx,
      sql<{
        id: string
        checklist: string
        inspector: string
        submittedAt: string
        odometerKm: number
        result: 'PASS' | 'MINOR' | 'CRITICAL'
        answers: {
          itemId: string
          section: string
          label: string
          critical: boolean
          answer: keyof typeof ANSWER
          note: string | null
          hasPhoto: boolean
        }[]
      }>`
      SELECT i.id, k.name AS checklist, u.full_name AS inspector, i.submitted_at AS "submittedAt", i.odometer_km AS "odometerKm", i.result,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'itemId', ci.id, 'section', ci.section, 'label', ci.label, 'critical', ci.critical,
          'answer', a.answer, 'note', a.note, 'hasPhoto', (a.photo_key IS NOT NULL)
        ) ORDER BY ci.seq)
        FROM maint.inspection_answer a JOIN maint.checklist_item ci ON ci.id = a.item_id WHERE a.inspection_id = i.id), '[]'::jsonb) AS answers
      FROM maint.inspection i JOIN fleet.vehicle v ON v.id = i.vehicle_id JOIN maint.checklist k ON k.id = i.checklist_id JOIN iam.app_user u ON u.id = i.inspector_id
      WHERE i.id = ${c.params.id} AND i.submitted_at IS NOT NULL AND ${inScope('v.branch_id', scope)}`,
    )
    if (!i) throw new RcError('NOT_FOUND')
    return {
      ...i,
      resultLabel:
        { PASS: 'Lulus', MINOR: 'Temuan ringan', CRITICAL: 'Temuan kritis' }[i.result] ?? i.result,
      okCount: i.answers.filter((a) => a.answer === 'OK').length,
      notOkCount: i.answers.filter((a) => a.answer === 'NOT_OK').length,
      totalCount: i.answers.length,
      answers: i.answers.map((a) => ({ ...a, answerLabel: ANSWER[a.answer] })),
    }
  }

  @Get('findings')
  @Endpoint({
    op: 'listFindings',
    access: { perm: ['inspection.read'] },
    query: FindingQuery,
    response: obj({
      count: z.int(),
      page: PageInfo,
      branches: Branches,
      criticalCount: z.int(),
      waitingVerifyCount: z.int(),
      items: z.array(Finding),
    }),
  })
  async findingList(@C() c: Ctx<unknown, FindingQ>) {
    const scope = branchScope(c.user, 'inspection.read'),
      n = await findingCounts(c, c.query, scope)
    return {
      count: n.total,
      criticalCount: n.critical,
      waitingVerifyCount: n.waiting,
      page: pageInfo(c.query, n.total),
      branches: await branchOptions(c.trx, scope),
      items: await findings(c, c.query, scope),
    }
  }
  private async lockFinding(c: Ctx, perm: string | string[]) {
    const perms = Array.isArray(perm) ? perm : [perm]
    const granted = perms.find((p) => c.user.grants.has(p))
    if (!granted) throw new RcError('FORBIDDEN')
    const f = await one(
      c.trx,
      sql<{
        id: string
        status: string
        fixed_by: string | null
      }>`SELECT f.id, f.status, f.fixed_by FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id WHERE f.id = ${c.params.id} AND ${inScope('v.branch_id', branchScope(c.user, granted))} FOR UPDATE OF f`,
    )
    if (!f) throw new RcError('NOT_FOUND')
    return f
  }
  @Post('findings/:id/fix')
  @Endpoint({
    op: 'fixFinding',
    access: { perm: ['workorder.write'] },
    params: idParams,
    body: obj({ fixNote: text(500).optional() }),
    response: Done,
  })
  async fix(@C() c: Ctx<{ fixNote?: string }>) {
    await this.lockFinding(c, 'workorder.write')
    await sql`UPDATE maint.finding SET status = 'FIXED', fixed_by = ${c.userId}, fixed_at = now(), fix_note = COALESCE(${c.body.fixNote ?? null}, fix_note) WHERE id = ${c.params.id} AND status IN ('OPEN','IN_PROGRESS')`
      .execute(c.trx)
      .then((r) => {
        if (!r.numAffectedRows) throw new RcError('STATE_INVALID')
      })
    return { done: true as const }
  }
  @Post('findings/:id/verify')
  @Endpoint({
    op: 'verifyFinding',
    access: { perm: ['finding.verify'] },
    params: idParams,
    body: obj({ approve: z.boolean() }),
    response: Done,
  })
  async verify(@C() c: Ctx<{ approve: boolean }>) {
    const f = await this.lockFinding(c, 'finding.verify')
    if (f.status !== 'FIXED') throw new RcError('STATE_INVALID')
    if (f.fixed_by === c.userId) throw new RcError('SELF_APPROVAL')
    if (c.body.approve)
      await sql`UPDATE maint.finding SET status = 'VERIFIED', verified_by = ${c.userId}, verified_at = now() WHERE id = ${f.id}`.execute(
        c.trx,
      )
    else
      await sql`UPDATE maint.finding SET status = 'OPEN', fixed_by = NULL, fixed_at = NULL WHERE id = ${f.id}`.execute(
        c.trx,
      )
    return { done: true as const }
  }
  @Post('findings/:id/media')
  @Endpoint({
    op: 'uploadFindingMedia',
    access: { perm: ['inspection.submit', 'workorder.write'] },
    params: idParams,
    status: 201,
    limit: [60, 3600],
    body: obj({
      stage: z.enum(['BEFORE', 'AFTER']),
      mediaType: z.enum(['IMAGE', 'VIDEO']),
      contentType: z.enum(['image/jpeg', 'image/png', 'video/mp4', 'video/webm']),
      caption: text(200, 3),
      durationSec: z.int().min(1).max(30).optional(),
      dataBase64: z.base64().min(16).max(6_200_000),
    }),
    response: obj({
      id: uuid,
      stage: z.enum(['BEFORE', 'AFTER']),
      mediaType: z.enum(['IMAGE', 'VIDEO']),
    }),
  })
  async uploadMedia(
    @C()
    c: Ctx<{
      stage: 'BEFORE' | 'AFTER'
      mediaType: 'IMAGE' | 'VIDEO'
      contentType: string
      caption: string
      durationSec?: number
      dataBase64: string
    }>,
  ) {
    await this.lockFinding(c, ['inspection.submit', 'workorder.write'])
    const expectedType = c.body.contentType.startsWith('video/') ? 'VIDEO' : 'IMAGE'
    if (c.body.mediaType !== expectedType)
      throw new RcError('BAD_REQUEST', {
        contentType: 'Format berkas tidak sesuai dengan jenis media',
      })
    const b = Buffer.from(c.body.dataBase64, 'base64')
    if (b.length < 12 || b.length > 4_500_000 || !mediaMagicOk(c.body.contentType, b)) {
      throw new RcError('BAD_REQUEST', {
        dataBase64: 'Berkas rusak atau format tidak didukung (maks 4,5 MB)',
      })
    }
    const id = randomUUID(),
      sha = createHash('sha384').update(b).digest('hex')
    await sql`INSERT INTO maint.finding_media (id, finding_id, stage, media_type, content_type, caption, duration_sec, body_enc, sha384, bytes, uploaded_by, is_demo)
      VALUES (${id}, ${c.params.id}, ${c.body.stage}, ${c.body.mediaType}, ${c.body.contentType}, ${c.body.caption}, ${c.body.durationSec ?? null}, ${this.crypto.encrypt(`maint.finding_media:${id}`, b.toString('base64'))}, ${sha}, ${b.length}, ${c.userId}, false)`.execute(
      c.trx,
    )
    return { id, stage: c.body.stage, mediaType: c.body.mediaType }
  }
  @Get('findings/:id/media/:mediaId')
  @Endpoint({
    op: 'getFindingMedia',
    access: { perm: ['inspection.read'] },
    params: mediaIdParams,
    raw: 'file',
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  async getMedia(@C() c: Ctx): Promise<FileOut> {
    const params = c.params as unknown as { id: string; mediaId: string }
    const m = await one(
      c.trx,
      sql<{ id: string; content_type: string; body_enc: Buffer; is_demo: boolean }>`
      SELECT m.id, m.content_type, m.body_enc, m.is_demo
      FROM maint.finding_media m
      JOIN maint.finding f ON f.id = m.finding_id
      JOIN fleet.vehicle v ON v.id = f.vehicle_id
      WHERE m.finding_id = ${params.id} AND m.id = ${params.mediaId} AND ${inScope('v.branch_id', branchScope(c.user, 'inspection.read'))}`,
    )
    if (!m) throw new RcError('NOT_FOUND')
    const body = m.is_demo
      ? m.body_enc
      : Buffer.from(this.crypto.decrypt(`maint.finding_media:${m.id}`, m.body_enc), 'base64')
    return {
      filename: `audit-${m.id}.${mediaExt(m.content_type)}`,
      contentType: m.content_type,
      body,
    }
  }
  @Post('vehicle-holds/:id/release')
  @Endpoint({
    op: 'releaseHold',
    access: { perm: ['hold.release'] },
    params: idParams,
    body: obj({ note: text(300, 5) }),
    response: Done,
  })
  async release(@C() c: Ctx<{ note: string }>) {
    const r = await one(
      c.trx,
      sql<{
        id: string
      }>`UPDATE fleet.vehicle_hold h SET released_at = now(), released_by = ${c.userId}, release_note = ${c.body.note} FROM fleet.vehicle v WHERE v.id = h.vehicle_id AND h.id = ${c.params.id} AND h.released_at IS NULL AND ${inScope('v.branch_id', branchScope(c.user, 'hold.release'))} RETURNING h.id`,
    )
    if (!r) throw new RcError('NOT_FOUND')
    return { done: true as const }
  }

  // Foto bukti temuan, hanya untuk yang boleh membaca pemeriksaan di cabang itu.
  @Get('findings/:id/photo')
  @Endpoint({
    op: 'getFindingPhoto',
    access: { perm: ['inspection.read'] },
    params: idParams,
    raw: 'file',
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  async photo(@C() c: Ctx): Promise<FileOut> {
    const p = await one(
      c.trx,
      sql<{
        id: string
        body_enc: Buffer
      }>`SELECT p.id, p.body_enc FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id JOIN maint.inspection_answer a ON a.inspection_id = f.inspection_id AND a.item_id = f.item_id JOIN maint.inspection_photo p ON p.id::text || '.jpg' = a.photo_key
      WHERE f.id = ${c.params.id} AND ${inScope('v.branch_id', branchScope(c.user, 'inspection.read'))}`,
    )
    if (!p) throw new RcError('NOT_FOUND')
    return {
      filename: `temuan-${c.params.id}.jpg`,
      contentType: 'image/jpeg',
      body: Buffer.from(
        this.crypto.decrypt(`maint.inspection_photo:${p.id}`, p.body_enc),
        'base64',
      ),
    }
  }
  // Foto dikirim lebih dulu, lalu kuncinya dipakai di pemeriksaan. Kiriman ulang dengan clientUuid yang sama tidak menggandakan.
  @Post('field/uploads')
  @Endpoint({
    op: 'uploadPhoto',
    access: { perm: ['inspection.submit'] },
    status: 201,
    limit: [120, 3600],
    body: obj({ clientUuid: uuid, jpegBase64: z.base64().min(100).max(2_000_000) }),
    response: obj({ photoKey: z.string() }),
  })
  async upload(@C() c: Ctx<{ clientUuid: string; jpegBase64: string }>) {
    const b = Buffer.from(c.body.jpegBase64, 'base64'),
      id = c.body.clientUuid,
      sha = createHash('sha384').update(b).digest('hex')
    if (
      b.length > 1_500_000 ||
      b.readUIntBE(0, 3) !== 0xffd8ff ||
      b.readUInt16BE(b.length - 2) !== 0xffd9
    )
      throw new RcError('BAD_REQUEST', { jpegBase64: 'Foto harus JPEG, paling besar 1,5 MB' })
    await sql`INSERT INTO maint.inspection_photo (id, uploaded_by, body_enc, sha384, bytes) VALUES (${id}, ${c.userId}, ${this.crypto.encrypt(`maint.inspection_photo:${id}`, b.toString('base64'))}, ${sha}, ${b.length}) ON CONFLICT (id) DO NOTHING`.execute(
      c.trx,
    )
    if (
      !(await one(
        c.trx,
        sql`SELECT 1 FROM maint.inspection_photo WHERE id = ${id} AND uploaded_by = ${c.userId} AND sha384 = ${sha}`,
      ))
    )
      throw new RcError('IDEMPOTENCY_REUSED')
    return { photoKey: `${id}.jpg` }
  }

  @Get('field/checklists')
  @Endpoint({
    op: 'listChecklists',
    access: { perm: ['inspection.submit'] },
    response: z.array(
      obj({
        id: uuid,
        code: z.string(),
        name: z.string(),
        items: z.array(
          obj({
            id: uuid,
            seq: z.int(),
            section: z.string(),
            label: z.string(),
            critical: z.boolean(),
          }),
        ),
      }),
    ),
  })
  checklists(@C() c: Ctx) {
    return rows(
      c.trx,
      sql`SELECT k.id, k.code, k.name, (SELECT jsonb_agg(jsonb_build_object('id', i.id, 'seq', i.seq, 'section', i.section, 'label', i.label, 'critical', i.critical) ORDER BY i.seq) FROM maint.checklist_item i WHERE i.checklist_id = k.id) AS items FROM maint.checklist k WHERE k.active ORDER BY k.name`,
    )
  }
  @Post('field/inspections')
  @Endpoint({
    op: 'submitInspection',
    access: { perm: ['inspection.submit'] },
    status: 201,
    body: obj({
      clientUuid: uuid,
      checklistId: uuid,
      vehicleId: uuid,
      tripId: uuid.optional(),
      odometerKm: z.int().min(0).max(5_000_000),
      startedAt: at,
      answers: z
        .array(
          obj({
            itemId: uuid,
            answer: z.enum(['OK', 'NOT_OK', 'NA']),
            note: text(300).optional(),
            photoKey: z
              .string()
              .regex(/^[0-9a-f-]{36}\.jpg$/)
              .optional(),
          }),
        )
        .min(1)
        .max(100),
    }),
    response: obj({
      id: uuid,
      result: z.enum(['PASS', 'MINOR', 'CRITICAL']),
      resultLabel: z.string(),
      vehicleHeld: z.boolean(),
    }),
  })
  async submit(
    @C()
    c: Ctx<{
      clientUuid: string
      checklistId: string
      vehicleId: string
      tripId?: string
      odometerKm: number
      startedAt: string
      answers: { itemId: string; answer: string; note?: string; photoKey?: string }[]
    }>,
  ) {
    const b = c.body
    const old = await one(
      c.trx,
      sql<{
        id: string
        inspector_id: string
      }>`SELECT id, inspector_id FROM maint.inspection WHERE client_uuid = ${b.clientUuid}`,
    )
    if (old && old.inspector_id !== c.userId) throw new RcError('IDEMPOTENCY_REUSED')
    let id = old?.id
    if (!id) {
      if (
        !(await one(
          c.trx,
          sql`SELECT 1 FROM fleet.vehicle v WHERE v.id = ${b.vehicleId} AND ${inScope('v.branch_id', branchScope(c.user, 'inspection.submit'))}`,
        ))
      )
        throw new RcError('NOT_FOUND')
      if (
        b.tripId &&
        !(await one(
          c.trx,
          sql`SELECT 1 FROM ops.trip WHERE id = ${b.tripId} AND vehicle_id = ${b.vehicleId}`,
        ))
      )
        throw new RcError('NOT_FOUND')
      if (b.answers.some((a) => a.answer === 'NOT_OK' && !(a.note && a.photoKey)))
        throw new RcError('CHECKLIST_INCOMPLETE')
      const items = await rows(
          c.trx,
          sql<{
            id: string
          }>`SELECT id FROM maint.checklist_item WHERE checklist_id = ${b.checklistId}`,
        ),
        known = new Set(items.map((i) => i.id))
      if (
        !items.length ||
        b.answers.some((a) => !known.has(a.itemId)) ||
        new Set(b.answers.map((a) => a.itemId)).size !== items.length
      )
        throw new RcError('CHECKLIST_INCOMPLETE')
      id = randomUUID()
      await sql`INSERT INTO maint.inspection (id, client_uuid, checklist_id, vehicle_id, trip_id, inspector_id, odometer_km, started_at) VALUES (${id}, ${b.clientUuid}, ${b.checklistId}, ${b.vehicleId}, ${b.tripId ?? null}, ${c.userId}, ${b.odometerKm}, ${b.startedAt})`.execute(
        c.trx,
      )
      for (const a of b.answers)
        await sql`INSERT INTO maint.inspection_answer (inspection_id, item_id, answer, note, photo_key) VALUES (${id}, ${a.itemId}, ${a.answer}, ${a.note ?? null}, ${a.photoKey ?? null})`.execute(
          c.trx,
        )
    }
    const r = (await one(
      c.trx,
      sql<{ res: 'PASS' | 'MINOR' | 'CRITICAL' }>`SELECT maint.submit_inspection(${id}) AS res`,
    ))!.res
    return {
      id,
      result: r,
      resultLabel: {
        PASS: 'Lulus, bus boleh berangkat',
        MINOR: 'Ada temuan ringan',
        CRITICAL: 'JANGAN BERANGKAT',
      }[r],
      vehicleHeld: r === 'CRITICAL',
    }
  }
}
