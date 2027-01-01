import { Controller, Get, Inject, Injectable, Post, Put } from '@nestjs/common'
import { randomInt } from 'node:crypto'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Trx } from '../platform/db.js'
import {
  at,
  C,
  empty,
  Endpoint,
  idParams,
  obj,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import { all, like, limit, PageInfo, pageInfo, paging } from '../platform/table.js'
import { num } from './catalog.js'

const RoleGrant = obj({ code: z.string().regex(/^[A-Z_]{2,30}$/), branchId: uuid.nullable() })
const Roles = z.array(RoleGrant).min(1).max(5)
type Grant = z.infer<typeof RoleGrant>
// Kalimat pendek untuk layar kelola akun.
const ABOUT: Record<string, string> = {
  SUPER_ADMIN: 'Semua fitur termasuk keuangan, akun, dan pengaturan',
  ADMIN: 'Operasional harian: bus, driver, perjalanan, loket, dan pelanggan',
  AUDITOR: 'Memeriksa bus, mengesahkan perbaikan, dan membuka kunci bus',
  DRIVER: 'Aplikasi HP: tugas, pemeriksaan, dan laporan kendala',
}
const Staff = obj({
  id: uuid,
  name: z.string(),
  email: z.string(),
  employeeNo: z.string(),
  branch: obj({ id: uuid, name: z.string() }).nullable(),
  roles: z.array(
    obj({ code: z.string(), name: z.string(), branchId: uuid.nullable(), branchName: z.string() }),
  ),
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  statusLabel: z.string(),
  mfaEnabled: z.boolean(),
  mfaRequired: z.boolean(),
  passwordTemporary: z.boolean(),
  lastLoginAt: at.nullable(),
  isSelf: z.boolean(),
})
const Outcome = obj({
  staff: Staff,
  temporaryPassword: z.string().nullable(),
  expiresAt: at.nullable(),
})
type OutcomeT = z.infer<typeof Outcome>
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
  roles: Roles,
})
type NewStaff = z.infer<typeof CreateBody>
// 16 huruf acak (80 bit), tanpa huruf yang mirip, supaya bisa dibacakan.
const tempPassword = () =>
  Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(32)]).join(''),
  ).join('-')
const done = (staff: z.infer<typeof Staff> | undefined, x: Partial<OutcomeT> = {}): OutcomeT => ({
  staff: staff!,
  temporaryPassword: null,
  expiresAt: null,
  ...x,
})

@Injectable()
export class StaffService {
  constructor(@Inject(Crypto) private readonly crypto: Crypto) {}

