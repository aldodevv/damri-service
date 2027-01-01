// Penggantian biaya driver: driver mengajukan dengan nota, Admin memeriksa, Super Admin mengesahkan dan mencatat pembayaran.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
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
import type { FileOut } from '../platform/pipeline.js'
import { num } from './catalog.js'
import { readPhoto } from './crew.js'
import { inScope } from './staff-fleet.js'

const KIND = {
  TIRE: 'Tambal atau ganti ban',
  TOLL: 'Tol',
  PARKING: 'Parkir',
  FUEL: 'Bahan bakar darurat',
  REPAIR: 'Perbaikan kecil',
  OTHER: 'Lainnya',
} as const
const STATUS = {
  SUBMITTED: 'Menunggu diperiksa',
  CHECKED: 'Menunggu disahkan',
  APPROVED: 'Menunggu dibayar',
  PAID: 'Sudah dibayar',
  REJECTED: 'Ditolak',
} as const
const Expense = obj({
  id: uuid,
  driver: z.string(),
  kind: z.enum(keysOf(KIND)),
  kindLabel: z.string(),
  amount: rupiah,
  note: z.string(),
  at,
  status: z.enum(keysOf(STATUS)),
  statusLabel: z.string(),
  trip: obj({ id: uuid, code: z.string(), route: z.string(), departAt: at }),
  vehicle: z.string().nullable(),
  branch: z.string(),
  checkedBy: z.string().nullable(),
  approvedBy: z.string().nullable(),
  decisionNote: z.string().nullable(),
  transferRef: z.string().nullable(),
  paidAt: at.nullable(),
  simulated: z.boolean(),
  can: obj({ check: z.boolean(), approve: z.boolean(), reject: z.boolean(), pay: z.boolean() }),
})
type Row = Omit<z.infer<typeof Expense>, 'kindLabel' | 'statusLabel' | 'can'> & {
  claimed: string
  checked: string | null
}
const ListQ = obj({
  status: z.enum(keysOf(STATUS)).optional(),
  branchId: uuid.optional(),
  q: freeText,
  ...range,
  ...paging,
})
type Q = z.infer<typeof ListQ>
const Decision = z.discriminatedUnion('action', [
  obj({ action: z.literal('CHECK') }),
  obj({ action: z.literal('APPROVE') }),
  obj({ action: z.literal('REJECT'), note: text(200, 5) }),
  obj({
    action: z.literal('PAY'),
    transferRef: z
      .string()
      .trim()
      .regex(/^[\w./-]{6,40}$/),
  }),
])
const PERM = ['expense.check', 'expense.approve'] as const
const SRC = sql`ops.expense_claim e JOIN ops.trip t ON t.id = e.trip_id JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id JOIN iam.app_user u ON u.id = e.claimed_by LEFT JOIN fleet.vehicle v ON v.id = e.vehicle_id LEFT JOIN iam.app_user k ON k.id = e.checked_by LEFT JOIN iam.app_user a ON a.id = e.approved_by`

@Controller('staff/v1/admin/expenses')
export class StaffExpenseController {
  constructor(@Inject(Crypto) private readonly crypto: Crypto) {}
  private async find(c: Ctx<any, any, any>, where: ReturnType<typeof sql>, tail = sql``) {
    const g = c.user.grants,
      list = await rows(
        c.trx,
        sql<Row>`SELECT e.id, u.full_name AS driver, e.kind, e.amount, e.note, e.claimed_at AS at, e.status, jsonb_build_object('id', t.id, 'code', t.code, 'route', r.name, 'departAt', to_char(t.depart_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) AS trip, v.code AS vehicle, b.name AS branch,
      k.full_name AS "checkedBy", a.full_name AS "approvedBy", e.decision_note AS "decisionNote", e.transfer_ref AS "transferRef", e.paid_at AS "paidAt", t.is_demo AS simulated, e.claimed_by AS claimed, e.checked_by AS checked FROM ${SRC} WHERE ${where} ORDER BY array_position(ARRAY['SUBMITTED','CHECKED','APPROVED','REJECTED','PAID'], e.status), e.claimed_at DESC, e.id ${tail}`,
      )
    return list.map(({ claimed, checked, ...e }): z.infer<typeof Expense> => {
      const notMine = claimed !== c.userId,
        check = notMine && g.has('expense.check') && e.status === 'SUBMITTED',
        approve =
          notMine && g.has('expense.approve') && e.status === 'CHECKED' && mayDecide(c, checked)
      return {
        ...e,
        kindLabel: KIND[e.kind],
        statusLabel: STATUS[e.status],
        can: {
          check,
          approve,
          reject: check || approve,
          pay: g.has('expense.approve') && e.status === 'APPROVED',
        },
      }
    })
  }
  private scope(c: Ctx<any, any, any>) {
    return inScope('r.branch_id', branchScope(c.user, ...PERM))
  }
  private async one(c: Ctx<any, any, any>) {
    const e = (await this.find(c, sql`e.id = ${c.params.id} AND ${this.scope(c)}`))[0]
    if (!e) throw new RcError('NOT_FOUND')
    return e
  }

