-- DML demo. SEMUA orang, nomor polisi, dan perjalanan di sini REKAAN. Jangan dijalankan di produksi.
-- Tarif Gambir-Tanjung Karang mengikuti harga jual yang terlihat 27 Desember 2026; tarif ruas Metro perkiraan.
-- Akun dibuat tanpa kata sandi; backend membuatnya lewat perintah seed lokal.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
INSERT INTO iam.branch (code, name) VALUES ('JKT','Cabang Jakarta (demo)'), ('LPG','Cabang Lampung (demo)');
INSERT INTO iam.app_user (kind, full_name, email, employee_no, branch_id)
SELECT 'STAFF', v.n, v.c || '@demo.invalid', 'DEMO-' || upper(v.c), (SELECT id FROM iam.branch WHERE code = v.b) FROM (VALUES
 ('Demo Direksi','executive','JKT'),('Demo Pusat Kendali','control','JKT'),('Demo Staf Komersial','commercial','JKT'),('Demo Kepala Komersial','commercial_head','JKT'),
 ('Demo Kepala Cabang','branch_head','JKT'),('Demo Petugas Loket','cashier','JKT'),('Demo Petugas Keberangkatan','dispatcher','JKT'),
 ('Demo Pramudi Satu','driver1','JKT'),('Demo Pramudi Dua','driver2','JKT'),('Demo Pramudi Tiga','driver3','LPG'),('Demo Pramudi Empat','driver4','JKT'),('Demo Kru','attendant','JKT'),
 ('Demo Mekanik','mechanic','JKT'),('Demo Kepala Bengkel','workshop_head','JKT'),('Demo Auditor','auditor','JKT'),('Demo Kebersihan','cleaner','JKT'),
 ('Demo Logistik','cargo','JKT'),('Demo CS','cs','JKT'),('Demo Keuangan','finance','JKT'),('Demo Admin Sistem','it_admin','JKT')) v(n,c,b);
INSERT INTO iam.user_role (user_id, role_code, branch_id)
SELECT u.id, r.code, CASE WHEN r.code IN ('BRANCH_HEAD','CASHIER','DISPATCHER','DRIVER','ATTENDANT','MECHANIC','WORKSHOP_HEAD','CLEANER','CARGO') THEN u.branch_id END
FROM iam.app_user u JOIN iam.role r ON r.code = upper(regexp_replace(split_part(u.email::text, '@', 1), '\d+$', ''));
INSERT INTO iam.app_user (kind, full_name, email, phone) VALUES ('CUSTOMER','Demo Penumpang','penumpang@demo.invalid','+620000000001');

INSERT INTO network.stop (code, name, kind, city, lat, lng) VALUES
 ('GBR','Stasiun Gambir','STATION','Jakarta',-6.1767,106.8306),('TJK','Tanjung Karang','STATION','Bandar Lampung',-5.4090,105.2600),
 ('MET','Metro','POOL','Metro',-5.1130,105.3070),('CGK','Bandara Soekarno-Hatta','AIRPORT','Tangerang',-6.1256,106.6559);
INSERT INTO network.route (code, name, service, branch_id, seat_selection)
SELECT v.c, v.n, v.s, (SELECT id FROM iam.branch WHERE code = v.b), v.x FROM (VALUES
 ('GBR-MET','Gambir - Tanjung Karang - Metro','INTERCITY','JKT',true),('MET-GBR','Metro - Tanjung Karang - Gambir','INTERCITY','LPG',true),
 ('GBR-CGK','Gambir - Bandara Soekarno-Hatta','AIRPORT','JKT',false)) v(c,n,s,b,x);
INSERT INTO network.route_stop (route_id, seq, stop_id, offset_min)
SELECT (SELECT id FROM network.route WHERE code = v.r), v.s, (SELECT id FROM network.stop WHERE code = v.p), v.o FROM (VALUES
 ('GBR-MET',1,'GBR',0),('GBR-MET',2,'TJK',480),('GBR-MET',3,'MET',570),('MET-GBR',1,'MET',0),('MET-GBR',2,'TJK',90),('MET-GBR',3,'GBR',570),
 ('GBR-CGK',1,'GBR',0),('GBR-CGK',2,'CGK',60)) v(r,s,p,o);

INSERT INTO pricing.fare (route_id, class_code, from_stop, to_stop, amount, floor_amount, ceiling_amount, valid, status, created_by, approved_by)
SELECT (SELECT id FROM network.route WHERE code = v.r), v.k, (SELECT id FROM network.stop WHERE code = v.a), (SELECT id FROM network.stop WHERE code = v.b),
  v.amt, v.amt * 7 / 10, v.amt * 14 / 10, daterange('2026-01-01','2028-01-01'), 'APPROVED',
  (SELECT id FROM iam.app_user WHERE email = 'commercial@demo.invalid'), (SELECT id FROM iam.app_user WHERE email = 'commercial_head@demo.invalid')
