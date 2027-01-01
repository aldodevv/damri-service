import { Controller, Get, Post } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql, type Trx } from '../platform/db.js'
import {
  at,
  C,
  empty,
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

const STATUS = {
  DRAFT: 'Draf',
  PENDING: 'Menunggu persetujuan',
  APPROVED: 'Berlaku',
  REJECTED: 'Ditolak',
  RETIRED: 'Berakhir',
} as const
const SERVICES = ['CITY', 'INTERCITY', 'CROSS_BORDER', 'AIRPORT', 'TOURISM', 'PIONEER'] as const
const RuleBody = obj({
  name: text(80, 3),
  publicLabel: text(40, 3),
  kind: z.enum(['PERCENT', 'AMOUNT']),
  value: z.number().refine((v) => v !== 0),
  service: z.enum(SERVICES).optional(),
  classCode: z.string().max(20).optional(),
  validFrom: z.iso.date(),
  validTo: z.iso.date(),
  weekdays: z.array(z.int().min(1).max(7)).min(1).max(7).optional(),
  holidayOnly: z.boolean().default(false),
})
  .refine((r) => r.validTo >= r.validFrom, { path: ['validTo'] })
  .refine(
    (r) =>
      r.kind === 'PERCENT'
        ? Math.abs(r.value) <= 100
        : Math.abs(r.value) <= 1_000_000 && Number.isInteger(r.value),
    { path: ['value'] },
  )
type RuleInput = z.infer<typeof RuleBody>
const Rule = obj({
  id: uuid,
  name: z.string(),
  publicLabel: z.string(),
  kind: z.enum(['PERCENT', 'AMOUNT']),
  value: z.number(),
  scopeLabel: z.string(),
  validFrom: z.iso.date(),
  validTo: z.iso.date(),
  whenLabel: z.string(),
  status: z.enum(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'RETIRED']),
  statusLabel: z.string(),
  createdBy: z.string(),
  approvedBy: z.string().nullable(),
  approvedAt: at.nullable(),
  actions: obj({ canSubmit: z.boolean(), canDecide: z.boolean(), waitingOther: z.boolean() }),
})
const DAYS = ['', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min']
const insertRule = (trx: Trx, b: RuleInput, user: string) =>
  one(
    trx,
    sql<{
      id: string
    }>`INSERT INTO pricing.rule (name, public_label, kind, value, service, class_code, valid, weekdays, holiday_only, created_by)
  VALUES (${b.name}, ${b.publicLabel}, ${b.kind}, ${b.value}, ${b.service ?? null}, ${b.classCode ?? null}, daterange(${b.validFrom}::date, ${b.validTo}::date, '[]'), ${b.weekdays ?? null}::int[], ${b.holidayOnly}, ${user}) RETURNING id`,
  )

@Controller('staff/v1')
export class StaffPricingController {
  private async rules(c: Ctx, id?: string) {
    const list = await rows(
      c.trx,
      sql<{
        id: string
        name: string
        publicLabel: string
        kind: 'PERCENT' | 'AMOUNT'
        value: string
        service: string | null
        className: string | null
        validFrom: string
        validTo: string
        weekdays: number[] | null
        holiday_only: boolean
        status: keyof typeof STATUS
        createdBy: string
        approvedBy: string | null
        approvedAt: string | null
        owner: string
      }>`
      SELECT r.id, r.name, r.public_label AS "publicLabel", r.kind, r.value, r.service, sc.name AS "className", lower(r.valid) AS "validFrom", upper(r.valid) - 1 AS "validTo", r.weekdays, r.holiday_only, r.status, cu.full_name AS "createdBy", au.full_name AS "approvedBy", r.approved_at AS "approvedAt", r.created_by AS owner
      FROM pricing.rule r JOIN iam.app_user cu ON cu.id = r.created_by LEFT JOIN iam.app_user au ON au.id = r.approved_by LEFT JOIN fleet.service_class sc ON sc.code = r.class_code
      WHERE ${id ?? null}::uuid IS NULL OR r.id = ${id ?? null}::uuid ORDER BY array_position(ARRAY['PENDING','DRAFT','APPROVED','REJECTED','RETIRED'], r.status), lower(r.valid) DESC, r.name LIMIT 200`,
    )
    const svc: Record<string, string> = {
      CITY: 'Dalam Kota',
      INTERCITY: 'Antar Kota',
      CROSS_BORDER: 'Lintas Negara',
      AIRPORT: 'Bandara',
      TOURISM: 'Pariwisata',
      PIONEER: 'Perintis',
    }
    return list.map(({ weekdays, holiday_only, service, className, owner, ...r }) => ({
      ...r,
      value: Number(r.value),
      scopeLabel: [
        service ? (svc[service] ?? service) : 'Semua layanan',
        className ?? 'semua kelas',
      ].join(', '),
      whenLabel: holiday_only
        ? 'Hari libur'
        : weekdays
          ? weekdays.map((d) => DAYS[d]).join(', ')
          : 'Setiap hari',
      statusLabel: STATUS[r.status],
      actions: {
        canSubmit: r.status === 'DRAFT' && c.user.grants.has('price.draft'),
        canDecide:
          r.status === 'PENDING' && c.user.grants.has('price.approve') && mayDecide(c, owner),
        waitingOther: r.status === 'PENDING' && !mayDecide(c, owner),
      },
    }))
  }
  @Get('price-rules')
  @Endpoint({
    op: 'listPriceRules',
    access: { perm: ['price.draft', 'price.approve'] },
    response: obj({
      pendingCount: z.int(),
      canDraft: z.boolean(),
      options: obj({
        services: z.array(obj({ code: z.string(), label: z.string() })),
        classes: z.array(obj({ code: z.string(), label: z.string() })),
      }),
      items: z.array(Rule),
    }),
  })
  async list(@C() c: Ctx) {
    const items = await this.rules(c)
    return {
      pendingCount: items.filter((r) => r.status === 'PENDING').length,
      canDraft: c.user.grants.has('price.draft'),
      items,
      options: {
        services: [
          { code: 'INTERCITY', label: 'Antar Kota' },
          { code: 'AIRPORT', label: 'Bandara' },
          { code: 'CITY', label: 'Dalam Kota' },
          { code: 'CROSS_BORDER', label: 'Lintas Negara' },
          { code: 'TOURISM', label: 'Pariwisata' },
          { code: 'PIONEER', label: 'Perintis' },
        ],
        classes: await rows(
          c.trx,
          sql<{
            code: string
            label: string
          }>`SELECT code, name AS label FROM fleet.service_class ORDER BY rank, name`,
        ),
      },
    }
  }
  @Post('price-rules')
  @Endpoint({
    op: 'draftPriceRule',
    access: { perm: ['price.draft'] },
    status: 201,
    idempotent: true,
    body: RuleBody,
    response: Rule,
  })
  async draft(@C() c: Ctx<RuleInput>) {
    const r = await insertRule(c.trx, c.body, c.userId)
    return (await this.rules(c, r!.id))[0]
  }

  // Memakai pricing.quote yang sama dengan penjualan: aturan dan perjalanan contoh dibuat, dihitung, lalu dibatalkan seluruhnya.
  @Post('price-rules/simulate')
  @Endpoint({
    op: 'simulatePriceRule',
    access: { perm: ['price.draft', 'price.approve'] },
    limit: [60, 600],
    body: obj({ ruleId: uuid.optional(), rule: RuleBody.optional() }).refine(
      (b) => !!b.ruleId !== !!b.rule,
    ),
    response: obj({
      dates: z.array(z.iso.date()),
      count: z.int(),
      changedCount: z.int(),
      cappedCount: z.int(),
      minChange: z.int(),
      maxChange: z.int(),
      note: z.string().nullable(),
      items: z.array(
        obj({
          date: z.iso.date(),
          route: z.string(),
          className: z.string(),
          segment: z.string(),
          before: rupiah,
          after: rupiah,
          change: z.int(),
          capped: z.boolean(),
        }),
      ),
    }),
  })
  async simulate(@C() c: Ctx<{ ruleId?: string; rule?: RuleInput }>) {
    await sql`SAVEPOINT sim`.execute(c.trx)
    const id = c.body.ruleId ?? (await insertRule(c.trx, c.body.rule!, c.userId))!.id
    const rule = await one(
      c.trx,
      sql<{
        status: string
        created_by: string
      }>`SELECT status, created_by FROM pricing.rule WHERE id = ${id}`,
    )
    if (!rule) throw new RcError('NOT_FOUND')
    if (!['DRAFT', 'PENDING'].includes(rule.status)) throw new RcError('STATE_INVALID')
    const dates = (
      await rows(
        c.trx,
        sql<{
          d: string
        }>`SELECT d::date AS d FROM pricing.rule r, generate_series(GREATEST(lower(r.valid), current_date), LEAST(upper(r.valid) - 1, current_date + 400), interval '1 day') d
      WHERE r.id = ${id} AND (r.weekdays IS NULL OR extract(isodow FROM d)::int = ANY (r.weekdays)) AND (NOT r.holiday_only OR EXISTS (SELECT 1 FROM pricing.holiday h WHERE h.day = d::date)) ORDER BY d LIMIT 3`,
      )
    ).map((x) => x.d)
    type Row = {
      date: string
      route: string
      className: string
      segment: string
      total: number
      capped: boolean
    }
    const quote = async () =>
      dates.length
        ? rows(
            c.trx,
            sql<Row>`SELECT t.service_date AS date, r.name AS route, sc.name AS "className", sa.name || ' - ' || sb.name AS segment, q.total, (q.detail ->> 'capped')::boolean AS capped
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id JOIN fleet.service_class sc ON sc.code = y.class_code
      JOIN pricing.fare f ON f.route_id = r.id AND f.class_code = y.class_code AND f.status = 'APPROVED' AND f.valid @> t.service_date JOIN network.route_stop a ON a.route_id = r.id AND a.stop_id = f.from_stop JOIN network.route_stop b ON b.route_id = r.id AND b.stop_id = f.to_stop AND b.seq > a.seq
      JOIN network.stop sa ON sa.id = a.stop_id JOIN network.stop sb ON sb.id = b.stop_id CROSS JOIN LATERAL pricing.quote(t.id, a.seq, b.seq) q WHERE t.code LIKE 'SIM-%' ORDER BY 1, 2, sc.rank, sc.name, 4`,
          )
        : []
    if (dates.length)
      await sql`INSERT INTO ops.trip (code, route_id, vehicle_type_id, service_date, depart_at, arrive_at) SELECT 'SIM-' || gen_random_uuid(), x.route_id, x.type_id, d, d + interval '8 hours', d + interval '17 hours'
      FROM (SELECT DISTINCT ON (f.route_id, f.class_code) f.route_id, y.id AS type_id FROM pricing.fare f JOIN fleet.vehicle_type y ON y.class_code = f.class_code WHERE f.status = 'APPROVED') x, unnest(${dates}::date[]) d`.execute(
        c.trx,
      )
    const before = await quote()
    if (rule.status === 'DRAFT')
      await sql`UPDATE pricing.rule SET status = 'PENDING' WHERE id = ${id}`.execute(c.trx)
    await sql`UPDATE pricing.rule SET status = 'APPROVED', approved_by = (SELECT id FROM iam.app_user WHERE id <> ${rule.created_by} LIMIT 1) WHERE id = ${id}`.execute(
      c.trx,
    )
    const after = await quote()
    await sql`ROLLBACK TO SAVEPOINT sim`.execute(c.trx)
    const items = after
      .map((a, i) => ({
        date: a.date,
        route: a.route,
        className: a.className,
        segment: a.segment,
        before: before[i]!.total,
        after: a.total,
        change: a.total - before[i]!.total,
        capped: a.capped,
      }))
      .filter((x) => x.change !== 0 || x.capped)
    const ch = items.map((x) => x.change)
    return {
      dates,
      count: after.length,
      changedCount: ch.filter(Boolean).length,
      cappedCount: items.filter((x) => x.capped).length,
      minChange: ch.length ? Math.min(...ch) : 0,
      maxChange: ch.length ? Math.max(...ch) : 0,
      note: !dates.length
        ? 'Tidak ada tanggal yang cocok'
        : !items.length
          ? 'Tidak ada harga yang berubah'
          : null,
      items: items.slice(0, 60),
    }
  }
  private async move(c: Ctx, from: string, to: string) {
    const r = await one(
      c.trx,
      sql<{
        status: string
        created_by: string
      }>`SELECT status, created_by FROM pricing.rule WHERE id = ${c.params.id} FOR UPDATE`,
    )
    if (!r) throw new RcError('NOT_FOUND')
    if (r.status !== from) throw new RcError('STATE_INVALID')
    if (to !== 'PENDING' && !mayDecide(c, r.created_by)) throw new RcError('SELF_APPROVAL')
    await sql`UPDATE pricing.rule SET status = ${to}, approved_by = ${to === 'APPROVED' ? c.userId : null}, approved_at = CASE WHEN ${to === 'APPROVED'} THEN now() END WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return (await this.rules(c, c.params.id))[0]
  }
  @Post('price-rules/:id/submit')
  @Endpoint({
    op: 'submitPriceRule',
    access: { perm: ['price.draft'] },
    params: idParams,
    body: empty,
    response: Rule,
  })
  submit(@C() c: Ctx) {
    return this.move(c, 'DRAFT', 'PENDING')
  }
  @Post('price-rules/:id/decision')
  @Endpoint({
    op: 'decidePriceRule',
    access: { perm: ['price.approve'] },
    params: idParams,
    body: obj({ approve: z.boolean() }),
    response: Rule,
  })
  decide(@C() c: Ctx<{ approve: boolean }>) {
    return this.move(c, 'PENDING', c.body.approve ? 'APPROVED' : 'REJECTED')
  }
}
