// Jalankan sebagai pemilik database: MIGRATE_DATABASE_URL=... [APP_DB_PASSWORD=...] pnpm migrate [--demo]
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'

const demo = process.argv.includes('--demo'),
  hosted = process.argv.includes('--hosted'),
  dir = process.env.MIGRATIONS_DIR ?? join(process.cwd(), 'db')
if (demo && process.env.APP_ENV !== 'local') throw new Error('Data demo hanya untuk APP_ENV=local')
if (hosted && process.env.APP_ENV !== 'demo') throw new Error('--hosted hanya untuk APP_ENV=demo')
const files = [
  '001_schema',
  '002_rules',
  '003_api_security',
  '010_reference',
  '011_reference_api',
  '012_office',
  '013_governance_reports_care',
  '014_inspection_photo',
  '015_route_path',
  '016_fleet_passport_safety',
  '017_four_roles',
  '018_trip_actions',
  '019_fleet_actions',
  '021_crew_link',
  '022_trip_audit',
  '023_expiry_reminders',
  '024_route_corridor',
  '025_promo_web',
  '026_public_map',
  '027_daily_ops',
  '028_smart_search',
  '029_places',
  '048_traveler_care',
  '049_counter_city',
  ...(demo
    ? [
        '020_research',
        '030_demo',
        '031_demo_api',
        '032_demo_live',
        '033_demo_office',
        '034_demo_governance',
        '035_demo_network',
        '045_demo_route_paths',
        '036_demo_fleet',
        '037_demo_fleet_passport',
        '038_demo_roles',
        '039_demo_route_variant',
        '046_demo_route_variants',
        '040_demo_trip_actions',
        '041_demo_fleet_actions',
        '042_demo_crew_link',
        '043_demo_trip_audit',
        '044_demo_reminders',
        '047_demo_promo',
        '050_demo_counter_city',
      ]
    : []),
  ...(hosted ? ['hosted/051_hosted_roll'] : []),
]

const db = new pg.Client({ connectionString: process.env.MIGRATE_DATABASE_URL })
await db.connect()
await db.query('SELECT pg_advisory_lock(727001)')
await db.query(
  'CREATE TABLE IF NOT EXISTS public.schema_migration (name text PRIMARY KEY, sha384 text NOT NULL, at timestamptz NOT NULL DEFAULT now())',
)
const done = new Map(
  (
    await db.query<{ name: string; sha384: string }>(
      'SELECT name, sha384 FROM public.schema_migration',
    )
  ).rows.map((r) => [r.name, r.sha384]),
)
for (const f of files) {
  const body = readFileSync(join(dir, `${f}.sql`), 'utf8'),
    hash = createHash('sha384').update(body).digest('hex')
  if (done.has(f)) {
    if (done.get(f) !== hash)
      throw new Error(`${f}.sql berubah setelah dijalankan. Buat file migrasi baru.`)
    continue
  }
  await db.query(body)
  await db.query('INSERT INTO public.schema_migration (name, sha384) VALUES ($1, $2)', [f, hash])
  console.log(`ok ${f}`)
}
// Tanpa statistik, kueri armada pada database baru jauh lebih lambat sampai autovacuum berjalan.
if (files.some((f) => !done.has(f))) await db.query('ANALYZE')
if (process.env.APP_DB_PASSWORD) {
  const pw = pg.escapeLiteral(process.env.APP_DB_PASSWORD),
    has = (await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'damri_api'")).rowCount
  await db.query(
    has
      ? `ALTER ROLE damri_api PASSWORD ${pw}`
      : `CREATE ROLE damri_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${pw} IN ROLE damri_app`,
  )
}
await db.end()
