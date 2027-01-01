// Tindakan pada satu bus. Semua larangan ada di trigger database; di sini hanya izin, isi, dan dampaknya.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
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
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import type { FileOut } from '../platform/pipeline.js'
import { isPgError, RC, rcFromPg, RcError } from '../platform/rc.js'
import { keysOf } from '../platform/table.js'
import { BODIES, inScope, STATE } from './staff-fleet.js'

type AnyCtx = Ctx<any, any, any>
const reason = text(200, 5),
  day = z.iso.date(),
  label = text(80, 2)
const DOCS = {
  STNK: 'STNK',
  BLUE: 'Uji berkala',
  KPS: 'Kartu Pengawasan',
  INSURANCE: 'Asuransi',
} as const
const CATEGORY = {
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
const Action = z.discriminatedUnion('kind', [
  obj({
    kind: z.literal('SERVICE'),
    planId: uuid.nullable(),
    workOrderId: uuid.nullable(),
    until: day.nullable(),
  }),
  obj({ kind: z.literal('PARK'), until: day.nullable() }),
  obj({ kind: z.literal('RESUME'), laborCost: z.int().min(0).max(1_000_000_000) }),
  obj({ kind: z.literal('LOCK') }),
  obj({ kind: z.literal('RETIRE') }),
  obj({ kind: z.literal('RESTORE') }),
  obj({ kind: z.literal('MOVE'), branchId: uuid }),
  obj({ kind: z.literal('DRIVER'), driverId: uuid.nullable() }),
  obj({ kind: z.literal('SEATS'), closed: z.array(z.string().regex(/^[\w-]{1,6}$/)).max(100) }),
  obj({ kind: z.literal('AUDIT'), dueOn: day }),
  obj({
    kind: z.literal('DOCUMENT'),
    document: z.enum(keysOf(DOCS)),
    number: text(60, 3),
    issuedOn: day,
    expiresOn: day,
  }),
  obj({
    kind: z.literal('COMPONENT'),
    componentId: uuid,
    brand: label,
    partNumber: label,
    measured: z.number().min(0).max(100_000).nullable(),
    cost: z.int().min(0).max(1_000_000_000),
    findingIds: z.array(uuid).max(20),
  }),
  obj({ kind: z.literal('SCHEDULE'), planId: uuid.nullable(), from: day, to: day }),
  obj({ kind: z.literal('UNSCHEDULE'), workOrderId: uuid }),
])
type ActionT = z.infer<typeof Action>
const Impact = obj({
  blocked: z.string().nullable(),
  stateBefore: z.string(),
  stateAfter: z.string(),
  notes: z.array(z.string()),
  warnings: z.array(z.string()),
  passengers: z.int(),
  trips: z.array(
    obj({
      id: uuid,
      code: z.string(),
      route: z.string(),
      departAt: at,
      timezone: z.string(),
      passengers: z.int(),
    }),
  ),
  tripCount: z.int(),
})
const Can = obj({
  service: z.boolean(),
  park: z.boolean(),
  resume: z.boolean(),
  lock: z.boolean(),
  retire: z.boolean(),
  move: z.boolean(),
  driver: z.boolean(),
  seats: z.boolean(),
  audit: z.boolean(),
  document: z.boolean(),
  component: z.boolean(),
  schedule: z.boolean(),
  finding: z.boolean(),
  photo: z.boolean(),
})
type Trip = z.infer<typeof Impact>['trips'][number]
interface Bus {
  id: string
  status: string
  branch_id: string
  type_id: string
  tz: string
  state: keyof typeof STATE
  reason: string | null
}
const HEADS = sql`(SELECT count(*) FROM sales.ticket k WHERE k.trip_id = t.id AND k.status IN ('HELD','ISSUED','BOARDED'))::int`
const permOf = (x: ActionT) =>
  x.kind === 'RETIRE' || x.kind === 'RESTORE'
    ? ['fleet.retire']
    : x.kind === 'LOCK'
      ? ['fleet.write', 'hold.release']
      : x.kind === 'DRIVER'
        ? ['driver.manage']
        : ['fleet.write']
const idDate = (d: string) => d.split('-').reverse().join('/')

@Controller('staff/v1')
export class StaffFleetActionController {
  constructor(@Inject(Crypto) private readonly crypto: Crypto) {}

  @Get('vehicles/retired')
  @Endpoint({
    op: 'listRetiredVehicles',
    access: { perm: ['fleet.read'] },
    response: obj({
      canRestore: z.boolean(),
      items: z.array(
        obj({
          id: uuid,
          code: z.string(),
          plateNo: z.string(),
          type: z.string(),
          body: z.enum(BODIES),
          branch: z.string(),
          yearMade: z.int(),
          odometerKm: z.int(),
          reason: z.string().nullable(),
          retiredAt: at.nullable(),
        }),
      ),
    }),
  })
  async retired(@C() c: Ctx) {
    return {
      canRestore: c.user.grants.has('fleet.retire'),
      items: await rows(
        c.trx,
        sql<any>`SELECT v.id, v.code, v.plate_no AS "plateNo", y.name AS type, y.body, b.name AS branch, v.year_made AS "yearMade", v.odometer_km AS "odometerKm", e.reason, e.at AS "retiredAt" FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id JOIN iam.branch b ON b.id = v.branch_id
      LEFT JOIN LATERAL (SELECT reason, at FROM fleet.vehicle_event WHERE vehicle_id = v.id AND kind = 'RETIRE' ORDER BY at DESC LIMIT 1) e ON true WHERE v.status = 'RETIRED' AND ${inScope('v.branch_id', branchScope(c.user, 'fleet.read'))} ORDER BY e.at DESC NULLS LAST, v.code LIMIT 200`,
      ),
    }
  }

  // Pilihan dan keadaan yang dibutuhkan formulir tindakan. Yang boleh dilakukan diputuskan di sini, bukan di layar.
  @Get('vehicles/:id/actions')
  @Endpoint({
    op: 'getVehicleActions',
    access: { perm: ['fleet.read'] },
    params: idParams,
    response: obj({
      can: Can,
      today: day,
      auditDueOn: day,
      pause: obj({
        kind: z.enum(['SERVICE', 'PARKED']),
        label: z.string(),
        reason: z.string(),
        until: day.nullable(),
        openedAt: at,
        openedBy: z.string(),
        late: z.boolean(),
      }).nullable(),
      auditRequest: obj({
        reason: z.string(),
        dueOn: day,
        requestedBy: z.string(),
        late: z.boolean(),
      }).nullable(),
      upcomingTrips: z.int(),
      branches: z.array(obj({ id: uuid, name: z.string() })),
      drivers: z.array(
        obj({
          id: uuid,
          name: z.string(),
          current: z.boolean(),
          otherVehicle: z.string().nullable(),
        }),
      ),
      plans: z.array(obj({ id: uuid, name: z.string() })),
      scheduled: z.array(
        obj({ id: uuid, code: z.string(), description: z.string(), from: day, to: day }),
      ),
      documents: z.array(obj({ code: z.enum(keysOf(DOCS)), label: z.string() })),
      categories: z.array(obj({ code: z.enum(keysOf(CATEGORY)), label: z.string() })),
      seats: z.array(
        obj({
          deck: z.int(),
          row: z.int(),
          col: z.int(),
          kind: z.string(),
          no: z.string().nullable(),
          closed: z.boolean(),
          reason: z.string().nullable(),
          sold: z.int(),
        }),
      ),
    }),
  })
  async options(@C() c: Ctx) {
    const v = await this.bus(c, ['fleet.read'], false),
      g = c.user.grants,
      w = this.inPerm(c, v, 'fleet.write'),
      running =
        v.state === 'RUNNING' ||
        !!(await one(
          c.trx,
          sql`SELECT 1 FROM ops.trip WHERE vehicle_id = ${v.id} AND status IN ('BOARDING','DEPARTED')`,
        )),
      live = v.status === 'ACTIVE'
    const pause = await one(
      c.trx,
      sql<{
        kind: 'SERVICE' | 'PARKED'
        reason: string
        until: string | null
        openedAt: string
        openedBy: string
        late: boolean
      }>`SELECT p.kind, p.reason, p.until, p.opened_at AS "openedAt", u.full_name AS "openedBy", COALESCE(p.until < current_date, false) AS late FROM fleet.vehicle_pause p JOIN iam.app_user u ON u.id = p.opened_by WHERE p.vehicle_id = ${v.id} AND p.closed_at IS NULL`,
    )
    const auditRequest = await one(
      c.trx,
      sql<{
        reason: string
        dueOn: string
        requestedBy: string
        late: boolean
      }>`SELECT a.reason, a.due_on AS "dueOn", COALESCE(u.full_name, 'Sistem') AS "requestedBy", a.due_on < current_date AS late FROM maint.audit_request a LEFT JOIN iam.app_user u ON u.id = a.requested_by WHERE a.vehicle_id = ${v.id} AND a.inspection_id IS NULL AND (NOT a.surprise OR ${g.has('inspection.submit')})`,
    )
    const d = (await one(
      c.trx,
      sql<{
        today: string
        auditDueOn: string
        trips: number
        held: boolean
      }>`SELECT (now() AT TIME ZONE ${v.tz})::date AS today, (now() AT TIME ZONE ${v.tz})::date + core.num('fleet.audit_due_days')::int AS "auditDueOn", (SELECT count(*) FROM ops.trip WHERE vehicle_id = ${v.id} AND status = 'SCHEDULED')::int AS trips, EXISTS (SELECT 1 FROM fleet.vehicle_hold WHERE vehicle_id = ${v.id} AND released_at IS NULL) AS held`,
    ))!
    const seats = await rows(
      c.trx,
      sql<{
        deck: number
        row: number
        col: number
        kind: string
        no: string | null
        closed: boolean
        reason: string | null
        sold: number
      }>`SELECT x.deck, x.row_no AS "row", x.col_no AS "col", x.kind, x.seat_no AS "no", b.id IS NOT NULL AS closed, b.reason, (SELECT count(*) FROM ops.trip t JOIN sales.ticket k ON k.trip_id = t.id WHERE t.vehicle_id = ${v.id} AND t.status IN ('SCHEDULED','BOARDING') AND k.seat_no = x.seat_no AND k.status IN ('HELD','ISSUED','BOARDED'))::int AS sold
        FROM fleet.vehicle_type y JOIN fleet.seat_layout_cell x ON x.layout_id = y.layout_id LEFT JOIN fleet.seat_block b ON b.vehicle_id = ${v.id} AND b.seat_no = x.seat_no AND b.released_at IS NULL WHERE y.id = ${v.type_id} ORDER BY x.deck, x.row_no, x.col_no`,
    )
    const manager = this.inPerm(c, v, 'driver.manage'),
      scope = branchScope(c.user, 'fleet.write')
    return {
      can: {
        service: w && live && !pause && !running,
        park: w && live && !pause && !running,
        resume: w && !!pause,
        lock: live && !d.held && (w || this.inPerm(c, v, 'hold.release')),
        retire: live && this.inPerm(c, v, 'fleet.retire'),
        move: w && live,
        driver: manager && live,
        seats: w && live && seats.some((s) => s.no),
        audit: w && live && !auditRequest,
        document: w && live,
        component: w && live,
        schedule: w && live,
        finding: live && this.inPerm(c, v, 'finding.verify'),
        photo: w && live,
      },
      today: d.today,
      auditDueOn: d.auditDueOn,
      pause: pause
        ? { ...pause, label: pause.kind === 'SERVICE' ? 'Servis' : 'Tidak beroperasi' }
        : null,
      auditRequest: auditRequest ?? null,
      upcomingTrips: d.trips,
      branches: g.has('fleet.write')
        ? await rows(
            c.trx,
            sql<{
              id: string
              name: string
            }>`SELECT b.id, b.name FROM iam.branch b WHERE b.active AND b.id <> ${v.branch_id} AND ${inScope('b.id', scope)} ORDER BY b.name`,
          )
        : [],
      drivers: manager
        ? await rows(
            c.trx,
            sql<{
              id: string
              name: string
              current: boolean
              otherVehicle: string | null
            }>`SELECT k.id, u.full_name AS name, COALESCE(k.default_vehicle_id = ${v.id}, false) AS current, CASE WHEN k.default_vehicle_id <> ${v.id} THEN o.code END AS "otherVehicle" FROM ops.crew k JOIN iam.app_user u ON u.id = k.user_id LEFT JOIN fleet.vehicle o ON o.id = k.default_vehicle_id WHERE k.kind = 'DRIVER' AND k.active AND k.branch_id = ${v.branch_id} ORDER BY current DESC, (k.default_vehicle_id IS NULL) DESC, u.full_name LIMIT 200`,
          )
        : [],
      plans: await rows(
        c.trx,
        sql<{
          id: string
          name: string
        }>`SELECT id, name FROM maint.service_plan WHERE vehicle_type_id = ${v.type_id} ORDER BY name`,
      ),
      scheduled: await rows(
        c.trx,
        sql<{
          id: string
          code: string
          description: string
          from: string
          to: string
        }>`SELECT id, code, description, (lower(planned) AT TIME ZONE ${v.tz})::date AS "from", (upper(planned) AT TIME ZONE ${v.tz})::date - 1 AS "to" FROM maint.work_order WHERE vehicle_id = ${v.id} AND status = 'OPEN' AND planned IS NOT NULL ORDER BY lower(planned)`,
      ),
      documents: keysOf(DOCS).map((code) => ({ code, label: DOCS[code] })),
      categories: keysOf(CATEGORY).map((code) => ({ code, label: CATEGORY[code] })),
      seats,
    }
  }

  private inPerm(c: AnyCtx, v: { branch_id: string }, perm: string) {
    if (!c.user.grants.has(perm)) return false
    const s = branchScope(c.user, perm)
    return s === null || s.includes(v.branch_id)
  }
  private async bus(c: AnyCtx, perms: string[], lock = true): Promise<Bus> {
    const has = perms.filter((p) => c.user.grants.has(p))
    if (!has.length) throw new RcError('FORBIDDEN')
    const scope = branchScope(c.user, ...has)
    if (
      lock &&
      !(await one(
        c.trx,
        sql`SELECT v.id FROM fleet.vehicle v WHERE v.id = ${c.params.id} AND ${inScope('v.branch_id', scope)} FOR UPDATE`,
      ))
    )
      throw new RcError('NOT_FOUND')
    const v = await one(
      c.trx,
      sql<Bus>`SELECT v.id, v.status, v.branch_id, v.type_id, b.timezone AS tz, s.state, fleet.block_reason(v.id, current_date) AS reason FROM fleet.vehicle v JOIN iam.branch b ON b.id = v.branch_id JOIN fleet.v_vehicle_state s ON s.id = v.id WHERE v.id = ${c.params.id} AND ${inScope('v.branch_id', scope)}`,
    )
    if (!v) throw new RcError('NOT_FOUND')
    return v
  }

  // Menulis perubahan dan mengembalikan kalimat untuk riwayat.
  private async write(c: AnyCtx, v: Bus, x: ActionT, why: string): Promise<string> {
    const trx = c.trx,
      none = (): never => {
        throw new RcError('STATE_INVALID')
      },
      bad = (k: string, m: string): never => {
        throw new RcError('BAD_REQUEST', { [k]: m })
      }
    const today = (await one(
        trx,
        sql<{ d: string }>`SELECT (now() AT TIME ZONE ${v.tz})::date AS d`,
      ))!.d,
      code = () =>
        `WO-${today.slice(2).replaceAll('-', '')}-${randomBytes(3).toString('hex').toUpperCase()}`
    if (v.status !== 'ACTIVE' && x.kind !== 'RESTORE') none()
    const plan = async (id: string | null) => {
      if (
        id &&
        !(await one(
          trx,
          sql`SELECT 1 FROM maint.service_plan WHERE id = ${id} AND vehicle_type_id = ${v.type_id}`,
        ))
      )
        throw new RcError('NOT_FOUND')
    }
    switch (x.kind) {
      case 'SERVICE': {
        if (x.until && x.until < today) bad('until', 'Perkiraan selesai tidak boleh sudah lewat')
        let wo = x.workOrderId
        await plan(x.planId)
        if (wo) {
          if (
            !(await one(
              trx,
              sql`UPDATE maint.work_order SET status = 'IN_PROGRESS', planned = NULL WHERE id = ${wo} AND vehicle_id = ${v.id} AND status = 'OPEN' RETURNING id`,
            ))
          )
            throw new RcError('NOT_FOUND')
        } else
          wo = (await one(
            trx,
            sql<{
              id: string
            }>`INSERT INTO maint.work_order (code, vehicle_id, kind, description, status, plan_id) VALUES (${code()}, ${v.id}, ${x.planId ? 'PREVENTIVE' : 'CORRECTIVE'}, ${why}, 'IN_PROGRESS', ${x.planId}) RETURNING id`,
          ))!.id
        await sql`INSERT INTO fleet.vehicle_pause (vehicle_id, kind, reason, until, work_order_id, opened_by) VALUES (${v.id}, 'SERVICE', ${why}, ${x.until}, ${wo}, ${c.userId})`.execute(
          trx,
        )
        return `Masuk bengkel${x.until ? `, perkiraan selesai ${idDate(x.until)}` : ''}`
      }
      case 'PARK':
        if (x.until && x.until < today) bad('until', 'Tanggal kembali tidak boleh sudah lewat')
        await sql`INSERT INTO fleet.vehicle_pause (vehicle_id, kind, reason, until, opened_by) VALUES (${v.id}, 'PARKED', ${why}, ${x.until}, ${c.userId})`.execute(
          trx,
        )
        return `Tidak beroperasi${x.until ? ` sampai ${idDate(x.until)}` : ''}`
      case 'RESUME': {
        const p =
          (await one(
            trx,
            sql<{
              work_order_id: string | null
            }>`UPDATE fleet.vehicle_pause SET closed_at = now(), closed_by = ${c.userId} WHERE vehicle_id = ${v.id} AND closed_at IS NULL RETURNING work_order_id`,
          )) ?? none()
        if (!p.work_order_id) {
          if (x.laborCost) bad('laborCost', 'Bus ini tidak sedang diservis')
          return 'Kembali beroperasi'
        }
        const w = await one(
          trx,
          sql<{
            plan_id: string | null
          }>`UPDATE maint.work_order SET status = 'DONE', mechanic_id = COALESCE(mechanic_id, ${c.userId}), done_at = now(), labor_cost = ${x.laborCost} WHERE id = ${p.work_order_id} RETURNING plan_id`,
        )
        if (w?.plan_id)
          await sql`INSERT INTO maint.service_record (vehicle_id, plan_id, work_order_id, done_on, odometer_km) SELECT id, ${w.plan_id}, ${p.work_order_id}, ${today}::date, odometer_km FROM fleet.vehicle WHERE id = ${v.id}`.execute(
            trx,
          )
        return 'Selesai servis'
      }
      case 'LOCK':
        if (
          await one(
            trx,
            sql`SELECT 1 FROM fleet.vehicle_hold WHERE vehicle_id = ${v.id} AND released_at IS NULL`,
          )
        )
          none()
        await sql`INSERT INTO fleet.vehicle_hold (vehicle_id, source, reason, opened_by) VALUES (${v.id}, 'MANUAL', ${why}, ${c.userId})`.execute(
          trx,
        )
        return 'Bus dikunci'
      case 'RETIRE':
        await sql`UPDATE fleet.vehicle SET status = 'RETIRED' WHERE id = ${v.id}`.execute(trx)
        await sql`UPDATE ops.crew SET default_vehicle_id = NULL WHERE default_vehicle_id = ${v.id}`.execute(
          trx,
        )
        return 'Bus dipensiunkan'
      case 'RESTORE':
        if (v.status !== 'RETIRED') none()
        await sql`UPDATE fleet.vehicle SET status = 'ACTIVE' WHERE id = ${v.id}`.execute(trx)
        return 'Bus diaktifkan lagi'
      case 'MOVE': {
        if (x.branchId === v.branch_id) none()
        const b = await one(
          trx,
          sql<{
            name: string
          }>`SELECT b.name FROM iam.branch b WHERE b.id = ${x.branchId} AND b.active AND ${inScope('b.id', branchScope(c.user, 'fleet.write'))}`,
        )
        if (!b) throw new RcError('NOT_FOUND')
        await sql`UPDATE fleet.vehicle SET branch_id = ${x.branchId} WHERE id = ${v.id}`.execute(
          trx,
        )
        await sql`UPDATE ops.crew SET default_vehicle_id = NULL WHERE default_vehicle_id = ${v.id}`.execute(
          trx,
        )
        return `Pindah ke ${b.name}`
      }
      case 'DRIVER': {
        const old = (
          await rows(
            trx,
            sql<{ id: string }>`SELECT id FROM ops.crew WHERE default_vehicle_id = ${v.id}`,
          )
        ).map((r) => r.id)
        if (x.driverId ? old.length === 1 && old[0] === x.driverId : !old.length) none()
        await sql`UPDATE ops.crew SET default_vehicle_id = NULL WHERE default_vehicle_id = ${v.id}`.execute(
          trx,
        )
        if (!x.driverId) return 'Driver tetap dilepas'
        const d = await one(
          trx,
          sql<{
            name: string
          }>`UPDATE ops.crew k SET default_vehicle_id = ${v.id} FROM iam.app_user u WHERE u.id = k.user_id AND k.id = ${x.driverId} AND k.kind = 'DRIVER' AND k.active AND k.branch_id = ${v.branch_id} RETURNING u.full_name AS name`,
        )
        if (!d) throw new RcError('NOT_FOUND')
        return `Driver tetap ${d.name}`
      }
      case 'SEATS': {
        const old = (
            await rows(
              trx,
              sql<{
                s: string
              }>`SELECT seat_no AS s FROM fleet.seat_block WHERE vehicle_id = ${v.id} AND released_at IS NULL`,
            )
          ).map((r) => r.s),
          want = [...new Set(x.closed)],
          add = want.filter((s) => !old.includes(s)),
          drop = old.filter((s) => !want.includes(s))
        if (!add.length && !drop.length) none()
        if (drop.length)
          await sql`UPDATE fleet.seat_block SET released_at = now() WHERE vehicle_id = ${v.id} AND released_at IS NULL AND seat_no = ANY (${drop}::text[])`.execute(
            trx,
          )
        if (add.length)
          await sql`INSERT INTO fleet.seat_block (vehicle_id, seat_no, reason) SELECT ${v.id}, s, ${why} FROM unnest(${add}::text[]) s`.execute(
            trx,
          )
        return [
          add.length && `Kursi ${add.join(', ')} ditutup`,
          drop.length && `kursi ${drop.join(', ')} dibuka`,
        ]
          .filter(Boolean)
          .join(', ')
          .replace(/^k/, 'K')
      }
      case 'AUDIT':
        if (x.dueOn < today) bad('dueOn', 'Batas waktu tidak boleh sudah lewat')
        // Bus ini sudah terpilih audit mendadak. Pemintanya tidak diberi tahu; auditnya memang segera dilakukan.
        if (
          await one(
            trx,
            sql`SELECT 1 FROM maint.audit_request WHERE vehicle_id = ${v.id} AND inspection_id IS NULL AND surprise`,
          )
        )
          return `Audit diminta, paling lambat ${idDate(x.dueOn)}`
        await sql`INSERT INTO maint.audit_request (vehicle_id, reason, due_on, requested_by) VALUES (${v.id}, ${why}, ${x.dueOn}, ${c.userId})`.execute(
          trx,
        )
        return `Audit diminta, paling lambat ${idDate(x.dueOn)}`
      case 'DOCUMENT':
        if (x.issuedOn > today) bad('issuedOn', 'Tanggal terbit tidak boleh di masa depan')
        if (x.expiresOn <= x.issuedOn || x.expiresOn < today)
          bad('expiresOn', 'Tanggal berlaku harus setelah terbit dan belum lewat')
        await sql`INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on) VALUES (${v.id}, ${x.document}, ${x.number}, ${x.issuedOn}, ${x.expiresOn})`.execute(
          trx,
        )
        await sql`SELECT maint.sync_expiry_reminders()`.execute(trx)
        return `${DOCS[x.document]} diperbarui sampai ${idDate(x.expiresOn)}`
      case 'COMPONENT': {
        const k = await one(
          trx,
          sql<{
            name: string
            grp: string
          }>`SELECT name, fleet.group_of(category) AS grp FROM fleet.vehicle_component WHERE id = ${x.componentId} AND vehicle_id = ${v.id}`,
        )
        if (!k) throw new RcError('NOT_FOUND')
        await sql`SELECT fleet.replace_component(${x.componentId}, ${x.brand}, ${x.partNumber}, ${x.measured}, ${x.cost}, ${why}, ${c.userId})`.execute(
          trx,
        )
        const ids = [...new Set(x.findingIds)]
        if (ids.length) {
          // Menutup temuan tetap butuh izin bengkel; pengesahannya tetap milik Auditor.
          if (!this.inPerm(c, v, 'workorder.write')) throw new RcError('FORBIDDEN')
          const n = await rows(
            trx,
            sql`UPDATE maint.finding SET status = 'FIXED', fixed_by = ${c.userId}, fixed_at = now(), fix_note = ${why} WHERE id = ANY (${ids}::uuid[]) AND vehicle_id = ${v.id} AND fleet.group_of(category) = ${k.grp} AND status IN ('OPEN','IN_PROGRESS') RETURNING id`,
          )
          if (n.length !== ids.length) none()
        }
        return `Ganti ${k.name}`
      }
      case 'SCHEDULE':
        if (x.from < today) bad('from', 'Tanggal mulai sudah lewat')
        if (x.to < x.from) bad('to', 'Tanggal selesai harus setelah mulai')
        await plan(x.planId)
        await sql`INSERT INTO maint.work_order (code, vehicle_id, kind, description, plan_id, planned) VALUES (${code()}, ${v.id}, ${x.planId ? 'PREVENTIVE' : 'CORRECTIVE'}, ${why}, ${x.planId}, tstzrange(${x.from}::date::timestamp AT TIME ZONE ${v.tz}, (${x.to}::date + 1)::timestamp AT TIME ZONE ${v.tz}))`.execute(
          trx,
        )
        return `Servis dijadwalkan ${idDate(x.from)}${x.to === x.from ? '' : ` sampai ${idDate(x.to)}`}`
      case 'UNSCHEDULE':
        if (
          !(await one(
            trx,
            sql`UPDATE maint.work_order SET status = 'CANCELLED' WHERE id = ${x.workOrderId} AND vehicle_id = ${v.id} AND status = 'OPEN' RETURNING id`,
          ))
        )
          throw new RcError('NOT_FOUND')
        return 'Jadwal servis dibatalkan'
    }
  }
  // Perjalanan mendatang bus ini beserta apakah busnya masih boleh dipakai di tanggal itu.
  private future(c: AnyCtx, v: Bus) {
    return rows(
      c.trx,
      sql<
        Trip & { shut: boolean }
      >`SELECT t.id, t.code, r.name AS route, t.depart_at AS "departAt", b.timezone, ${HEADS} AS passengers, fleet.block_reason(${v.id}, (t.arrive_at AT TIME ZONE b.timezone)::date) IS NOT NULL AS shut FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id WHERE t.vehicle_id = ${v.id} AND t.status IN ('SCHEDULED','BOARDING') ORDER BY t.depart_at`,
    )
  }
  private async conflicts(c: AnyCtx, v: Bus, x: ActionT): Promise<Trip[]> {
    if (x.kind === 'RETIRE' || x.kind === 'MOVE')
      return rows(
        c.trx,
        sql<Trip>`SELECT t.id, t.code, r.name AS route, t.depart_at AS "departAt", b.timezone, ${HEADS} AS passengers FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id WHERE t.vehicle_id = ${v.id} AND t.status IN ('SCHEDULED','BOARDING','DEPARTED') ORDER BY t.depart_at`,
      )
    if (x.kind === 'SCHEDULE')
      return rows(
        c.trx,
        sql<Trip>`SELECT t.id, t.code, r.name AS route, t.depart_at AS "departAt", b.timezone, ${HEADS} AS passengers FROM fleet.vehicle_assignment a JOIN ops.trip t ON t.id = a.trip_id JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id WHERE a.vehicle_id = ${v.id} AND t.status <> 'ARRIVED' AND a.during && tstzrange(${x.from}::date::timestamp AT TIME ZONE ${v.tz}, (GREATEST(${x.from}::date, ${x.to}::date) + 1)::timestamp AT TIME ZONE ${v.tz}) ORDER BY t.depart_at`,
      )
    if (x.kind === 'SEATS' && x.closed.length)
      return rows(
        c.trx,
        sql<Trip>`SELECT t.id, t.code, r.name AS route, t.depart_at AS "departAt", b.timezone, count(*)::int AS passengers FROM ops.trip t JOIN sales.ticket k ON k.trip_id = t.id AND k.status IN ('HELD','ISSUED','BOARDED') AND k.seat_no = ANY (${x.closed}::text[]) JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id
      WHERE t.vehicle_id = ${v.id} AND t.status IN ('SCHEDULED','BOARDING') AND NOT EXISTS (SELECT 1 FROM fleet.seat_block z WHERE z.vehicle_id = t.vehicle_id AND z.seat_no = k.seat_no AND z.released_at IS NULL) GROUP BY t.id, r.name, b.timezone ORDER BY t.depart_at`,
      )
    return []
  }
  private async run(
    c: AnyCtx,
    x: ActionT,
    why: string,
    keep: boolean,
  ): Promise<z.infer<typeof Impact>> {
    const v = await this.bus(c, permOf(x)),
      clash = await this.conflicts(c, v, x),
      before = await this.future(c, v),
      notes: string[] = [],
      warnings: string[] = []
    let blocked: string | null = null,
      detail = ''
    if (!keep) await sql`SAVEPOINT dampak`.execute(c.trx)
    try {
      detail = await this.write(c, v, x, why)
    } catch (e) {
      const key = e instanceof RcError ? e.key : isPgError(e) ? rcFromPg(e) : null
      if (
        keep ||
        !key ||
        ['INTERNAL', 'BUSY', 'BAD_REQUEST', 'NOT_FOUND', 'FORBIDDEN'].includes(key)
      )
        throw e
      await sql`ROLLBACK TO SAVEPOINT dampak`.execute(c.trx)
      blocked =
        key === 'STATE_INVALID'
          ? 'Tidak ada yang berubah, atau tindakan ini tidak berlaku untuk keadaan bus sekarang'
          : RC[key][2]
    }
    const s = blocked
      ? { state: v.state, reason: v.reason }
      : (await one(
          c.trx,
          sql<{
            state: keyof typeof STATE
            reason: string | null
          }>`SELECT s.state, fleet.block_reason(s.id, current_date) AS reason FROM fleet.v_vehicle_state s WHERE s.id = ${v.id}`,
        ))!
    const open = new Set(before.filter((t) => !t.shut).map((t) => t.id)),
      hit = blocked ? clash : (await this.future(c, v)).filter((t) => t.shut && open.has(t.id))
    if (!blocked && hit.length)
      warnings.push(
        'Perjalanan ini pindah ke Perlu tindakan. Pilih bus pengganti agar tetap berangkat.',
      )
    if (!blocked && x.kind === 'LOCK') {
      notes.push('Hanya Auditor yang bisa membuka kuncinya')
      if (
        await one(
          c.trx,
          sql`SELECT 1 FROM ops.trip WHERE vehicle_id = ${v.id} AND status IN ('BOARDING','DEPARTED')`,
        )
      )
        warnings.push(
          'Bus ini sedang jalan. Kunci berlaku untuk perjalanan berikutnya, jadi hubungi drivernya bila harus berhenti sekarang.',
        )
    }
    if (!blocked && x.kind === 'RESUME' && s.state !== 'READY')
      warnings.push(s.reason ?? 'Bus belum siap jalan')
    if (!blocked && x.kind === 'COMPONENT' && x.findingIds.length)
      notes.push(`${x.findingIds.length} temuan menunggu pengesahan Auditor`)
    if (blocked && ['RETIRE', 'MOVE', 'SCHEDULE'].includes(x.kind) && clash.length)
      notes.push('Ganti bus di perjalanan ini dulu')
    if (blocked && x.kind === 'SEATS' && clash.length)
      notes.push('Pindahkan penumpang di perjalanan ini dulu')
    if (!keep) await sql`ROLLBACK TO SAVEPOINT dampak`.execute(c.trx)
    else
      await sql`INSERT INTO fleet.vehicle_event (vehicle_id, kind, detail, reason, by_user) VALUES (${v.id}, ${x.kind}, ${detail}, ${why}, ${c.userId})`.execute(
        c.trx,
      )
    return {
      blocked,
      stateBefore: STATE[v.state],
      stateAfter: STATE[s.state],
      notes,
      warnings,
      passengers: hit.reduce((n, t) => n + t.passengers, 0),
      tripCount: hit.length,
      trips: hit.slice(0, 10).map((t) => ({
        id: t.id,
        code: t.code,
        route: t.route,
        departAt: t.departAt,
        timezone: t.timezone,
        passengers: t.passengers,
      })),
    }
  }
  @Post('vehicles/:id/actions/preview')
  @Endpoint({
    op: 'previewVehicleAction',
    access: { perm: ['fleet.write', 'fleet.retire', 'hold.release'] },
    params: idParams,
    body: obj({ action: Action }),
    response: Impact,
  })
  preview(@C() c: Ctx<{ action: ActionT }>) {
    return this.run(c, c.body.action, 'Lihat dampak', false)
  }
  @Post('vehicles/:id/actions')
  @Endpoint({
    op: 'applyVehicleAction',
    access: { perm: ['fleet.write', 'fleet.retire', 'hold.release'] },
    idempotent: true,
    params: idParams,
    body: obj({ action: Action, reason }),
    response: Impact,
  })
  apply(@C() c: Ctx<{ action: ActionT; reason: string }>) {
    return this.run(c, c.body.action, c.body.reason, true)
  }

  // Auditor mencatat temuan langsung dari dashboard. Trigger database mengunci bus bila kritis.
  @Post('vehicles/:id/findings')
  @Endpoint({
    op: 'createFinding',
    access: { perm: ['finding.verify'] },
    idempotent: true,
    status: 201,
    params: idParams,
    body: obj({
      category: z.enum(keysOf(CATEGORY)),
      severity: z.enum(['MINOR', 'CRITICAL']),
      description: text(300, 5),
      recommendedAction: text(300, 5).optional(),
      dueOn: day.optional(),
    }),
    response: obj({ id: uuid, vehicleHeld: z.boolean() }),
  })
  async finding(
    @C()
    c: Ctx<{
      category: keyof typeof CATEGORY
      severity: 'MINOR' | 'CRITICAL'
      description: string
      recommendedAction?: string
      dueOn?: string
    }>,
  ) {
    const v = await this.bus(c, ['finding.verify']),
      b = c.body
    if (v.status !== 'ACTIVE') throw new RcError('STATE_INVALID')
    const f = (await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO maint.finding (vehicle_id, category, subsystem, severity, description, recommended_action, due_on, reported_by) VALUES (${v.id}, ${b.category}, ${CATEGORY[b.category]}, ${b.severity}, ${b.description}, ${b.recommendedAction ?? null}, ${b.dueOn ?? null}, ${c.userId}) RETURNING id`,
    ))!
    return { id: f.id, vehicleHeld: b.severity === 'CRITICAL' }
  }

  @Post('vehicles/:id/photo')
  @Endpoint({
    op: 'uploadVehiclePhoto',
    access: { perm: ['fleet.write'] },
    status: 201,
    limit: [60, 3600],
    params: idParams,
    body: obj({
      contentType: z.enum(['image/jpeg', 'image/png']),
      dataBase64: z.base64().min(16).max(4_100_000),
    }),
    response: obj({ id: uuid }),
  })
  async photo(@C() c: Ctx<{ contentType: 'image/jpeg' | 'image/png'; dataBase64: string }>) {
    const v = await this.bus(c, ['fleet.write']),
      b = Buffer.from(c.body.dataBase64, 'base64'),
      png = b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      jpg = b.length > 3 && b.readUIntBE(0, 3) === 0xffd8ff
    if (b.length > 3_000_000 || !(c.body.contentType === 'image/png' ? png : jpg))
      throw new RcError('BAD_REQUEST', {
        dataBase64: 'Foto harus JPEG atau PNG, paling besar 3 MB',
      })
    const id = randomUUID()
    await sql`INSERT INTO fleet.vehicle_photo (id, vehicle_id, content_type, body_enc, sha384, bytes, uploaded_by) VALUES (${id}, ${v.id}, ${c.body.contentType}, ${this.crypto.encrypt(`fleet.vehicle_photo:${id}`, b.toString('base64'))}, ${createHash('sha384').update(b).digest('hex')}, ${b.length}, ${c.userId})`.execute(
      c.trx,
    )
    await sql`INSERT INTO fleet.vehicle_event (vehicle_id, kind, detail, reason, by_user) VALUES (${v.id}, 'PHOTO', 'Foto bus diperbarui', 'Unggah foto', ${c.userId})`.execute(
      c.trx,
    )
    return { id }
  }
  @Get('vehicles/:id/photo')
  @Endpoint({
    op: 'getVehiclePhoto',
    access: { perm: ['fleet.read'] },
    params: idParams,
    raw: 'file',
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  async getPhoto(@C() c: Ctx): Promise<FileOut> {
    const p = await one(
      c.trx,
      sql<{
        id: string
        content_type: string
        body_enc: Buffer
      }>`SELECT p.id, p.content_type, p.body_enc FROM fleet.vehicle_photo p JOIN fleet.vehicle v ON v.id = p.vehicle_id WHERE v.id = ${c.params.id} AND ${inScope('v.branch_id', branchScope(c.user, 'fleet.read'))} ORDER BY p.created_at DESC LIMIT 1`,
    )
    if (!p) throw new RcError('NOT_FOUND')
    return {
      filename: `bus-${c.params.id}.${p.content_type === 'image/png' ? 'png' : 'jpg'}`,
      contentType: p.content_type,
      body: Buffer.from(this.crypto.decrypt(`fleet.vehicle_photo:${p.id}`, p.body_enc), 'base64'),
    }
  }
}
