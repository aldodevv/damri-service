import { routePaths, tripPath } from './live.js'
import { rows, sql, type Db, type Trx } from './platform/db.js'
import { inspect, sampleTrack, type Fix, type Rules, type Scene, type Stop } from './track.js'

const RULES: Record<keyof Rules, string> = {
  kmPct: 'km_tolerance_pct',
  kmMin: 'km_tolerance_km',
  idleKm: 'km_idle_km',
  radius: 'route_radius_m',
  offMinutes: 'off_route_minutes',
  stopRadius: 'stop_radius_m',
  stopMinutes: 'stop_minutes',
  maxSpeed: 'max_speed_kmh',
  speedMinutes: 'speed_minutes',
  gapMinutes: 'gap_minutes',
  minCoverage: 'min_coverage_pct',
}
export async function auditRules(db: Db | Trx): Promise<Rules> {
  const s = await rows(
    db,
    sql<{
      key: string
      value: string
    }>`SELECT key, value FROM core.setting WHERE key LIKE 'audit.%'`,
  )
  return Object.fromEntries(
    Object.entries(RULES).map(([k, name]) => {
      const v = Number(s.find((x) => x.key === `audit.${name}`)?.value)
      if (!Number.isFinite(v)) throw new Error(`pengaturan audit.${name} tidak ada`)
      return [k, v]
    }),
  ) as unknown as Rules
}
// Jejak satu bus pada satu rentang waktu, paling rapat satu titik tiap 15 detik.
export const readTrack = (
  db: Db | Trx,
  vehicle: string,
  start: string | number,
  end: string | number,
) =>
  rows(
    db,
    sql<Fix & { source: string }>`
  SELECT DISTINCT ON (floor(extract(epoch FROM recorded_at) / 15)) extract(epoch FROM recorded_at)::float8 AS at, lat, lng, COALESCE(speed_kmh, 0)::float8 AS speed, source FROM ops.position_history
  WHERE vehicle_id = ${vehicle} AND recorded_at BETWEEN ${typeof start === 'number' ? sql`to_timestamp(${start})` : sql`${start}::timestamptz`} AND ${typeof end === 'number' ? sql`to_timestamp(${end})` : sql`${end}::timestamptz`} ORDER BY floor(extract(epoch FROM recorded_at) / 15), recorded_at`,
  )

