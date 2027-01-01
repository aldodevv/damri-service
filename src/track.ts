// Membandingkan jejak posisi dengan rencana. Murni hitungan, tanpa database, supaya mudah diuji.
import { along, type Path } from './live.js'

export interface Fix {
  at: number
  lat: number
  lng: number
  speed: number
}
export interface Stop {
  name: string
  lat: number
  lng: number
  skipped: boolean
}
export interface Rules {
  kmPct: number
  kmMin: number
  idleKm: number
  radius: number
  offMinutes: number
  stopRadius: number
  stopMinutes: number
  maxSpeed: number
  speedMinutes: number
  gapMinutes: number
  minCoverage: number
}
export interface Finding {
  kind:
    | 'KM_GAP'
    | 'KM_IDLE'
    | 'KM_MISSING'
    | 'OFF_ROUTE'
    | 'MISSED_STOP'
    | 'LONG_STOP'
    | 'OVERSPEED'
    | 'SIGNAL_GAP'
  at: number | null
  until: number | null
  lat: number | null
  lng: number | null
  value: number
  place: string | null
}
export interface Input {
  path: Path | undefined
  stops: Stop[]
  fixes: Fix[]
  start: number
  end: number
  partial: boolean
  km: { start: number | null; end: number | null; previous: number | null }
  rules: Rules
}

const RAD = Math.PI / 180,
  tenth = (x: number) => Math.round(x * 10) / 10
const metres = (aLat: number, aLng: number, bLat: number, bLng: number) =>
  Math.hypot((bLng - aLng) * Math.cos(((aLat + bLat) / 2) * RAD) * 111_320, (bLat - aLat) * 110_574)
// Jarak titik ke ruas a-b, dan letak kakinya (0..1).
function toLine(
  lat: number,
  lng: number,
  aLat: number,
  aLng: number,
  bLat: number,
  bLng: number,
): [number, number] {
  const kx = Math.cos(lat * RAD) * 111_320,
    ax = (aLng - lng) * kx,
    ay = (aLat - lat) * 110_574,
    dx = (bLng - aLng) * kx,
    dy = (bLat - aLat) * 110_574,
    l = dx * dx + dy * dy
  const f = l ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l)) : 0
  return [Math.hypot(ax + f * dx, ay + f * dy), f]
}
// Titik terdekat di jalur: jarak ke jalur dan meter dari awal jalur.
export function project(p: Path, lat: number, lng: number) {
  let off = Infinity,
    along = 0
  for (let i = 1; i < p.d.length; i++) {
    const [h, f] = toLine(lat, lng, p.lat[i - 1]!, p.lng[i - 1]!, p.lat[i]!, p.lng[i]!)
    if (h < off) {
      off = h
      along = p.d[i - 1]! + (p.d[i]! - p.d[i - 1]!) * f
    }
  }
  return { off, along }
}

