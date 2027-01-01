import { Controller, Get, Post, Put } from '@nestjs/common'
import { createHash } from 'node:crypto'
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
import type { FileOut } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'

const STATUS = {
  DRAFT: 'Draf',
  PENDING: 'Menunggu pengesahan',
  APPROVED: 'Disahkan',
  REJECTED: 'Ditolak',
  RETIRED: 'Dihentikan',
} as const
const SHOW = {
  DRAFT: 'Belum tampil',
  PENDING: 'Belum tampil',
  REJECTED: 'Tidak tampil',
  RETIRED: 'Tidak tampil',
  LIVE: 'Tampil di web',
  HIDDEN: 'Kode khusus, tidak tampil',
  SOON: 'Tampil saat mulai berlaku',
  ENDED: 'Masa berlaku habis',
  EMPTY: 'Kuota habis',
} as const
export const SERVICE = {
  INTERCITY: 'Antar Kota',
  AIRPORT: 'Bandara',
  CITY: 'Dalam Kota',
  CROSS_BORDER: 'Lintas Negara',
  TOURISM: 'Pariwisata',
  PIONEER: 'Perintis',
} as const
const keys = <T extends object>(o: T) =>
  Object.keys(o) as [keyof T & string, ...(keyof T & string)[]]
// fungsi untuk menuliskan besar potongan
export const offerOf = (kind: string, value: string | number) =>
  kind === 'PERCENT'
    ? `Diskon ${Number(value).toLocaleString('id-ID')}%`
    : `Potongan Rp${Number(value).toLocaleString('id-ID')}`
const money = z.int().min(1).max(100_000_000)

// PRICE = petugas mengetik harga promonya; potongannya dihitung di sini dan diperiksa ulang oleh database.
const Price = {
  forCharter: z.boolean().default(false),
  service: z.enum(keys(SERVICE)).optional(),
  routeId: uuid.optional(),
  classCode: z.string().max(20).optional(),
  mode: z.enum(['PERCENT', 'AMOUNT', 'PRICE']),
  value: z.number().positive().max(100_000_000),
  maxDiscount: money.optional(),
  originalPrice: money.optional(),
  validFrom: z.iso.date(),
  validTo: z.iso.date(),
  travelFrom: z.iso.date().optional(),
  travelTo: z.iso.date().optional(),
}
type PriceInput = z.infer<z.ZodObject<typeof Price>>
const priceOk = <T extends PriceInput>(b: T, x: z.RefinementCtx) => {
  const bad = (path: keyof PriceInput, message: string) =>
    x.addIssue({ code: 'custom', path: [path], message })
  if (b.forCharter && (b.service || b.routeId || b.classCode || b.travelFrom || b.originalPrice))
    bad('forCharter', 'Promo sewa berlaku untuk semua bus, jadi kosongkan cakupan dan harga asli')
  if (b.validTo < b.validFrom) bad('validTo', 'Tanggal selesai sebelum tanggal mulai')
  if (!!b.travelFrom !== !!b.travelTo)
    bad('travelTo', 'Isi kedua tanggal berangkat, atau kosongkan keduanya')
  if (b.travelFrom && b.travelTo && b.travelTo < b.travelFrom)
    bad('travelTo', 'Tanggal berangkat terbalik')
  if (b.mode === 'PERCENT' ? b.value > 100 : !Number.isInteger(b.value))
    bad('value', b.mode === 'PERCENT' ? 'Persen paling besar 100' : 'Isi rupiah bulat')
  if (b.mode === 'PRICE' && !(b.originalPrice && b.value < b.originalPrice))
    bad('value', 'Harga promo harus di bawah harga asli')
}
const PromoBody = obj({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4,20}$/, 'Kode 4 sampai 20 huruf atau angka, tanpa spasi'),
  title: text(80, 3),
  description: text(300, 10),
  terms: z.array(text(150, 3)).max(6).default([]),
  badge: text(24, 2).optional(),
  ...Price,
  minSpend: z.int().min(0).max(100_000_000).default(0),
  quota: z.int().min(1).max(1_000_000),
  perUser: z.int().min(1).max(100).default(1),
  published: z.boolean().default(true),
  sortOrder: z.int().min(1).max(999).default(100),
}).superRefine((b, x) => {
  priceOk(b, x)
  if (b.originalPrice && b.minSpend > b.originalPrice)
    x.addIssue({
      code: 'custom',
      path: ['minSpend'],
      message: 'Belanja minimum di atas harga asli, jadi harga promo tidak bisa didapat',
    })
})
type PromoInput = z.infer<typeof PromoBody>