  async find(c: Ctx, where = sql`true`, page = { page: 1, size: 1 }) {
    const list = await rows(
      c.trx,
      sql<
        Omit<z.infer<typeof Staff>, 'statusLabel' | 'isSelf'> & { total: number }
      >`SELECT u.id, u.full_name AS name, u.email::text AS email, u.employee_no AS "employeeNo", CASE WHEN b.id IS NOT NULL THEN jsonb_build_object('id', b.id, 'name', b.name) END AS branch, u.status, u.must_change_password AS "passwordTemporary",
        EXISTS (SELECT 1 FROM iam.mfa m WHERE m.user_id = u.id AND m.enabled_at IS NOT NULL) AS "mfaEnabled", EXISTS (SELECT 1 FROM iam.user_role x JOIN iam.role r ON r.code = x.role_code WHERE x.user_id = u.id AND r.mfa_required) AS "mfaRequired",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('code', r.code, 'name', r.name, 'branchId', x.branch_id, 'branchName', COALESCE(rb.name, 'Semua cabang')) ORDER BY r.name) FROM iam.user_role x JOIN iam.role r ON r.code = x.role_code LEFT JOIN iam.branch rb ON rb.id = x.branch_id WHERE x.user_id = u.id), '[]') AS roles,
        (SELECT max(created_at) FROM iam.session s WHERE s.user_id = u.id) AS "lastLoginAt", count(*) OVER ()::int AS total
      FROM iam.app_user u LEFT JOIN iam.branch b ON b.id = u.branch_id WHERE u.kind = 'STAFF' AND u.status <> 'DELETED' AND ${where} ORDER BY u.status, u.full_name, u.id ${limit(page)}`,
    )
    return {
      total: list[0]?.total ?? 0,
      items: list.map(({ total: _, ...u }) => ({
        ...u,
        statusLabel: u.status === 'ACTIVE' ? 'Aktif' : 'Dinonaktifkan',
        isSelf: u.id === c.userId,
      })),
    }
  }
  async get(c: Ctx, id: string) {
    return (await this.find(c, sql`u.id = ${id}`)).items[0]
  }
  // Semua perubahan akun berurutan, dan tidak pernah untuk akun sendiri.
  async lock(c: Ctx, id: string) {
    await this.serial(c.trx)
    const u = await one(
      c.trx,
      sql<{
        id: string
        status: string
      }>`SELECT id, status FROM iam.app_user WHERE id = ${id} AND kind = 'STAFF' AND status <> 'DELETED' FOR UPDATE`,
    )
    if (!u) throw new RcError('NOT_FOUND')
    if (u.id === c.userId) throw new RcError('SELF_CHANGE')
    return u
  }
  serial(trx: Trx) {
    return sql`SELECT pg_advisory_xact_lock(hashtext('damri.staff'))`.execute(trx)
  }
  async oneAdminLeft(trx: Trx) {
    if (
      !(await one(
        trx,
        sql`SELECT 1 FROM iam.app_user u JOIN iam.user_role r ON r.user_id = u.id JOIN iam.role_permission p ON p.role_code = r.role_code WHERE u.status = 'ACTIVE' AND p.permission_code = 'user.manage' LIMIT 1`,
      ))
    )
      throw new RcError('STATE_INVALID')
  }
  async checkRoles(trx: Trx, roles: Grant[], userId: string | null = null) {
    const codes = [...new Set(roles.map((r) => r.code))],
      branches = [...new Set(roles.flatMap((r) => r.branchId ?? []))]
    if (new Set(roles.map((r) => `${r.code}|${r.branchId}`)).size !== roles.length)
      throw new RcError('BAD_REQUEST', { roles: 'Peran ganda' })
    const n = (await one(
      trx,
      sql<{
        r: number
        b: number
        clash: string | null
      }>`SELECT (SELECT count(*) FROM iam.role WHERE NOT retired AND code = ANY (${codes})) AS r, (SELECT count(*) FROM iam.branch WHERE active AND id = ANY (${branches}::uuid[])) AS b, iam.role_conflict(${codes}) AS clash`,
    ))!
    if (n.r !== codes.length || n.b !== branches.length)
      throw new RcError('BAD_REQUEST', { roles: 'Peran atau cabang tidak dikenal' })
    if (n.clash) throw new RcError('ROLE_CONFLICT', { roles: n.clash })
    if (roles.some((r) => r.code === 'SUPER_ADMIN' && r.branchId))
      throw new RcError('BAD_REQUEST', { roles: 'Super Admin selalu untuk semua cabang' })
    // SIM dan cabang driver hanya diurus di satu tempat.
    const crew = userId
      ? await one(
          trx,
          sql<{
            branch_id: string
          }>`SELECT branch_id FROM ops.crew WHERE user_id = ${userId} AND kind = 'DRIVER'`,
        )
      : undefined
    if (roles.some((r) => r.code === 'DRIVER' && r.branchId !== (crew?.branch_id ?? '')))
      throw new RcError('BAD_REQUEST', { roles: 'Atur driver dan cabangnya lewat menu Driver' })
  }
  async checkNew(trx: Trx, b: Pick<NewStaff, 'email' | 'employeeNo' | 'branchId'>) {
    if (!(await one(trx, sql`SELECT 1 FROM iam.branch WHERE id = ${b.branchId} AND active`)))
      throw new RcError('BAD_REQUEST', { branchId: 'Cabang tidak dikenal' })
    if (
      await one(
        trx,
        sql`SELECT 1 FROM iam.app_user WHERE email = ${b.email} OR employee_no = ${b.employeeNo}`,
      )
    )
      throw new RcError('ACCOUNT_EXISTS')
  }
  async setRoles(trx: Trx, userId: string, roles: Grant[]) {
    await this.checkRoles(trx, roles, userId)
    if (!roles.some((r) => r.code === 'DRIVER'))
      await sql`UPDATE ops.crew SET active = false WHERE user_id = ${userId} AND active`.execute(
        trx,
      )
    await sql`DELETE FROM iam.user_role WHERE user_id = ${userId}`.execute(trx)
    for (const r of roles)
      await sql`INSERT INTO iam.user_role (user_id, role_code, branch_id) VALUES (${userId}, ${r.code}, ${r.branchId})`.execute(
        trx,
      )
  }
  async insert(trx: Trx, b: Pick<NewStaff, 'name' | 'email' | 'employeeNo' | 'branchId'>) {
    return (await one(
      trx,
      sql<{
        id: string
      }>`INSERT INTO iam.app_user (kind, full_name, email, employee_no, branch_id, must_change_password, password_expires_at) VALUES ('STAFF', ${b.name}, ${b.email}, ${b.employeeNo}, ${b.branchId}, true, now()) RETURNING id`,
    ))!.id
  }
  revoke(trx: Trx, id: string) {
    return sql`UPDATE iam.session SET revoked_at = now() WHERE user_id = ${id} AND revoked_at IS NULL`.execute(
      trx,
    )
  }
  async newPassword(c: Ctx, id: string) {
    const password = tempPassword()
    const u = (await one(
      c.trx,
      sql<{
        exp: string
      }>`UPDATE iam.app_user SET password_hash = ${await this.crypto.hashPassword(password)}, must_change_password = true, password_expires_at = now() + make_interval(hours => ${await num(c.trx, 'staff.temp_password_hours')}) WHERE id = ${id} RETURNING password_expires_at AS exp`,
    ))!
    await this.revoke(c.trx, id)
    return done(await this.get(c, id), { temporaryPassword: password, expiresAt: u.exp })
  }
  async clearMfa(c: Ctx, id: string) {
    await sql`DELETE FROM iam.mfa WHERE user_id = ${id}`.execute(c.trx)
    await sql`UPDATE iam.app_user SET mfa_enabled = false WHERE id = ${id}`.execute(c.trx)
    await this.revoke(c.trx, id)
  }
}

