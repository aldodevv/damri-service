// Driver, penugasan driver ke bus dan rute, dan daftar auditor.
import { Controller, Get, Inject, Post, Put } from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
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
} from '../platform/table.js'
import { num } from './catalog.js'
import { ExpiryReminder, expiryReminders, inScope } from './staff-fleet.js'
import { TRIP } from './staff-ops.js'
import { StaffService } from './staff-users.js'

const STATE = {
  ON_TRIP: 'Sedang bertugas',
  ASSIGNED: 'Ada tugas berikutnya',
  AVAILABLE: 'Siap ditugaskan',
  LICENCE: 'SIM habis',
  INACTIVE: 'Tidak bertugas',
} as const
const LICENCE = { OK: 'Berlaku', SOON: 'Segera habis', EXPIRED: 'Habis' } as const
const Classes = ['B1 Umum', 'B2 Umum'] as const
const Task = obj({
  id: uuid,
  code: z.string(),
  route: z.string(),
  departAt: at,
  arriveAt: at,
  timezone: z.string(),
  vehicleId: uuid.nullable(),
  vehicle: z.string().nullable(),
  status: z.enum(keysOf(TRIP)),
  statusLabel: z.string(),
  confirmed: z.boolean(),
})
const Driver = obj({
  id: uuid,
  name: z.string(),
  employeeNo: z.string(),
  branch: obj({ id: uuid, name: z.string() }),
  licenceClass: z.string(),
  licenceExpiresOn: z.iso.date(),
  licenceState: z.enum(keysOf(LICENCE)),
  licenceLabel: z.string(),
  active: z.boolean(),
  state: z.enum(keysOf(STATE)),
  stateLabel: z.string(),
  vehicle: obj({ id: uuid, code: z.string(), type: z.string() }).nullable(),
  task: Task.nullable(),
  hoursToday: z.number(),
  maxHours: z.number(),
  simulated: z.boolean(),
})
type DriverT = z.infer<typeof Driver>
const licence = { licenceClass: z.enum(Classes), licenceExpiresOn: z.iso.date() }
const CreateBody = obj({
  name: text(80, 3),
  email: z
    .email()
    .max(120)
    .transform((v) => v.toLowerCase()),
  employeeNo: z
    .string()
    .trim()
    .regex(/^[\w-]{3,30}$/),
  branchId: uuid,
  ...licence,
  vehicleId: uuid.optional(),
})
const UpdateBody = obj({
  branchId: uuid,
  ...licence,
  vehicleId: uuid.nullable(),
  active: z.boolean(),
})
const ListQ = obj({
  q: freeText,
  branchId: uuid.optional(),
  state: z.enum(keysOf(STATE)).optional(),
  ...paging,
})

// Driver yang boleh dipilih untuk satu jadwal, lengkap dengan alasan bila tidak bisa.
const Choice = obj({
  id: uuid,
  name: z.string(),
  branch: z.string(),
  licenceExpiresOn: z.iso.date(),
  hours: z.number(),
  available: z.boolean(),
  reason: z.string().nullable(),
  warning: z.string().nullable(),
  vehicle: z.string().nullable(),
  recommended: z.boolean(),
})
const Bus = obj({
  id: uuid,
  code: z.string(),
  plateNo: z.string(),
  type: z.string(),
  className: z.string(),
  branch: z.string(),
  capacity: z.int(),
  healthScore: z.int(),
  warning: z.string().nullable(),
  recommended: z.boolean(),
})
const local = z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/)
export interface Slot {
  from: string
  to: string
  tz: string
  branch: string
  trip?: string | null
  vehicle?: string | null
  running?: boolean
}
export async function driverChoices(c: Ctx<any, any, any>, s: Slot, only?: string) {
  const max = await num(c.trx, 'driver.max_hours_per_day'),
    day = sql`(${s.from}::timestamptz AT TIME ZONE ${s.tz})::date`
  const list = await rows(
    c.trx,
    sql<{
      id: string
      name: string
      branch: string
      licenceExpiresOn: string
      hours: number
      total: number
      reason: string | null
      vehicle: string | null
      fixed: boolean
    }>`SELECT c.id, u.full_name AS name, b.name AS branch, c.licence_expires_on AS "licenceExpiresOn", v.code AS vehicle, COALESCE(c.default_vehicle_id = ${s.vehicle ?? null}::uuid, false) AS fixed,
      ops.driver_hours(c.id, ${day}, ${s.trip ?? null}::uuid)::float8 AS hours, round(ops.driver_hours(c.id, ${day}, ${s.trip ?? null}::uuid) + extract(epoch FROM ${s.to}::timestamptz - ${s.from}::timestamptz) / 3600, 1)::float8 AS total, ops.driver_block(c.id, ${s.from}::timestamptz, ${s.to}::timestamptz, ${s.trip ?? null}::uuid) AS reason
    FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id JOIN iam.branch b ON b.id = c.branch_id LEFT JOIN fleet.vehicle v ON v.id = c.default_vehicle_id
    WHERE c.kind = 'DRIVER' AND c.active AND u.status <> 'DELETED' AND ${all([inScope('c.branch_id', branchScope(c.user, 'trip.assign')), equals('c.id', only), s.running && sql`NOT EXISTS (SELECT 1 FROM ops.trip_crew o WHERE o.trip_id = ${s.trip!} AND o.crew_id = c.id AND o.until IS NOT NULL)`])}
    ORDER BY (ops.driver_block(c.id, ${s.from}::timestamptz, ${s.to}::timestamptz, ${s.trip ?? null}::uuid) IS NULL) DESC, (c.branch_id = ${s.branch}::uuid) DESC, COALESCE(c.default_vehicle_id = ${s.vehicle ?? null}::uuid, false) DESC, hours, u.full_name LIMIT 400`,
  )
  // Batas jam hanya peringatan sampai DAMRI menetapkan aturannya; lihat blueprint/05-keputusan.md.
  return list.map(({ total, fixed: _, ...d }, i) => ({
    ...d,
    available: !d.reason,
    warning: !d.reason && total > max ? `${total} jam mengemudi hari itu, batas ${max} jam` : null,
    recommended: i === 0 && !d.reason,
  }))
}
// Sebelum berangkat baris lama dihapus. Di jalan, baris lama ditutup saat itu juga supaya jam mengemudinya tetap tercatat.
export async function setDriver(c: Ctx<any, any, any>, trip: string, s: Slot, driver: string) {
  const d = (await driverChoices(c, { ...s, trip }, driver))[0]
  if (!d) throw new RcError('NOT_FOUND')
  if (d.reason)
    throw new RcError(d.reason.startsWith('Bertugas') ? 'CREW_BUSY' : 'DRIVER_NOT_READY')
  if (s.running)
    await sql`SELECT ops.crew_end(trip_id, crew_id) FROM ops.trip_crew WHERE trip_id = ${trip} AND active AND (duty = 'DRIVER' OR crew_id = ${driver})`.execute(
      c.trx,
    )
  else
    await sql`DELETE FROM ops.trip_crew WHERE trip_id = ${trip} AND (duty = 'DRIVER' OR crew_id = ${driver})`.execute(
      c.trx,
    )
  await sql`INSERT INTO ops.trip_crew (trip_id, crew_id, duty, since) VALUES (${trip}, ${driver}, 'DRIVER', ${s.running ? sql`now()` : null})`.execute(
    c.trx,
  )
  return d
}

