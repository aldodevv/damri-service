// Saran perjalanan dari kebiasaan penumpang. Hanya mencatat bila penumpang setuju, dan hilang saat persetujuannya ditarik.
import { Controller, Get, Post } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import { C, Endpoint, obj, rupiah, type Ctx } from '../platform/endpoint.js'
import { keysOf, SERVICES } from '../platform/table.js'

const KIND = {
  HABIT: 'Kebiasaan Anda',
  RELATED: 'Mungkin Anda suka',
  EXPLORE: 'Coba yang baru',
} as const
type Kind = keyof typeof KIND
const DAYS = ['', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu']
const Place = z.string().regex(/^[CS]:[^<>]{1,60}$/)
const Item = obj({
  kind: z.enum(keysOf(KIND)),
  kindLabel: z.string(),
  reason: z.string(),
  fromId: z.string(),
  fromName: z.string(),
  toId: z.string(),
  toName: z.string(),
  date: z.iso.date(),
  serviceLabel: z.string(),
  lowestPrice: rupiah,
  promo: obj({ title: z.string(), offerLabel: z.string() }).nullable(),
})
type Suggestion = z.infer<typeof Item>

interface Habit {
  from: string
  to: string
  fromCity: string
  toCity: string
  monthDay: number | null
  weekday: number | null
  date: string
}
interface Option {
  fromId: string
  fromName: string
  toId: string
  toName: string
  fromCity: string
  toCity: string
  service: keyof typeof SERVICES
  lowestPrice: number
  nextDate: string
  promoTitle: string | null
  offerLabel: string | null
  sold: number
}

// fungsi untuk menebak perjalanan berikutnya: tanggal yang sama tiap bulan, lalu hari yang sama tiap minggu
const habits = (c: Ctx<any, any, any>) =>
  rows(
    c.trx,
    sql<Habit>`
      WITH e AS (
        SELECT x.from_place AS f, x.to_place AS t, x.travel_date AS d, max(CASE x.kind WHEN 'BOOK' THEN 3 ELSE 1 END) AS w
        FROM insight.event x WHERE x.user_id = ${c.userId} AND x.at > now() - interval '365 days' GROUP BY 1, 2, 3
      ), pair AS (SELECT f, t, sum(w) AS score FROM e GROUP BY 1, 2 HAVING sum(w) >= 2 ORDER BY score DESC, f, t LIMIT 3),
      shape AS (
        SELECT p.*, (SELECT extract(day FROM d)::int FROM e WHERE (e.f, e.t) = (p.f, p.t) GROUP BY 1 HAVING count(DISTINCT date_trunc('month', d)) >= 2 ORDER BY count(*) DESC, 1 LIMIT 1) AS dom,
          (SELECT extract(isodow FROM d)::int FROM e WHERE (e.f, e.t) = (p.f, p.t) GROUP BY 1 HAVING count(DISTINCT d) >= 2 ORDER BY count(*) DESC, 1 LIMIT 1) AS dow
        FROM pair p
      )
      SELECT s.f AS "from", s.t AS "to", COALESCE(a.city, substr(s.f, 3)) AS "fromCity", COALESCE(b.city, substr(s.t, 3)) AS "toCity", s.dom AS "monthDay",
        CASE WHEN s.dom IS NULL THEN s.dow END AS weekday,
        COALESCE((SELECT min(g)::date FROM generate_series(current_date, current_date + 62, interval '1 day') g WHERE extract(day FROM g) = s.dom),
          (SELECT min(g)::date FROM generate_series(current_date + 1, current_date + 7, interval '1 day') g WHERE extract(isodow FROM g) = s.dow), current_date + 1) AS date
      FROM shape s LEFT JOIN network.stop a ON s.f = 'S:' || a.code LEFT JOIN network.stop b ON s.t = 'S:' || b.code ORDER BY s.score DESC, s.f, s.t`,
  )

// fungsi untuk mengambil rute yang benar-benar bisa dibeli, harga terendahnya, dan promo yang berlaku
const options = (c: Ctx<any, any, any>) =>
  rows(
    c.trx,
    sql<Option>`
      SELECT x.*, p.title AS "promoTitle", CASE p.kind WHEN 'PERCENT' THEN 'Diskon ' || trim_scale(p.value) || '%' WHEN 'AMOUNT' THEN 'Potongan Rp' || replace(to_char(p.value, 'FM999,999,999'), ',', '.') END AS "offerLabel"
      FROM (SELECT DISTINCT ON (sa.id, sb.id) 'S:' || sa.code AS "fromId", sa.name AS "fromName", 'S:' || sb.code AS "toId", sb.name AS "toName", sa.city AS "fromCity", sb.city AS "toCity",
          r.service, r.id AS route_id, q.p AS "lowestPrice", (t.depart_at AT TIME ZONE sa.timezone)::date AS "nextDate",
          (SELECT count(*)::int FROM sales.ticket k JOIN ops.trip o ON o.id = k.trip_id WHERE o.route_id = r.id AND k.status IN ('ISSUED','BOARDED','COMPLETED') AND o.service_date > current_date - 30) AS sold
        FROM ops.trip t JOIN network.route r ON r.id = t.route_id AND r.active
          JOIN ops.trip_stop a ON a.trip_id = t.id AND a.seq = 1 JOIN network.stop sa ON sa.id = a.stop_id
          JOIN LATERAL (SELECT s.* FROM ops.trip_stop s WHERE s.trip_id = t.id AND s.dropoff ORDER BY s.seq DESC LIMIT 1) b ON true JOIN network.stop sb ON sb.id = b.stop_id
          CROSS JOIN LATERAL (SELECT pricing.try_total(t.id, a.seq, b.seq) AS p) q
        WHERE t.status = 'SCHEDULED' AND t.group_id IS NULL AND t.depart_at > now() AND t.service_date <= current_date + 14 AND q.p IS NOT NULL
        ORDER BY sa.id, sb.id, q.p, t.depart_at) x
      LEFT JOIN LATERAL (SELECT m.title, m.kind, m.value FROM pricing.promo m WHERE m.active AND m.published AND m.valid @> now() AND m.used < m.quota
        AND (m.service IS NULL OR m.service = x.service) AND (m.route_id IS NULL OR m.route_id = x.route_id) ORDER BY (m.route_id IS NOT NULL) DESC, m.sort_order LIMIT 1) p ON true
      ORDER BY x.sold DESC, x."lowestPrice", x."fromId", x."toId"`,
  )

const suggest = (kind: Kind, reason: string, o: Option, date = o.nextDate): Suggestion => ({
  kind,
  kindLabel: KIND[kind],
  reason,
  fromId: o.fromId,
  fromName: o.fromName,
  toId: o.toId,
  toName: o.toName,
  date,
  serviceLabel: SERVICES[o.service],
  lowestPrice: o.lowestPrice,
  promo: o.promoTitle && o.offerLabel ? { title: o.promoTitle, offerLabel: o.offerLabel } : null,
})
const matches = (o: Option, h: Habit) =>
  (h.from.startsWith('S:') ? o.fromId === h.from : o.fromCity === h.fromCity) &&
  (h.to.startsWith('S:') ? o.toId === h.to : o.toCity === h.toCity)
const reasonOf = (h: Habit) =>
  h.monthDay
    ? `Anda biasa berangkat tiap tanggal ${h.monthDay}`
    : h.weekday
      ? `Anda biasa berangkat hari ${DAYS[h.weekday]}`
      : 'Sering Anda cari'

@Controller('customer/v1')
export class InsightController {
  @Get('recommendations')
  @Endpoint({
    op: 'listRecommendations',
    access: { self: true },
    response: obj({ personalize: z.boolean().nullable(), items: z.array(Item) }),
  })
  async list(@C() c: Ctx) {
    const me = await one(
      c.trx,
      sql<{
        personalize: boolean | null
      }>`SELECT personalize FROM iam.app_user WHERE id = ${c.userId}`,
    )
    const all = await options(c)
    const mine = me!.personalize ? await habits(c) : []
    const items: Suggestion[] = []
    const used = new Set<Option>()
    const add = (o: Option | undefined, make: (o: Option) => Suggestion) => {
      if (!o || used.has(o)) return
      used.add(o)
      items.push(make(o))
    }
    for (const h of mine.slice(0, 2)) {
      add(
        all.find((o) => matches(o, h)),
        (o) => suggest('HABIT', reasonOf(h), o, h.date),
      )
    }
    // penawaran terkait: promo lebih dulu, lalu kota asal atau tujuan yang sama
    const cities = new Set(mine.flatMap((h) => [h.fromCity, h.toCity]))
    const near = all.filter((o) => cities.has(o.fromCity) || cities.has(o.toCity))
    const related = near.find((o) => !used.has(o) && o.promoTitle) ?? near.find((o) => !used.has(o))
    add(related, (o) =>
      suggest(
        'RELATED',
        o.promoTitle
          ? 'Sedang ada promo'
          : `Dari atau ke ${cities.has(o.fromCity) ? o.fromCity : o.toCity}`,
        o,
      ),
    )
    // di luar kebiasaan: tujuan yang belum pernah dicari
    const known = new Set(mine.map((h) => h.toCity))
    for (const o of all
      .filter((x) => !used.has(x) && !known.has(x.toCity))
      .slice(0, mine.length ? 1 : 3)) {
      add(o, () =>
        suggest(
          'EXPLORE',
          o.sold > 0 ? 'Banyak dipilih penumpang' : 'Tujuan yang belum Anda coba',
          o,
        ),
      )
    }
    return { personalize: me!.personalize, items }
  }

  @Post('insights/searches')
  @Endpoint({
    op: 'recordSearch',
    access: { self: true },
    limit: [120, 3600],
    body: obj({ from: Place, to: Place, date: z.iso.date() }),
    response: obj({ done: z.literal(true) }),
  })
  async record(@C() c: Ctx<{ from: string; to: string; date: string }>) {
    await sql`SELECT insight.record(${c.userId}, 'SEARCH', ${c.body.from}, ${c.body.to}, ${c.body.date}::date)`.execute(
      c.trx,
    )
    return { done: true as const }
  }
}
