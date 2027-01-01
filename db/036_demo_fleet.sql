-- DML demo: satu bus untuk tiap arah di setiap koridor, sudah di jalan sejak data dipasang, lalu bolak-balik terus.
-- SEMUA bus, pramudi, penumpang, dan jadwal di sini REKAAN. Jangan dijalankan di produksi.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
SELECT setseed(0.42);

-- Memberangkatkan satu bus demo lewat semua pintu yang sama dengan bus sungguhan: tarif, kursi, pembayaran, pemeriksaan, dan konfirmasi pramudi.
CREATE FUNCTION ops.demo_depart(p_vehicle uuid, p_route uuid, p_at timestamptz, p_delay int) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v fleet.vehicle; r network.route; y fleet.vehicle_type; tr uuid; insp uuid; b uuid; q record; seats text[]; crw uuid; usr uuid; n int; k int; i int := 0; last_seq int; mins int; ref text; box bigint;
BEGIN
  SELECT * INTO v FROM fleet.vehicle WHERE id = p_vehicle; SELECT * INTO r FROM network.route WHERE id = p_route; SELECT * INTO y FROM fleet.vehicle_type WHERE id = v.type_id;
  SELECT max(seq), max(offset_min) INTO last_seq, mins FROM network.route_stop WHERE route_id = r.id;
  SELECT c.id, c.user_id INTO crw, usr FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id WHERE u.employee_no = 'DEMO-P-' || v.code;
  SELECT COALESCE(max(id), 0) INTO box FROM core.outbox;
  ref := v.code || '-' || to_char(p_at, 'YYMMDDHH24MI');
  INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, delay_min, is_demo)
    VALUES ('JLN-' || ref, r.id, v.type_id, v.id, p_at::date, now() + interval '1 day', now() + interval '1 day' + make_interval(mins => mins), 0, true) RETURNING id INTO tr;  -- dijual sebelum berangkat, sama seperti bus sungguhan
  n := floor(y.capacity * (0.3 + 0.6 * random())); SELECT * INTO q FROM pricing.quote(tr, 1, last_seq);
  IF r.seat_selection THEN SELECT array_agg(seat_no ORDER BY random()) INTO seats FROM fleet.seat_layout_cell WHERE layout_id = y.layout_id AND kind = 'SEAT'; END IF;
  WHILE i < n LOOP
    k := least(n - i, 4);
    INSERT INTO sales.booking (code, channel, contact_name, contact_phone, fare_total, expires_at, idempotency_key)
      VALUES ('DMJ' || upper(substr(md5(ref || i), 1, 9)), 'APP', 'Demo Penumpang', '+620000000001', q.total * k, now() + interval '20 minutes', 'demo-jln-' || ref || '-' || i) RETURNING id INTO b;
    INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price, price_detail)
      SELECT b, tr, 1, last_seq, seats[i + g], 'Demo Penumpang ' || (i + g), CASE WHEN g % 2 = 0 THEN 'ADULT_FEMALE' ELSE 'ADULT_MALE' END, q.total, q.detail FROM generate_series(1, k) g;
    INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount) VALUES (b, 'DEMO', (ARRAY['QRIS','VA','GOPAY'])[1 + i % 3], 'demo-jln-' || ref || '-' || i, q.total * k);
    IF sales.confirm_payment('DEMO', 'demo-jln-' || ref || '-' || i, 'demo-jln-' || ref || '-' || i, q.total * k) <> 'PAID' THEN RAISE EXCEPTION 'seed perjalanan gagal'; END IF;
    i := i + k;
  END LOOP;
  UPDATE ops.trip SET depart_at = p_at, arrive_at = p_at + make_interval(mins => mins), delay_min = p_delay WHERE id = tr;
  INSERT INTO ops.trip_crew (trip_id, crew_id, duty, confirmed_at) VALUES (tr, crw, 'DRIVER', p_at - interval '1 hour');
  INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, trip_id, inspector_id, odometer_km, started_at)
    SELECT gen_random_uuid(), c.id, v.id, tr, usr, v.odometer_km, p_at - interval '40 minutes' FROM maint.checklist c WHERE c.code = 'PRE_TRIP' RETURNING id INTO insp;
  INSERT INTO maint.inspection_answer (inspection_id, item_id, answer) SELECT insp, x.id, 'OK' FROM maint.checklist_item x JOIN maint.checklist c ON c.id = x.checklist_id WHERE c.code = 'PRE_TRIP';
  PERFORM maint.submit_inspection(insp);
  UPDATE ops.trip SET status = 'BOARDING' WHERE id = tr;
  UPDATE sales.ticket SET status = 'BOARDED' WHERE trip_id = tr AND status = 'ISSUED';
  UPDATE ops.trip SET status = 'DEPARTED' WHERE id = tr;
  -- Penumpang rekaan tidak perlu dikabari; antrean pesan tetap untuk akun yang benar-benar dipakai saat demo.
  UPDATE core.outbox SET published_at = now() WHERE id > box AND published_at IS NULL AND (payload ->> 'tripId' = tr::text OR payload ->> 'bookingId' IN (SELECT booking_id::text FROM sales.ticket WHERE trip_id = tr));
  RETURN tr;
END $$;