@Controller('staff/v1')
export class StaffDriverController {
  constructor(@Inject(StaffService) private readonly staff: StaffService) {}

  private async find(
    c: Ctx<any, any, any>,
    scope: string[] | null,
    q: Partial<z.infer<typeof ListQ>> = {},
    id?: string,
  ) {
    const l = q.q && like(q.q),
      max = await num(c.trx, 'driver.max_hours_per_day'),
      warn = await num(c.trx, 'driver.licence_warn_days')
    const base = sql`(SELECT c.id, c.user_id, c.branch_id, c.licence_class, c.licence_expires_on, c.active, c.default_vehicle_id, u.full_name, u.employee_no, b.name AS branch, b.timezone, (now() AT TIME ZONE b.timezone)::date AS today, t.*,
        CASE WHEN NOT c.active OR u.status <> 'ACTIVE' THEN 'INACTIVE' WHEN t.status IN ('BOARDING','DEPARTED') THEN 'ON_TRIP' WHEN c.licence_expires_on < (now() AT TIME ZONE b.timezone)::date THEN 'LICENCE' WHEN t.trip_id IS NOT NULL THEN 'ASSIGNED' ELSE 'AVAILABLE' END AS state
      FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id JOIN iam.branch b ON b.id = c.branch_id LEFT JOIN LATERAL (
        SELECT t.id AS trip_id, t.code AS trip_code, r.name AS route, t.depart_at, t.arrive_at, v.id AS bus_id, v.code AS bus, t.status, x.confirmed_at IS NOT NULL AS confirmed FROM ops.trip_crew x JOIN ops.trip t ON t.id = x.trip_id JOIN network.route r ON r.id = t.route_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id
        WHERE x.crew_id = c.id AND x.active AND (t.status IN ('BOARDING','DEPARTED') OR (t.status = 'SCHEDULED' AND t.arrive_at > now())) ORDER BY (t.status = 'DEPARTED') DESC, (t.status = 'BOARDING') DESC, t.depart_at LIMIT 1) t ON true
      WHERE c.kind = 'DRIVER' AND u.status <> 'DELETED' AND ${all([inScope('c.branch_id', scope), equals('c.id', id), equals('c.branch_id', q.branchId), l && sql`(u.full_name ILIKE ${l} OR u.employee_no ILIKE ${l})`])}) d`
    const counts = Object.fromEntries(
      (
        await rows(
          c.trx,
          sql<{
            state: string
            n: number
          }>`SELECT d.state, count(*)::int AS n FROM ${base} GROUP BY 1`,
        )
      ).map((x) => [x.state, x.n]),
    ) as Partial<Record<DriverT['state'], number>>
    const list = await rows(
      c.trx,
      sql<
        Omit<DriverT, 'licenceLabel' | 'stateLabel' | 'maxHours' | 'task'> & {
          task: Omit<z.infer<typeof Task>, 'statusLabel'> | null
          total: number
        }
      >`SELECT d.id, d.full_name AS name, d.employee_no AS "employeeNo", jsonb_build_object('id', d.branch_id, 'name', d.branch) AS branch, d.licence_class AS "licenceClass", d.licence_expires_on AS "licenceExpiresOn",
        CASE WHEN d.licence_expires_on < d.today THEN 'EXPIRED' WHEN d.licence_expires_on < d.today + ${warn}::int THEN 'SOON' ELSE 'OK' END AS "licenceState", d.active, d.state, CASE WHEN v.id IS NOT NULL THEN jsonb_build_object('id', v.id, 'code', v.code, 'type', y.name) END AS vehicle,
        CASE WHEN d.trip_id IS NOT NULL THEN jsonb_build_object('id', d.trip_id, 'code', d.trip_code, 'route', d.route, 'departAt', to_char(d.depart_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'arriveAt', to_char(d.arrive_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'timezone', d.timezone, 'vehicleId', d.bus_id, 'vehicle', d.bus, 'status', d.status, 'confirmed', d.confirmed) END AS task,
        ops.driver_hours(d.id, d.today)::float8 AS "hoursToday", d.employee_no LIKE 'DEMO-%' AS simulated, count(*) OVER ()::int AS total
      FROM ${base} LEFT JOIN fleet.vehicle v ON v.id = d.default_vehicle_id LEFT JOIN fleet.vehicle_type y ON y.id = v.type_id WHERE ${q.state ? sql`d.state = ${q.state}` : sql`true`}
      ORDER BY array_position(ARRAY['LICENCE','AVAILABLE','ASSIGNED','ON_TRIP','INACTIVE'], d.state), (d.employee_no LIKE 'DEMO-P-%'), d.full_name, d.id ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
    )
    return {
      counts,
      total: list[0]?.total ?? 0,
      items: list.map(({ total: _, ...d }): DriverT => ({
        ...d,
        maxHours: max,
        licenceLabel: LICENCE[d.licenceState],
        stateLabel: STATE[d.state],
        task: d.task && { ...d.task, statusLabel: TRIP[d.task.status] },
      })),
    }
  }
  private async view(c: Ctx<any, any, any>, id: string) {
    const d = (await this.find(c, null, {}, id)).items[0]
    if (!d) throw new RcError('NOT_FOUND')
    return d
  }

  @Get('drivers')
  @Endpoint({
    op: 'listDrivers',
    access: { perm: ['driver.read'] },
    query: ListQ,
    response: obj({
      count: z.int(),
      page: PageInfo,
      branches: Branches,
      canManage: z.boolean(),
      canAssign: z.boolean(),
      licenceClasses: z.array(z.string()),
      counts: z.array(obj({ code: z.enum(keysOf(STATE)), label: z.string(), count: z.int() })),
      licenceReminders: z.array(ExpiryReminder),
      items: z.array(Driver),
    }),
  })
  async list(@C() c: Ctx<unknown, z.infer<typeof ListQ>>) {
    const scope = branchScope(c.user, 'driver.read'),
      r = await this.find(c, scope, c.query)
    return {
      count: r.total,
      page: pageInfo(c.query, r.total),
      branches: await branchOptions(c.trx, scope),
      canManage: c.user.grants.has('driver.manage'),
      canAssign: c.user.grants.has('trip.assign'),
      licenceClasses: [...Classes],
      counts: keysOf(STATE).map((code) => ({
        code,
        label: STATE[code],
        count: r.counts[code] ?? 0,
      })),
      licenceReminders: await expiryReminders(c, scope, 'DRIVER_LICENCE', 10),
      items: r.items,
    }
  }
  @Get('drivers/:id')
  @Endpoint({
    op: 'getDriver',
    access: { perm: ['driver.read'] },
    params: idParams,
    response: obj({
      driver: Driver,
      canManage: z.boolean(),
      canAssign: z.boolean(),
      vehicles: z.array(obj({ id: uuid, code: z.string(), type: z.string() })),
      branches: Branches,
      licenceClasses: z.array(z.string()),
      upcoming: z.array(Task),
      history: z.array(Task),
    }),
  })
  async get(@C() c: Ctx) {
    const driver = (await this.find(c, branchScope(c.user, 'driver.read'), {}, c.params.id))
      .items[0]
    if (!driver) throw new RcError('NOT_FOUND')
    const manage = branchScope(c.user, 'driver.manage'),
      canManage = manage === null || manage.includes(driver.branch.id)
    const tasks = async (now: boolean) =>
      (
        await rows(
          c.trx,
          sql<
            Omit<z.infer<typeof Task>, 'statusLabel'>
          >`SELECT t.id, t.code, r.name AS route, t.depart_at AS "departAt", t.arrive_at AS "arriveAt", b.timezone, v.id AS "vehicleId", v.code AS vehicle, t.status, x.confirmed_at IS NOT NULL AS confirmed
      FROM ops.trip_crew x JOIN ops.trip t ON t.id = x.trip_id JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id
      WHERE x.crew_id = ${driver.id} AND (t.status IN ('SCHEDULED','BOARDING','DEPARTED')) = ${now} ORDER BY CASE WHEN ${now} THEN t.depart_at END, t.depart_at DESC LIMIT 15`,
        )
      ).map((t) => ({ ...t, statusLabel: TRIP[t.status] }))
    return {
      driver,
      canManage,
      canAssign: c.user.grants.has('trip.assign'),
      licenceClasses: [...Classes],
      branches: canManage ? await branchOptions(c.trx, manage) : [],
      upcoming: await tasks(true),
      history: await tasks(false),
      vehicles: canManage
        ? await rows(
            c.trx,
            sql<{
              id: string
              code: string
              type: string
            }>`SELECT v.id, v.code, y.name AS type FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id WHERE v.branch_id = ${driver.branch.id} AND v.status = 'ACTIVE' ORDER BY v.code LIMIT 500`,
          )
        : [],
    }
  }
  // Cabang dan bus di luar wewenang dianggap tidak ada.
  private async place(c: Ctx<any, any, any>, branchId: string, vehicleId?: string | null) {
    const scope = branchScope(c.user, 'driver.manage')
    if (
      !(await one(
        c.trx,
        sql`SELECT 1 FROM iam.branch WHERE active AND id = ${branchId} AND ${inScope('id', scope)}`,
      ))
    )
      throw new RcError('BAD_REQUEST', { branchId: 'Cabang tidak dikenal' })
    if (
      vehicleId &&
      !(await one(
        c.trx,
        sql`SELECT 1 FROM fleet.vehicle WHERE id = ${vehicleId} AND branch_id = ${branchId} AND status = 'ACTIVE'`,
      ))
    )
      throw new RcError('BAD_REQUEST', { vehicleId: 'Bus tidak ada di cabang ini' })
  }
  @Post('drivers')
  @Endpoint({
    op: 'createDriver',
    access: { perm: ['driver.manage'] },
    status: 201,
    idempotent: true,
    limit: [60, 3600],
    body: CreateBody,
    response: obj({
      driver: Driver,
      email: z.string(),
      temporaryPassword: z.string(),
      expiresAt: at,
    }),
  })
  async create(@C() c: Ctx<z.infer<typeof CreateBody>>) {
    const b = c.body
    await this.place(c, b.branchId, b.vehicleId)
    if (!(await one(c.trx, sql`SELECT 1 WHERE ${b.licenceExpiresOn}::date >= current_date`)))
      throw new RcError('BAD_REQUEST', { licenceExpiresOn: 'SIM sudah habis' })
    await this.staff.serial(c.trx)
    await this.staff.checkNew(c.trx, b)
    const user = await this.staff.insert(c.trx, b)
    const crew = (await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO ops.crew (user_id, branch_id, kind, licence_class, licence_expires_on, default_vehicle_id) VALUES (${user}, ${b.branchId}, 'DRIVER', ${b.licenceClass}, ${b.licenceExpiresOn}::date, ${b.vehicleId ?? null}) RETURNING id`,
    ))!
    await sql`INSERT INTO iam.user_role (user_id, role_code, branch_id) VALUES (${user}, 'DRIVER', ${b.branchId})`.execute(
      c.trx,
    )
    const p = await this.staff.newPassword(c, user)
    return {
      driver: await this.view(c, crew.id),
      email: b.email,
      temporaryPassword: p.temporaryPassword!,
      expiresAt: p.expiresAt!,
    }
  }
  @Put('drivers/:id')
  @Endpoint({
    op: 'updateDriver',
    access: { perm: ['driver.manage'] },
    params: idParams,
    body: UpdateBody,
    response: Driver,
  })
  async update(@C() c: Ctx<z.infer<typeof UpdateBody>>) {
    const b = c.body,
      d = await one(
        c.trx,
        sql<{
          id: string
          user_id: string
          branch_id: string
        }>`SELECT id, user_id, branch_id FROM ops.crew WHERE id = ${c.params.id} AND kind = 'DRIVER' AND ${inScope('branch_id', branchScope(c.user, 'driver.manage'))} FOR UPDATE`,
      )
    if (!d) throw new RcError('NOT_FOUND')
    await this.place(c, b.branchId, b.vehicleId)
    await sql`UPDATE ops.crew SET branch_id = ${b.branchId}, licence_class = ${b.licenceClass}, licence_expires_on = ${b.licenceExpiresOn}::date, default_vehicle_id = ${b.vehicleId}, active = ${b.active} WHERE id = ${d.id}`.execute(
      c.trx,
    )
    await sql`SELECT maint.sync_expiry_reminders()`.execute(c.trx)
    if (b.branchId !== d.branch_id) {
      await sql`DELETE FROM iam.user_role WHERE user_id = ${d.user_id} AND role_code = 'DRIVER'`.execute(
        c.trx,
      )
      await sql`INSERT INTO iam.user_role (user_id, role_code, branch_id) VALUES (${d.user_id}, 'DRIVER', ${b.branchId})`.execute(
        c.trx,
      )
      await sql`UPDATE iam.app_user SET branch_id = ${b.branchId} WHERE id = ${d.user_id}`.execute(
        c.trx,
      )
    }
    return this.view(c, d.id)
  }

  // ===== penugasan =====
  private async buses(c: Ctx<any, any, any>, s: Slot & { id: string }) {
    const list = await rows(
      c.trx,
      sql<
        Omit<z.infer<typeof Bus>, 'recommended'>
      >`SELECT v.id, v.code, v.plate_no AS "plateNo", y.name AS type, sc.name AS "className", b.name AS branch, y.capacity, f.health_score AS "healthScore", NULLIF(concat_ws('. ', CASE WHEN f.safety_grade = 'D' THEN COALESCE(f.warning_summary, 'Kondisi di bawah batas aman') END, CASE WHEN NOT p.ok THEN 'Harga kelas ini belum ada di rute ini, tiket belum bisa dijual' END), '') AS warning
      FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id JOIN fleet.service_class sc ON sc.code = y.class_code JOIN iam.branch b ON b.id = v.branch_id JOIN maint.v_fleet_safety f ON f.id = v.id
        CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM pricing.fare x WHERE x.route_id = ${s.id} AND x.class_code = y.class_code AND x.status = 'APPROVED' AND x.valid @> (${s.from}::timestamptz AT TIME ZONE ${s.tz})::date) AS ok) p
      WHERE ${inScope('v.branch_id', branchScope(c.user, 'trip.assign'))} AND fleet.block_reason(v.id, (${s.to}::timestamptz AT TIME ZONE ${s.tz})::date) IS NULL
        AND NOT EXISTS (SELECT 1 FROM fleet.vehicle_assignment a WHERE a.vehicle_id = v.id AND a.during && tstzrange(${s.from}::timestamptz, ${s.to}::timestamptz))
      ORDER BY p.ok DESC, (v.branch_id = ${s.branch}::uuid) DESC, (f.safety_grade = 'D'), f.health_score DESC, v.code LIMIT 60`,
    )
    return list.map((v, i) => ({ ...v, recommended: i === 0 && !v.warning }))
  }
  // Jam berangkat ditulis dalam waktu setempat cabang rute; jam tiba dari jarak waktu halte terakhir.
  private async slot(c: Ctx<any, any, any>, routeId: string, departLocal: string) {
    const s = await one(
      c.trx,
      sql<
        Slot & {
          id: string
          code: string
          name: string
          branchName: string
          past: boolean
          minutes: number
        }
      >`SELECT r.id, r.code, r.name, b.id AS branch, b.name AS "branchName", b.timezone AS tz, x.minutes, d.at AS "from", d.at + make_interval(mins => x.minutes) AS "to", d.at < now() AS past
      FROM network.route r JOIN iam.branch b ON b.id = r.branch_id CROSS JOIN LATERAL (SELECT max(offset_min)::int AS minutes FROM network.route_stop WHERE route_id = r.id) x CROSS JOIN LATERAL (SELECT ${departLocal}::timestamp AT TIME ZONE b.timezone AS at) d
      WHERE r.active AND x.minutes > 0 AND r.id = ${routeId} AND ${inScope('r.branch_id', branchScope(c.user, 'trip.assign'))}`,
    )
    if (!s) throw new RcError('NOT_FOUND')
    if (s.past) throw new RcError('BAD_REQUEST', { departLocal: 'Jam berangkat sudah lewat' })
    return s
  }
  @Get('ops/trip-options')
  @Endpoint({
    op: 'tripOptions',
    access: { perm: ['trip.assign'] },
    query: obj({ routeId: uuid.optional(), departLocal: local.optional() }),
    response: obj({
      routes: z.array(obj({ id: uuid, name: z.string(), branch: z.string() })),
      minLocal: z.string(),
      plan: obj({
        route: z.string(),
        departAt: at,
        arriveAt: at,
        timezone: z.string(),
        vehicles: z.array(Bus),
        drivers: z.array(Choice),
      }).nullable(),
    }),
  })
  async options(@C() c: Ctx<unknown, { routeId?: string; departLocal?: string }>) {
    const routes = await rows(
      c.trx,
      sql<{
        id: string
        name: string
        branch: string
      }>`SELECT r.id, r.name, b.name AS branch FROM network.route r JOIN iam.branch b ON b.id = r.branch_id WHERE r.active AND ${inScope('r.branch_id', branchScope(c.user, 'trip.assign'))} AND EXISTS (SELECT 1 FROM network.route_stop x WHERE x.route_id = r.id AND x.offset_min > 0) ORDER BY r.name, r.code LIMIT 500`,
    )
    const minLocal = (await one(
        c.trx,
        sql<{
          v: string
        }>`SELECT to_char(now() AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD"T"HH24:MI') AS v`,
      ))!.v,
      { routeId, departLocal } = c.query
    if (!routeId || !departLocal) return { routes, minLocal, plan: null }
    const s = await this.slot(c, routeId, departLocal),
      vehicles = await this.buses(c, s)
    return {
      routes,
      minLocal,
      plan: {
        route: s.name,
        departAt: s.from,
        arriveAt: s.to,
        timezone: s.tz,
        vehicles,
        drivers: await driverChoices(c, { ...s, vehicle: vehicles[0]?.id }),
      },
    }
  }
  @Post('ops/trips')
  @Endpoint({
    op: 'createTrip',
    access: { perm: ['trip.assign'] },
    status: 201,
    idempotent: true,
    body: obj({ routeId: uuid, departLocal: local, vehicleId: uuid, driverId: uuid.optional() }),
    response: obj({
      id: uuid,
      code: z.string(),
      route: z.string(),
      departAt: at,
      arriveAt: at,
      vehicle: z.string(),
      driver: z.string().nullable(),
      sellable: z.boolean(),
    }),
  })
  async createTrip(
    @C() c: Ctx<{ routeId: string; departLocal: string; vehicleId: string; driverId?: string }>,
  ) {
    const b = c.body,
      s = await this.slot(c, b.routeId, b.departLocal)
    const v = await one(
      c.trx,
      sql<{
        code: string
        type_id: string
        class_code: string
        is_demo: boolean
      }>`SELECT v.code, v.type_id, y.class_code, v.is_demo FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id WHERE v.id = ${b.vehicleId} AND ${inScope('v.branch_id', branchScope(c.user, 'trip.assign'))}`,
    )
    if (!v) throw new RcError('NOT_FOUND')
    const code = `${s.code}-${b.departLocal.replace(/\D/g, '').slice(2)}-${randomBytes(2).toString('hex').toUpperCase()}`
    // Bus terkunci atau bentrok ditolak trigger ops.trip.
    const t = (await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, is_demo) VALUES (${code}, ${s.id}, ${v.type_id}, ${b.vehicleId}, ${b.departLocal.slice(0, 10)}::date, ${s.from}, ${s.to}, ${v.is_demo}) RETURNING id`,
    ))!
    await this.event(c, t.id, 'TRIP_CREATED', { vehicle: b.vehicleId })
    const d = b.driverId ? await setDriver(c, t.id, s, b.driverId) : null
    const fare = await one(
      c.trx,
      sql`SELECT 1 FROM pricing.fare WHERE route_id = ${s.id} AND class_code = ${v.class_code} AND status = 'APPROVED' AND valid @> ${b.departLocal.slice(0, 10)}::date LIMIT 1`,
    )
    return {
      id: t.id,
      code,
      route: s.name,
      departAt: s.from,
      arriveAt: s.to,
      vehicle: v.code,
      driver: d?.name ?? null,
      sellable: !!fare,
    }
  }
  // Rombongan: beberapa bus di rute dan jam yang sama, tidak dijual umum. Satu bus atau driver bentrok membatalkan semuanya.
  @Post('ops/trip-groups')
  @Endpoint({
    op: 'createTripGroup',
    access: { perm: ['trip.assign'] },
    status: 201,
    idempotent: true,
    body: obj({
      name: text(80, 3),
      routeId: uuid,
      departLocal: local,
      charterCode: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z0-9-]{6,20}$/)
        .optional(),
      buses: z
        .array(obj({ vehicleId: uuid, driverId: uuid.optional() }))
        .min(2)
        .max(50),
    }),
    response: obj({ id: uuid, code: z.string(), buses: z.int(), seats: z.int() }),
  })
  async createGroup(
    @C()
    c: Ctx<{
      name: string
      routeId: string
      departLocal: string
      charterCode?: string
      buses: { vehicleId: string; driverId?: string }[]
    }>,
  ) {
    const b = c.body,
      s = await this.slot(c, b.routeId, b.departLocal),
      max = await num(c.trx, 'trip.group_max_buses'),
      drivers = b.buses.flatMap((x) => x.driverId ?? [])
    if (b.buses.length > max)
      throw new RcError('BAD_REQUEST', { buses: `Paling banyak ${max} bus` })
    if (new Set(b.buses.map((x) => x.vehicleId)).size !== b.buses.length)
      throw new RcError('VEHICLE_BUSY')
    if (new Set(drivers).size !== drivers.length) throw new RcError('CREW_BUSY')
    let charter: string | null = null
    if (b.charterCode) {
      const r = await one(
        c.trx,
        sql<{
          id: string
          status: string
          ok: boolean
        }>`SELECT x.id, x.status, EXISTS (SELECT 1 FROM charter.quote q WHERE q.request_id = x.id AND q.status = 'APPROVED') AS ok FROM charter.request x WHERE x.code = ${b.charterCode} AND ${inScope('x.branch_id', branchScope(c.user, 'trip.assign'))} AND (x.branch_id IS NULL OR x.branch_id = ${s.branch}) FOR UPDATE`,
      )
      if (!r)
        throw new RcError('BAD_REQUEST', { charterCode: 'Kode sewa tidak ada di cabang rute ini' })
      if (!r.ok || !['QUOTED', 'ACCEPTED', 'CONFIRMED'].includes(r.status))
        throw new RcError('BAD_REQUEST', { charterCode: 'Penawaran sewa ini belum disahkan' })
      for (const next of r.status === 'QUOTED'
        ? ['ACCEPTED', 'CONFIRMED']
        : r.status === 'ACCEPTED'
          ? ['CONFIRMED']
          : [])
        await sql`UPDATE charter.request SET status = ${next} WHERE id = ${r.id}`.execute(c.trx)
      await sql`UPDATE charter.request SET branch_id = ${s.branch} WHERE id = ${r.id} AND branch_id IS NULL`.execute(
        c.trx,
      ) // sewa dari web belum punya cabang
      charter = r.id
    }
    const code = `RMB-${randomBytes(4).toString('hex').toUpperCase()}`,
      g = (await one(
        c.trx,
        sql<{
          id: string
        }>`INSERT INTO ops.trip_group (code, name, branch_id, charter_request_id, created_by) VALUES (${code}, ${b.name}, ${s.branch}, ${charter}, ${c.userId}) RETURNING id`,
      ))!
    let seats = 0
    for (const [i, x] of b.buses.entries()) {
      const v = await one(
        c.trx,
        sql<{
          type_id: string
          is_demo: boolean
          capacity: number
        }>`SELECT v.type_id, v.is_demo, y.capacity FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id WHERE v.id = ${x.vehicleId} AND ${inScope('v.branch_id', branchScope(c.user, 'trip.assign'))}`,
      )
      if (!v) throw new RcError('NOT_FOUND')
      const t = (await one(
        c.trx,
        sql<{
          id: string
        }>`INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, is_demo, group_id) VALUES (${`${code}-${String(i + 1).padStart(2, '0')}`}, ${s.id}, ${v.type_id}, ${x.vehicleId}, ${b.departLocal.slice(0, 10)}::date, ${s.from}, ${s.to}, ${v.is_demo}, ${g.id}) RETURNING id`,
      ))!
      await this.event(c, t.id, 'TRIP_CREATED', { vehicle: x.vehicleId, group: code })
      seats += v.capacity
      if (x.driverId) await setDriver(c, t.id, s, x.driverId)
    }
    return { id: g.id, code, buses: b.buses.length, seats }
  }
  private event(c: Ctx<any, any, any>, trip: string, kind: string, data: object) {
    return sql`INSERT INTO ops.trip_event (trip_id, kind, by_user, data) VALUES (${trip}, ${kind}, ${c.userId}, ${JSON.stringify(data)}::jsonb)`.execute(
      c.trx,
    )
  }
  private async trip(c: Ctx<any, any, any>) {
    const t = await one(
      c.trx,
      sql<
        Slot & {
          id: string
          code: string
          route: string
          status: keyof typeof TRIP
          bus: string | null
          driver_id: string | null
          driver: string | null
        }
      >`SELECT t.id, t.id AS trip, t.code, r.name AS route, r.branch_id AS branch, b.timezone AS tz, t.status, t.vehicle_id AS vehicle, v.code AS bus, t.status = 'DEPARTED' AS running, CASE WHEN t.status = 'DEPARTED' THEN GREATEST(now(), t.depart_at) ELSE t.depart_at END AS "from", CASE WHEN t.status = 'DEPARTED' THEN GREATEST(t.arrive_at, now() + interval '1 hour') ELSE t.arrive_at END AS "to", d.id AS driver_id, d.full_name AS driver
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id LEFT JOIN LATERAL (SELECT w.id, u.full_name FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN iam.app_user u ON u.id = w.user_id WHERE x.trip_id = t.id AND x.active AND x.duty = 'DRIVER') d ON true
      WHERE t.id = ${c.params.id} AND ${inScope('r.branch_id', branchScope(c.user, 'trip.assign'))}`,
    )
    if (!t) throw new RcError('NOT_FOUND')
    if (!['SCHEDULED', 'BOARDING', 'DEPARTED'].includes(t.status))
      throw new RcError('STATE_INVALID')
    return t
  }
  @Get('ops/trips/:id/drivers')
  @Endpoint({
    op: 'findTripDrivers',
    access: { perm: ['trip.assign'] },
    params: idParams,
    response: obj({
      trip: obj({
        id: uuid,
        code: z.string(),
        route: z.string(),
        departAt: at,
        arriveAt: at,
        timezone: z.string(),
        vehicle: z.string().nullable(),
      }),
      current: obj({ id: uuid, name: z.string() }).nullable(),
      items: z.array(Choice),
    }),
  })
  async drivers(@C() c: Ctx) {
    const t = await this.trip(c)
    return {
      trip: {
        id: t.id,
        code: t.code,
        route: t.route,
        departAt: t.from,
        arriveAt: t.to,
        timezone: t.tz,
        vehicle: t.bus,
      },
      current: t.driver_id ? { id: t.driver_id, name: t.driver! } : null,
      items: (await driverChoices(c, t)).filter((d) => d.id !== t.driver_id),
    }
  }

  // ===== auditor =====
  @Get('auditors')
  @Endpoint({
    op: 'listAuditors',
    access: { perm: ['inspection.read'] },
    response: obj({
      days: z.int(),
      waitingVerifyCount: z.int(),
      tripReviewCount: z.int(),
      lockedCount: z.int(),
      auditors: z.array(
        obj({
          id: uuid,
          name: z.string(),
          branch: z.string(),
          inspections: z.int(),
          verified: z.int(),
          lastAt: at.nullable(),
          simulated: z.boolean(),
        }),
      ),
      vehicles: z.array(
        obj({
          id: uuid,
          code: z.string(),
          plateNo: z.string(),
          type: z.string(),
          branch: z.string(),
          healthScore: z.int(),
          grade: z.enum(['A', 'B', 'C', 'D']),
          reason: z.string(),
          openFindings: z.int(),
          lastAuditAt: at.nullable(),
          locked: z.boolean(),
        }),
      ),
    }),
  })
  async auditors(@C() c: Ctx) {
    const scope = branchScope(c.user, 'inspection.read'),
      days = 30
    const auditors = await rows(
      c.trx,
      sql<{
        id: string
        name: string
        branch: string
        inspections: number
        verified: number
        lastAt: string | null
        simulated: boolean
      }>`SELECT u.id, u.full_name AS name, CASE WHEN bool_or(r.branch_id IS NULL) THEN 'Semua cabang' ELSE string_agg(b.name, ', ' ORDER BY b.name) END AS branch, u.employee_no LIKE 'DEMO-%' AS simulated,
        (SELECT count(*)::int FROM maint.inspection i JOIN fleet.vehicle v ON v.id = i.vehicle_id WHERE i.inspector_id = u.id AND i.submitted_at > now() - make_interval(days => ${days}) AND ${inScope('v.branch_id', scope)}) AS inspections,
        (SELECT count(*)::int FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id WHERE f.verified_by = u.id AND f.verified_at > now() - make_interval(days => ${days}) AND ${inScope('v.branch_id', scope)}) AS verified,
        (SELECT max(i.submitted_at) FROM maint.inspection i JOIN fleet.vehicle v ON v.id = i.vehicle_id WHERE i.inspector_id = u.id AND ${inScope('v.branch_id', scope)}) AS "lastAt"
      FROM iam.app_user u JOIN iam.user_role r ON r.user_id = u.id AND r.role_code = 'AUDITOR' LEFT JOIN iam.branch b ON b.id = r.branch_id WHERE u.status = 'ACTIVE' AND (r.branch_id IS NULL OR ${inScope('r.branch_id', scope)}) GROUP BY u.id ORDER BY u.full_name`,
    )
    const vehicles = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        plateNo: string
        type: string
        branch: string
        healthScore: number
        grade: 'A' | 'B' | 'C' | 'D'
        reason: string
        openFindings: number
        lastAuditAt: string | null
        locked: boolean
      }>`SELECT s.id, s.code, s.plate_no AS "plateNo", y.name AS type, b.name AS branch, s.health_score AS "healthScore", s.safety_grade AS grade, s.open_findings_count AS "openFindings", s.blocked_by IS NOT NULL AS locked,
        (SELECT max(i.submitted_at) FROM maint.inspection i JOIN maint.checklist k ON k.id = i.checklist_id WHERE i.vehicle_id = s.id AND k.kind IN ('WEEKLY','MONTHLY','AUDIT')) AS "lastAuditAt",
        concat_ws(' · ', CASE WHEN a.surprise THEN '' WHEN a.requested_by IS NULL THEN 'Wajib audit: ' ELSE 'Diminta: ' END || a.reason || ' (paling lambat ' || to_char(a.due_on, 'DD/MM/YYYY') || ')', s.blocked_by, CASE WHEN s.critical_component_count > 0 THEN s.critical_component_count || ' komponen melewati batas aman' END, CASE WHEN s.warning_component_count > 0 THEN s.warning_component_count || ' komponen perlu dipantau' END, CASE WHEN s.open_findings_count > 0 THEN s.open_findings_count || ' temuan terbuka' END, 'Nilai ' || s.health_score || '/100') AS reason
      FROM maint.v_fleet_safety s JOIN fleet.vehicle v ON v.id = s.id JOIN fleet.vehicle_type y ON y.id = v.type_id JOIN iam.branch b ON b.id = s.branch_id LEFT JOIN maint.audit_request a ON a.vehicle_id = s.id AND a.inspection_id IS NULL AND (NOT a.surprise OR ${c.user.grants.has('inspection.submit')}) WHERE ${inScope('s.branch_id', scope)} AND (s.safety_grade IN ('C','D') OR a.id IS NOT NULL) ORDER BY (a.id IS NOT NULL) DESC, (s.blocked_by IS NOT NULL) DESC, s.safety_grade DESC, s.health_score, s.code LIMIT 12`,
    )
    const n = (await one(
      c.trx,
      sql<{
        waiting: number
        locked: number
        trips: number
      }>`SELECT (SELECT count(*)::int FROM ops.trip_audit x JOIN ops.trip t ON t.id = x.trip_id JOIN network.route r ON r.id = t.route_id WHERE (x.status = 'REVIEW' OR (x.status = 'ASKED' AND x.explanation IS NOT NULL)) AND ${c.user.grants.has('tripaudit.read')} AND ${inScope('r.branch_id', scope)}) AS trips, (SELECT count(*)::int FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id WHERE f.status = 'FIXED' AND ${inScope('v.branch_id', scope)}) AS waiting, (SELECT count(*)::int FROM maint.v_fleet_safety s WHERE s.blocked_by IS NOT NULL AND ${inScope('s.branch_id', scope)}) AS locked`,
    ))!
    return {
      days,
      waitingVerifyCount: n.waiting,
      tripReviewCount: n.trips,
      lockedCount: n.locked,
      auditors,
      vehicles,
    }
  }
}
