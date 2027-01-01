import { Controller, Get, Inject, Post } from '@nestjs/common'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Db } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  Endpoint,
  idParams,
  obj,
  phone,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { DB, hit } from '../platform/pipeline.js'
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
  maskName,
  PageInfo,
  pageInfo,
  paging,
  range,
} from '../platform/table.js'
import { inScope } from './staff-fleet.js'

export const CATEGORY = {
  SERVICE: 'Pelayanan',
  DELAY: 'Keterlambatan',
  PAYMENT: 'Pembayaran',
  LOST_ITEM: 'Barang tertinggal',
  DRIVER: 'Driver',
  FACILITY: 'Fasilitas bus',
  OTHER: 'Lainnya',
} as const
export const COMPLAINT = {
  NEW: 'Baru',
  IN_PROGRESS: 'Sedang ditangani',
  WAITING_CUSTOMER: 'Menunggu pelapor',
  RESOLVED: 'Selesai',
  CLOSED: 'Ditutup',
} as const
export const last4 = z.string().regex(/^\d{4}$/)
// Kode + 4 angka HP. Maksimal 5 tebakan per kode per jam, dari alamat mana pun.
export async function guessLimit(db: Db, crypto: Crypto, c: Ctx<any>, kind: string, code: string) {
  await hit(db, crypto, `track-${kind}-ip`, c.ip, 20, 3600)
  await hit(db, crypto, `track-${kind}-code`, code, 5, 3600)
}
export const body1000 = z
  .string()
  .trim()
  .min(10)
  .max(1000)
  .regex(/^[^<>\u0000-\u0009\u000b-\u001f]*$/) // baris baru boleh, tag dan karakter kendali tidak
const Public = obj({
  code: z.string(),
  category: z.string(),
  status: z.enum(keysOf(COMPLAINT)),
  statusLabel: z.string(),
  createdAt: at,
  replyBy: at,
  resolvedAt: at.nullable(),
  reporter: z.string(),
  description: z.string(),
  messages: z.array(
    obj({ from: z.enum(['CS', 'REPORTER']), fromLabel: z.string(), body: z.string(), at }),
  ),
})

@Controller('public/v1/complaints')
export class PublicCareController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}
  @Post()
  @Endpoint({
    op: 'createPublicComplaint',
    access: 'public',
    status: 201,
    idempotent: true,
    limit: [30, 3600],
    body: obj({
      category: z.enum(keysOf(CATEGORY)),
      name: text(80, 3),
      phone,
      description: body1000,
      bookingCode: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z0-9]{6,12}$/)
        .optional(),
    }),
    response: obj({ code: z.string(), replyBy: at, message: z.string() }),
  })
  async create(
    @C()
    c: Ctx<{
      category: string
      name: string
      phone: string
      description: string
      bookingCode?: string
    }>,
  ) {
    const b = c.body
    await hit(this.db, this.crypto, 'complaint-phone', b.phone, 5, 86_400)
    const t = b.bookingCode
      ? await one(
          c.trx,
          sql<{
            id: string
          }>`SELECT k.id FROM sales.ticket k JOIN sales.booking x ON x.id = k.booking_id WHERE x.code = ${b.bookingCode} AND x.contact_phone = ${b.phone} ORDER BY k.id LIMIT 1`,
        )
      : undefined
    if (b.bookingCode && !t)
      throw new RcError('BAD_REQUEST', { bookingCode: 'Kode dan nomor HP tidak cocok' })
    const id = (await one(c.trx, sql<{ id: string }>`SELECT gen_random_uuid() AS id`))!.id
    const r = (await one(
      c.trx,
      sql<{
        code: string
        replyBy: string
      }>`INSERT INTO care.complaint (id, ticket_id, category, description, contact_name, contact_enc, contact_hash)
      VALUES (${id}, ${t?.id ?? null}, ${b.category}, ${b.description}, ${b.name}, ${this.crypto.encrypt(`care.complaint.contact:${id}`, b.phone)}, ${this.crypto.hmac('phone', b.phone).toString('base64url')}) RETURNING code, sla_due_at AS "replyBy"`,
    ))!
    return { ...r, message: 'Simpan kode ini untuk melihat balasan.' }
  }
  // Kode salah dan nomor salah dijawab sama, supaya kode tidak bisa ditebak.
  @Post('track')
  @Endpoint({
    op: 'trackComplaint',
    access: 'public',
    readOnly: true,
    body: obj({
      code: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^CMP-[0-9A-F]{10}$/),
      phoneLast4: last4,
    }),
    response: Public,
  })
  async track(@C() c: Ctx<{ code: string; phoneLast4: string }>) {
    await guessLimit(this.db, this.crypto, c, 'complaint', c.body.code)
    const x = await one(
      c.trx,
      sql<{
        id: string
        code: string
        category: keyof typeof CATEGORY
        status: keyof typeof COMPLAINT
        createdAt: string
        replyBy: string
        resolvedAt: string | null
        description: string
        name: string
        enc: Buffer | null
        phone: string | null
      }>`
      SELECT x.id, x.code, x.category, x.status, x.created_at AS "createdAt", x.sla_due_at AS "replyBy", x.resolved_at AS "resolvedAt", x.description, COALESCE(x.contact_name, u.full_name) AS name, x.contact_enc AS enc, u.phone FROM care.complaint x LEFT JOIN iam.app_user u ON u.id = x.customer_id WHERE x.code = ${c.body.code}`,
    )
    const full =
      x && (x.enc ? this.crypto.decrypt(`care.complaint.contact:${x.id}`, x.enc) : x.phone)
    if (!x || !full?.endsWith(c.body.phoneLast4)) throw new RcError('NOT_FOUND')
    const messages = (
      await rows(
        c.trx,
        sql<{
          staff: boolean
          body: string
          at: string
        }>`SELECT COALESCE(u.kind = 'STAFF', false) AS staff, m.body, m.at FROM care.complaint_message m LEFT JOIN iam.app_user u ON u.id = m.author_id WHERE m.complaint_id = ${x.id} AND NOT m.internal ORDER BY m.id`,
      )
    ).map(({ staff, ...m }) => ({
      from: staff ? ('CS' as const) : ('REPORTER' as const),
      fromLabel: staff ? 'Layanan DAMRI' : 'Anda',
      ...m,
    }))
    return {
      code: x.code,
      category: CATEGORY[x.category],
      status: x.status,
      statusLabel: COMPLAINT[x.status],
      createdAt: x.createdAt,
      replyBy: x.replyBy,
      resolvedAt: x.resolvedAt,
      reporter: maskName(x.name),
      description: x.description,
      messages,
    }
  }
}