-- Dipanggil worker di mode lokal. Bus yang tiba istirahat tiga menit, lalu kembali ke arah sebaliknya.
CREATE FUNCTION ops.demo_roll() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE x record; n int := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('damri.demo_roll')) THEN RETURN 0; END IF;
  UPDATE sales.ticket k SET status = 'COMPLETED' FROM ops.trip t WHERE t.id = k.trip_id AND k.status = 'BOARDED' AND t.is_demo AND t.status = 'DEPARTED' AND now() >= t.arrive_at + make_interval(mins => t.delay_min);
  UPDATE ops.trip SET status = 'ARRIVED' WHERE is_demo AND status = 'DEPARTED' AND now() >= arrive_at + make_interval(mins => delay_min);
  FOR x IN SELECT DISTINCT ON (v.id) v.id AS vehicle, b.id AS route, t.arrive_at + make_interval(mins => t.delay_min) AS arrived, t.status FROM fleet.vehicle v JOIN ops.trip t ON t.vehicle_id = v.id JOIN network.route_path p ON p.route_id = t.route_id
      JOIN network.route_path o ON o.line_code = p.line_code AND o.route_id <> p.route_id JOIN network.route b ON b.id = o.route_id WHERE v.is_demo AND v.code LIKE 'BUS-%' ORDER BY v.id, t.depart_at DESC LOOP
    CONTINUE WHEN x.status <> 'ARRIVED' OR now() < x.arrived + interval '3 minutes' OR fleet.block_reason(x.vehicle, current_date + 2) IS NOT NULL;
    PERFORM ops.demo_depart(x.vehicle, x.route, now(), CASE WHEN random() < 0.08 THEN 20 + floor(random() * 25)::int ELSE floor(random() * 8)::int END); n := n + 1;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION ops.demo_depart(uuid, uuid, timestamptz, int), ops.demo_roll() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.demo_roll() TO damri_app;

CREATE TEMP TABLE plan ON COMMIT DROP AS
SELECT 'BUS-' || h.line_code || CASE WHEN row_number() OVER w = 1 THEN 'A' ELSE 'B' END AS code, r.id AS route_id, r.branch_id, row_number() OVER (ORDER BY h.line_code, r.code) AS n, s.mins,
  COALESCE((SELECT y.id FROM fleet.vehicle_type y WHERE y.code = CASE f.class_code WHEN 'SHUTTLE' THEN CASE WHEN s.mins < 45 AND r.service = 'AIRPORT' AND hashtext(h.line_code) % 3 = 0 THEN 'HIACE' ELSE 'MEDIUM_LONG' END ELSE 'BUS_' || f.class_code END), NULL) AS type_id
FROM network.route_path h JOIN network.route r ON r.id = h.route_id CROSS JOIN LATERAL (SELECT max(offset_min) AS mins FROM network.route_stop WHERE route_id = r.id) s
  CROSS JOIN LATERAL (SELECT class_code FROM pricing.fare WHERE route_id = r.id AND status = 'APPROVED' ORDER BY class_code LIMIT 1) f WINDOW w AS (PARTITION BY h.line_code ORDER BY r.code);
INSERT INTO fleet.vehicle (code, plate_no, type_id, branch_id, year_made, odometer_km, is_demo) SELECT code, 'DEMO ' || (1000 + n), type_id, branch_id, 2016 + (n * 7 % 10)::int, 60000 + (n * 7919 % 620000)::int, true FROM plan;
INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on) SELECT v.id, k, 'DEMO-' || k || '-' || v.code, current_date - 100, current_date + 120 + abs(hashtext(v.code || k)) % 200 FROM fleet.vehicle v JOIN plan p ON p.code = v.code, unnest(ARRAY['STNK','BLUE','KPS']) k;
INSERT INTO maint.service_record (vehicle_id, plan_id, done_on, odometer_km) SELECT v.id, s.id, current_date - 5 - (p.n % 60)::int, v.odometer_km - 500 - (p.n * 37 % 6000)::int FROM fleet.vehicle v JOIN plan p ON p.code = v.code JOIN maint.service_plan s ON s.vehicle_type_id = v.type_id;
INSERT INTO iam.app_user (kind, full_name, email, employee_no, branch_id) SELECT 'STAFF', 'Demo Pramudi ' || substr(code, 5), 'pramudi.' || lower(substr(code, 5)) || '@demo.invalid', 'DEMO-P-' || code, branch_id FROM plan;
INSERT INTO iam.user_role (user_id, role_code, branch_id) SELECT u.id, 'DRIVER', u.branch_id FROM iam.app_user u WHERE u.employee_no LIKE 'DEMO-P-%';
INSERT INTO ops.crew (user_id, branch_id, kind, licence_class, licence_expires_on) SELECT id, branch_id, 'DRIVER', 'B2 Umum', current_date + 500 FROM iam.app_user WHERE employee_no LIKE 'DEMO-P-%';
-- Posisi awal tersebar rata di sepanjang jalan, delapan persen terlambat.
SELECT count(ops.demo_depart(v.id, p.route_id, date_trunc('minute', now()) - make_interval(mins => floor(p.mins * (0.03 + 0.87 * random()))::int), CASE WHEN p.n % 12 = 5 THEN 20 + (p.n % 23)::int ELSE (p.n * 3 % 9)::int END)) FROM plan p JOIN fleet.vehicle v ON v.code = p.code;
INSERT INTO ops.position_latest (vehicle_id, trip_id, lat, lng, speed_kmh, heading, recorded_at, source) SELECT t.vehicle_id, t.id, s.lat, s.lng, 0, 0, now(), 'SIMULATED' FROM ops.trip t JOIN network.route_stop x ON x.route_id = t.route_id AND x.seq = 1 JOIN network.stop s ON s.id = x.stop_id WHERE t.code LIKE 'JLN-%' ON CONFLICT DO NOTHING;
COMMIT;