FROM (VALUES ('BUSINESS','GBR','TJK',280500),('BUSINESS','GBR','MET',322000),('BUSINESS','TJK','MET',45000),
 ('EXECUTIVE','GBR','TJK',352000),('EXECUTIVE','GBR','MET',395000),('EXECUTIVE','TJK','MET',55000),
 ('ROYAL','GBR','TJK',473000),('ROYAL','GBR','MET',520000),('ROYAL','TJK','MET',70000)) w(k,x,y,amt),
 LATERAL (VALUES ('GBR-MET',w.k,w.x,w.y,w.amt),('MET-GBR',w.k,w.y,w.x,w.amt)) v(r,k,a,b,amt);
INSERT INTO pricing.fare (route_id, class_code, from_stop, to_stop, amount, floor_amount, ceiling_amount, valid, status, created_by, approved_by)
SELECT r.id, 'SHUTTLE', a.id, b.id, 80000, 50000, 100000, daterange('2026-01-01','2028-01-01'), 'APPROVED',
  (SELECT id FROM iam.app_user WHERE email = 'commercial@demo.invalid'), (SELECT id FROM iam.app_user WHERE email = 'commercial_head@demo.invalid')
FROM network.route r, network.stop a, network.stop b WHERE r.code = 'GBR-CGK' AND a.code = 'GBR' AND b.code = 'CGK';
INSERT INTO pricing.holiday VALUES ('2027-01-01','Tahun Baru Masehi',true),('2027-03-10','Idulfitri (perkiraan)',false),('2027-03-11','Idulfitri hari kedua (perkiraan)',false),('2027-12-25','Natal',true);
INSERT INTO pricing.rule (name, public_label, kind, value, service, valid, weekdays, holiday_only, status, created_by, approved_by, approved_at)
SELECT v.n, v.l, 'PERCENT', v.p, 'INTERCITY', v.d::daterange, v.w::int[], v.h, v.s, (SELECT id FROM iam.app_user WHERE email = 'commercial@demo.invalid'),
  CASE WHEN v.s = 'APPROVED' THEN (SELECT id FROM iam.app_user WHERE email = 'commercial_head@demo.invalid') END, CASE WHEN v.s = 'APPROVED' THEN now() END
FROM (VALUES ('Hari libur nasional','Tarif hari libur',15,'[2026-01-01,2028-01-01)',NULL,true,'APPROVED'),
 ('Jumat dan Minggu','Tarif akhir pekan',5,'[2026-01-01,2028-01-01)','{5,7}',false,'APPROVED'),
 ('Arus mudik 2027','Tarif arus mudik',20,'[2027-03-01,2027-03-20)',NULL,false,'PENDING')) v(n,l,p,d,w,h,s);
INSERT INTO pricing.addon (code, name, kind, price, unit) VALUES ('MEAL_STD','Makan nusantara','MEAL',35000,'porsi'),('BAG_KG','Bagasi lebih','BAGGAGE',3500,'kg'),('FLEX','Tiket fleksibel','FLEX',25000,'tiket');

INSERT INTO fleet.vehicle (code, plate_no, type_id, branch_id, year_made, odometer_km, is_demo)
SELECT v.c, v.p, (SELECT id FROM fleet.vehicle_type WHERE code = v.t), (SELECT id FROM iam.branch WHERE code = v.b), v.y, v.o, true FROM (VALUES
 ('DEMO-01','DEMO 0001','BUS_BUSINESS','JKT',2022,310000),('DEMO-02','DEMO 0002','BUS_BUSINESS','JKT',2019,540000),('DEMO-03','DEMO 0003','BUS_BUSINESS','LPG',2016,880000),
 ('DEMO-04','DEMO 0004','BUS_ROYAL','JKT',2024,95000),('DEMO-05','DEMO 0005','BUS_EXECUTIVE','JKT',2021,360000),('DEMO-06','DEMO 0006','HIACE','JKT',2023,120000),
 ('DEMO-07','DEMO 0007','BUS_BUSINESS','JKT',2018,610000)) v(c,p,t,b,y,o);
-- DEMO-03: uji berkala lewat. DEMO-02: uji berkala habis 14 hari lagi.
INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on)
SELECT v.id, k, 'DEMO-' || k || '-' || v.code, current_date - 170,
  CASE WHEN k = 'BLUE' AND v.code = 'DEMO-03' THEN current_date - 5 WHEN k = 'BLUE' AND v.code = 'DEMO-02' THEN current_date + 14 ELSE current_date + 200 END
