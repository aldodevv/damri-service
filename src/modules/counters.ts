// Loket: daftar terdekat, jam buka, rute yang dilayani, dan keberangkatan berikutnya.
import { Controller, Get, Post, Put } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql, type Trx } from '../platform/db.js'
import {
  at,
  C,
  Endpoint,
  idParams,
  obj,
  phone,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import { keysOf, like, SERVICES } from '../platform/table.js'
import { distanceKm } from './place-search.js'
import { kmText, LatLng } from './trip-guide.js'

type AnyCtx = Ctx<any, any, any>
const DAYS = {
  mon: 'Senin',
  tue: 'Selasa',
  wed: 'Rabu',
  thu: 'Kamis',
  fri: 'Jumat',
  sat: 'Sabtu',
  sun: 'Minggu',
} as const
const ORDER = keysOf(DAYS)
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const Hours = z.partialRecord(z.enum(ORDER), z.tuple([clock, clock]))
type HoursMap = z.infer<typeof Hours>
const SERVED_KM = 5

interface Counter {
  id: string
  name: string
  city: string
  address: string
  phone: string | null
  verified: boolean
  hours: HoursMap | null
  lat: number | null
  lng: number | null
  exact: boolean
}

// Titik loket yang belum diisi petugas diperkirakan dari halte atau tempat bernama sama, asal masih satu wilayah kota.
const counters = (trx: Trx) =>
  rows(
    trx,
    sql<Counter>`
      SELECT c.id, c.name, c.city, c.address, c.phone, c.verified_at IS NOT NULL AS verified, c.open_hours AS hours,
        COALESCE(c.lat, s.lat, p.lat, z.lat) AS lat,
        COALESCE(c.lng, s.lng, p.lng, z.lng) AS lng,
        COALESCE(c.lat, s.lat) IS NOT NULL AS exact
      FROM network.counter c
      CROSS JOIN LATERAL (SELECT network.norm(c.name) AS word,
        btrim(regexp_replace(network.norm(c.name), '\\m(pool|damri|loket|agen|terminal|stasiun|kantor|cabang)\\M', '', 'g')) AS short,
        network.town(c.city) AS town) w
      LEFT JOIN LATERAL (SELECT lat, lng FROM network.stop x WHERE x.lat IS NOT NULL AND (x.id = c.stop_id OR network.norm(x.name) = w.word) ORDER BY (x.id = c.stop_id) DESC NULLS LAST LIMIT 1) s ON true
      LEFT JOIN LATERAL (SELECT lat, lng FROM (SELECT lat, lng, (kind = 'CITY')::int + 1 AS best, weight FROM network.place WHERE kind IN ('CITY', 'TOWN') AND norm = COALESCE((SELECT place FROM network.town_center m WHERE m.town = w.town), w.town)
        UNION ALL SELECT avg(lat), avg(lng), 0, 0 FROM network.stop WHERE network.norm(city) = w.town AND lat IS NOT NULL) x WHERE lat IS NOT NULL ORDER BY best DESC, weight DESC LIMIT 1) z ON true
      LEFT JOIN LATERAL (SELECT lat, lng FROM network.place x WHERE x.norm IN (w.word, w.short) AND z.lat IS NOT NULL AND abs(x.lat - z.lat) < 0.7 AND abs(x.lng - z.lng) < 0.7
        ORDER BY (x.norm = w.word) DESC, x.weight DESC LIMIT 1) p ON true
      WHERE c.active ORDER BY c.city, c.name`,
  )
let cache: { at: number; list: Counter[] } | undefined
async function all(trx: Trx) {
  if (!cache || Date.now() - cache.at > 60_000)
    cache = { at: Date.now(), list: await counters(trx) }
  return cache.list
}

// fungsi untuk menghitung status buka hari ini dalam jam Jakarta
function openState(hours: HoursMap | null) {
  if (!hours) return { openNow: null, openLabel: 'Jam buka belum tersedia' }
  const now = new Date(Date.now() + 7 * 3_600_000)
  const today = hours[ORDER[(now.getUTCDay() + 6) % 7]!]
  if (!today) return { openNow: false, openLabel: 'Tutup hari ini' }
  const time = now.toISOString().slice(11, 16)
  if (time < today[0]) return { openNow: false, openLabel: `Buka pukul ${today[0]}` }
  return time < today[1]
    ? { openNow: true, openLabel: `Buka sampai ${today[1]}` }
    : { openNow: false, openLabel: 'Sudah tutup' }
}

const Item = obj({
  id: uuid,
  name: z.string(),
  city: z.string(),
  address: z.string(),
  verified: z.boolean(),
  openNow: z.boolean().nullable(),
  openLabel: z.string(),
  distanceKm: z.number().nullable(),
  distanceLabel: z.string().nullable(),
})
const Search = obj({
  q: text(60).optional(),
  at: LatLng.optional(),
})
const Detail = Item.extend({
  phone: z.string().nullable(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  exact: z.boolean(),
  hours: z.array(obj({ day: z.string(), label: z.string(), today: z.boolean() })),
  routes: z.array(
    obj({
      name: z.string(),
      serviceLabel: z.string(),
      fromId: z.string(),
      fromName: z.string(),
      toId: z.string(),
      toName: z.string(),
      lowestPrice: rupiah.nullable(),
      nextDate: z.iso.date(),
    }),
  ),
  departures: z.array(
    obj({
      tripId: uuid,
      fromName: z.string(),
      toName: z.string(),
      at,
      timezone: z.string(),
      className: z.string(),
      price: rupiah.nullable(),
      seatsLeft: z.int(),
    }),
  ),
})

@Controller('public/v1/counters')
export class PublicCounterController {
  private item(x: Counter, here?: { lat: number; lng: number }) {
    const km =
      here && x.lat !== null && x.lng !== null ? distanceKm(here, { lat: x.lat, lng: x.lng }) : null
    return {
      id: x.id,
      name: x.name,
      city: x.city,
      address: x.address,
      verified: x.verified,
      ...openState(x.hours),
      distanceKm: km === null ? null : Math.round(km * 10) / 10,
      distanceLabel: km === null ? null : `${x.exact ? '' : 'sekitar '}${kmText(km)}`,
    }
  }

  // Lokasi dikirim di isi permintaan dan tidak disimpan.
  @Post('search')
  @Endpoint({
    op: 'searchCounters',
    access: 'public',
    readOnly: true,
    limit: [120, 600],
    body: Search,
    response: obj({ count: z.int(), sorted: z.enum(['DISTANCE', 'CITY']), items: z.array(Item) }),
  })
  async search(@C() c: Ctx<z.infer<typeof Search>>) {
    const words = (c.body.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    const hit = (await all(c.trx)).filter((x) => {
      const hay = `${x.name} ${x.city} ${x.address}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    const items = hit.map((x) => this.item(x, c.body.at))
    if (c.body.at) items.sort((a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9))
    return {
      count: items.length,
      sorted: c.body.at ? ('DISTANCE' as const) : ('CITY' as const),
      items,
    }
  }

  // fungsi untuk menampilkan jam buka, rute, dan bus berikutnya dari halte di sekitar loket
  @Get(':id')
  @Endpoint({ op: 'getCounter', access: 'public', params: idParams, response: Detail })
  async get(@C() c: Ctx) {
    const x = (await all(c.trx)).find((y) => y.id === c.params.id)
    if (!x) throw new RcError('NOT_FOUND')
    const today = ORDER[(new Date(Date.now() + 7 * 3_600_000).getUTCDay() + 6) % 7]
    const list = await rows(
      c.trx,
      sql<{
        tripId: string
        route: string
        service: keyof typeof SERVICES
        fromId: string
        fromName: string
        toId: string
        toName: string
        at: string
        timezone: string
        date: string
        className: string
        price: number | null
        seatsLeft: number
      }>`
        WITH near AS (
          SELECT s.id FROM network.stop s WHERE s.active AND CASE WHEN ${x.lat}::float8 IS NULL OR s.lat IS NULL THEN network.norm(s.city) = network.town(${x.city})
            ELSE sqrt(power(s.lat - ${x.lat}::float8, 2) + power((s.lng - ${x.lng}::float8) * cos(radians(s.lat)), 2)) * 111.2 <= ${x.exact ? SERVED_KM : SERVED_KM * 4} END
        )
        SELECT t.id AS "tripId", r.name AS route, r.service, 'S:' || sa.code AS "fromId", sa.name AS "fromName", 'S:' || sb.code AS "toId", sb.name AS "toName",
          t.depart_at + make_interval(mins => a.offset_min + t.delay_min) AS at, sa.timezone, to_char((t.depart_at + make_interval(mins => a.offset_min)) AT TIME ZONE sa.timezone, 'YYYY-MM-DD') AS date,
          k.name AS "className", pricing.try_total(t.id, a.seq, b.seq) AS price, n.free AS "seatsLeft"
        FROM ops.trip t JOIN network.route r ON r.id = t.route_id AND r.active JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id JOIN fleet.service_class k ON k.code = y.class_code
          JOIN LATERAL (SELECT o.* FROM ops.trip_stop o JOIN near ON near.id = o.stop_id WHERE o.trip_id = t.id AND o.pickup AND NOT o.skipped ORDER BY o.seq LIMIT 1) a ON true JOIN network.stop sa ON sa.id = a.stop_id
          JOIN LATERAL (SELECT o.* FROM ops.trip_stop o WHERE o.trip_id = t.id AND o.dropoff AND NOT o.skipped ORDER BY o.seq DESC LIMIT 1) b ON b.seq > a.seq JOIN network.stop sb ON sb.id = b.stop_id
          CROSS JOIN LATERAL ops.seat_count(t.id, a.seq, b.seq) n
        WHERE t.status = 'SCHEDULED' AND t.group_id IS NULL AND t.depart_at + make_interval(mins => a.offset_min) > now() AND t.service_date <= current_date + 7
        ORDER BY at LIMIT 300`,
    )
    const routes = new Map<string, z.infer<typeof Detail>['routes'][number]>()
    for (const t of list) {
      const key = `${t.fromId}|${t.toId}`
      const old = routes.get(key)
      if (!old)
        routes.set(key, {
          name: t.route,
          serviceLabel: SERVICES[t.service],
          fromId: t.fromId,
          fromName: t.fromName,
          toId: t.toId,
          toName: t.toName,
          lowestPrice: t.price,
          nextDate: t.date,
        })
      else if (t.price !== null && (old.lowestPrice === null || t.price < old.lowestPrice))
        old.lowestPrice = t.price
    }
    return {
      ...this.item(x),
      phone: x.phone,
      lat: x.lat,
      lng: x.lng,
      exact: x.exact,
      hours: x.hours
        ? ORDER.map((d) => ({
            day: DAYS[d],
            label: x.hours![d] ? x.hours![d].join(' - ') : 'Tutup',
            today: d === today,
          }))
        : [],
      routes: [...routes.values()],
      departures: list
        .slice(0, 8)
        .map(({ tripId, fromName, toName, at, timezone, className, price, seatsLeft }) => ({
          tripId,
          fromName,
          toName,
          at,
          timezone,
          className,
          price,
          seatsLeft,
        })),
    }
  }
}

const Info = obj({
  id: uuid,
  name: z.string(),
  city: z.string(),
  address: z.string(),
  phone: z.string().nullable(),
  hours: Hours.nullable(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  active: z.boolean(),
  verified: z.boolean(),
  cityNote: z.string().nullable(),
})
const InfoBody = obj({
  city: text(60, 3),
  address: text(300, 5),
  phone: phone.nullable(),
  hours: Hours.nullable().refine(
    (h) => !h || Object.values(h).every((x) => x[0] < x[1]),
    'Jam tutup harus setelah jam buka',
  ),
  at: LatLng.nullable(),
  active: z.boolean(),
  verified: z.boolean(),
})
const PERM = { perm: ['content.write'] }

@Controller('staff/v1/counter-info')
export class StaffCounterInfoController {
  private find(c: AnyCtx, x: { id?: string; q?: string; cek?: string }) {
    const l = x.q ? like(x.q) : null
    return rows(
      c.trx,
      sql`SELECT id, name, city, address, phone, open_hours AS hours, lat, lng, active, verified_at IS NOT NULL AS verified, city_note AS "cityNote" FROM network.counter
        WHERE (${x.id ?? null}::uuid IS NULL OR id = ${x.id ?? null}::uuid) AND (${l}::text IS NULL OR name ILIKE ${l} OR city ILIKE ${l}) AND (${x.cek ?? null}::text IS NULL OR city_note IS NOT NULL) ORDER BY city, name LIMIT 200`,
    )
  }
  @Get()
  @Endpoint({
    op: 'listCounterInfo',
    access: PERM,
    query: obj({ q: text(60).optional(), cek: z.literal('kota').optional() }),
    response: z.array(Info),
  })
  list(@C() c: Ctx<unknown, { q?: string; cek?: string }>) {
    return this.find(c, c.query)
  }
  @Put(':id')
  @Endpoint({
    op: 'updateCounterInfo',
    access: PERM,
    params: idParams,
    body: InfoBody,
    response: Info,
  })
  async update(@C() c: Ctx<z.infer<typeof InfoBody>>) {
    const b = c.body
    const done = await one(
      c.trx,
      sql`UPDATE network.counter SET city = ${b.city}, city_note = CASE WHEN ${b.verified} THEN NULL ELSE city_note END, address = ${b.address}, phone = ${b.phone}, open_hours = ${b.hours ? JSON.stringify(b.hours) : null}::jsonb, lat = ${b.at?.lat ?? null}, lng = ${b.at?.lng ?? null},
        active = ${b.active}, verified_at = ${b.verified ? sql`COALESCE(verified_at, now())` : null} WHERE id = ${c.params.id} RETURNING id`,
    )
    if (!done) throw new RcError('NOT_FOUND')
    cache = undefined
    return (await this.find(c, { id: c.params.id }))[0]
  }
}
