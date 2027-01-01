// Pencarian pintar: dari ketikan menjadi halte yang benar-benar dilewati bus, termasuk tempat yang tidak punya halte.
import { z } from 'zod'
import { one, rows, sql, type Trx } from '../platform/db.js'
import { obj } from '../platform/endpoint.js'

const NETWORK_MS = 5_000
const DAYS_AHEAD = 14
const HUBS = new Set(['AIRPORT', 'STATION', 'TERMINAL', 'PORT'])
const MAX_SERVED = 8
const MAX_NEAR = 5
const MAX_SMALL = 3 // kampung dan tempat kecil tidak memenuhi daftar
const FUZZY_MIN = 0.4
const MAX_UNSERVED = 2
const MAX_DIRECT = 40
const MAX_HINTS = 3

export const PlaceSuggestion = obj({
  /** Dipakai untuk mencari jadwal. null: dikenal, tetapi belum dilayani. */
  id: z.string().nullable(),
  kind: z.enum(['CITY', 'STOP', 'NEAR', 'NONE']),
  name: z.string(),
  city: z.string(),
  /** Nama yang tampil di kotak pencarian setelah dipilih. */
  pickName: z.string(),
  routeCount: z.int().min(0),
  routeLabel: z.string(),
  note: z.string().nullable(),
  direct: z.boolean(),
})
export const PlaceList = obj({ items: z.array(PlaceSuggestion), message: z.string().nullable() })
export const TripHint = obj({
  fromId: z.string(),
  fromName: z.string(),
  toId: z.string(),
  toName: z.string(),
  date: z.iso.date(),
  sameDay: z.boolean(),
  note: z.string().nullable(),
})
type Suggestion = z.infer<typeof PlaceSuggestion>
export type Side = 'from' | 'to'

interface Point {
  lat: number
  lng: number
}
interface Stop extends Point {
  id: string
  code: string
  name: string
  city: string
}
interface Call {
  stop: string
  pickup: boolean
  dropoff: boolean
}
interface Network {
  at: number
  stops: Map<string, Stop>
  lines: { route: string; calls: Call[] }[]
}
type Reach = Map<string, Set<string>>

// fungsi untuk jarak lurus dua titik dalam km
export function distanceKm(a: Point, b: Point) {
  const rad = Math.PI / 180
  const x = (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * rad)
  return Math.hypot(b.lat - a.lat, x) * 111.2
}

const about = (km: number) => (km < 1 ? 'kurang dari 1 km' : `sekitar ${Math.round(km)} km`)
const label = (n: number) => `${n} rute bus`
const normal = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

// fungsi untuk menghitung beda huruf; huruf yang tertukar dihitung satu
function typos(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)),
  )
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1
      let n = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + same)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        n = Math.min(n, d[i - 2]![j - 2]! + 1)
      d[i]![j] = n
    }
  return d[a.length]![b.length]!
}

// fungsi untuk nilai kemiripan: 0 berarti terlalu jauh untuk disarankan
function closeness(words: string, name: string) {
  const parts = normal(name).split(' ')
  const size = words.split(' ').length
  const windows = parts.map((_, i) => parts.slice(i, i + size).join(' '))
  const miss = Math.min(...windows.map((w) => typos(words, w)))
  return miss > Math.max(1, Math.floor(words.length / 4)) ? 0 : 1 - miss / words.length
}

// fungsi untuk menahan kampung dan tempat kecil sampai ketikannya cukup jelas
function tooVague(words: string, f: { name: string; weight: number }) {
  if (f.weight > 3) return false
  const whole = ` ${normal(f.name)} `.includes(` ${words} `)
  return !whole && words.length < (f.weight === 2 ? 8 : 4)
}

export class PlaceSearch {
  private cached: Network | undefined

