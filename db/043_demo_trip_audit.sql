-- DML demo tahap 5: perjalanan selesai REKAAN dengan jejak yang wajar dan yang janggal. Jangan dijalankan di produksi.
BEGIN;
CREATE TABLE ops.demo_track (trip_id uuid PRIMARY KEY REFERENCES ops.trip, scene text NOT NULL, made_at timestamptz);
COMMENT ON TABLE ops.demo_track IS 'Hanya demo: worker membuat jejak posisi dan KM contoh sesuai adegan ini';
GRANT SELECT, UPDATE ON ops.demo_track TO damri_app;
DO $$
DECLARE x record; t uuid; dep timestamptz; mins int; me uuid := (SELECT c.id FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id WHERE u.email = 'driver1@demo.invalid');
  scenes text[] := ARRAY['DETOUR','KM_HIGH','SPEED','LONG_STOP','SKIP_STOP','KM_MISSING','DETOUR_OK','GAP'];
BEGIN
  FOR x IN SELECT row_number() OVER (ORDER BY md5(v.code)) AS n, v.id, v.type_id, v.code, r.id AS route, c.id AS crew
    FROM fleet.vehicle v JOIN LATERAL (SELECT route_id FROM ops.trip WHERE vehicle_id = v.id AND status = 'DEPARTED' ORDER BY depart_at DESC LIMIT 1) l ON true JOIN network.route r ON r.id = l.route_id
    JOIN iam.app_user u ON u.employee_no = 'DEMO-P-' || v.code JOIN ops.crew c ON c.user_id = u.id JOIN network.route_path p ON p.route_id = r.id
    WHERE v.code LIKE 'BUS-%' AND fleet.block_reason(v.id, current_date) IS NULL AND (SELECT max(offset_min) FROM network.route_stop WHERE route_id = r.id) BETWEEN 150 AND 600 AND (SELECT count(*) FROM network.route_stop WHERE route_id = r.id) >= 3 ORDER BY 1 LIMIT 26 LOOP
    SELECT max(offset_min) INTO mins FROM network.route_stop WHERE route_id = x.route;
    dep := date_trunc('hour', now()) - make_interval(days => 2 + (x.n % 4)::int, hours => (x.n % 5)::int);
    INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, status, is_demo) VALUES ('SLS-' || x.code || '-' || to_char(dep, 'YYMMDDHH24MI'), x.route, x.type_id, x.id, dep::date, dep, dep + make_interval(mins => mins), 'ARRIVED', true) RETURNING id INTO t;
    -- Satu perjalanan janggal milik driver1, supaya alur minta penjelasan bisa dicoba di HP.
    INSERT INTO ops.trip_crew (trip_id, crew_id, duty, confirmed_at) VALUES (t, CASE WHEN x.n = 2 THEN me ELSE x.crew END, 'DRIVER', dep - interval '1 hour');
    INSERT INTO ops.demo_track (trip_id, scene) VALUES (t, COALESCE(scenes[x.n], 'CLEAR'));
    -- Penyimpangan yang sudah ada penjelasannya: jalan tertutup yang dilaporkan driver.
    IF scenes[x.n] = 'DETOUR_OK' THEN INSERT INTO ops.incident (trip_id, vehicle_id, reported_by, kind, severity, description, at, status, resolution, resolved_at, resolved_by)
      SELECT t, x.id, c.user_id, 'ROAD_CLOSED', 'HIGH', 'Jembatan ditutup, memutar lewat jalan kabupaten', dep + make_interval(mins => mins * 2 / 5), 'RESOLVED', 'Memutar atas izin kantor', dep + make_interval(mins => mins * 3 / 5), (SELECT id FROM iam.app_user WHERE email = 'admin@demo.invalid') FROM ops.crew c WHERE c.id = x.crew; END IF;
  END LOOP;
END $$;
SELECT maint.pick_surprise();
-- Pemeriksaan bulanan yang baru selesai, supaya penilaian kelaikan bisa dicoba.
DO $$ DECLARE v record; i uuid; k uuid := (SELECT id FROM maint.checklist WHERE code = 'MONTHLY'); a uuid := (SELECT id FROM iam.app_user WHERE email = 'auditor@demo.invalid'); BEGIN
  FOR v IN SELECT s.id, x.odometer_km FROM maint.v_fleet_safety s JOIN fleet.vehicle x ON x.id = s.id WHERE s.safety_grade = 'A' AND x.code LIKE 'BUS-%' ORDER BY s.code LIMIT 3 LOOP
    INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, inspector_id, odometer_km, started_at) VALUES (gen_random_uuid(), k, v.id, a, v.odometer_km, now() - interval '3 hours') RETURNING id INTO i;
    INSERT INTO maint.inspection_answer (inspection_id, item_id, answer) SELECT i, id, 'OK' FROM maint.checklist_item WHERE checklist_id = k;
    PERFORM maint.submit_inspection(i);
  END LOOP; END $$;
COMMIT;