const Q = obj({
  q: text(60, 2).optional(),
  role: z
    .string()
    .regex(/^[A-Z_]{2,30}$/)
    .optional(),
  branchId: uuid.optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  ...paging,
})
@Controller('staff/v1/admin/users')
export class StaffUserController {
  constructor(@Inject(StaffService) private readonly s: StaffService) {}

  @Get()
  @Endpoint({
    op: 'listStaff',
    access: { perm: ['user.manage'] },
    query: Q,
    response: obj({
      count: z.int(),
      activeCount: z.int(),
      withoutMfaCount: z.int(),
      page: PageInfo,
      items: z.array(Staff),
      branches: z.array(obj({ id: uuid, name: z.string() })),
      roles: z.array(
        obj({
          code: z.string(),
          name: z.string(),
          mfaRequired: z.boolean(),
          allBranches: z.boolean(),
          about: z.string(),
        }),
      ),
    }),
  })
  async list(@C() c: Ctx<unknown, z.infer<typeof Q>>) {
    const q = c.query,
      l = q.q && like(q.q)
    const { total, items } = await this.s.find(
      c,
      all([
        l && sql`(u.full_name ILIKE ${l} OR u.email::text ILIKE ${l} OR u.employee_no ILIKE ${l})`,
        q.status && sql`u.status = ${q.status}`,
        q.branchId && sql`u.branch_id = ${q.branchId}::uuid`,
        q.role &&
          sql`EXISTS (SELECT 1 FROM iam.user_role x WHERE x.user_id = u.id AND x.role_code = ${q.role})`,
      ]),
      q,
    )
    const n = (await one(
      c.trx,
      sql<{
        active: number
        bare: number
      }>`SELECT count(*) AS active, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM iam.user_role x JOIN iam.role r ON r.code = x.role_code WHERE x.user_id = u.id AND r.mfa_required) AND NOT EXISTS (SELECT 1 FROM iam.mfa m WHERE m.user_id = u.id AND m.enabled_at IS NOT NULL)) AS bare FROM iam.app_user u WHERE kind = 'STAFF' AND status = 'ACTIVE'`,
    ))!
    return {
      count: total,
      activeCount: n.active,
      withoutMfaCount: n.bare,
      page: pageInfo(q, total),
      items,
      branches: await rows(c.trx, sql`SELECT id, name FROM iam.branch WHERE active ORDER BY name`),
      // Driver ditambahkan lewat menu Driver karena butuh data SIM.
      roles: (
        await rows(
          c.trx,
          sql<{
            code: string
            name: string
            mfaRequired: boolean
          }>`SELECT code, name, mfa_required AS "mfaRequired" FROM iam.role WHERE NOT retired ORDER BY array_position(ARRAY['SUPER_ADMIN','ADMIN','AUDITOR','DRIVER'], code)`,
        )
      ).map((r) => ({ ...r, allBranches: r.code === 'SUPER_ADMIN', about: ABOUT[r.code] ?? '' })),
    }
  }
  @Get(':id')
  @Endpoint({
    op: 'getStaff',
    access: { perm: ['user.manage'] },
    params: idParams,
    response: Staff,
  })
  async get(@C() c: Ctx) {
    const u = await this.s.get(c, c.params.id)
    if (!u) throw new RcError('NOT_FOUND')
    return u
  }