  // fungsi untuk membaca halte dan urutannya dari perjalanan yang masih akan berangkat
  private async network(trx: Trx): Promise<Network> {
    if (this.cached && Date.now() - this.cached.at < NETWORK_MS) return this.cached
    const stops = await rows(
      trx,
      sql<Stop>`SELECT id, code, name, city, lat, lng FROM network.stop WHERE active AND lat IS NOT NULL AND lng IS NOT NULL`,
    )
    const lines = await rows(
      trx,
      sql<{ route: string; calls: Call[] }>`
        SELECT DISTINCT t.route_id AS route, x.calls FROM ops.trip t JOIN network.route r ON r.id = t.route_id AND r.active
        CROSS JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('stop', s.stop_id, 'pickup', s.pickup AND NOT s.skipped, 'dropoff', s.dropoff AND NOT s.skipped) ORDER BY s.seq) AS calls FROM ops.trip_stop s WHERE s.trip_id = t.id) x
        WHERE t.status = 'SCHEDULED' AND t.group_id IS NULL AND t.depart_at > now() AND t.service_date <= current_date + ${DAYS_AHEAD}::int AND x.calls IS NOT NULL`,
    )
    this.cached = { at: Date.now(), stops: new Map(stops.map((s) => [s.id, s])), lines }
    return this.cached
  }

  private async maxKm(trx: Trx) {
    return (await one(trx, sql<{ km: number }>`SELECT core.num('search.near_km')::float8 AS km`))!
      .km
  }

  private members(net: Network, place: string) {
    const key = place.slice(2)
    return [...net.stops.values()].filter((s) =>
      place.startsWith('S:') ? s.code === key : s.city === key,
    )
  }

  // fungsi untuk mendata rute di tiap halte; bila sisi lain sudah dipilih, hanya yang tersambung langsung
  private reach(net: Network, side: Side, other?: string): Reach {
    const allowed = other ? new Set(this.members(net, other).map((s) => s.id)) : undefined
    const out: Reach = new Map()
    for (const { route, calls } of net.lines) {
      const order = side === 'to' ? calls : [...calls].reverse()
      let linked = false
      for (const call of order) {
        const usable = side === 'to' ? call.dropoff : call.pickup
        if (linked && usable && net.stops.has(call.stop) && !allowed?.has(call.stop))
          out.set(call.stop, (out.get(call.stop) ?? new Set()).add(route))
        const opens = side === 'to' ? call.pickup : call.dropoff
        if (opens && (!allowed || allowed.has(call.stop))) linked = true
      }
    }
    return out
  }

  // fungsi untuk mencari halte sisi lain yang punya bus ke halte tujuan, paling dekat dengan pilihan sekarang
  private otherStart(net: Network, side: Side, targets: Stop[], other: string, maxKm: number) {
    const wanted = new Set(targets.map((s) => s.id))
    const chosen = this.members(net, other)
    let best: { stop: Stop; km: number } | undefined
    for (const { calls } of net.lines)
      calls.forEach((a, i) => {
        for (const b of calls.slice(i + 1)) {
          if (!a.pickup || !b.dropoff) continue
          const [target, start] = side === 'to' ? [b.stop, a.stop] : [a.stop, b.stop]
          const stop = net.stops.get(start)
          if (!wanted.has(target) || !stop) continue
          const km = Math.min(...chosen.map((x) => distanceKm(x, stop)))
          if (km <= maxKm && (!best || km < best.km)) best = { stop, km }
        }
      })
    return best
  }

  private nearest(net: Network, reach: Reach, at: Point, maxKm: number) {
    let best: { stop: Stop; km: number } | undefined
    for (const id of reach.keys()) {
      const stop = net.stops.get(id)!
      const km = distanceKm(at, stop)
      if (km <= maxKm && (!best || km < best.km)) best = { stop, km }
    }
    return best
  }

  async suggest(trx: Trx, q: string, side: Side, other?: string) {
    const net = await this.network(trx)
    const reach = this.reach(net, side, other)
    const words = normal(q)
    if (words.length < 2) return { items: this.popular(net, reach, !!other), message: null }

    const exact = await this.rank(trx, net, reach, words, side, other, false)
    if (exact.length) return { items: exact, message: null }
    const similar =
      words.length >= 4 ? await this.rank(trx, net, reach, words, side, other, true) : []
    return {
      items: similar,
      message: similar.length ? 'Mungkin maksud Anda' : 'Belum ada tempat dengan nama itu',
    }
  }

