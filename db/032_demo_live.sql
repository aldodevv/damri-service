-- DML demo: suasana hari ini untuk dashboard. Rekaan, jangan dijalankan di produksi.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
-- Dua bus sedang di jalan
INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, delay_min, is_demo)
SELECT 'LIVE-' || v.code, r.id, v.type_id, v.id, (now() - x.ago)::date, now() - x.ago, now() - x.ago + interval '570 minutes', x.late, true
FROM (VALUES ('DEMO-07', interval '3 hours', 0, 'GBR-MET'), ('DEMO-04', interval '5 hours', 25, 'MET-GBR')) x(c, ago, late, rt) JOIN fleet.vehicle v ON v.code = x.c JOIN network.route r ON r.code = x.rt;
INSERT INTO ops.trip_crew (trip_id, crew_id, duty, confirmed_at) SELECT t.id, c.id, 'DRIVER', now() FROM ops.trip t JOIN fleet.vehicle v ON v.id = t.vehicle_id
JOIN iam.app_user u ON u.email = CASE v.code WHEN 'DEMO-07' THEN 'driver1' ELSE 'driver3' END || '@demo.invalid' JOIN ops.crew c ON c.user_id = u.id WHERE t.code LIKE 'LIVE-%';
DO $$ DECLARE t record; i uuid; BEGIN
  FOR t IN SELECT * FROM ops.trip WHERE code LIKE 'LIVE-%' LOOP
    INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, trip_id, inspector_id, odometer_km, started_at)
      SELECT gen_random_uuid(), c.id, t.vehicle_id, t.id, (SELECT id FROM iam.app_user WHERE email = 'driver1@demo.invalid'), 0, t.depart_at - interval '40 minutes' FROM maint.checklist c WHERE c.code = 'PRE_TRIP' RETURNING id INTO i;
    INSERT INTO maint.inspection_answer (inspection_id, item_id, answer) SELECT i, x.id, 'OK' FROM maint.checklist_item x JOIN maint.checklist c ON c.id = x.checklist_id WHERE c.code = 'PRE_TRIP';
    PERFORM maint.submit_inspection(i);
    UPDATE ops.trip SET status = 'BOARDING' WHERE id = t.id; UPDATE ops.trip SET status = 'DEPARTED' WHERE id = t.id;
  END LOOP; END $$;
-- Sebar penjualan contoh ke tujuh hari terakhir supaya grafik berisi
UPDATE sales.payment SET paid_at = now() - make_interval(days => (ARRAY[0,0,1,1,1,2,3,4,4,6])[1 + substr(provider_ref, 10)::int % 10]) WHERE provider = 'DEMO' AND provider_ref LIKE 'demo-ref-%';
COMMIT;