  @Post()
  @Endpoint({
    op: 'createStaff',
    access: { perm: ['user.manage'] },
    status: 201,
    idempotent: true,
    limit: [60, 3600],
    body: CreateBody,
    response: Outcome,
  })
  async create(@C() c: Ctx<NewStaff>) {
    const b = c.body
    await this.s.serial(c.trx)
    await this.s.checkNew(c.trx, b)
    await this.s.checkRoles(c.trx, b.roles)
    const id = await this.s.insert(c.trx, b)
    await this.s.setRoles(c.trx, id, b.roles)
    return this.s.newPassword(c, id)
  }
  @Put(':id/roles')
  @Endpoint({
    op: 'setStaffRoles',
    access: { perm: ['user.manage'] },
    params: idParams,
    body: obj({ roles: Roles }),
    response: Outcome,
  })
  async roles(@C() c: Ctx<{ roles: Grant[] }>) {
    const u = await this.s.lock(c, c.params.id)
    await this.s.setRoles(c.trx, u.id, c.body.roles)
    await this.s.oneAdminLeft(c.trx)
    return done(await this.s.get(c, u.id))
  }
  @Post(':id/status')
  @Endpoint({
    op: 'setStaffStatus',
    access: { perm: ['user.manage'] },
    params: idParams,
    body: obj({ active: z.boolean() }),
    response: Outcome,
  })
  async status(@C() c: Ctx<{ active: boolean }>) {
    const u = await this.s.lock(c, c.params.id)
    await sql`UPDATE iam.app_user SET status = ${c.body.active ? 'ACTIVE' : 'SUSPENDED'} WHERE id = ${u.id}`.execute(
      c.trx,
    )
    if (!c.body.active) await this.s.revoke(c.trx, u.id)
    await this.s.oneAdminLeft(c.trx)
    return done(await this.s.get(c, u.id))
  }
  @Post(':id/password-reset')
  @Endpoint({
    op: 'resetStaffPassword',
    access: { perm: ['user.manage'] },
    limit: [30, 3600],
    params: idParams,
    body: empty,
    response: Outcome,
  })
  async password(@C() c: Ctx) {
    return this.s.newPassword(c, (await this.s.lock(c, c.params.id)).id)
  }
  @Post(':id/mfa-reset')
  @Endpoint({
    op: 'resetStaffMfa',
    access: { perm: ['user.manage'] },
    limit: [30, 3600],
    params: idParams,
    body: empty,
    response: Outcome,
  })
  async mfa(@C() c: Ctx) {
    const u = await this.s.lock(c, c.params.id)
    await this.s.clearMfa(c, u.id)
    return done(await this.s.get(c, u.id))
  }
}