export function inspect({ path, stops, fixes, start, end, partial, km, rules }: Input) {
  const out: Finding[] = [],
    n = fixes.length,
    gap = rules.gapMinutes * 60,
    near = (lat: number, lng: number) => {
      const s = stops
        .map((x) => ({ x, m: metres(lat, lng, x.lat, x.lng) }))
        .sort((a, b) => a.m - b.m)[0]
      return s ? `dekat ${s.x.name}` : null
    }
  const spot = path && n ? fixes.map((f) => project(path, f.lat, f.lng)) : null
  // Jarak tempuh. Saat sinyal hilang, jarak diambil dari jalur rencana bila ada, kalau tidak dari garis lurus.
  let gps = 0,
    covered = 0
  const gaps: [number, number][] = []
  const lost = (from: number, to: number, f: Fix | undefined) => {
    if (to - from >= gap)
      out.push({
        kind: 'SIGNAL_GAP',
        at: from,
        until: to,
        lat: f?.lat ?? null,
        lng: f?.lng ?? null,
        value: tenth((to - from) / 60),
        place: f ? near(f.lat, f.lng) : null,
      })
  }
  for (let i = 1; i < n; i++) {
    const a = fixes[i - 1]!,
      b = fixes[i]!,
      m = metres(a.lat, a.lng, b.lat, b.lng),
      t = b.at - a.at
    if (t >= gap) {
      lost(a.at, b.at, a)
      if (spot) gaps.push([spot[i - 1]!.along, spot[i]!.along])
      gps +=
        spot && spot[i]!.along > spot[i - 1]!.along
          ? Math.max(m, spot[i]!.along - spot[i - 1]!.along)
          : m
    } else {
      covered += t
      if (m > 15) gps += m
    } // di bawah 15 m hanya goyangan GPS
  }
  if (n) {
    lost(start, fixes[0]!.at, fixes[0])
    lost(fixes[n - 1]!.at, end, fixes[n - 1])
  } else lost(start, end, undefined)
  const coverage = n
    ? Math.max(
        0,
        Math.min(
          100,
          Math.round(
            ((covered +
              Math.min(gap, Math.max(0, fixes[0]!.at - start)) * +(fixes[0]!.at - start < gap) +
              Math.max(0, end - fixes[n - 1]!.at) * +(end - fixes[n - 1]!.at < gap)) /
              Math.max(1, end - start)) *
              100,
          ),
        ),
      )
    : 0

  // Rentang berurutan yang memenuhi syarat; berakhir di titik pertama yang tidak lagi memenuhinya.
  const runs = (
    hit: (i: number) => boolean,
    minutes: number,
    add: (i: number, j: number, until: number) => void,
  ) => {
    for (let i = 0; i < n; i++) {
      if (!hit(i)) continue
      let j = i
      while (j + 1 < n && hit(j + 1) && fixes[j + 1]!.at - fixes[j]!.at < gap) j++
      const until =
        j + 1 < n && fixes[j + 1]!.at - fixes[j]!.at < gap ? fixes[j + 1]!.at : fixes[j]!.at
      if (until - fixes[i]!.at >= minutes * 60) add(i, j, until)
      i = j
    }
  }
  if (spot)
    runs(
      (i) => spot[i]!.off > rules.radius,
      rules.offMinutes,
      (i, j, until) => {
        let m = 0,
          far = i
        for (let k = i + 1; k <= j; k++) {
          m += metres(fixes[k - 1]!.lat, fixes[k - 1]!.lng, fixes[k]!.lat, fixes[k]!.lng)
          if (spot[k]!.off > spot[far]!.off) far = k
        }
        const f = fixes[far]!
        out.push({
          kind: 'OFF_ROUTE',
          at: fixes[i]!.at,
          until,
          lat: f.lat,
          lng: f.lng,
          value: tenth(m / 1000),
          place: near(f.lat, f.lng),
        })
      },
    )
  runs(
    (i) => fixes[i]!.speed > rules.maxSpeed,
    rules.speedMinutes,
    (i, j, until) => {
      let top = i
      for (let k = i; k <= j; k++) if (fixes[k]!.speed > fixes[top]!.speed) top = k
      const f = fixes[top]!
      out.push({
        kind: 'OVERSPEED',
        at: fixes[i]!.at,
        until,
        lat: f.lat,
        lng: f.lng,
        value: Math.round(f.speed),
        place: near(f.lat, f.lng),
      })
    },
  )
  for (let i = 0; i < n; i++) {
    const a = fixes[i]!
    let j = i
    while (
      j + 1 < n &&
      fixes[j + 1]!.at - fixes[j]!.at < gap &&
      metres(a.lat, a.lng, fixes[j + 1]!.lat, fixes[j + 1]!.lng) < 100
    )
      j++
    const t = fixes[j]!.at - a.at
    if (t >= rules.stopMinutes * 60) {
      if (!stops.some((s) => metres(a.lat, a.lng, s.lat, s.lng) <= rules.stopRadius))
        out.push({
          kind: 'LONG_STOP',
          at: a.at,
          until: fixes[j]!.at,
          lat: a.lat,
          lng: a.lng,
          value: tenth(t / 60),
          place: near(a.lat, a.lng),
        })
      i = j
    }
  }
  // Halte yang seharusnya disinggahi. Halte yang jatuh di masa tanpa sinyal tidak dituduhkan.
  if (n)
    stops.forEach((s, k) => {
      if (s.skipped || (partial && spot && path && path.d[path.stops[k]!]! < spot[0]!.along)) return
      const targets: [number, number][] = [[s.lat, s.lng]]
      if (path) targets.push([path.lat[path.stops[k]!]!, path.lng[path.stops[k]!]!])
      let best = Infinity
      for (const [la, ln] of targets) {
        best = Math.min(best, metres(la, ln, fixes[0]!.lat, fixes[0]!.lng))
        for (let i = 1; i < n; i++)
          best = Math.min(
            best,
            toLine(la, ln, fixes[i - 1]!.lat, fixes[i - 1]!.lng, fixes[i]!.lat, fixes[i]!.lng)[0],
          )
      }
      const d = path?.d[path.stops[k]!],
        blind =
          d !== undefined &&
          (gaps.some(([a, b]) => d >= a - 500 && d <= b + 500) ||
            (fixes[0]!.at - start >= gap && d <= spot![0]!.along) ||
            (end - fixes[n - 1]!.at >= gap && d >= spot![n - 1]!.along))
      if (best > rules.stopRadius && !blind)
        out.push({
          kind: 'MISSED_STOP',
          at: null,
          until: null,
          lat: s.lat,
          lng: s.lng,
          value: tenth(best / 1000),
          place: s.name,
        })
    })

  const gpsKm = n > 1 ? tenth(gps / 1000) : null,
    driverKm = km.start !== null && km.end !== null ? km.end - km.start : null,
    flat = { at: null, until: null, lat: null, lng: null }
  if (driverKm === null)
    out.push({
      kind: 'KM_MISSING',
      ...flat,
      value: +(km.start === null) + +(km.end === null),
      place:
        km.start === null && km.end === null
          ? 'KM awal dan akhir'
          : km.start === null
            ? 'KM awal'
            : 'KM akhir',
    })
  else if (
    gpsKm !== null &&
    coverage >= rules.minCoverage &&
    Math.abs(driverKm - gpsKm) > Math.max(rules.kmMin, (gpsKm * rules.kmPct) / 100)
  )
    out.push({ kind: 'KM_GAP', ...flat, value: tenth(driverKm - gpsKm), place: null })
  if (
    km.start !== null &&
    km.previous !== null &&
    (km.start < km.previous || km.start - km.previous > rules.idleKm)
  )
    out.push({ kind: 'KM_IDLE', ...flat, value: km.start - km.previous, place: null })
  const order = (f: Finding) => f.at ?? (f.kind.startsWith('KM') ? -1 : Infinity)
  out.sort((a, b) => (order(a) === order(b) ? 0 : order(a) - order(b)))
  return {
    plannedKm: path && !partial ? tenth(path.d[path.d.length - 1]! / 1000) : null,
    gpsKm,
    driverKm,
    coverage,
    maxSpeed: n ? Math.round(Math.max(...fixes.map((f) => f.speed))) : null,
    findings: out,
  }
}

