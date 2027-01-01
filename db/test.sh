#!/usr/bin/env bash
# Uji skema di PostgreSQL sekali pakai (Docker). Tidak menyentuh database lain dan tidak membuka port.
set -euo pipefail
cd "$(dirname "$0")"
C="damri-db-test-$$"
trap 'docker rm -f "$C" >/dev/null 2>&1 || true' EXIT
docker run -d --rm --name "$C" -e POSTGRES_HOST_AUTH_METHOD=trust --tmpfs /var/lib/postgresql/data postgres:17-alpine >/dev/null
q() { docker exec -i "$C" psql -h 127.0.0.1 -U postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
for _ in $(seq 40); do q -c 'select 1' >/dev/null 2>&1 && break; sleep 0.5; done
for f in 001_schema 002_rules 003_api_security 010_reference 011_reference_api 012_office 013_governance_reports_care 014_inspection_photo 015_route_path 016_fleet_passport_safety 017_four_roles 018_trip_actions 019_fleet_actions 021_crew_link 022_trip_audit 023_expiry_reminders 024_route_corridor 025_promo_web 026_public_map 027_daily_ops 028_smart_search 029_places 048_traveler_care 049_counter_city 020_research 030_demo 031_demo_api 032_demo_live 033_demo_office 034_demo_governance 035_demo_network 045_demo_route_paths 036_demo_fleet 037_demo_fleet_passport 038_demo_roles 039_demo_route_variant 046_demo_route_variants 040_demo_trip_actions 041_demo_fleet_actions 042_demo_crew_link 043_demo_trip_audit 044_demo_reminders 047_demo_promo 050_demo_counter_city; do echo "== $f"; q < "$f.sql"; done
echo "== aturan"; q -At < tests/rules_test.sql | tail -1
echo "== demo internet"; q < hosted/051_hosted_roll.sql; q -At < tests/hosted_test.sql | tail -1
echo "== 20 pembeli berebut satu kursi"
for i in $(seq 20); do
  q -At >/dev/null 2>&1 <<SQL &
BEGIN; WITH b AS (INSERT INTO sales.booking (code, channel, contact_name, contact_phone, fare_total, expires_at, idempotency_key) VALUES ('RACE$i','APP','x','0',1,now()+interval '9 min','race$i') RETURNING id)
INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price) SELECT b.id, t.id, 1, 3, '40', 'x', 'ADULT_MALE', 1 FROM b, (SELECT id FROM ops.trip WHERE code LIKE 'DEMO-01-%' ORDER BY depart_at DESC LIMIT 1) t; COMMIT;
SQL
done; wait
n=$(q -At -c "SELECT count(*) FROM sales.ticket k JOIN sales.booking b ON b.id=k.booking_id WHERE b.code LIKE 'RACE%'")
echo "tiket terbit: $n"; [ "$n" = 1 ]
echo "== ringkasan"; q -At -c "SELECT count(*) || ' tabel' FROM pg_tables WHERE schemaname IN ('core','iam','network','fleet','ops','pricing','sales','maint','charter','cargo','care','audit','staging')" -c "SELECT code || ' risiko ' || score || COALESCE(' | ' || blocked_by, '') FROM maint.v_vehicle_risk ORDER BY score DESC"
echo LULUS
