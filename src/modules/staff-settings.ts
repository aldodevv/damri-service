import { Controller, Get, Post, Put } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import { at, C, Endpoint, obj, text, uuid, type Ctx } from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'

const Value = z.union([
  z.boolean(),
  z.number(),
  z.string().max(200),
  z.array(z.string().max(40)).max(20),
  z.array(z.number()).max(20),
  z.record(z.string().max(30), z.number()),
])
const Setting = obj({
  key: z.string(),
  description: z.string(),
  value: Value,
  valueText: z.string(),
  assumption: z.boolean(),
  updatedAt: at,
  updatedBy: z.string().nullable(),
  reason: z.string().nullable(),
})
const Branch = obj({
  id: uuid,
  code: z.string(),
  name: z.string(),
  active: z.boolean(),
  staffCount: z.int(),
  vehicleCount: z.int(),
})
const shape = (v: unknown) => (Array.isArray(v) ? 'array' : typeof v)

@Controller('staff/v1/admin')
export class StaffSettingController {
  private find(c: Ctx<any, any, any>, key?: string) {
    return rows(
      c.trx,
      sql<
        z.infer<typeof Setting>
      >`SELECT s.key, s.description, s.value, CASE s.value WHEN 'true'::jsonb THEN 'Ya' WHEN 'false'::jsonb THEN 'Tidak' ELSE s.value #>> '{}' END AS "valueText", s.is_assumption AS assumption, s.updated_at AS "updatedAt", u.full_name AS "updatedBy", x.reason
      FROM core.setting s LEFT JOIN iam.app_user u ON u.id = s.updated_by LEFT JOIN LATERAL (SELECT reason FROM core.setting_change_request r WHERE r.key = s.key AND r.status = 'APPROVED' ORDER BY r.decided_at DESC LIMIT 1) x ON true WHERE (${key ?? null}::text IS NULL OR s.key = ${key ?? null}) AND s.key <> 'approval.expiry_hours' ORDER BY s.key`,
    )
  }
  @Get('settings')
  @Endpoint({ op: 'listSettings', access: { perm: ['setting.write'] }, response: z.array(Setting) })
  settings(@C() c: Ctx) {
    return this.find(c)
  }
  // Langsung berlaku. Nilai lama, alasan, dan pelakunya tetap tersimpan sebagai pengajuan yang disahkan.
  @Put('settings/:key')
  @Endpoint({
    op: 'updateSetting',
    access: { perm: ['setting.write'] },
    params: obj({ key: z.string().regex(/^[a-z_.]{3,60}$/) }),
    body: obj({ value: Value, reason: text(200, 5) }),
    response: Setting,
  })
  async update(
    @C() c: Ctx<{ value: z.infer<typeof Value>; reason: string }, unknown, { key: string }>,
  ) {
    const key = c.params.key,
      s = await one(
        c.trx,
        sql<{ value: unknown }>`SELECT value FROM core.setting WHERE key = ${key} FOR UPDATE`,
      ),
      v = c.body.value
    if (!s) throw new RcError('NOT_FOUND')
    const keys = (x: unknown) =>
      Object.keys(x as object)
        .sort()
        .join()
    if (
      shape(s.value) !== shape(v) ||
      (shape(v) === 'object' && keys(s.value) !== keys(v)) ||
      (shape(v) === 'number' && (v as number) < 0)
    )
      throw new RcError('BAD_REQUEST', { value: 'Bentuk nilai tidak sesuai' })
    const r = (await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO core.setting_change_request (key, old_value, new_value, reason, requested_by) VALUES (${key}, ${JSON.stringify(s.value)}::jsonb, ${JSON.stringify(v)}::jsonb, ${c.body.reason}, ${c.userId}) RETURNING id`,
    ))!
    await sql`UPDATE core.setting_change_request SET status = 'APPROVED', approved_by = ${c.userId} WHERE id = ${r.id}`.execute(
      c.trx,
    )
    await sql`UPDATE core.setting SET value = ${JSON.stringify(v)}::jsonb, is_assumption = false, updated_at = now(), updated_by = ${c.userId} WHERE key = ${key}`.execute(
      c.trx,
    )
    return (await this.find(c, key))[0]
  }

  private branch(c: Ctx, id?: string) {
    return rows(
      c.trx,
      sql`SELECT b.id, b.code, b.name, b.active, (SELECT count(*) FROM iam.app_user u WHERE u.branch_id = b.id AND u.kind = 'STAFF' AND u.status = 'ACTIVE') AS "staffCount", (SELECT count(*) FROM fleet.vehicle v WHERE v.branch_id = b.id AND v.status = 'ACTIVE') AS "vehicleCount" FROM iam.branch b WHERE (${id ?? null}::uuid IS NULL OR b.id = ${id ?? null}::uuid) ORDER BY b.name`,
    )
  }
  @Get('branches')
  @Endpoint({ op: 'listBranches', access: { perm: ['setting.write'] }, response: z.array(Branch) })
  branches(@C() c: Ctx) {
    return this.branch(c)
  }
  @Post('branches')
  @Endpoint({
    op: 'createBranch',
    access: { perm: ['setting.write'] },
    status: 201,
    body: obj({
      code: z.string().regex(/^[A-Z]{2,6}$/),
      name: text(80, 3),
      timezone: z.enum(['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura']),
    }),
    response: Branch,
  })
  async addBranch(@C() c: Ctx<{ code: string; name: string; timezone: string }>) {
    const r = await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO iam.branch (code, name, timezone) VALUES (${c.body.code}, ${c.body.name}, ${c.body.timezone}) ON CONFLICT (code) DO NOTHING RETURNING id`,
    )
    if (!r) throw new RcError('BAD_REQUEST', { code: 'Kode cabang sudah dipakai' })
    return (await this.branch(c, r.id))[0]
  }
}
