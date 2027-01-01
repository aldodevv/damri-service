// Panduan sebelum memilih kursi: garis rute, layanan tambahan, promo yang bisa dipakai, dan halte terdekat.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import { at, C, Endpoint, idParams, obj, rupiah, uuid, type Ctx } from '../platform/endpoint.js'
import { keysOf, SERVICES } from '../platform/table.js'
import { CatalogService, num, PassengerPick, PROMO_MSG, Segment } from './catalog.js'
import { distanceKm } from './place-search.js'
import { offerOf } from './staff-promo.js'

const ROLE = {
  BEFORE: 'Sebelum naik',
  FROM: 'Naik di sini',
  BETWEEN: 'Dilewati',
  TO: 'Turun di sini',
  AFTER: 'Setelah turun',
} as const
const KIND = {
  TERMINAL: 'Terminal',
  POOL: 'Pool DAMRI',
  STATION: 'Stasiun',
  AIRPORT: 'Bandara',
  REST_AREA: 'Tempat istirahat',
  PORT: 'Pelabuhan',
  BORDER: 'Perbatasan',
  STOP: 'Halte',
} as const
const BLUE = '#00489A'
export const LatLng = obj({ lat: z.number().min(-12).max(8), lng: z.number().min(94).max(142) })
export const kmText = (km: number) =>
  km < 1 ? `${Math.max(100, Math.round(km * 10) * 100)} m` : `${Math.round(km)} km`