const Promo = obj({
  id: uuid,
  code: z.string(),
  title: z.string(),
  description: z.string(),
  terms: z.array(z.string()),
  badge: z.string().nullable(),
  forCharter: z.boolean(),
  service: z.enum(keys(SERVICE)).nullable(),
  routeId: uuid.nullable(),
  classCode: z.string().nullable(),
  scopeLabel: z.string(),
  kind: z.enum(['PERCENT', 'AMOUNT']),
  value: z.number(),
  maxDiscount: rupiah.nullable(),
  minSpend: rupiah,
  originalPrice: rupiah.nullable(),
  promoPrice: rupiah.nullable(),
  savings: rupiah.nullable(),
  percentOff: z.int().nullable(),
  validFrom: z.iso.date(),
  validTo: z.iso.date(),
  travelFrom: z.iso.date().nullable(),
  travelTo: z.iso.date().nullable(),
  quota: z.int(),
  used: z.int(),
  perUser: z.int(),
  published: z.boolean(),
  sortOrder: z.int(),
  hasImage: z.boolean(),
  status: z.enum(keys(STATUS)),
  statusLabel: z.string(),
  show: z.enum(keys(SHOW)),
  showLabel: z.string(),
  createdBy: z.string().nullable(),
  approvedBy: z.string().nullable(),
  approvedAt: at.nullable(),
  decisionNote: z.string().nullable(),
  actions: obj({
    canEdit: z.boolean(),
    canSubmit: z.boolean(),
    canDecide: z.boolean(),
    waitingOther: z.boolean(),
    canStop: z.boolean(),
    canToggle: z.boolean(),
  }),
})
const Options = obj({
  services: z.array(obj({ code: z.string(), label: z.string() })),
  classes: z.array(obj({ code: z.string(), label: z.string() })),
  routes: z.array(obj({ id: uuid, label: z.string(), service: z.string() })),
})
const Preview = obj({
  lowestFare: rupiah.nullable(),
  highestFare: rupiah.nullable(),
  example: z.string().nullable(),
  originalPrice: rupiah.nullable(),
  promoPrice: rupiah.nullable(),
  savings: rupiah.nullable(),
  percentOff: z.int().nullable(),
  problem: z.string().nullable(),
})

const range = (a?: string, b?: string) =>
  a && b ? sql`daterange(${a}::date, ${b}::date, '[]')` : sql`NULL::daterange`
const valid = (a: string, b: string) =>
  sql`tstzrange(${a}::date::timestamp AT TIME ZONE 'Asia/Jakarta', (${b}::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta')`
const rule = (b: PriceInput) =>
  b.mode === 'PRICE'
    ? { kind: 'AMOUNT', value: b.originalPrice! - b.value, cap: null }
    : { kind: b.mode, value: b.value, cap: b.mode === 'PERCENT' ? (b.maxDiscount ?? null) : null }
const values = (b: PromoInput) => {
  const r = rule(b)
  return sql`${b.code}, ${b.title}, ${b.description}, ${b.terms.join('\n')}, ${b.badge ?? null}, ${b.service ?? null}, ${b.routeId ?? null}::uuid, ${b.classCode ?? null}, ${r.kind}, ${r.value}::numeric, ${r.cap}::bigint, ${b.minSpend}, ${b.quota}, ${b.perUser}, ${valid(b.validFrom, b.validTo)}, ${range(b.travelFrom, b.travelTo)}, ${b.originalPrice ?? null}::bigint, ${b.published}, ${b.sortOrder}, ${b.forCharter}`
}
const COLS = sql`code, title, description, terms, badge, service, route_id, class_code, kind, value, max_discount, min_spend, quota, per_user, valid, travel, original_price, published, sort_order, for_charter`

export async function promoImage(trx: Trx, where: ReturnType<typeof sql>): Promise<FileOut> {
  const p = await one(
    trx,
    sql<{
      code: string
      content_type: string
      body: Buffer
    }>`SELECT p.code, i.content_type, i.body FROM pricing.promo_image i JOIN pricing.promo p ON p.id = i.promo_id WHERE ${where}`,
  )
  if (!p) throw new RcError('NOT_FOUND')
  return {
    filename: `promo-${p.code.toLowerCase()}.${p.content_type.slice(6).replace('jpeg', 'jpg')}`,
    contentType: p.content_type,
    body: p.body,
  }
}
const imageOk = (type: string, b: Buffer) =>
  type === 'image/png'
    ? b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : type === 'image/webp'
      ? b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'
      : b.length > 3 && b.readUIntBE(0, 3) === 0xffd8ff