interface Todo {
  id: string
  vehicle: string
  driver: string | null
  route: string
  variant: string | null
  variant_from: number
  start: number
  end: number
  partial: boolean
  km_start: number | null
  km_end: number | null
  previous: number | null
  stops: Stop[]
}
// Menghitung perjalanan yang sudah tiba. Aman diulang; hasil yang sudah ditanyakan atau diputuskan tidak disentuh.
export async function auditTrips(db: Db, only?: string) {
  const paths = await routePaths(db),
    rules = await auditRules(db)
  let done = 0
  // Perjalanan demo hanya diaudit bila punya foto KM atau jejak contoh; sisanya tidak ada yang bisa diperiksa.
  const ids = await rows(
    db,
    sql<{ id: string }>`SELECT t.id FROM ops.trip t LEFT JOIN ops.trip_audit a ON a.trip_id = t.id
    WHERE t.status = 'ARRIVED' AND t.vehicle_id IS NOT NULL AND t.arrive_at > now() - interval '14 days' AND (a.trip_id IS NULL OR (a.stale AND a.status IN ('CLEAR','REVIEW'))) AND (${only ?? null}::uuid IS NULL OR t.id = ${only ?? null}::uuid)
      AND (NOT t.is_demo OR EXISTS (SELECT 1 FROM ops.odometer_reading o WHERE o.trip_id = t.id))
      AND (EXISTS (SELECT 1 FROM ops.odometer_reading o WHERE o.trip_id = t.id AND o.vehicle_id = t.vehicle_id AND o.phase = 'END') OR COALESCE((SELECT max(e.at) FROM ops.trip_event e WHERE e.trip_id = t.id AND e.kind = 'ARRIVED'), t.arrive_at + make_interval(mins => t.delay_min)) < now() - make_interval(mins => core.num('audit.reading_minutes')::int))
    ORDER BY t.arrive_at LIMIT 50`,
  )
  for (const { id } of ids)
    await db.transaction().execute(async (trx) => {
      const [t] = await rows(
        trx,
        sql<Todo>`SELECT t.id, t.vehicle_id AS vehicle, t.route_id AS route, t.variant_id AS variant, t.variant_from, t.vehicle_since IS NOT NULL AS partial,
        extract(epoch FROM GREATEST(COALESCE((SELECT min(e.at) FROM ops.trip_event e WHERE e.trip_id = t.id AND e.kind = 'DEPARTED'), t.depart_at), t.vehicle_since))::float8 AS start,
        extract(epoch FROM COALESCE((SELECT max(e.at) FROM ops.trip_event e WHERE e.trip_id = t.id AND e.kind = 'ARRIVED'), t.arrive_at + make_interval(mins => t.delay_min)))::float8 AS "end",
        (SELECT c.user_id FROM ops.trip_crew x JOIN ops.crew c ON c.id = x.crew_id WHERE x.trip_id = t.id AND x.duty = 'DRIVER' AND x.until IS NULL AND x.declined_reason IS NULL LIMIT 1) AS driver,
        s.km AS km_start, z.km AS km_end, (SELECT o.km FROM ops.odometer_reading o WHERE o.vehicle_id = t.vehicle_id AND o.trip_id <> t.id AND o.phase = 'END' AND o.at < s.at ORDER BY o.at DESC LIMIT 1) AS previous,
        (SELECT jsonb_agg(jsonb_build_object('name', p.name, 'lat', p.lat, 'lng', p.lng, 'skipped', x.skipped) ORDER BY x.seq) FROM ops.trip_stop x JOIN network.stop p ON p.id = x.stop_id WHERE x.trip_id = t.id) AS stops
      FROM ops.trip t LEFT JOIN ops.odometer_reading s ON s.trip_id = t.id AND s.vehicle_id = t.vehicle_id AND s.phase = 'START' LEFT JOIN ops.odometer_reading z ON z.trip_id = t.id AND z.vehicle_id = t.vehicle_id AND z.phase = 'END'
      WHERE t.id = ${id} AND NOT EXISTS (SELECT 1 FROM ops.trip_audit a WHERE a.trip_id = t.id AND (NOT a.stale OR a.status NOT IN ('CLEAR','REVIEW'))) FOR UPDATE OF t SKIP LOCKED`,
      )
      if (!t) return
      const fixes = await readTrack(trx, t.vehicle, t.start, t.end),
        r = inspect({
          path: tripPath(paths, t.route, t.variant, t.variant_from),
          stops: t.stops,
          fixes,
          start: t.start,
          end: Math.max(t.start + 60, t.end),
          partial: t.partial,
          km: { start: t.km_start, end: t.km_end, previous: t.previous },
          rules,
        })
      await sql`DELETE FROM ops.trip_audit_event WHERE trip_id = ${id}`.execute(trx)
      await sql`INSERT INTO ops.trip_audit (trip_id, vehicle_id, driver_id, start_at, end_at, planned_km, gps_km, driver_km, samples, coverage_pct, max_speed, source, status)
      VALUES (${id}, ${t.vehicle}, ${t.driver}, to_timestamp(${t.start}), to_timestamp(${Math.max(t.start + 60, t.end)}), ${r.plannedKm}, ${r.gpsKm}, ${r.driverKm}, ${fixes.length}, ${r.coverage}, ${r.maxSpeed}, ${fixes[0]?.source ?? null}, ${r.findings.length ? 'REVIEW' : 'CLEAR'})
      ON CONFLICT (trip_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, driver_id = EXCLUDED.driver_id, analysed_at = now(), stale = false, start_at = EXCLUDED.start_at, end_at = EXCLUDED.end_at, planned_km = EXCLUDED.planned_km, gps_km = EXCLUDED.gps_km, driver_km = EXCLUDED.driver_km, samples = EXCLUDED.samples, coverage_pct = EXCLUDED.coverage_pct, max_speed = EXCLUDED.max_speed, source = EXCLUDED.source, status = EXCLUDED.status`.execute(
        trx,
      )
      if (r.findings.length)
        await sql`INSERT INTO ops.trip_audit_event (trip_id, no, kind, at, until, lat, lng, value, place) SELECT ${id}, no, kind, to_timestamp(at), to_timestamp(until), lat, lng, value, place FROM jsonb_to_recordset(${JSON.stringify(r.findings.map((f, i) => ({ no: i + 1, ...f })))}::jsonb) x(no int, kind text, at float8, until float8, lat float8, lng float8, value numeric, place text)`.execute(
          trx,
        )
      done++
    })
  return done
}