  @Get()
  @Endpoint({
    op: 'listExpenses',
    access: { perm: PERM },
    query: ListQ,
    response: obj({
      page: PageInfo,
      branches: Branches,
      counts: z.array(
        obj({ code: z.enum(keysOf(STATUS)), label: z.string(), count: z.int(), amount: rupiah }),
      ),
      items: z.array(Expense),
    }),
  })
  async list(@C() c: Ctx<unknown, Q>) {
    const q = c.query,
      l = q.q && like(q.q),
      base = all([
        this.scope(c),
        equals('r.branch_id', q.branchId),
        between('e.claimed_at', q),
        l && sql`(u.full_name ILIKE ${l} OR t.code ILIKE ${l} OR v.code ILIKE ${l})`,
      ])
    const n = await rows(
        c.trx,
        sql<{
          status: keyof typeof STATUS
          n: number
          amount: number
        }>`SELECT e.status, count(*)::int AS n, sum(e.amount)::bigint AS amount FROM ${SRC} WHERE ${base} GROUP BY 1`,
      ),
      counts = keysOf(STATUS).map((code) => {
        const x = n.find((y) => y.status === code)
        return { code, label: STATUS[code], count: x?.n ?? 0, amount: x?.amount ?? 0 }
      })
    return {
      page: pageInfo(
        q,
        counts.filter((x) => !q.status || x.code === q.status).reduce((s, x) => s + x.count, 0),
      ),
      branches: await branchOptions(c.trx, branchScope(c.user, ...PERM)),
      counts,
      items: await this.find(c, all([base, equals('e.status', q.status)]), limit(q)),
    }
  }
  @Get(':id')
  @Endpoint({ op: 'getExpense', access: { perm: PERM }, params: idParams, response: Expense })
  get(@C() c: Ctx) {
    return this.one(c)
  }
  @Get(':id/photo')
  @Endpoint({
    op: 'getExpensePhoto',
    access: { perm: PERM },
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
            photo_id: string
          }>`SELECT e.photo_id FROM ${SRC} WHERE e.id = ${c.params.id} AND ${this.scope(c)}`,
        )
      )?.photo_id,
      'nota',
    )
  }
  @Post(':id/decision')
  @Endpoint({
    op: 'decideExpense',
    access: { perm: PERM },
    params: idParams,
    body: Decision,
    response: Expense,
  })
  async decide(@C() c: Ctx<z.infer<typeof Decision>>) {
    const b = c.body,
      e = await one(
        c.trx,
        sql<{
          id: string
          status: keyof typeof STATUS
          claimed_by: string
          checked_by: string | null
        }>`SELECT e.id, e.status, e.claimed_by, e.checked_by FROM ops.expense_claim e JOIN ops.trip t ON t.id = e.trip_id JOIN network.route r ON r.id = t.route_id WHERE e.id = ${c.params.id} AND ${this.scope(c)} FOR UPDATE OF e`,
      )
    if (!e) throw new RcError('NOT_FOUND')
    const need =
      b.action === 'CHECK' || (b.action === 'REJECT' && e.status === 'SUBMITTED')
        ? 'expense.check'
        : 'expense.approve'
    if (!c.user.grants.has(need)) throw new RcError('FORBIDDEN')
    if (
      e.status !==
      {
        CHECK: 'SUBMITTED',
        APPROVE: 'CHECKED',
        REJECT: e.status === 'CHECKED' ? 'CHECKED' : 'SUBMITTED',
        PAY: 'APPROVED',
      }[b.action]
    )
      throw new RcError('STATE_INVALID')
    if (e.claimed_by === c.userId || (b.action === 'APPROVE' && !mayDecide(c, e.checked_by)))
      throw new RcError('SELF_APPROVAL')
    await (
      b.action === 'CHECK'
        ? sql`UPDATE ops.expense_claim SET status = 'CHECKED', checked_by = ${c.userId}, checked_at = now() WHERE id = ${e.id}`
        : b.action === 'APPROVE'
          ? sql`UPDATE ops.expense_claim SET status = 'APPROVED', approved_by = ${c.userId}, approved_at = now() WHERE id = ${e.id}`
          : b.action === 'PAY'
            ? sql`UPDATE ops.expense_claim SET status = 'PAID', paid_by = ${c.userId}, paid_at = now(), transfer_ref = ${b.transferRef} WHERE id = ${e.id}`
            : need === 'expense.check'
              ? sql`UPDATE ops.expense_claim SET status = 'REJECTED', decision_note = ${b.note}, checked_by = ${c.userId}, checked_at = now() WHERE id = ${e.id}`
              : sql`UPDATE ops.expense_claim SET status = 'REJECTED', decision_note = ${b.note}, approved_by = ${c.userId}, approved_at = now() WHERE id = ${e.id}`
    ).execute(c.trx)
    return this.one(c)
  }
}