@Controller('staff/v1/promos')
export class StaffPromoController {
  private async list(c: Ctx<any, any, any>, id?: string) {
    type Row = Omit<
      z.infer<typeof Promo>,
      'terms' | 'scopeLabel' | 'statusLabel' | 'showLabel' | 'actions' | 'value'
    > & {
      value: string
      terms: string
      owner: string | null
      route: string | null
      cls: string | null
    }
    const list = await rows(
      c.trx,
      sql<Row>`SELECT p.id, p.code, p.title, p.description, p.terms, p.badge, p.for_charter AS "forCharter", p.service, p.route_id AS "routeId", p.class_code AS "classCode", p.kind, p.value, p.max_discount AS "maxDiscount", p.min_spend AS "minSpend",
        p.original_price AS "originalPrice", p.promo_price AS "promoPrice", p.original_price - p.promo_price AS savings, floor((p.original_price - p.promo_price) * 100.0 / p.original_price)::int AS "percentOff",
        (lower(p.valid) AT TIME ZONE 'Asia/Jakarta')::date AS "validFrom", ((upper(p.valid) - interval '1 second') AT TIME ZONE 'Asia/Jakarta')::date AS "validTo", lower(p.travel) AS "travelFrom", upper(p.travel) - 1 AS "travelTo",
        p.quota, p.used, p.per_user AS "perUser", p.published, p.sort_order AS "sortOrder", p.image_sha384 IS NOT NULL AS "hasImage", p.status,
        CASE WHEN p.status <> 'APPROVED' THEN p.status WHEN now() >= upper(p.valid) THEN 'ENDED' WHEN p.used >= p.quota THEN 'EMPTY' WHEN NOT p.published THEN 'HIDDEN' WHEN now() < lower(p.valid) THEN 'SOON' ELSE 'LIVE' END AS show,
        cu.full_name AS "createdBy", au.full_name AS "approvedBy", p.approved_at AS "approvedAt", p.decision_note AS "decisionNote", p.created_by AS owner, r.name AS route, sc.name AS cls
      FROM pricing.promo p LEFT JOIN iam.app_user cu ON cu.id = p.created_by LEFT JOIN iam.app_user au ON au.id = p.approved_by LEFT JOIN network.route r ON r.id = p.route_id LEFT JOIN fleet.service_class sc ON sc.code = p.class_code
      WHERE ${id ?? null}::uuid IS NULL OR p.id = ${id ?? null}::uuid ORDER BY array_position(ARRAY['PENDING','DRAFT','APPROVED','REJECTED','RETIRED'], p.status), p.sort_order, p.created_at DESC, p.code LIMIT 200`,
    )
    const w = c.user.grants.has('promo.write'),
      a = c.user.grants.has('promo.approve')
    return list.map(({ owner, route, cls, ...p }) => ({
      ...p,
      value: Number(p.value),
      terms: p.terms.split('\n').filter(Boolean),
      statusLabel: STATUS[p.status],
      showLabel: SHOW[p.show],
      scopeLabel: p.forCharter
        ? 'Sewa bus'
        : [
            route ?? (p.service ? `Semua rute ${SERVICE[p.service]}` : 'Semua rute'),
            cls ?? 'semua kelas',
          ].join(', '),
      actions: {
        canEdit: w && (p.status === 'DRAFT' || p.status === 'REJECTED'),
        canSubmit: w && p.status === 'DRAFT',
        canDecide: a && p.status === 'PENDING' && mayDecide(c, owner),
        waitingOther: p.status === 'PENDING' && !(a && mayDecide(c, owner)),
        canStop: w && p.status === 'APPROVED',
        canToggle: w && p.status === 'APPROVED',
      },
    }))
  }
  private async get(c: Ctx<any, any, any>, id: string) {
    const p = (await this.list(c, id))[0]
    if (!p) throw new RcError('NOT_FOUND')
    return p
  }
  private async lock(c: Ctx<any, any, any>, ...from: string[]) {
    const p = await one(
      c.trx,
      sql<{
        status: string
        created_by: string | null
      }>`SELECT status, created_by FROM pricing.promo WHERE id = ${c.params.id} FOR UPDATE`,
    )
    if (!p) throw new RcError('NOT_FOUND')
    if (!from.includes(p.status)) throw new RcError('STATE_INVALID')
    return p
  }

