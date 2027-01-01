-- Uji db/hosted/051_hosted_roll.sql di atas data demo. Semua perubahan dibatalkan di akhir.
\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.ok(c boolean, name text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN IF c IS NOT TRUE THEN RAISE EXCEPTION 'GAGAL: %', name; END IF; END $$;
SELECT pg_temp.ok(has_function_privilege('damri_app', 'ops.hosted_roll(integer)', 'execute') AND NOT has_function_privilege('damri_app', 'ops.hosted_depart(uuid)', 'execute'), 'aplikasi hanya boleh memanggil pintu utamanya');
CREATE TEMP TABLE bus AS SELECT v.id, v.type_id, v.branch_id FROM fleet.vehicle v WHERE v.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM maint.v_vehicle_risk k WHERE k.code = v.code AND k.blocked_by IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM ops.trip t WHERE t.vehicle_id = v.id AND (t.status IN ('BOARDING', 'DEPARTED') OR t.status = 'ARRIVED' AND t.arrive_at > now())) AND NOT EXISTS (SELECT 1 FROM fleet.vehicle_assignment a LEFT JOIN ops.trip t ON t.id = a.trip_id WHERE a.vehicle_id = v.id AND t.id IS NULL AND a.during && tstzrange(now() - interval '3 hours', now() + interval '30 hours')) LIMIT 1;
SELECT pg_temp.ok((SELECT count(*) FROM bus) = 1, 'ada bus yang tidak sedang di jalan');
UPDATE ops.trip SET status = 'CANCELLED' WHERE vehicle_id = (SELECT id FROM bus) AND status = 'SCHEDULED';
INSERT INTO iam.app_user (kind, full_name, email, employee_no) VALUES ('STAFF', 'Uji Robot', 'driver.uji@demo.invalid', 'UJI-R1');
INSERT INTO iam.user_role (user_id, role_code) SELECT id, 'DRIVER' FROM iam.app_user WHERE employee_no = 'UJI-R1';
INSERT INTO ops.crew (user_id, branch_id, kind, licence_class, licence_expires_on) SELECT u.id, b.branch_id, 'DRIVER', 'B2 Umum', CURRENT_DATE + 400 FROM iam.app_user u, bus b WHERE u.employee_no = 'UJI-R1';
INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at) SELECT 'UJI-HOSTED', (SELECT r.id FROM network.route r WHERE r.branch_id = b.branch_id ORDER BY r.code LIMIT 1), b.type_id, b.id, CURRENT_DATE, now() + interval '10 minutes', now() + interval '2 hours' FROM bus b;
SELECT ops.hosted_roll(500);
SELECT pg_temp.ok((SELECT status FROM ops.trip WHERE code = 'UJI-HOSTED') = 'BOARDING', 'sepuluh menit sebelum berangkat: penumpang naik');
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM ops.trip_crew c JOIN ops.trip t ON t.id = c.trip_id WHERE t.code = 'UJI-HOSTED' AND c.active AND c.confirmed_at IS NOT NULL), 'driver ditugaskan dan mengonfirmasi');
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM maint.inspection i JOIN ops.trip t ON t.id = i.trip_id WHERE t.code = 'UJI-HOSTED' AND i.result IN ('PASS', 'MINOR')), 'bus diperiksa sebelum berangkat; aturannya tidak dilewati');
SELECT pg_temp.ok(ops.hosted_roll(500) >= 0 AND (SELECT status FROM ops.trip WHERE code = 'UJI-HOSTED') = 'BOARDING', 'belum waktunya: tidak berangkat dulu');
ROLLBACK;
SELECT 'hosted_roll: 5 aturan lulus';