const SOURCE = { WEB: 'Web', APP: 'Aplikasi penumpang', DRIVER: 'Driver' } as const
const Item = obj({
  source: z.enum(keysOf(SOURCE)),
  sourceLabel: z.string(),
  id: uuid,
  code: z.string(),
  category: z.enum(keysOf(CATEGORY)),
  categoryLabel: z.string(),
  excerpt: z.string(),
  status: z.enum(keysOf(COMPLAINT)),
  statusLabel: z.string(),
  reporter: z.string(),
  branch: z.string().nullable(),
  bookingCode: z.string().nullable(),
  createdAt: at,
  slaDueAt: at,
  overdue: z.boolean(),
  slaLabel: z.string(),
  escalated: z.boolean(),
  assignedTo: z.string().nullable(),
})
export const ComplaintQuery = obj({
  ...range,
  branchId: uuid.optional(),
  status: z.enum(keysOf(COMPLAINT)).optional(),
  category: z.enum(keysOf(CATEGORY)).optional(),
  view: z.enum(['ALL', 'OPEN', 'OVERDUE', 'ESCALATED']).default('OPEN'),
  q: freeText,
  sort: z.enum(['due', 'latest']).default('due'),
  ...paging,
})
export type ComplaintQ = z.infer<typeof ComplaintQuery>
const OVERDUE = sql`(x.first_reply_at IS NULL AND x.sla_due_at < now() AND x.status NOT IN ('RESOLVED','CLOSED'))`
const OPEN = sql`x.status NOT IN ('RESOLVED','CLOSED')`
const SRC = sql`care.complaint x LEFT JOIN iam.app_user u ON u.id = x.customer_id LEFT JOIN iam.app_user a ON a.id = x.assigned_to LEFT JOIN iam.branch b ON b.id = x.branch_id LEFT JOIN sales.ticket k ON k.id = x.ticket_id LEFT JOIN sales.booking bk ON bk.id = k.booking_id`
export async function complaintList(
  c: Ctx<any, any, any>,
  q: Partial<ComplaintQ>,
  scope: string[] | null,
  id?: string,
) {
  const l = q.q && like(q.q)
  const list = await rows(
    c.trx,
    sql<
      Omit<z.infer<typeof Item>, 'categoryLabel' | 'statusLabel' | 'slaLabel' | 'sourceLabel'> & {
        total: number
        replied: boolean
        left: number
      }
    >`SELECT x.source, x.id, x.code, x.category, left(x.description, 140) AS excerpt, x.status, COALESCE(x.contact_name, u.full_name, 'Penumpang') AS reporter, b.name AS branch, bk.code AS "bookingCode",
      x.created_at AS "createdAt", x.sla_due_at AS "slaDueAt", ${OVERDUE} AS overdue, x.escalated_at IS NOT NULL AS escalated, a.full_name AS "assignedTo", x.first_reply_at IS NOT NULL AS replied, floor(abs(extract(epoch FROM x.sla_due_at - now())) / 3600)::int AS left, count(*) OVER ()::int AS total
    FROM ${SRC} WHERE ${inScope('x.branch_id', scope)} AND ${all([
      equals('x.id', id),
      equals('x.branch_id', q.branchId),
      equals('x.status', q.status),
      equals('x.category', q.category),
      between('x.created_at', q),
      q.view === 'OPEN' && OPEN,
      q.view === 'OVERDUE' && OVERDUE,
      q.view === 'ESCALATED' && sql`(x.escalated_at IS NOT NULL AND ${OPEN})`,
      l &&
        sql`(x.code ILIKE ${l} OR x.description ILIKE ${l} OR bk.code ILIKE ${l} OR COALESCE(x.contact_name, u.full_name) ILIKE ${l})`,
    ])}
    ORDER BY ${q.sort === 'latest' ? sql`x.created_at DESC` : sql`(${OPEN}) DESC, (x.first_reply_at IS NULL) DESC, x.sla_due_at`}, x.id ${limit({ page: q.page ?? 1, size: q.size ?? 1 })}`,
  )
  return {
    total: list[0]?.total ?? 0,
    items: list.map(({ total: _, replied, left, ...x }) => ({
      ...x,
      sourceLabel: SOURCE[x.source],
      categoryLabel: CATEGORY[x.category],
      statusLabel: COMPLAINT[x.status],
      slaLabel: ['RESOLVED', 'CLOSED'].includes(x.status)
        ? 'Selesai'
        : replied
          ? 'Sudah dibalas'
          : x.overdue
            ? `Lewat ${left} jam`
            : `Sisa ${left} jam`,
    })),
  }
}
const Detail = obj({
  complaint: Item,
  description: z.string(),
  phoneMasked: z.string(),
  escalation: obj({ at, to: z.string(), note: z.string() }).nullable(),
  messages: z.array(
    obj({
      id: z.int(),
      author: z.string(),
      staff: z.boolean(),
      internal: z.boolean(),
      body: z.string(),
      at,
    }),
  ),
  nextStatuses: z.array(obj({ code: z.string(), label: z.string() })),
  actions: obj({ canReply: z.boolean(), canEscalate: z.boolean() }),
})
const PERMS = ['complaint.manage', 'complaint.escalate']