  private async rank(
    trx: Trx,
    net: Network,
    reach: Reach,
    words: string,
    side: Side,
    other: string | undefined,
    fuzzy: boolean,
  ): Promise<Suggestion[]> {
    const maxKm = await this.maxKm(trx)
    let found = await this.match(trx, words, fuzzy)
    if (fuzzy)
      found = found
        .map((f) => ({ ...f, score: closeness(words, f.name) }))
        .filter((f) => f.score > 0)
        .sort((a, b) => b.score - a.score || b.weight - a.weight)
    const chosen = other ? this.members(net, other) : []
    // halte pengganti harus jauh lebih dekat daripada tetap di tempat yang sudah dipilih
    const limit = (at: Point) => Math.min(maxKm, ...chosen.map((s) => distanceKm(s, at) * 0.5))

    const verb = side === 'to' ? 'Turun' : 'Naik'
    const served: (Suggestion & { score: number })[] = []
    const near: (Suggestion & { score: number })[] = []
    const unserved: Suggestion[] = []
    const shown = new Set<string>()

    // fungsi untuk menawarkan halte terdekat; tanpa halte terdekat, tempatnya ditandai belum dilayani
    const offerNear = (name: string, city: string, at: Point, score: number) => {
      const hit = this.nearest(net, reach, at, limit(at))
      if (!hit) return false
      const n = reach.get(hit.stop.id)!.size
      const row: Suggestion & { score: number } = {
        id: `S:${hit.stop.code}`,
        kind: 'NEAR',
        name,
        city,
        pickName: hit.stop.name,
        routeCount: n,
        routeLabel: label(n),
        note: `${verb} di ${hit.stop.name}, ${about(hit.km)}`,
        direct: true,
        score,
      }
      near.push(row)
      return true
    }

    // fungsi untuk kota atau halte DAMRI yang tidak tersambung dengan pilihan sekarang
    const offerOwn = (id: string, name: string, city: string, own: Stop[], score: number) => {
      const start = other && this.otherStart(net, side, own, other, maxKm)
      if (start) {
        served.push({
          id,
          kind: id.startsWith('C:') ? 'CITY' : 'STOP',
          name,
          city,
          pickName: name,
          routeCount: 0,
          routeLabel: 'Tidak langsung',
          note: `${side === 'to' ? 'Naik dari' : 'Turun di'} ${start.stop.name}, ${about(start.km)}`,
          direct: false,
          score: score - 0.5,
        })
      } else if (!offerNear(name, city, own[0]!, score)) {
        unserved.push(this.none(name, city, other ? 'Tidak ada bus langsung' : 'Belum ada jadwal'))
      }
    }

    for (const f of found.filter((x) => x.source === 'CITY')) {
      const own = this.members(net, `C:${f.name}`)
      if (own.length < 2) continue
      const routes = new Set<string>(own.flatMap((s) => [...(reach.get(s.id) ?? [])]))
      shown.add(normal(f.name))
      if (!routes.size) {
        offerOwn(`C:${f.name}`, f.name, f.name, own, f.score)
        continue
      }
      served.push({
        id: `C:${f.name}`,
        kind: 'CITY',
        name: f.name,
        city: f.name,
        pickName: f.name,
        routeCount: routes.size,
        routeLabel: label(routes.size),
        note: null,
        direct: true,
        score: f.score + 0.25,
      })
    }
    for (const f of found.filter((x) => x.source === 'STOP')) {
      const stop = net.stops.get(f.ref!)
      if (!stop) continue
      const n = reach.get(stop.id)?.size ?? 0
      if (n) {
        shown.add(normal(stop.name)).add(normal(stop.city))
        served.push({
          id: `S:${stop.code}`,
          kind: 'STOP',
          name: stop.name,
          city: stop.city,
          pickName: stop.name,
          routeCount: n,
          routeLabel: label(n),
          note: null,
          direct: true,
          score: f.score,
        })
      } else if ((f.score >= 2 || fuzzy) && !shown.has(normal(stop.name))) {
        shown.add(normal(stop.name)).add(normal(stop.city))
        offerOwn(`S:${stop.code}`, stop.name, stop.city, [stop], f.score)
      }
    }
    for (const f of found.filter((x) => x.source === 'PLACE')) {
      const key = normal(f.name)
      if (shown.has(key) || tooVague(words, f)) continue
      const big = (f.score >= 3 || fuzzy) && f.weight >= 7
      if (near.length >= (f.weight <= 3 ? MAX_SMALL : MAX_NEAR) && !big) continue
      // simpul yang sudah tampil sebagai halte tidak diulang dengan nama petanya
      const twin = HUBS.has(f.kind ?? '') && this.nearest(net, reach, f as Point, 2)
      if (twin && shown.has(normal(twin.stop.name))) continue
      shown.add(key)
      if (!offerNear(f.name, f.city ?? '', f as Point, f.score) && big)
        unserved.push(this.none(f.name, f.city ?? '', 'Belum dilayani'))
    }

    const level = (x: number) => (fuzzy ? x : Math.floor(x))
    served.sort((a, b) => level(b.score) - level(a.score) || b.routeCount - a.routeCount)
    const main = served.slice(0, MAX_SERVED).map(({ score: _, ...x }) => x)
    const around = near.slice(0, MAX_NEAR).map(({ score: _, ...x }) => x)
    const missing = unserved.slice(0, MAX_UNSERVED)
    return main.length ? [...main, ...around, ...missing] : [...missing, ...around]
  }

