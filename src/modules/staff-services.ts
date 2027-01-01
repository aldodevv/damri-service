// Yang bisa diubah petugas tanpa membuat ulang aplikasi: cara bayar, layanan tambahan, dan tarif sewa.
import { Controller, Get, Post, Put } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
  C,
  Endpoint,
  idParams,
  obj,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import { keysOf } from '../platform/table.js'
import { SERVICE } from './staff-promo.js'

type AnyCtx = Ctx<any, any, any>
const Method = obj({
  code: z.string(),
  label: z.string(),
  active: z.boolean(),
  note: z.string().nullable(),
  updatedAt: at,
  updatedBy: z.string().nullable(),
})
const KIND = {
  MEAL: 'Makanan',
  BAGGAGE: 'Bagasi',
  INSURANCE: 'Asuransi',
  FLEX: 'Tiket fleksibel',
  OTHER: 'Lainnya',
} as const
const Addon = obj({
  id: uuid,
  code: z.string(),
  name: z.string(),
  description: z.string(),
  kind: z.string(),
  kindLabel: z.string(),
  price: rupiah,
  unit: z.string(),
  maxPerPassenger: z.int(),
  services: z.array(z.enum(keysOf(SERVICE))).nullable(),
  active: z.boolean(),
  soldLast30Days: z.int(),
})
const AddonBody = obj({
  name: text(60, 3),
  description: text(200, 0).default(''),
  kind: z.enum(keysOf(KIND)),
  price: z.int().min(0).max(10_000_000),
  unit: text(20, 2),
  maxPerPassenger: z.int().min(1).max(50),
  services: z
    .array(z.enum(keysOf(SERVICE)))
    .min(1)
    .max(6)
    .nullable(),
  active: z.boolean(),
})
type AddonInput = z.infer<typeof AddonBody>
const Rate = obj({
  typeCode: z.string(),
  name: z.string(),
  capacity: z.int(),
  seatDay: rupiah,
  busDay: rupiah,
  active: z.boolean(),
  updatedAt: at,
  updatedBy: z.string().nullable(),
})

@Controller('staff/v1/services')
export class StaffServicesController {
  private methods(c: AnyCtx) {
    return rows(
      c.trx,
      sql`SELECT m.code, m.label, m.active, m.note, m.updated_at AS "updatedAt", u.full_name AS "updatedBy" FROM sales.payment_method m LEFT JOIN iam.app_user u ON u.id = m.updated_by ORDER BY m.sort_order`,
    )
  }
  @Get('payment-methods')
  @Endpoint({
    op: 'listPaymentMethods',
    access: { perm: ['payment.manage'] },
    response: z.array(Method),
  })
  listMethods(@C() c: Ctx) {
    return this.methods(c)
  }
  @Put('payment-methods/:code')
  @Endpoint({
    op: 'updatePaymentMethod',
    access: { perm: ['payment.manage'] },
    params: obj({ code: z.string().regex(/^[A-Z]{2,12}$/) }),
    body: obj({ active: z.boolean(), note: text(120, 3).optional() }),
    response: z.array(Method),
  })
  async updateMethod(@C() c: Ctx<{ active: boolean; note?: string }, unknown, { code: string }>) {
    const done = await one(
      c.trx,
      sql`UPDATE sales.payment_method SET active = ${c.body.active}, note = ${c.body.active ? null : (c.body.note ?? null)}, updated_at = now(), updated_by = ${c.userId} WHERE code = ${c.params.code} RETURNING code`,
    )
    if (!done) throw new RcError('NOT_FOUND')
    return this.methods(c)
  }