  @Get()
  @Endpoint({
    op: 'listStaffPromos',
    access: { perm: ['promo.write', 'promo.approve'] },
    response: obj({
      canWrite: z.boolean(),
      count: z.int(),
      liveCount: z.int(),
      pendingCount: z.int(),
      draftCount: z.int(),
      endedCount: z.int(),
      items: z.array(Promo),
    }),
  })
  async all(@C() c: Ctx) {
    const items = await this.list(c),
      n = (f: (p: (typeof items)[number]) => boolean) => items.filter(f).length
    return {
      canWrite: c.user.grants.has('promo.write'),
      count: items.length,
      liveCount: n((p) => p.show === 'LIVE'),
      pendingCount: n((p) => p.status === 'PENDING'),
      draftCount: n((p) => p.status === 'DRAFT'),
      endedCount: n((p) => ['ENDED', 'EMPTY', 'RETIRED', 'REJECTED'].includes(p.show)),
      items,
    }
  }
  @Get('options')
  @Endpoint({ op: 'promoOptions', access: { perm: ['promo.write'] }, response: Options })
  async options(@C() c: Ctx) {
    return {
      services: Object.entries(SERVICE).map(([code, label]) => ({ code, label })),
      classes: await rows(
        c.trx,
        sql<{
          code: string
          label: string
        }>`SELECT code, name AS label FROM fleet.service_class ORDER BY rank, name`,
      ),
      routes: await rows(
        c.trx,
        sql<{
          id: string
          label: string
          service: string
        }>`SELECT id, name AS label, service FROM network.route r WHERE active AND EXISTS (SELECT 1 FROM pricing.fare f WHERE f.route_id = r.id AND f.status = 'APPROVED') ORDER BY service, name`,
      ),
    }
  }
  @Post('preview')
  @Endpoint({
    op: 'previewPromo',
    access: { perm: ['promo.write'] },
    readOnly: true,
    limit: [120, 600],
    body: obj(Price).superRefine(priceOk),
    response: Preview,
  })
  async preview(@C() c: Ctx<PriceInput>) {
    const b = c.body,
      r = rule(b)
    const f = await one(
      c.trx,
      sql<{
        lowest: number
        highest: number
        example: string
      }>`SELECT x.lowest, x.highest, a.name || ' - ' || z.name || ', ' || sc.name AS example
      FROM pricing.promo_reference(${b.service ?? null}, ${b.routeId ?? null}::uuid, ${b.classCode ?? null}, ${b.travelFrom && b.travelTo ? range(b.travelFrom, b.travelTo) : range(b.validFrom, b.validTo)}) x
      JOIN network.stop a ON a.id = x.from_stop JOIN network.stop z ON z.id = x.to_stop JOIN fleet.service_class sc ON sc.code = x.class_code`,
    )
    const price = b.originalPrice
      ? (await one(
          c.trx,
          sql<{
            off: number
            pct: number
          }>`SELECT d AS off, floor(d * 100.0 / ${b.originalPrice}::bigint)::int AS pct FROM pricing.promo_discount(${r.kind}, ${r.value}::numeric, ${r.cap}::bigint, ${b.originalPrice}::bigint) d`,
        ))!
      : null
    const promoPrice = price ? b.originalPrice! - price.off : null
    return {
      lowestFare: f?.lowest ?? null,
      highestFare: f?.highest ?? null,
      example: f?.example ?? null,
      originalPrice: b.originalPrice ?? null,
      promoPrice,
      savings: price?.off ?? null,
      percentOff: price?.pct ?? null,
      problem: !f
        ? 'Belum ada tarif sah untuk pilihan ini'
        : b.originalPrice && b.originalPrice > f.highest
          ? 'Harga asli lebih tinggi dari tarif yang sah'
          : promoPrice !== null && promoPrice <= 0
            ? 'Harga promo harus di atas nol'
            : null,
    }
  }
  @Post()
  @Endpoint({
    op: 'draftPromo',
    access: { perm: ['promo.write'] },
    status: 201,
    idempotent: true,
    body: PromoBody,
    response: Promo,
  })
  async draft(@C() c: Ctx<PromoInput>) {
    return this.get(
      c,
      (await one(
        c.trx,
        sql<{
          id: string
        }>`INSERT INTO pricing.promo (${COLS}, created_by) VALUES (${values(c.body)}, ${c.userId}) RETURNING id`,
      ))!.id,
    )
  }
  @Get(':id')
  @Endpoint({
    op: 'getStaffPromo',
    access: { perm: ['promo.write', 'promo.approve'] },
    params: idParams,
    response: Promo,
  })
  one(@C() c: Ctx) {
    return this.get(c, c.params.id)
  }
  // Promo yang ditolak kembali menjadi draf saat diperbaiki.
  @Put(':id')
  @Endpoint({
    op: 'updatePromo',
    access: { perm: ['promo.write'] },
    params: idParams,
    body: PromoBody,
    response: Promo,
  })
  async update(@C() c: Ctx<PromoInput>) {
    await this.lock(c, 'DRAFT', 'REJECTED')
    await sql`UPDATE pricing.promo SET (${COLS}, status, decision_note, approved_by, approved_at, created_by) = ROW(${values(c.body)}, 'DRAFT', NULL, NULL, NULL, ${c.userId}) WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return this.get(c, c.params.id)
  }
  @Post(':id/submit')
  @Endpoint({
    op: 'submitPromo',
    access: { perm: ['promo.write'] },
    params: idParams,
    body: empty,
    response: Promo,
  })
  async submit(@C() c: Ctx) {
    await this.lock(c, 'DRAFT')
    if (
      await one(
        c.trx,
        sql`SELECT 1 AS x FROM pricing.promo WHERE id = ${c.params.id} AND upper(valid) <= now()`,
      )
    )
      throw new RcError('BAD_REQUEST', { validTo: 'Masa berlaku promo sudah lewat' })
    await sql`UPDATE pricing.promo SET status = 'PENDING' WHERE id = ${c.params.id}`.execute(c.trx)
    return this.get(c, c.params.id)
  }
  @Post(':id/decision')
  @Endpoint({
    op: 'decidePromo',
    access: { perm: ['promo.approve'] },
    params: idParams,
    body: obj({ approve: z.boolean(), note: text(300, 3).optional() }).refine(
      (b) => b.approve || !!b.note,
      { path: ['note'], message: 'Tulis alasan penolakan' },
    ),
    response: Promo,
  })
  async decide(@C() c: Ctx<{ approve: boolean; note?: string }>) {
    const p = await this.lock(c, 'PENDING')
    if (!mayDecide(c, p.created_by)) throw new RcError('SELF_APPROVAL')
    await sql`UPDATE pricing.promo SET status = ${c.body.approve ? 'APPROVED' : 'REJECTED'}, approved_by = ${c.body.approve ? c.userId : null}, approved_at = CASE WHEN ${c.body.approve} THEN now() END, decision_note = ${c.body.note ?? null} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return this.get(c, c.params.id)
  }
  @Post(':id/stop')
  @Endpoint({
    op: 'stopPromo',
    access: { perm: ['promo.write'] },
    params: idParams,
    body: obj({ reason: text(300, 3) }),
    response: Promo,
  })
  async stop(@C() c: Ctx<{ reason: string }>) {
    await this.lock(c, 'APPROVED')
    await sql`UPDATE pricing.promo SET status = 'RETIRED', decision_note = ${c.body.reason} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return this.get(c, c.params.id)
  }
  @Post(':id/visibility')
  @Endpoint({
    op: 'setPromoVisibility',
    access: { perm: ['promo.write'] },
    params: idParams,
    body: obj({ published: z.boolean() }),
    response: Promo,
  })
  async visibility(@C() c: Ctx<{ published: boolean }>) {
    await this.lock(c, 'APPROVED')
    await sql`UPDATE pricing.promo SET published = ${c.body.published} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return this.get(c, c.params.id)
  }
  @Post(':id/image')
  @Endpoint({
    op: 'uploadPromoImage',
    access: { perm: ['promo.write'] },
    status: 201,
    limit: [60, 3600],
    params: idParams,
    body: obj({
      contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
      dataBase64: z.base64().min(16).max(2_700_000),
    }),
    response: obj({ sha384: z.string() }),
  })
  async image(@C() c: Ctx<{ contentType: string; dataBase64: string }>) {
    await this.lock(c, 'DRAFT')
    const b = Buffer.from(c.body.dataBase64, 'base64')
    if (b.length > 2_000_000 || !imageOk(c.body.contentType, b))
      throw new RcError('BAD_REQUEST', {
        dataBase64: 'Gambar harus JPEG, PNG, atau WebP, paling besar 2 MB',
      })
    await sql`INSERT INTO pricing.promo_image (promo_id, content_type, body, uploaded_by) VALUES (${c.params.id}, ${c.body.contentType}, ${b}, ${c.userId}) ON CONFLICT (promo_id) DO UPDATE SET content_type = EXCLUDED.content_type, body = EXCLUDED.body, uploaded_by = EXCLUDED.uploaded_by, created_at = now()`.execute(
      c.trx,
    )
    return { sha384: createHash('sha384').update(b).digest('hex') }
  }
  @Get(':id/image')
  @Endpoint({
    op: 'getStaffPromoImage',
    access: { perm: ['promo.write', 'promo.approve'] },
    params: idParams,
    raw: 'file',
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  photo(@C() c: Ctx) {
    return promoImage(c.trx, sql`p.id = ${c.params.id}`)
  }
}