  private none(name: string, city: string, routeLabel: string): Suggestion {
    return {
      id: null,
      kind: 'NONE',
      name,
      city,
      pickName: name,
      routeCount: 0,
      routeLabel,
      note: null,
      direct: false,
    }
  }

  // fungsi untuk isi awal sebelum mengetik: kota atau halte dengan rute terbanyak
  private popular(net: Network, reach: Reach, all: boolean): Suggestion[] {
    const cities = new Map<string, { stops: Stop[]; routes: Set<string> }>()
    for (const [id, routes] of reach) {
      const stop = net.stops.get(id)!
      const row = cities.get(stop.city) ?? { stops: [], routes: new Set<string>() }
      row.stops.push(stop)
      for (const r of routes) row.routes.add(r)
      cities.set(stop.city, row)
    }
    return [...cities]
      .sort((a, b) => b[1].routes.size - a[1].routes.size || a[0].localeCompare(b[0]))
      .slice(0, all ? MAX_DIRECT : MAX_SERVED)
      .map(([city, { stops, routes }]) => {
        const single = stops.length === 1 ? stops[0]! : undefined
        const name = single?.name ?? city
        return {
          id: single ? `S:${single.code}` : `C:${city}`,
          kind: single ? ('STOP' as const) : ('CITY' as const),
          name,
          city,
          pickName: name,
          routeCount: routes.size,
          routeLabel: label(routes.size),
          note: null,
          direct: true,
        }
      })
  }

  // fungsi untuk mencocokkan ketikan dengan kota, halte, dan nama tempat; fuzzy menerima salah ketik
  private match(trx: Trx, words: string, fuzzy: boolean) {
    const like = words.replace(/[\\%_]/g, '\\$&')
    const score = (col: string) =>
      fuzzy
        ? sql<number>`word_similarity(${words}, ${sql.raw(col)})`
        : sql<number>`(SELECT max(CASE WHEN ${sql.raw(col)} LIKE k.w || '%' THEN 3 WHEN ' ' || ${sql.raw(col)} LIKE '% ' || k.w || '%' THEN 2 END) FROM k)`
    const hit = (col: string) =>
      fuzzy
        ? sql`word_similarity(${words}, ${sql.raw(col)}) >= ${FUZZY_MIN}`
        : sql`EXISTS (SELECT 1 FROM k WHERE ${sql.raw(col)} LIKE k.w || '%' OR ${sql.raw(col)} LIKE '% ' || k.w || '%')`
    return rows(
      trx,
      sql<{
        source: 'CITY' | 'STOP' | 'PLACE'
        ref: string | null
        name: string
        kind: string | null
        city: string | null
        weight: number
        lat: number | null
        lng: number | null
        score: number
      }>`
      WITH k AS MATERIALIZED (SELECT ${like}::text AS w UNION SELECT means FROM network.search_alias WHERE length(${words}) >= 3 AND word LIKE ${like} || '%'),
      s AS (SELECT id, code, name, city, network.norm(name) AS n, network.norm(city) AS c FROM network.stop WHERE active)
      SELECT * FROM (
        SELECT 'CITY' AS source, NULL::uuid AS ref, city AS name, NULL::text AS kind, city, 9 AS weight, NULL::float8 AS lat, NULL::float8 AS lng, ${score('c')}::float8 AS score FROM (SELECT DISTINCT city, c FROM s) s WHERE ${hit('c')}
        UNION ALL
        SELECT 'STOP', id, name, NULL, city, 8, NULL, NULL, GREATEST(${score('n')}::float8, ${score('c')}::float8 - 1.5, CASE WHEN lower(code) = ${words} THEN 3 END)
          FROM s WHERE ${hit('n')} OR ${hit('c')} OR lower(code) = ${words}
        UNION ALL
        (SELECT 'PLACE', NULL, name, kind, near_city, weight, lat, lng, ${score('norm')}::float8 AS score FROM network.place
          WHERE ${fuzzy ? hit('norm') : sql`norm LIKE ANY (ARRAY(SELECT x FROM k CROSS JOIN LATERAL (VALUES (k.w || '%'), ('% ' || k.w || '%')) v(x)))`}
          ORDER BY score DESC, weight DESC, length(name), name, id LIMIT 60)
      ) x WHERE score IS NOT NULL ORDER BY score DESC, weight DESC, length(name), name LIMIT 200`,
    )
  }