FROM fleet.vehicle v, unnest(ARRAY['STNK','BLUE','KPS']) k;
INSERT INTO maint.service_plan (vehicle_type_id, name, every_km, every_days) SELECT id, 'Servis berkala (contoh)', 10000, 90 FROM fleet.vehicle_type;
INSERT INTO maint.service_record (vehicle_id, plan_id, done_on, odometer_km)
SELECT v.id, p.id, current_date - CASE v.code WHEN 'DEMO-07' THEN 120 ELSE 20 END, v.odometer_km - 4000 FROM fleet.vehicle v JOIN maint.service_plan p ON p.vehicle_type_id = v.type_id;
INSERT INTO ops.crew (user_id, branch_id, kind, licence_class, licence_expires_on)
SELECT id, branch_id, CASE WHEN email LIKE 'driver%' THEN 'DRIVER' ELSE 'ATTENDANT' END, CASE WHEN email LIKE 'driver%' THEN 'B2 Umum' END, CASE WHEN email LIKE 'driver%' THEN current_date + 400 END
FROM iam.app_user WHERE email LIKE 'driver%' OR email LIKE 'attendant%';

-- Tujuh hari ke depan mulai besok. Bus bolak-balik: hari ganjil berangkat dari Jakarta, genap kembali.
INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, is_demo)
SELECT v.code || '-' || to_char(d, 'YYMMDD'), r.id, v.type_id, v.id, d, d + s.t, d + s.t + interval '570 minutes', true
FROM generate_series(1, 7) n, LATERAL (SELECT current_date + n AS d) x,
 (VALUES ('DEMO-01', time '10:00'),('DEMO-02', time '21:00'),('DEMO-04', time '10:00'),('DEMO-05', time '20:00')) s(c, t)
 JOIN fleet.vehicle v ON v.code = s.c, network.route r
WHERE r.code = CASE WHEN n % 2 = 1 THEN 'GBR-MET' ELSE 'MET-GBR' END;
INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, is_demo)
SELECT 'CGK-' || to_char(current_date + 1, 'YYMMDD') || '-' || h, r.id, v.type_id, v.id, current_date + 1, current_date + 1 + make_interval(hours => h), current_date + 1 + make_interval(hours => h + 1), true
FROM generate_series(6, 18, 3) h, network.route r, fleet.vehicle v WHERE r.code = 'GBR-CGK' AND v.code = 'DEMO-06';
INSERT INTO ops.trip_crew (trip_id, crew_id, duty, confirmed_at)
SELECT t.id, c.id, 'DRIVER', CASE WHEN t.service_date = current_date + 1 THEN now() END FROM ops.trip t JOIN fleet.vehicle v ON v.id = t.vehicle_id
JOIN iam.app_user u ON u.email = CASE v.code WHEN 'DEMO-01' THEN 'driver1' WHEN 'DEMO-02' THEN 'driver2' WHEN 'DEMO-04' THEN 'driver3' WHEN 'DEMO-05' THEN 'driver4' END || '@demo.invalid'
JOIN ops.crew c ON c.user_id = u.id;

-- 21 kursi terjual di bus Bisnis besok (pola kursi seperti yang terlihat di web)
DO $$ DECLARE s text; tr uuid; b uuid; qt record; i int := 0; BEGIN
  SELECT id INTO tr FROM ops.trip WHERE code LIKE 'DEMO-01-%' ORDER BY depart_at LIMIT 1;
  FOREACH s IN ARRAY ARRAY['1','3','4','6','7','8','9','10','11','12','14','15','16','17','18','20','21','24','25','26','32'] LOOP
    i := i + 1; SELECT * INTO qt FROM pricing.quote(tr, 1, 2);
    INSERT INTO sales.booking (code, customer_id, channel, contact_name, contact_phone, fare_total, expires_at, idempotency_key)
      VALUES ('DMRDEMO' || lpad(i::text, 3, '0'), (SELECT id FROM iam.app_user WHERE email = 'penumpang@demo.invalid'), 'APP', 'Demo Penumpang ' || i, '+620000000001', qt.total, now() + interval '45 minutes', 'demo-' || i) RETURNING id INTO b;
    INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price, price_detail) VALUES (b, tr, 1, 2, s, 'Demo Penumpang ' || i, CASE WHEN i % 5 = 0 THEN 'ELDERLY_FEMALE' WHEN i % 2 = 0 THEN 'ADULT_FEMALE' ELSE 'ADULT_MALE' END, qt.total, qt.detail);
    INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount) VALUES (b, 'DEMO', 'VA', 'demo-ref-' || i, qt.total);
    IF sales.confirm_payment('DEMO', 'demo-evt-' || i, 'demo-ref-' || i, qt.total) <> 'PAID' THEN RAISE EXCEPTION 'seed pembayaran gagal'; END IF;
  END LOOP; END $$;
INSERT INTO ops.position_latest (vehicle_id, lat, lng, speed_kmh, heading, recorded_at, source)
SELECT id, -6.17 + (row_number() OVER (ORDER BY code)) * 0.01, 106.82 + (row_number() OVER (ORDER BY code)) * 0.012, 0, 0, now(), 'SIMULATED' FROM fleet.vehicle;
COMMIT;