@Controller('staff/v1/field/expenses')
export class FieldExpenseController {
  @Get()
  @Endpoint({
    op: 'listMyExpenses',
    access: { perm: ['expense.claim'] },
    response: obj({
      maxAmount: rupiah,
      claimDays: z.int(),
      kinds: Options,
      trips: z.array(obj({ id: uuid, label: z.string(), departAt: at })),
      items: z.array(
        obj({
          id: uuid,
          kindLabel: z.string(),
          amount: rupiah,
          note: z.string(),
          at,
          status: z.enum(keysOf(STATUS)),
          statusLabel: z.string(),
          decisionNote: z.string().nullable(),
        }),
      ),
    }),
  })
  async list(@C() c: Ctx) {
    const claimDays = await num(c.trx, 'expense.claim_days')
    const items = await rows(
      c.trx,
      sql<{
        id: string
        kind: keyof typeof KIND
        amount: number
        note: string
        at: string
        status: keyof typeof STATUS
        decisionNote: string | null
      }>`SELECT id, kind, amount, note, claimed_at AS at, status, decision_note AS "decisionNote" FROM ops.expense_claim WHERE claimed_by = ${c.userId} ORDER BY claimed_at DESC LIMIT 30`,
    )
    return {
      maxAmount: await num(c.trx, 'expense.max_amount'),
      claimDays,
      kinds: options(KIND),
      items: items.map(({ kind, ...e }) => ({
        ...e,
        kindLabel: KIND[kind],
        statusLabel: STATUS[e.status],
      })),
      trips: await rows(
        c.trx,
        sql<{
          id: string
          label: string
          departAt: string
        }>`SELECT t.id, r.name AS label, t.depart_at AS "departAt" FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id JOIN ops.trip t ON t.id = x.trip_id JOIN network.route r ON r.id = t.route_id WHERE w.user_id = ${c.userId} AND x.declined_reason IS NULL AND t.depart_at < now() + interval '2 hours' AND t.arrive_at + make_interval(mins => t.delay_min) > now() - make_interval(days => ${claimDays}::int) ORDER BY (t.status = 'DEPARTED') DESC, t.depart_at DESC LIMIT 20`,
      ),
    }
  }
  @Post()
  @Endpoint({
    op: 'claimExpense',
    access: { perm: ['expense.claim'] },
    status: 201,
    limit: [20, 3600],
    body: obj({
      clientUuid: uuid,
      tripId: uuid,
      kind: z.enum(keysOf(KIND)),
      amount: z.int().min(1000).max(1_000_000_000),
      note: text(200, 3),
      photoKey: z.string().regex(/^[0-9a-f-]{36}\.jpg$/),
    }),
    response: obj({ id: uuid, message: z.string() }),
  })
  async claim(
    @C()
    c: Ctx<{
      clientUuid: string
      tripId: string
      kind: string
      amount: number
      note: string
      photoKey: string
    }>,
  ) {
    const b = c.body,
      old = () =>
        one(
          c.trx,
          sql<{
            id: string
            claimed_by: string
          }>`SELECT id, claimed_by FROM ops.expense_claim WHERE client_uuid = ${b.clientUuid}`,
        )
    if (!(await old()))
      await sql`INSERT INTO ops.expense_claim (client_uuid, trip_id, vehicle_id, claimed_by, kind, amount, note, photo_id) VALUES (${b.clientUuid}, ${b.tripId}, (SELECT vehicle_id FROM ops.trip WHERE id = ${b.tripId}), ${c.userId}, ${b.kind}, ${b.amount}, ${b.note}, ${b.photoKey.slice(0, 36)}) ON CONFLICT (client_uuid) DO NOTHING`.execute(
        c.trx,
      )
    const e = await old()
    if (e?.claimed_by !== c.userId) throw new RcError('IDEMPOTENCY_REUSED')
    return { id: e.id, message: 'Terkirim. Kantor akan memeriksa notanya.' }
  }
}