  // fungsi untuk jalan keluar saat hasil kosong: hari lain di rute yang sama, lalu halte di sekitarnya
  async hints(trx: Trx, from: string, to: string, date: string) {
    const net = await this.network(trx)
    const maxKm = await this.maxKm(trx)
    const starts = this.members(net, from)
    const ends = this.members(net, to)
    if (!starts.length || !ends.length) return []
    // halte pilihan pengguna selalu menang atas halte lain di titik yang sama
    const gap = (group: Stop[], s: Stop) =>
      group.includes(s) ? 0 : Math.max(0.01, Math.min(...group.map((x) => distanceKm(x, s))))
    const nameOf = (id: string, group: Stop[]) =>
      id.startsWith('C:') ? id.slice(2) : group[0]!.name

    const pairs = new Map<string, { a: Stop; b: Stop; da: number; db: number }>()
    for (const { calls } of net.lines)
      calls.forEach((x, i) => {
        const a = net.stops.get(x.stop)
        if (!x.pickup || !a) return
        const da = gap(starts, a)
        if (da > maxKm) return
        for (const y of calls.slice(i + 1)) {
          const b = net.stops.get(y.stop)
          if (!y.dropoff || !b) continue
          const db = gap(ends, b)
          // perjalanan yang jaraknya lebih pendek dari jalan kakinya tidak berguna
          if (db <= maxKm && da + db < distanceKm(a, b))
            pairs.set(`${a.id}:${b.id}`, { a, b, da, db })
        }
      })

    const out: z.infer<typeof TripHint>[] = []
    const best = [...pairs.values()].sort((p, r) => p.da + p.db - r.da - r.db)
    for (const { a, b, da, db } of best) {
      if (out.length >= MAX_HINTS) break
      const next = await one(
        trx,
        sql<{ date: string }>`
          SELECT min(((t.depart_at + make_interval(mins => x.offset_min)) AT TIME ZONE s.timezone)::date) AS date
          FROM ops.trip t JOIN ops.trip_stop x ON x.trip_id = t.id AND x.stop_id = ${a.id} AND x.pickup AND NOT x.skipped JOIN network.stop s ON s.id = x.stop_id
            JOIN ops.trip_stop y ON y.trip_id = t.id AND y.stop_id = ${b.id} AND y.dropoff AND NOT y.skipped AND y.seq > x.seq
          WHERE t.status = 'SCHEDULED' AND t.group_id IS NULL AND t.depart_at > now() AND t.service_date BETWEEN ${date}::date - 1 AND ${date}::date + ${DAYS_AHEAD}::int
            AND ((t.depart_at + make_interval(mins => x.offset_min)) AT TIME ZONE s.timezone)::date >= ${date}::date
            AND pricing.try_total(t.id, x.seq, y.seq) IS NOT NULL`,
      )
      if (!next?.date) continue
      const notes = [
        da > 0 && `Naik di ${a.name}, ${about(da)} dari ${nameOf(from, starts)}`,
        db > 0 && `Turun di ${b.name}, ${about(db)} dari ${nameOf(to, ends)}`,
      ].filter(Boolean)
      out.push({
        fromId: `S:${a.code}`,
        fromName: a.name,
        toId: `S:${b.code}`,
        toName: b.name,
        date: next.date,
        sameDay: next.date === date,
        note: notes.length ? notes.join('. ') : null,
      })
    }
    return out
  }
}
