import { rows, sql, type Db } from './platform/db.js'

// Jalur jalan satu rute. d = meter kumulatif, s = detik kumulatif, keduanya per titik.
export interface Path {
  lat: number[]
  lng: number[]
  s: number[]
  d: number[]
  stops: number[]
}

function ints(text: string) {
  const out: number[] = []
  let v = 0,
    shift = 0
  for (let i = 0; i < text.length; i++) {
    const b = text.charCodeAt(i) - 63
    v += (b & 31) * 2 ** shift
    if (b >= 32) shift += 5
    else {
      out.push(v % 2 ? -(v + 1) / 2 : v / 2)
      v = 0
      shift = 0
    }
  }
  return out
}
export function enc(v: number) {
  let x = v < 0 ? -v * 2 - 1 : v * 2,
    s = ''
  while (x >= 32) {
    s += String.fromCharCode(32 + (x % 32) + 63)
    x = Math.floor(x / 32)
  }
  return s + String.fromCharCode(x + 63)
}
export const encodePath = (pts: [number, number][]) => {
  let a = 0,
    b = 0
  return pts
    .map(([la, ln]) => {
      const x = Math.round(la * 1e5),
        y = Math.round(ln * 1e5),
        s = enc(x - a) + enc(y - b)
      a = x
      b = y
      return s
    })
    .join('')
}
const RAD = Math.PI / 180
const metres = (a: number, b: number, c: number, d: number) =>
  Math.hypot((d - b) * Math.cos(((a + c) / 2) * RAD) * 111_320, (c - a) * 110_574)
export function decodePath(path: string, secs: string, stops: number[]): Path {
  const v = ints(path),
    t = ints(secs),
    p: Path = { lat: [], lng: [], s: [], d: [], stops }
  let a = 0,
    b = 0,
    s = 0,
    d = 0
  for (let i = 0; i < v.length; i += 2) {
    const la = a / 1e5,
      ln = b / 1e5
    a += v[i]!
    b += v[i + 1]!
    s += t[i / 2]!
    if (i) d += metres(la, ln, a / 1e5, b / 1e5)
    p.lat.push(a / 1e5)
    p.lng.push(b / 1e5)
    p.s.push(s)
    p.d.push(d)
  }
  return p
}
// Douglas-Peucker. Dipakai agar garis seluruh Indonesia tetap ringan; titik halte tidak pernah dibuang.
export function thin(p: Path, tolerance: number): [number, number][] {
  const keep = new Set(p.stops),
    kx = Math.cos(p.lat[0]! * RAD) * 111_320
  const work: [number, number][] = p.stops.slice(1).map((b, i) => [p.stops[i]!, b])
  for (let w = work.pop(); w; w = work.pop()) {
    const [a, b] = w,
      ax = p.lng[a]! * kx,
      ay = p.lat[a]! * 110_574,
      dx = p.lng[b]! * kx - ax,
      dy = p.lat[b]! * 110_574 - ay,
      l = dx * dx + dy * dy
    let m = tolerance,
      k = -1
    for (let i = a + 1; i < b; i++) {
      const px = p.lng[i]! * kx - ax,
        py = p.lat[i]! * 110_574 - ay,
        t = l ? Math.max(0, Math.min(1, (px * dx + py * dy) / l)) : 0,
        h = Math.hypot(px - t * dx, py - t * dy)
      if (h > m) {
        m = h
        k = i
      }
    }
    if (k > 0) {
      keep.add(k)
      work.push([a, k], [k, b])
    }
  }
  return [...keep].sort((a, b) => a - b).map((i) => [p.lat[i]!, p.lng[i]!])
}

const cache = new WeakMap<Db, { at: number; mark: string; paths: Map<string, Path> }>()
// Jalur jarang berubah, jadi disimpan di memori dan dibaca ulang hanya bila ada rute yang berubah.
export async function routePaths(db: Db): Promise<Map<string, Path>> {
  const hit = cache.get(db)
  if (hit && Date.now() - hit.at < 2_000) return hit.paths
  const mark = (
    await rows(
      db,
      sql<{
        m: string
      }>`SELECT concat(count(*), max(created_at), (SELECT count(*) FROM network.route_variant)) AS m FROM network.route_path`,
    )
  )[0]!.m
  if (hit?.mark === mark) {
    hit.at = Date.now()
    return hit.paths
  }
  const list = await rows(
    db,
    sql<{
      id: string
      path: string
      secs: string
      stops: number[]
    }>`SELECT route_id AS id, path, secs, stop_idx AS stops FROM network.route_path UNION ALL SELECT id, path, secs, stop_idx FROM network.route_variant`,
  )
  const paths = new Map(list.map((r) => [r.id, decodePath(r.path, r.secs, r.stops)]))
  cache.set(db, { at: Date.now(), mark, paths })
  return paths
}