const Stop = obj({
  seq: z.int(),
  name: z.string(),
  city: z.string(),
  kind: z.enum(keysOf(KIND)),
  kindLabel: z.string(),
  landmark: z.string().nullable(),
  at,
  timezone: z.string(),
  role: z.enum(keysOf(ROLE)),
  roleLabel: z.string(),
  pickup: z.boolean(),
  dropoff: z.boolean(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  transfers: z.array(z.string()),
})
const Near = obj({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  distanceKm: z.number(),
  distanceLabel: z.string(),
  routes: z.int(),
  routesLabel: z.string(),
})

@Controller('public/v1')
export class TripGuideController {
  constructor(@Inject(CatalogService) private readonly catalog: CatalogService) {}

  // fungsi untuk menampilkan semua halte perjalanan ini dari awal sampai akhir, beserta rute lain yang singgah
  @Get('trips/:id/stops')
  @Endpoint({
    op: 'getTripStops',
    access: 'public',
    params: idParams,
    query: Segment,
    response: obj({
      tripId: uuid,
      route: z.string(),
      serviceLabel: z.string(),
      color: z.string(),
      durationMinutes: z.int(),
      stopsBetween: z.int(),
      items: z.array(Stop),
    }),
  })
  async stops(@C() c: Ctx<unknown, { fromSeq: number; toSeq: number }>) {
    const { fromSeq, toSeq } = c.query
    const card = await this.catalog.card(c.trx, c.params.id, fromSeq, toSeq)
    const head = (await one(
      c.trx,
      sql<{ route: string; color: string }>`
        SELECT r.name AS route, COALESCE(h.color, ${BLUE}) AS color FROM ops.trip t JOIN network.route r ON r.id = t.route_id
        LEFT JOIN network.route_path h ON h.route_id = r.id WHERE t.id = ${c.params.id}`,
    ))!
    const list = await rows(
      c.trx,
      sql<Omit<z.infer<typeof Stop>, 'role' | 'roleLabel' | 'kindLabel'>>`
        SELECT x.seq, s.name, s.city, s.kind, s.landmark, t.depart_at + make_interval(mins => x.offset_min + t.delay_min) AS at, s.timezone, x.pickup, x.dropoff, s.lat, s.lng,
          ARRAY(SELECT DISTINCT o.name FROM network.route_stop y JOIN network.route o ON o.id = y.route_id AND o.active WHERE y.stop_id = s.id AND o.id <> t.route_id ORDER BY 1 LIMIT 4) AS transfers
        FROM ops.trip t JOIN ops.trip_stop x ON x.trip_id = t.id AND NOT x.skipped JOIN network.stop s ON s.id = x.stop_id WHERE t.id = ${c.params.id} ORDER BY x.seq`,
    )
    const role = (seq: number): keyof typeof ROLE =>
      seq < fromSeq
        ? 'BEFORE'
        : seq === fromSeq
          ? 'FROM'
          : seq < toSeq
            ? 'BETWEEN'
            : seq === toSeq
              ? 'TO'
              : 'AFTER'
    return {
      tripId: card.id,
      ...head,
      serviceLabel: SERVICES[card.service as keyof typeof SERVICES],
      durationMinutes: card.durationMinutes,
      stopsBetween: list.filter((x) => role(x.seq) === 'BETWEEN').length,
      items: list.map((x) => ({
        ...x,
        kindLabel: KIND[x.kind],
        role: role(x.seq),
        roleLabel: ROLE[role(x.seq)],
      })),
    }
  }

  // fungsi untuk memberi layanan tambahan yang benar-benar tersedia di perjalanan ini
  @Get('trips/:id/addons')
  @Endpoint({
    op: 'listTripAddons',
    access: 'public',
    params: idParams,
    response: z.array(
      obj({
        code: z.string(),
        name: z.string(),
        description: z.string(),
        kind: z.string(),
        unit: z.string(),
        price: rupiah,
        maxPerPassenger: z.int(),
        stockLeft: z.int().nullable(),
        available: z.boolean(),
      }),
    ),
  })
  addons(@C() c: Ctx) {
    return rows(
      c.trx,
      sql`SELECT a.code, a.name, a.description, a.kind, a.unit, a.price, a.max_per_ticket AS "maxPerPassenger", s.qty - s.sold AS "stockLeft", COALESCE(s.qty > s.sold, true) AS available
        FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN pricing.addon a ON a.active AND (a.services IS NULL OR r.service = ANY (a.services))
        LEFT JOIN pricing.addon_stock s ON s.addon_id = a.id AND s.trip_id = t.id WHERE t.id = ${c.params.id} ORDER BY a.kind, a.name`,
    )
  }

  // Koordinat dikirim di isi permintaan, bukan di alamat, dan tidak disimpan.
  @Post('stops/near')
  @Endpoint({
    op: 'listNearbyStops',
    access: 'public',
    readOnly: true,
    limit: [60, 600],
    body: LatLng,
    response: obj({ items: z.array(Near), message: z.string().nullable() }),
  })
  async near(@C() c: Ctx<z.infer<typeof LatLng>>) {
    const max = await num(c.trx, 'nearby.max_km')
    const list = await rows(
      c.trx,
      sql<{ id: string; name: string; city: string; lat: number; lng: number; routes: number }>`
        SELECT 'S:' || s.code AS id, s.name, s.city, s.lat, s.lng, count(DISTINCT t.route_id)::int AS routes
        FROM ops.trip t JOIN ops.trip_stop x ON x.trip_id = t.id AND x.pickup AND NOT x.skipped JOIN network.stop s ON s.id = x.stop_id AND s.lat IS NOT NULL AND s.lng IS NOT NULL
        WHERE t.status = 'SCHEDULED' AND t.group_id IS NULL AND t.depart_at > now() AND t.service_date <= current_date + 14
          AND EXISTS (SELECT 1 FROM ops.trip_stop z WHERE z.trip_id = t.id AND z.seq > x.seq AND z.dropoff) GROUP BY s.id`,
    )
    const items = list
      .map(({ lat, lng, ...x }) => ({ ...x, km: distanceKm(c.body, { lat, lng }) }))
      .filter((x) => x.km <= max)
      .sort((a, b) => a.km - b.km)
      .slice(0, 5)
      .map(({ km, ...x }) => ({
        ...x,
        distanceKm: Math.round(km * 10) / 10,
        distanceLabel: kmText(km),
        routesLabel: `${x.routes} rute bus`,
      }))
    return { items, message: items.length ? null : `Belum ada halte DAMRI dalam ${max} km` }
  }
}

const TripPromo = obj({
  code: z.string(),
  title: z.string(),
  offerLabel: z.string(),
  usable: z.boolean(),
  message: z.string(),
  discount: rupiah,
  total: rupiah,
  best: z.boolean(),
  validUntil: at,
})
const PickBody = obj({
  fromSeq: z.int().min(1),
  toSeq: z.int().min(2),
  passengers: z.array(PassengerPick).min(1).max(20),
})

@Controller('customer/v1')
export class CustomerPromoController {
  constructor(@Inject(CatalogService) private readonly catalog: CatalogService) {}

  // fungsi untuk menghitung semua promo pada pesanan ini, jadi penumpang tinggal memilih tanpa menghafal kode
  @Post('trips/:id/promos')
  @Endpoint({
    op: 'listTripPromos',
    access: { self: true },
    readOnly: true,
    params: idParams,
    body: PickBody,
    response: obj({ items: z.array(TripPromo) }),
  })
  async forTrip(@C() c: Ctx<z.infer<typeof PickBody>>) {
    const { quote } = await this.catalog.price(c.trx, { tripId: c.params.id, ...c.body })
    const spend = quote.fareTotal + quote.addonTotal
    const list = await rows(
      c.trx,
      sql<{
        code: string
        title: string
        kind: string
        value: string
        validUntil: string
        ok: boolean
        discount: number
        reason: string | null
      }>`SELECT p.code, p.title, p.kind, p.value, upper(p.valid) - interval '1 second' AS "validUntil", k.promo_id IS NOT NULL AS ok, k.discount, k.reason
        FROM pricing.promo p CROSS JOIN LATERAL pricing.promo_check(p.code::text, ${spend}, ${c.userId}, ${c.params.id}) k
        WHERE p.active AND p.published AND NOT p.for_charter AND p.valid @> now() ORDER BY k.discount DESC, p.sort_order, p.code LIMIT 20`,
    )
    // promo yang membuat totalnya nol tidak bisa dibayar, jadi tidak ditawarkan
    return {
      items: list.map((p, i) => {
        const usable = p.ok && p.discount < spend
        return {
          code: p.code,
          title: p.title,
          offerLabel: offerOf(p.kind, p.value),
          usable,
          message: usable ? 'Bisa dipakai' : PROMO_MSG[p.reason ?? 'INVALID']!,
          discount: usable ? p.discount : 0,
          total: spend - (usable ? p.discount : 0),
          best: i === 0 && usable,
          validUntil: p.validUntil,
        }
      }),
    }
  }

  // fungsi untuk memilihkan promo dari riwayat pesanan, dan dari pencarian bila penumpang setuju dicatat
  @Get('promos/picks')
  @Endpoint({
    op: 'listPromoPicks',
    access: { self: true },
    response: obj({ items: z.array(obj({ promoId: uuid, reason: z.string() })) }),
  })
  async picks(@C() c: Ctx) {
    const list = await rows(
      c.trx,
      sql<{ promoId: string; byRoute: string | null; service: keyof typeof SERVICES | null }>`
        WITH mine AS (
          SELECT t.route_id, r.service, r.name FROM sales.booking b JOIN sales.ticket k ON k.booking_id = b.id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id
            WHERE b.customer_id = ${c.userId} AND b.status = 'PAID' AND b.created_at > now() - interval '365 days'
          UNION SELECT NULL::uuid, e.service, NULL::text FROM insight.event e WHERE e.user_id = ${c.userId} AND e.service IS NOT NULL
        )
        SELECT p.id AS "promoId", (SELECT m.name FROM mine m WHERE m.route_id = p.route_id LIMIT 1) AS "byRoute",
          (SELECT m.service FROM mine m WHERE m.service = COALESCE(p.service, pr.service) LIMIT 1) AS service
        FROM pricing.promo p LEFT JOIN network.route pr ON pr.id = p.route_id
        WHERE p.active AND p.published AND NOT p.for_charter AND p.valid @> now() AND p.used < p.quota
          AND (SELECT count(*) FROM sales.booking b WHERE b.customer_id = ${c.userId} AND b.promo_id = p.id AND b.status IN ('PENDING','PAID')) < p.per_user
          AND (p.route_id IS NOT NULL OR p.service IS NOT NULL) ORDER BY p.sort_order`,
    )
    return {
      items: list
        .filter((p) => p.byRoute ?? p.service)
        .sort((a, b) => Number(!!b.byRoute) - Number(!!a.byRoute))
        .map((p) => ({
          promoId: p.promoId,
          reason: p.byRoute
            ? `Anda pernah naik ${p.byRoute}`
            : `Cocok untuk perjalanan ${SERVICES[p.service!]} Anda`,
        })),
    }
  }
}