  private async addons(c: AnyCtx, id?: string) {
    const list = await rows(
      c.trx,
      sql<Omit<z.infer<typeof Addon>, 'kindLabel'>>`
        SELECT a.id, a.code, a.name, a.description, a.kind, a.price, a.unit, a.max_per_ticket AS "maxPerPassenger", a.services, a.active,
          (SELECT COALESCE(sum(x.qty), 0)::int FROM sales.ticket_addon x JOIN sales.ticket k ON k.id = x.ticket_id JOIN sales.booking b ON b.id = k.booking_id WHERE x.addon_id = a.id AND b.status = 'PAID' AND b.created_at > now() - interval '30 days') AS "soldLast30Days"
        FROM pricing.addon a WHERE ${id ?? null}::uuid IS NULL OR a.id = ${id ?? null}::uuid ORDER BY a.active DESC, a.kind, a.name`,
    )
    return list.map((x) => ({
      ...x,
      kindLabel: (KIND as Record<string, string>)[x.kind] ?? x.kind,
    }))
  }
  @Get('addons')
  @Endpoint({ op: 'listAddons', access: { perm: ['addon.manage'] }, response: z.array(Addon) })
  listAddons(@C() c: Ctx) {
    return this.addons(c)
  }
  @Post('addons')
  @Endpoint({
    op: 'createAddon',
    access: { perm: ['addon.manage'] },
    status: 201,
    body: AddonBody.extend({ code: z.string().regex(/^[A-Z0-9_]{2,20}$/) }),
    response: Addon,
  })
  async createAddon(@C() c: Ctx<AddonInput & { code: string }>) {
    const b = c.body
    this.mayPrice(c)
    const row = (await one(
      c.trx,
      sql<{
        id: string
      }>`INSERT INTO pricing.addon (code, name, description, kind, price, unit, max_per_ticket, services, active)
        VALUES (${b.code}, ${b.name}, ${b.description}, ${b.kind}, ${b.price}, ${b.unit}, ${b.maxPerPassenger}, ${b.services}::text[], ${b.active}) RETURNING id`,
    ))!
    return (await this.addons(c, row.id))[0]
  }
  // fungsi untuk mengubah layanan; tiket yang sudah dibeli tetap memakai harga saat dibeli
  @Put('addons/:id')
  @Endpoint({
    op: 'updateAddon',
    access: { perm: ['addon.manage'] },
    params: idParams,
    body: AddonBody,
    response: Addon,
  })
  async updateAddon(@C() c: Ctx<AddonInput>) {
    const b = c.body
    const old = await one(
      c.trx,
      sql<{ price: number }>`SELECT price FROM pricing.addon WHERE id = ${c.params.id} FOR UPDATE`,
    )
    if (!old) throw new RcError('NOT_FOUND')
    if (old.price !== b.price) this.mayPrice(c)
    await sql`UPDATE pricing.addon SET name = ${b.name}, description = ${b.description}, kind = ${b.kind}, price = ${b.price}, unit = ${b.unit},
      max_per_ticket = ${b.maxPerPassenger}, services = ${b.services}::text[], active = ${b.active} WHERE id = ${c.params.id}`.execute(
      c.trx,
    )
    return (await this.addons(c, c.params.id))[0]
  }
  // Harga hanya boleh ditentukan pemegang izin pengesahan harga.
  private mayPrice(c: AnyCtx) {
    if (!c.user.grants.has('price.approve')) throw new RcError('FORBIDDEN')
  }

  private rates(c: AnyCtx) {
    return rows(
      c.trx,
      sql`SELECT r.type_code AS "typeCode", y.name, y.capacity, r.seat_day AS "seatDay", r.seat_day * y.capacity AS "busDay", r.active, r.updated_at AS "updatedAt", u.full_name AS "updatedBy"
        FROM charter.rate r JOIN fleet.vehicle_type y ON y.code = r.type_code LEFT JOIN iam.app_user u ON u.id = r.updated_by ORDER BY y.capacity DESC`,
    )
  }
  @Get('charter-rates')
  @Endpoint({
    op: 'listCharterRates',
    access: { perm: ['charter.manage'] },
    response: z.array(Rate),
  })
  listRates(@C() c: Ctx) {
    return this.rates(c)
  }
  @Put('charter-rates/:code')
  @Endpoint({
    op: 'updateCharterRate',
    access: { perm: ['price.approve'] },
    params: obj({ code: z.string().regex(/^[A-Z_]{2,30}$/) }),
    body: obj({ seatDay: z.int().min(1000).max(10_000_000), active: z.boolean() }),
    response: z.array(Rate),
  })
  async updateRate(@C() c: Ctx<{ seatDay: number; active: boolean }, unknown, { code: string }>) {
    const done = await one(
      c.trx,
      sql`UPDATE charter.rate SET seat_day = ${c.body.seatDay}, active = ${c.body.active}, updated_at = now(), updated_by = ${c.userId} WHERE type_code = ${c.params.code} RETURNING type_code`,
    )
    if (!done) throw new RcError('NOT_FOUND')
    return this.rates(c)
  }
}