// Jalur yang benar-benar ditempuh: jalur utama sampai halte ke-`from`, lalu jalur pengganti.
export function tripPath(
  paths: Map<string, Path>,
  route: string,
  variant: string | null,
  from: number,
): Path | undefined {
  const a = paths.get(route),
    b = variant ? paths.get(variant) : undefined
  if (!a || !b || from <= 1) return b ?? a
  const key = `${variant}:${from}`,
    hit = paths.get(key)
  if (hit) return hit
  const i = a.stops[from - 1]!,
    j = b.stops[from - 1]!,
    ds = a.s[i]! - b.s[j]!,
    dd = a.d[i]! - b.d[j]!
  const p: Path = {
    lat: [...a.lat.slice(0, i + 1), ...b.lat.slice(j + 1)],
    lng: [...a.lng.slice(0, i + 1), ...b.lng.slice(j + 1)],
    s: [...a.s.slice(0, i + 1), ...b.s.slice(j + 1).map((x) => x + ds)],
    d: [...a.d.slice(0, i + 1), ...b.d.slice(j + 1).map((x) => x + dd)],
    stops: [...a.stops.slice(0, from), ...b.stops.slice(from).map((x) => x - j + i)],
  }
  paths.set(key, p)
  return p
}

const DWELL = 5 * 60
// Letak bus pada detik ke-`t` sejak berangkat. `offsets` = jadwal tiba di tiap halte, dalam menit. Di halte antara bus berhenti sebentar.
export function along(p: Path, offsets: number[], t: number) {
  const last = offsets.length - 1
  let k = 0
  while (k < last - 1 && t >= offsets[k + 1]! * 60) k++
  const from = offsets[k]! * 60,
    span = Math.max(60, offsets[k + 1]! * 60 - from),
    wait = k ? Math.min(DWELL, span * 0.1) : 0,
    f = Math.max(0, Math.min(1, (t - from - wait) / (span - wait)))
  const a = p.stops[k]!,
    b = p.stops[k + 1]!,
    target = p.s[a]! + (p.s[b]! - p.s[a]!) * f
  let lo = a,
    hi = b
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1
    if (p.s[m]! <= target) lo = m
    else hi = m
  }
  const ds = p.s[hi]! - p.s[lo]!,
    g = ds > 0 ? Math.min(1, (target - p.s[lo]!) / ds) : 0,
    la = p.lat[lo]!,
    ln = p.lng[lo]!,
    moving = f > 0 && f < 1
  const dy = p.lat[hi]! - la,
    dx = (p.lng[hi]! - ln) * Math.cos(la * RAD),
    rate = (p.s[b]! - p.s[a]!) / (span - wait)
  return {
    lat: la + dy * g,
    lng: ln + (p.lng[hi]! - ln) * g,
    heading: (Math.atan2(dx, dy) / RAD + 360) % 360,
    metres: p.d[lo]! + (p.d[hi]! - p.d[lo]!) * g,
    speed: moving && ds > 0 ? Math.min(100, ((p.d[hi]! - p.d[lo]!) / ds) * 3.6 * rate) : 0,
  }
}