@Controller('staff/v1/complaints')
export class StaffCareController {
  constructor(@Inject(Crypto) private readonly crypto: Crypto) {}
  private scope(c: Ctx<any, any, any>) {
    return branchScope(c.user, ...PERMS)
  }

  @Post('search')
  @Endpoint({
    op: 'listComplaints',
    access: { perm: PERMS },
    readOnly: true,
    body: ComplaintQuery,
    response: obj({
      openCount: z.int(),
      overdueCount: z.int(),
      escalatedCount: z.int(),
      page: PageInfo,
      branches: Branches,
      items: z.array(Item),
    }),
  })
  async list(@C() c: Ctx<ComplaintQ>) {
    const scope = this.scope(c),
      { total, items } = await complaintList(c, c.body, scope)
    const n = (await one(
      c.trx,
      sql<{
        open: number
        overdue: number
        escalated: number
      }>`SELECT count(*) FILTER (WHERE ${OPEN}) AS open, count(*) FILTER (WHERE ${OVERDUE}) AS overdue, count(*) FILTER (WHERE x.escalated_at IS NOT NULL AND ${OPEN}) AS escalated FROM care.complaint x WHERE ${inScope('x.branch_id', scope)}`,
    ))!
    return {
      openCount: n.open,
      overdueCount: n.overdue,
      escalatedCount: n.escalated,
      page: pageInfo(c.body, total),
      branches: await branchOptions(c.trx, scope),
      items,
    }
  }
  @Get(':id')
  @Endpoint({ op: 'getComplaint', access: { perm: PERMS }, params: idParams, response: Detail })
  async get(@C() c: Ctx<any>) {
    const {
      items: [complaint],
    } = await complaintList(c, {}, this.scope(c), c.params.id)
    if (!complaint) throw new RcError('NOT_FOUND')
    const x = (await one(
      c.trx,
      sql<{
        description: string
        enc: Buffer | null
        phone: string | null
        eat: string | null
        eto: string | null
        enote: string | null
      }>`SELECT x.description, x.contact_enc AS enc, u.phone, x.escalated_at AS eat, e.full_name AS eto, x.escalation_note AS enote FROM care.complaint x LEFT JOIN iam.app_user u ON u.id = x.customer_id LEFT JOIN iam.app_user e ON e.id = x.escalated_to WHERE x.id = ${complaint.id}`,
    ))!
    const full = x.enc
        ? this.crypto.decrypt(`care.complaint.contact:${complaint.id}`, x.enc)
        : x.phone,
      open = !['RESOLVED', 'CLOSED'].includes(complaint.status)
    return {
      complaint,
      description: x.description,
      phoneMasked: full ? `${full.slice(0, 5)}****${full.slice(-3)}` : '-',
      escalation: x.eat ? { at: x.eat, to: x.eto!, note: x.enote! } : null,
      messages: await rows(
        c.trx,
        sql`SELECT m.id, COALESCE(u.full_name, 'Pelapor') AS author, COALESCE(u.kind = 'STAFF', false) AS staff, m.internal, m.body, m.at FROM care.complaint_message m LEFT JOIN iam.app_user u ON u.id = m.author_id WHERE m.complaint_id = ${complaint.id} ORDER BY m.id`,
      ),
      nextStatuses: (
        await rows(
          c.trx,
          sql<{
            s: keyof typeof COMPLAINT
          }>`SELECT to_status AS s FROM core.state_transition WHERE entity = 'complaint' AND from_status = ${complaint.status} ORDER BY 1`,
        )
      ).map(({ s }) => ({ code: s, label: COMPLAINT[s] })),
      actions: {
        canReply: open,
        canEscalate: open && !complaint.escalated && c.user.grants.has('complaint.escalate'),
      },
    }
  }
  private async lock(c: Ctx<any>, ...perms: string[]) {
    const x = await one(
      c.trx,
      sql<{
        id: string
        status: string
        customer_id: string | null
        code: string
        escalated: boolean
      }>`SELECT id, status, customer_id, code, escalated_at IS NOT NULL AS escalated FROM care.complaint x WHERE id = ${c.params.id} AND ${inScope('x.branch_id', branchScope(c.user, ...perms))} FOR UPDATE`,
    )
    if (!x) throw new RcError('NOT_FOUND')
    return x
  }
  @Post(':id/messages')
  @Endpoint({
    op: 'staffReplyComplaint',
    access: { perm: PERMS },
    params: idParams,
    body: obj({
      body: z
        .string()
        .trim()
        .min(2)
        .max(1000)
        .regex(/^[^<>]*$/),
      internal: z.boolean().default(false),
    }),
    response: Detail,
  })
  async reply(@C() c: Ctx<{ body: string; internal: boolean }>) {
    const x = await this.lock(c, ...PERMS)
    if (['RESOLVED', 'CLOSED'].includes(x.status)) throw new RcError('STATE_INVALID')
    await sql`INSERT INTO care.complaint_message (complaint_id, author_id, internal, body) VALUES (${x.id}, ${c.userId}, ${c.body.internal}, ${c.body.body})`.execute(
      c.trx,
    )
    if (!c.body.internal) {
      await sql`UPDATE care.complaint SET status = CASE WHEN status = 'NEW' THEN 'IN_PROGRESS' ELSE status END, assigned_to = COALESCE(assigned_to, ${c.userId}) WHERE id = ${x.id}`.execute(
        c.trx,
      )
      if (x.customer_id)
        await sql`INSERT INTO care.notification (user_id, title, body, link) VALUES (${x.customer_id}, 'Pengaduan dibalas', ${`Ada balasan untuk ${x.code}.`}, ${`/complaints/${x.id}`})`.execute(
          c.trx,
        )
    }
    return this.get(c)
  }
  @Post(':id/status')
  @Endpoint({
    op: 'setComplaintStatus',
    access: { perm: PERMS },
    params: idParams,
    body: obj({ status: z.enum(keysOf(COMPLAINT)) }),
    response: Detail,
  })
  async status(@C() c: Ctx<{ status: string }>) {
    const x = await this.lock(c, ...PERMS)
    if (x.status === c.body.status) throw new RcError('STATE_INVALID')
    await sql`UPDATE care.complaint SET status = ${c.body.status}, assigned_to = COALESCE(assigned_to, ${c.userId}) WHERE id = ${x.id}`.execute(
      c.trx,
    )
    return this.get(c)
  }
  @Post(':id/escalate')
  @Endpoint({
    op: 'escalateComplaint',
    access: { perm: ['complaint.escalate'] },
    params: idParams,
    body: obj({ note: text(200, 5) }),
    response: Detail,
  })
  async escalate(@C() c: Ctx<{ note: string }>) {
    const x = await this.lock(c, 'complaint.escalate')
    if (x.escalated || ['RESOLVED', 'CLOSED'].includes(x.status)) throw new RcError('STATE_INVALID')
    await sql`UPDATE care.complaint SET escalated_at = now(), escalated_to = ${c.userId}, escalation_note = ${c.body.note}, status = CASE WHEN status = 'NEW' THEN 'IN_PROGRESS' ELSE status END WHERE id = ${x.id}`.execute(
      c.trx,
    )
    return this.get(c)
  }
}