// Hanya demo: membuat jejak dan KM contoh. Tidak pernah menyentuh perjalanan sungguhan.
export async function seedDemoTracks(db: Db) {
  const [has] = await rows(
    db,
    sql<{ ok: boolean }>`SELECT to_regclass('ops.demo_track') IS NOT NULL AS ok`,
  )
  if (!has!.ok) return 0
  const paths = await routePaths(db)
  // Perjalanan demo yang KM-nya difoto driver lewat aplikasi ikut diberi jejak wajar.
  const list = await rows(
    db,
    sql<{
      id: string
      vehicle: string
      driver: string
      route: string
      variant: string | null
      variant_from: number
      scene: Scene
      seeded: boolean
      start: number
      end: number
      offsets: number[]
      odo: number
    }>`
    SELECT t.id, t.vehicle_id AS vehicle, c.user_id AS driver, t.route_id AS route, t.variant_id AS variant, t.variant_from, COALESCE(d.scene, 'CLEAR') AS scene, d.trip_id IS NOT NULL AS seeded, v.odometer_km AS odo,
      extract(epoch FROM COALESCE((SELECT min(e.at) FROM ops.trip_event e WHERE e.trip_id = t.id AND e.kind = 'DEPARTED'), t.depart_at))::float8 AS start, extract(epoch FROM COALESCE((SELECT max(e.at) FROM ops.trip_event e WHERE e.trip_id = t.id AND e.kind = 'ARRIVED'), t.arrive_at + make_interval(mins => t.delay_min)))::float8 AS "end",
      (SELECT array_agg(x.offset_min ORDER BY x.seq) FROM ops.trip_stop x WHERE x.trip_id = t.id) AS offsets
    FROM ops.trip t JOIN fleet.vehicle v ON v.id = t.vehicle_id JOIN ops.trip_crew x ON x.trip_id = t.id AND x.duty = 'DRIVER' AND x.until IS NULL AND x.declined_reason IS NULL JOIN ops.crew c ON c.id = x.crew_id LEFT JOIN ops.demo_track d ON d.trip_id = t.id
    WHERE t.is_demo AND t.status = 'ARRIVED' AND (d.made_at IS NULL AND d.trip_id IS NOT NULL OR d.trip_id IS NULL AND EXISTS (SELECT 1 FROM ops.odometer_reading o WHERE o.trip_id = t.id) AND NOT EXISTS (SELECT 1 FROM ops.trip_audit a WHERE a.trip_id = t.id)) ORDER BY t.arrive_at LIMIT 50`,
  )
  for (const t of list)
    await db.transaction().execute(async (trx) => {
      const p = tripPath(paths, t.route, t.variant, t.variant_from)
      if (p && t.end - t.start > 600) {
        const fixes = sampleTrack(p, t.offsets, t.start, t.end, t.scene)
        await sql`INSERT INTO ops.position_history (vehicle_id, recorded_at, lat, lng, speed_kmh, source) SELECT ${t.vehicle}, to_timestamp(at), lat, lng, speed, 'SIMULATED' FROM jsonb_to_recordset(${JSON.stringify(fixes)}::jsonb) x(at float8, lat float8, lng float8, speed real) ON CONFLICT DO NOTHING`.execute(
          trx,
        )
        if (t.seeded) {
          let m = 0
          for (let i = 1; i < fixes.length; i++) {
            const a = fixes[i - 1]!,
              b = fixes[i]!
            m += Math.hypot(
              (b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180) * 111.32,
              (b.lat - a.lat) * 110.574,
            )
          }
          const first = Math.max(0, t.odo - 400),
            last = first + Math.round(m * (t.scene === 'KM_HIGH' ? 1.27 : 1.01))
          await sql`INSERT INTO ops.odometer_reading (client_uuid, trip_id, vehicle_id, driver_id, phase, km, at) VALUES (gen_random_uuid(), ${t.id}, ${t.vehicle}, ${t.driver}, 'START', ${first}, to_timestamp(${t.start - 600}))`.execute(
            trx,
          )
          if (t.scene !== 'KM_MISSING')
            await sql`INSERT INTO ops.odometer_reading (client_uuid, trip_id, vehicle_id, driver_id, phase, km, at) VALUES (gen_random_uuid(), ${t.id}, ${t.vehicle}, ${t.driver}, 'END', ${last}, to_timestamp(${t.end + 300}))`.execute(
              trx,
            )
        }
      }
      if (t.seeded)
        await sql`UPDATE ops.demo_track SET made_at = now() WHERE trip_id = ${t.id}`.execute(trx)
    })
  return list.length
}
// Audit mendadak mingguan; sistem yang memilih busnya.
export const pickSurprise = async (db: Db) =>
  (await rows(db, sql<{ n: number }>`SELECT maint.pick_surprise() AS n`))[0]!.n
