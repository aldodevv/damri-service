import { Controller, Get } from '@nestjs/common'
import { z } from 'zod'
import { rows, sql } from '../platform/db.js'
import { at, C, Endpoint, idParams, obj, rupiah, uuid, type Ctx } from '../platform/endpoint.js'
import type { FileOut } from '../platform/pipeline.js'
import { offerOf, promoImage, SERVICE } from './staff-promo.js'

@Controller('public/v1')
export class ContentController {
  @Get('counters')
  @Endpoint({
    op: 'listCounters',
    access: 'public',
    response: obj({
      count: z.int(),
      cities: z.array(z.string()),
      items: z.array(
        obj({
          id: uuid,
          city: z.string(),
          name: z.string(),
          address: z.string(),
          verified: z.boolean(),
        }),
      ),
    }),
  })
  async counters(@C() c: Ctx) {
    const items = await rows(
      c.trx,
      sql<{
        city: string
      }>`SELECT id, city, name, address, verified_at IS NOT NULL AS verified FROM network.counter WHERE active ORDER BY city, name`,
    )
    return { count: items.length, cities: [...new Set(items.map((i) => i.city))], items }
  }
  @Get('promos')
  @Endpoint({
    op: 'listPromos',
    access: 'public',
    response: z.array(
      obj({
        id: uuid,
        code: z.string(),
        title: z.string(),
        description: z.string(),
        terms: z.array(z.string()),
        badge: z.string().nullable(),
        forCharter: z.boolean(),
        service: z.string().nullable(),
        scopeLabel: z.string(),
        originalPrice: rupiah.nullable(),
        promoPrice: rupiah.nullable(),
        savings: rupiah.nullable(),
        percentOff: z.int().nullable(),
        offerLabel: z.string(),
        example: z.string().nullable(),
        minSpend: rupiah,
        maxDiscount: rupiah.nullable(),
        validFrom: at,
        validUntil: at,
        travelFrom: z.iso.date().nullable(),
        travelTo: z.iso.date().nullable(),
        hasImage: z.boolean(),
        search: obj({
          fromId: z.string(),
          fromName: z.string(),
          toId: z.string(),
          toName: z.string(),
        }).nullable(),
        simulated: z.boolean(),
      }),
    ),
  })
  async promos(@C() c: Ctx) {
    type Row = {
      forCharter: boolean
      service: keyof typeof SERVICE | null
      route: string | null
      cls: string | null
      terms: string
      kind: string
      value: string
      from: string | null
      to: string | null
      fromName: string
      toName: string
      exampleClass: string
      originalPrice: number | null
      code: string
    }
    const list = await rows(
      c.trx,
      sql<Row>`SELECT p.id, p.code, p.title, p.description, p.terms, p.badge, p.for_charter AS "forCharter", p.service, r.name AS route, sc.name AS cls, p.kind, p.value, p.original_price AS "originalPrice", p.promo_price AS "promoPrice", p.original_price - p.promo_price AS savings,
        floor((p.original_price - p.promo_price) * 100.0 / p.original_price)::int AS "percentOff", p.min_spend AS "minSpend", p.max_discount AS "maxDiscount", lower(p.valid) AS "validFrom", upper(p.valid) - interval '1 second' AS "validUntil",
        lower(p.travel) AS "travelFrom", upper(p.travel) - 1 AS "travelTo", p.image_sha384 IS NOT NULL AS "hasImage", p.code LIKE 'DEMO%' AS simulated, x.*
      FROM pricing.promo p LEFT JOIN network.route r ON r.id = p.route_id LEFT JOIN fleet.service_class sc ON sc.code = p.class_code
      LEFT JOIN LATERAL (SELECT 'S:' || a.code AS "from", a.name AS "fromName", 'S:' || z.code AS "to", z.name AS "toName", k.name AS "exampleClass" FROM pricing.promo_reference(p.service, p.route_id, p.class_code, COALESCE(p.travel, daterange(current_date, current_date, '[]'))) f
        JOIN network.stop a ON a.id = f.from_stop JOIN network.stop z ON z.id = f.to_stop JOIN fleet.service_class k ON k.code = f.class_code) x ON NOT p.for_charter
      WHERE p.active AND p.published AND p.valid @> now() AND p.used < p.quota ORDER BY p.sort_order, upper(p.valid), p.code LIMIT 20`,
    )
    return list.map(
      ({ route, cls, kind, value, from, to, fromName, toName, exampleClass, terms, ...p }) => ({
        ...p,
        terms: terms.split('\n').filter(Boolean),
        scopeLabel: p.forCharter
          ? 'Sewa bus'
          : [
              route ?? (p.service ? `Semua rute ${SERVICE[p.service]}` : 'Semua rute'),
              cls ?? 'semua kelas',
            ].join(', '),
        offerLabel: offerOf(kind, value),
        example:
          p.originalPrice !== null && from
            ? `Contoh 1 tiket ${fromName} - ${toName}, ${exampleClass}`
            : null,
        search: from && to ? { fromId: from, fromName, toId: to, toName } : null,
      }),
    )
  }
  @Get('promos/:id/image')
  @Endpoint({
    op: 'getPromoImage',
    access: 'public',
    params: idParams,
    raw: 'file',
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  promoImage(@C() c: Ctx) {
    return promoImage(
      c.trx,
      sql`p.id = ${c.params.id} AND p.active AND p.published AND p.valid @> now()`,
    )
  }
  @Get('routes')
  @Endpoint({
    op: 'listRoutes',
    access: 'public',
    response: z.array(
      obj({
        fromId: z.string(),
        fromName: z.string(),
        toId: z.string(),
        toName: z.string(),
        service: z.string(),
        lowestPrice: rupiah,
        nextDate: z.iso.date(),
      }),
    ),
  })
  routes(@C() c: Ctx) {
    return rows(
      c.trx,
      sql`SELECT * FROM (SELECT DISTINCT ON (sa.id, sb.id) 'S:' || sa.code AS "fromId", sa.name AS "fromName", 'S:' || sb.code AS "toId", sb.name AS "toName", r.service, q.p AS "lowestPrice",
        min((t.depart_at + make_interval(mins => a.offset_min)) AT TIME ZONE sa.timezone) OVER (PARTITION BY sa.id, sb.id)::date AS "nextDate"
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id AND r.active JOIN ops.trip_stop a ON a.trip_id = t.id AND a.pickup AND t.group_id IS NULL JOIN ops.trip_stop b ON b.trip_id = t.id AND b.seq > a.seq AND b.dropoff
      JOIN network.stop sa ON sa.id = a.stop_id JOIN network.stop sb ON sb.id = b.stop_id CROSS JOIN LATERAL (SELECT pricing.try_total(t.id, a.seq, b.seq) AS p) q
      WHERE t.status = 'SCHEDULED' AND t.depart_at > now() AND t.service_date <= current_date + 7 AND q.p IS NOT NULL ORDER BY sa.id, sb.id, q.p) x ORDER BY x."lowestPrice" DESC LIMIT 12`,
    )
  }
}
