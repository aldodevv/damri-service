-- DML demo: contoh tindakan pada perjalanan dan satu rombongan. Semua orang REKAAN. Jangan dijalankan di produksi.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
DO $$ DECLARE g uuid; tr uuid; v fleet.vehicle; r network.route; who uuid; at timestamptz := (current_date + 9)::timestamp + interval '7 hours'; i int; n int := 0; mins int; BEGIN
  SELECT id INTO who FROM iam.app_user WHERE email = 'admin@demo.invalid'; SELECT * INTO r FROM network.route WHERE code = 'GBR-MET'; SELECT max(offset_min) INTO mins FROM network.route_stop WHERE route_id = r.id;
  INSERT INTO ops.trip_group (code, name, branch_id, created_by) VALUES ('RMB-DEMO01', 'Wisata Sekolah Demo', r.branch_id, who) RETURNING id INTO g;
  FOR v IN SELECT * FROM fleet.vehicle WHERE code IN ('DEMO-01','DEMO-05') ORDER BY code LOOP
    n := n + 1;
    INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, group_id, is_demo) VALUES ('RMB-DEMO01-' || n, r.id, v.type_id, v.id, current_date + 9, at, at + make_interval(mins => mins), g, true) RETURNING id INTO tr;
    INSERT INTO ops.trip_event (trip_id, kind, by_user) VALUES (tr, 'TRIP_CREATED', who);
    INSERT INTO ops.trip_guest SELECT tr, x, 'Demo Rombongan ' || (n - 1) * 20 + x FROM generate_series(1, 20) x;
  END LOOP;
END $$;
COMMIT;