// Pembangkit posisi selama GPS belum terpasang. Hanya berjalan di APP_ENV=local atau demo dan tidak pernah menimpa posisi dari GPS atau HP driver.
export async function simulatePositions(db: Db) {
  const paths = await routePaths(db)
  const list = await rows(
    db,
    sql<{
      v: string
      trip: string
      route: string
      variant: string | null
      variant_from: number
      going: boolean
      elapsed: number
      total: number
      delay: number
      offsets: number[]
      lats: number[]
      lngs: number[]
    }>`
    SELECT DISTINCT ON (v.id) v.id AS v, t.id AS trip, t.route_id AS route, t.variant_id AS variant, t.variant_from, t.status = 'DEPARTED' AS going, extract(epoch FROM now() - t.depart_at)::float8 AS elapsed, extract(epoch FROM t.arrive_at - t.depart_at)::float8 AS total, t.delay_min * 60 AS delay, s.offsets, s.lats, s.lngs
    FROM fleet.vehicle v JOIN ops.trip t ON t.vehicle_id = v.id AND t.status IN ('SCHEDULED','BOARDING','DEPARTED') CROSS JOIN LATERAL (SELECT array_agg(x.offset_min ORDER BY x.seq) AS offsets, array_agg(p.lat ORDER BY x.seq) AS lats, array_agg(p.lng ORDER BY x.seq) AS lngs FROM ops.trip_stop x JOIN network.stop p ON p.id = x.stop_id WHERE x.trip_id = t.id) s
    WHERE v.status = 'ACTIVE' ORDER BY v.id, (t.status = 'DEPARTED') DESC, t.depart_at`,
  )
  const out = list.map((r) => {
    const p = tripPath(paths, r.route, r.variant, r.variant_from),
      n = r.offsets.length - 1
    if (!r.going)
      return { v: r.v, trip: null, lat: r.lats[0]!, lng: r.lngs[0]!, speed: 0, heading: 0 }
    // Terlambat berarti melaju lebih pelan dari jadwal, bukan melompat di akhir.
    const t = (r.elapsed * r.total) / Math.max(60, r.total + r.delay)
    if (p) {
      const a = along(p, r.offsets, t)
      return { v: r.v, trip: r.trip, lat: a.lat, lng: a.lng, speed: a.speed, heading: a.heading }
    }
    let k = 0
    while (k < n - 1 && t >= r.offsets[k + 1]! * 60) k++
    const f = Math.max(
      0,
      Math.min(1, (t / 60 - r.offsets[k]!) / Math.max(1, r.offsets[k + 1]! - r.offsets[k]!)),
    )
    return {
      v: r.v,
      trip: r.trip,
      lat: r.lats[k]! + (r.lats[k + 1]! - r.lats[k]!) * f,
      lng: r.lngs[k]! + (r.lngs[k + 1]! - r.lngs[k]!) * f,
      speed: f < 1 ? 50 : 0,
      heading: 0,
    }
  })
  await sql`INSERT INTO ops.position_latest (vehicle_id, trip_id, lat, lng, speed_kmh, heading, recorded_at, source)
    SELECT v, trip, lat, lng, speed, heading, now(), 'SIMULATED' FROM jsonb_to_recordset(${JSON.stringify(out)}::jsonb) x(v uuid, trip uuid, lat float8, lng float8, speed real, heading real)
    ON CONFLICT (vehicle_id) DO UPDATE SET trip_id = EXCLUDED.trip_id, lat = EXCLUDED.lat, lng = EXCLUDED.lng, speed_kmh = EXCLUDED.speed_kmh, heading = EXCLUDED.heading, recorded_at = EXCLUDED.recorded_at WHERE ops.position_latest.source = 'SIMULATED'`.execute(
    db,
  )
  // Jejak disimpan tiap 15 detik supaya audit rute punya bahan; data uji membuat jejaknya sendiri
  await sql`INSERT INTO ops.position_history (vehicle_id, recorded_at, lat, lng, speed_kmh, heading, source)
    SELECT p.vehicle_id, to_timestamp(floor(extract(epoch FROM p.recorded_at) / 15) * 15), p.lat, p.lng, p.speed_kmh, p.heading, p.source
    FROM ops.position_latest p JOIN fleet.vehicle v ON v.id = p.vehicle_id WHERE p.source = 'SIMULATED' AND p.trip_id IS NOT NULL AND NOT v.is_demo ON CONFLICT DO NOTHING`.execute(
    db,
  )
  // Bus demo tanpa jadwal tetap di tempatnya; posisinya diperbarui supaya tidak dikira hilang sinyal.
  await sql`UPDATE ops.position_latest p SET recorded_at = now(), speed_kmh = 0, trip_id = NULL FROM fleet.vehicle v WHERE v.id = p.vehicle_id AND p.source = 'SIMULATED' AND NOT EXISTS (SELECT 1 FROM ops.trip t WHERE t.vehicle_id = v.id AND t.status IN ('SCHEDULED','BOARDING','DEPARTED'))`.execute(
    db,
  )
}
// Bus demo yang sudah tiba berangkat lagi ke arah sebaliknya. Fungsinya hanya ada bila data demo dipasang.
export async function rollDemoTrips(db: Db) {
  const [has] = await rows(
    db,
    sql<{ ok: boolean }>`SELECT to_regprocedure('ops.demo_roll()') IS NOT NULL AS ok`,
  )
  if (has!.ok) await sql`SELECT ops.demo_roll()`.execute(db)
}
// Meter dari awal jalur ke titik terdekat dengan (lat, lng), bila jalur lewat dalam `radius` meter sesudah `after`.
export function passes(
  p: Path,
  lat: number,
  lng: number,
  radius: number,
  after = 0,
): number | null {
  const kx = Math.cos(lat * RAD) * 111_320
  let best = radius,
    at: number | null = null
  for (let i = 1; i < p.d.length; i++) {
    if (p.d[i]! <= after) continue
    const ax = (p.lng[i - 1]! - lng) * kx,
      ay = (p.lat[i - 1]! - lat) * 110_574,
      dx = (p.lng[i]! - p.lng[i - 1]!) * kx,
      dy = (p.lat[i]! - p.lat[i - 1]!) * 110_574,
      l = dx * dx + dy * dy
    const f = l ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l)) : 0,
      m = p.d[i - 1]! + (p.d[i]! - p.d[i - 1]!) * f,
      h = Math.hypot(ax + f * dx, ay + f * dy)
    if (m > after && h <= best) {
      best = h
      at = m
    }
  }
  return at
}
// Versi internet tidak punya robot driver. Fungsinya hanya ada di database demo (db/hosted).
export async function rollHostedTrips(db: Db) {
  const [has] = await rows(
    db,
    sql<{ ok: boolean }>`SELECT to_regprocedure('ops.hosted_roll(integer)') IS NOT NULL AS ok`,
  )
  if (!has!.ok) return
  // setelah lama tidak dibuka banyak yang harus dikejar; dikerjakan bertahap supaya tidak menahan kunci lama
  const until = Date.now() + 5_000
  while (Date.now() < until) {
    const r = await rows(db, sql<{ n: number }>`SELECT ops.hosted_roll(25) AS n`)
    if (!r[0]!.n) return
  }
}