export type Scene =
  | 'CLEAR'
  | 'DETOUR'
  | 'DETOUR_OK'
  | 'KM_HIGH'
  | 'KM_MISSING'
  | 'SPEED'
  | 'LONG_STOP'
  | 'SKIP_STOP'
  | 'GAP'
// Jejak contoh untuk data demo: mengikuti jalur asli, dengan satu kejanggalan sesuai adegannya.
export function sampleTrack(
  p: Path,
  offsets: number[],
  start: number,
  end: number,
  scene: Scene,
): Fix[] {
  const total = offsets[offsets.length - 1]! * 60,
    span = end - start,
    out: Fix[] = [],
    skip = (offsets[1]! * 60) / total
  const [from, to] =
      scene === 'SKIP_STOP'
        ? [Math.max(0.02, skip - 0.08), Math.min(0.98, skip + 0.1)]
        : [0.4, 0.55],
    width = scene === 'SKIP_STOP' ? 0.02 : 0.045
  // Arah simpangan tetap selama memutar, supaya jejaknya tidak bolak-balik menyeberangi jalur.
  const a0 = along(p, offsets, from * total),
    b0 = along(p, offsets, to * total),
    h = Math.atan2(b0.lng - a0.lng, b0.lat - a0.lat)
  for (let t = 0; t <= span; t += 30) {
    let f = t / span
    if (scene === 'GAP' && f > 0.3 && f < 0.42) continue
    if (scene === 'LONG_STOP') {
      const hold = (25 * 60) / span,
        a = 0.45
      f = f < a ? f : f < a + hold ? a : a + ((f - a - hold) * (1 - a)) / (1 - a - hold)
    }
    const x = along(p, offsets, f * total),
      bend =
        (scene.startsWith('DETOUR') || scene === 'SKIP_STOP') && f > from && f < to
          ? Math.sin(((f - from) / (to - from)) * Math.PI) * width
          : 0
    const fast = scene === 'SPEED' && f > 0.6 && f < 0.6 + 240 / span,
      still = scene === 'LONG_STOP' && t / span >= 0.45 && t / span < 0.45 + (25 * 60) / span
    out.push({
      at: start + t,
      lat: x.lat - Math.sin(h) * bend,
      lng: x.lng + Math.cos(h) * bend,
      speed: still ? 0 : fast ? 112 : Math.min(95, x.speed),
    })
  }
  return out
}
