-- DML demo: transaksi lintas kanal, pengaduan, sewa, dan pengajuan akun. Rekaan, jangan dijalankan di produksi.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
-- Kas pagi ini sudah ditutup dan disahkan; empat tiket loket terjual di dalamnya.
DO $$ DECLARE s uuid; tr uuid; b uuid; q record; i int; cash uuid := (SELECT id FROM iam.app_user WHERE email = 'cashier@demo.invalid'); BEGIN
  INSERT INTO sales.cash_session (counter_id, cashier_id, opened_at, opening_cash) SELECT id, cash, now() - interval '3 hours', 300000 FROM network.counter WHERE branch_id = (SELECT id FROM iam.branch WHERE code = 'JKT') ORDER BY name LIMIT 1 RETURNING id INTO s;
  SELECT id INTO tr FROM ops.trip WHERE code LIKE 'DEMO-05-%' ORDER BY depart_at LIMIT 1; SELECT * INTO q FROM pricing.quote(tr, 1, 2);
  FOR i IN 1..4 LOOP
    INSERT INTO sales.booking (code, channel, cash_session_id, contact_name, contact_phone, fare_total, expires_at, idempotency_key) VALUES ('DMRLKT' || lpad(i::text, 4, '0'), 'COUNTER', s, 'Demo Loket ' || i, '+620000000002', q.total, now() + interval '10 minutes', 'demo-loket-' || i) RETURNING id INTO b;
    INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price, price_detail) VALUES (b, tr, 1, 2, i::text, 'Demo Loket ' || i, 'ADULT_MALE', q.total, q.detail);
    INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount, cash_received) VALUES (b, 'COUNTER', 'CASH', 'demo-loket-' || i, q.total, q.total);
    IF sales.confirm_payment('COUNTER', 'demo-loket-' || i, 'demo-loket-' || i, q.total) <> 'PAID' THEN RAISE EXCEPTION 'seed loket gagal'; END IF;
  END LOOP;
  UPDATE sales.cash_session SET closed_at = now(), counted_cash = sales.cash_expected(s) WHERE id = s;
  UPDATE sales.cash_session SET approved_by = (SELECT id FROM iam.app_user WHERE email = 'branch_head@demo.invalid') WHERE id = s;
  -- Dua pesanan aplikasi yang tidak dibayar sampai batas waktu
  FOR i IN 1..2 LOOP
    INSERT INTO sales.booking (code, customer_id, channel, contact_name, contact_phone, fare_total, expires_at, idempotency_key, created_at) VALUES ('DMRHABIS' || i, (SELECT id FROM iam.app_user WHERE email = 'penumpang@demo.invalid'), 'APP', 'Demo Batal ' || i, '+620000000001', q.total, now() - interval '1 hour', 'demo-habis-' || i, now() - interval '2 hours') RETURNING id INTO b;
    INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price, price_detail) VALUES (b, tr, 1, 2, (10 + i)::text, 'Demo Batal ' || i, 'ADULT_FEMALE', q.total, q.detail);
    INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount) VALUES (b, 'DEMO', 'QRIS', 'demo-habis-' || i, q.total);
  END LOOP;
  PERFORM sales.expire_bookings();
END $$;

-- Pengaduan contoh memakai akun penumpang demo. Satu sudah lewat batas waktu.
INSERT INTO care.complaint (customer_id, ticket_id, category, description, created_at)
SELECT c.id, CASE WHEN v.t THEN (SELECT k.id FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE b.code = 'DMRDEMO001') END, v.k, v.d, now() - v.ago
FROM iam.app_user c, (VALUES ('DELAY','Bus terlambat dan tidak ada kabar di terminal (contoh)', interval '9 hours', true), ('LOST_ITEM','Tas hitam tertinggal di kursi 12 (contoh)', interval '2 hours', true),
  ('FACILITY','AC kurang dingin di baris belakang (contoh)', interval '30 hours', false)) v(k, d, ago, t) WHERE c.email = 'penumpang@demo.invalid';
INSERT INTO care.complaint_message (complaint_id, author_id, body) SELECT id, (SELECT id FROM iam.app_user WHERE email = 'cs@demo.invalid'), 'Terima kasih, kami teruskan ke bengkel (contoh).' FROM care.complaint WHERE category = 'FACILITY';
UPDATE care.complaint SET status = 'IN_PROGRESS', assigned_to = (SELECT id FROM iam.app_user WHERE email = 'cs@demo.invalid') WHERE category = 'FACILITY';

INSERT INTO charter.request (code, contact_name, company, phone, email, purpose, pickup, destination, pickup_at, return_at, passengers) VALUES
 ('SWA-DEMO000001','Demo Sekolah','Sekolah Contoh','+620000000003','sekolah@demo.invalid','Wisata sekolah','Jakarta Pusat','Bandung', current_date + 20 + time '06:00', current_date + 21 + time '20:00', 80),
 ('SWA-DEMO000002','Demo Kantor','Kantor Contoh','+620000000004','kantor@demo.invalid','Rapat kerja','Jakarta Selatan','Bogor', current_date + 12 + time '07:00', current_date + 12 + time '19:00', 35);
INSERT INTO charter.quote (request_id, version, lines, deposit, valid_until, created_by) SELECT r.id, 1, '[{"label":"Bus Bisnis 40 kursi, 2 hari","qty":2,"unitPrice":4500000},{"label":"Tol dan parkir","qty":1,"unitPrice":800000}]', 2000000, current_date + 10, u.id
FROM charter.request r, iam.app_user u WHERE r.code = 'SWA-DEMO000001' AND u.email = 'commercial@demo.invalid';

INSERT INTO iam.user_change_request (kind, payload, reason, requested_by) SELECT 'CREATE', jsonb_build_object('name', 'Demo Keuangan Baru', 'email', 'finance_new@demo.invalid', 'employeeNo', 'DEMO-FIN-NEW', 'branchId', u.branch_id, 'roles', jsonb_build_array(jsonb_build_object('code', 'FINANCE', 'branchId', NULL))),
 'Pengganti staf yang pindah tugas (contoh)', u.id FROM iam.app_user u WHERE u.email = 'it_admin@demo.invalid';
COMMIT;
