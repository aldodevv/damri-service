-- Uji aturan bisnis. Semua perubahan dibatalkan di akhir.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
CREATE TEMP TABLE r (n serial, name text);
CREATE FUNCTION pg_temp.ok(c boolean, name text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'GAGAL: %', name; END IF; INSERT INTO r (name) VALUES (name); END $$;
CREATE FUNCTION pg_temp.fails(q text, want text, name text) RETURNS void LANGUAGE plpgsql AS $$ DECLARE m text; BEGIN
  BEGIN EXECUTE q; EXCEPTION WHEN OTHERS THEN m := SQLERRM; END;
  IF m IS NULL THEN RAISE EXCEPTION 'GAGAL (tidak ditolak): %', name; END IF;
  IF position(want IN m) = 0 THEN RAISE EXCEPTION 'GAGAL % : dapat "%"', name, m; END IF; INSERT INTO r (name) VALUES (name); END $$;
CREATE FUNCTION pg_temp.u(e text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM iam.app_user WHERE email = (e || '@demo.invalid')::citext $$;
CREATE FUNCTION pg_temp.v(c text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM fleet.vehicle WHERE code = c $$;
CREATE FUNCTION pg_temp.trip(c text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ops.trip WHERE code LIKE c || '%' ORDER BY depart_at LIMIT 1 $$;
CREATE FUNCTION pg_temp.sell(tr uuid, f int, t int, s text, k text) RETURNS uuid LANGUAGE plpgsql AS $$ DECLARE b uuid; x uuid; q record; BEGIN
  SELECT * INTO q FROM pricing.quote(tr, f, t);
  INSERT INTO sales.booking (code, channel, contact_name, contact_phone, fare_total, expires_at, idempotency_key) VALUES (k, 'APP', 'Uji', '0', q.total, now() + interval '45 min', k) RETURNING id INTO b;
  INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price) VALUES (b, tr, f, t, s, 'Uji', 'ADULT_MALE', q.total) RETURNING id INTO x;
  INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount) VALUES (b, 'T', 'VA', k, q.total); RETURN x; END $$;

-- Super Admin kedua, untuk aturan yang tetap butuh orang lain
INSERT INTO iam.app_user (kind, full_name, email, employee_no) VALUES ('STAFF', 'Uji Super Dua', 'super2@demo.invalid', 'UJI-S2');
INSERT INTO iam.user_role (user_id, role_code) VALUES (pg_temp.u('super2'), 'SUPER_ADMIN');

-- data riset
SELECT pg_temp.ok((SELECT count(*) FROM network.counter) = 153 AND (SELECT count(*) FROM staging.route_raw) = 215, 'riset: 153 loket dan 215 rute masuk');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM network.counter WHERE source_city IS NULL OR city = upper(city)), 'semua loket punya kota sesuai alamat');
SELECT pg_temp.ok((SELECT city FROM network.counter WHERE name = 'Bekasi') = 'Bekasi' AND (SELECT city FROM network.counter WHERE name = 'Loket Rajabasa') = 'Bandar Lampung', 'kota loket bukan kota cabangnya');
SELECT pg_temp.ok((SELECT count(*) FROM network.counter WHERE city_note IS NOT NULL) = 20 AND NOT EXISTS (SELECT 1 FROM network.counter WHERE address LIKE 'http%' AND city_note IS NULL), 'kota yang meragukan ditandai');
UPDATE network.counter SET city = 'Kota Admin' WHERE name = 'Bekasi';
SELECT pg_temp.ok(network.apply_counter_city() = 0 AND (SELECT city FROM network.counter WHERE name = 'Bekasi') = 'Kota Admin', 'suntingan kota oleh admin tidak ditimpa');
SELECT pg_temp.ok(network.town('Jakarta Pusat') = 'jakarta' AND network.town('Kabupaten Bogor') = 'bogor', 'nama kota loket cocok dengan kota halte');
SELECT pg_temp.ok((SELECT count(*) FROM fleet.seat_layout_cell c JOIN fleet.seat_layout l ON l.id = c.layout_id WHERE l.code = 'BUSINESS_40' AND c.kind = 'SEAT') = 40, 'denah Bisnis 40 kursi');
SELECT pg_temp.ok((SELECT count(*) FROM fleet.seat_layout_cell c JOIN fleet.seat_layout l ON l.id = c.layout_id WHERE l.code = 'ROYAL_23' AND c.kind = 'SEAT') = 23, 'denah Royal 23 kursi');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM iam.role x WHERE NOT x.retired AND NOT EXISTS (SELECT 1 FROM iam.role_permission p WHERE p.role_code = x.code)), 'semua peran aktif punya izin');

-- kursi
SELECT pg_temp.fails(format('SELECT pg_temp.sell(%L,1,2,%L,%L)', pg_temp.trip('DEMO-01'), '1', 'A1'), 'ticket_seat_once', 'kursi terjual tidak bisa dijual lagi');
SELECT pg_temp.ok(pg_temp.sell(pg_temp.trip('DEMO-01'), 2, 3, '1', 'A2') IS NOT NULL, 'kursi sama boleh dijual di ruas berikutnya');
SELECT pg_temp.fails(format('SELECT pg_temp.sell(%L,1,3,%L,%L)', pg_temp.trip('DEMO-01'), '1', 'A3'), 'ticket_seat_once', 'ruas penuh bentrok dengan ruas sebagian');
SELECT pg_temp.fails(format('SELECT pg_temp.sell(%L,1,2,%L,%L)', pg_temp.trip('DEMO-01'), '99', 'A4'), 'SEAT_INVALID', 'kursi tidak ada ditolak');
INSERT INTO fleet.seat_block (vehicle_id, seat_no, reason) VALUES (pg_temp.v('DEMO-01'), '40', 'Sandaran rusak');
SELECT pg_temp.fails(format('SELECT pg_temp.sell(%L,1,2,%L,%L)', pg_temp.trip('DEMO-01'), '40', 'A5'), 'SEAT_BLOCKED', 'kursi rusak tidak bisa dijual');
DO $$ BEGIN FOR i IN 1..14 LOOP PERFORM pg_temp.sell(pg_temp.trip('CGK-'), 1, 2, NULL, 'CGK' || i); END LOOP; END $$;
SELECT pg_temp.fails(format('SELECT pg_temp.sell(%L,1,2,NULL,%L)', pg_temp.trip('CGK-'), 'CGK15'), 'TRIP_FULL', 'bus bandara berhenti di kapasitas 14');
SELECT pg_temp.fails('UPDATE sales.ticket SET seat_no = ''39'' WHERE seat_no = ''3''', 'TICKET_FROZEN', 'tiket tidak bisa diedit');

-- harga
CREATE TEMP TABLE d1 AS SELECT pg_temp.trip('DEMO-04') AS id;
UPDATE pricing.rule SET status = 'RETIRED' WHERE name = 'Jumat dan Minggu';
SELECT pg_temp.ok((SELECT total FROM pricing.quote((SELECT id FROM d1), 1, 2)) IN (473000, 544000), 'harga dasar Royal sesuai riset');
INSERT INTO pricing.holiday SELECT service_date, 'Uji libur', true FROM ops.trip WHERE id = (SELECT id FROM d1) ON CONFLICT DO NOTHING;
SELECT pg_temp.ok((SELECT total FROM pricing.quote((SELECT id FROM d1), 1, 2)) = 544000, 'libur +15% dibulatkan 500');
INSERT INTO pricing.rule (name, public_label, kind, value, valid, status, created_by, approved_by) VALUES ('Uji besar', 'Uji', 'PERCENT', 200, '[2020-01-01,2030-01-01)', 'APPROVED', pg_temp.u('admin'), pg_temp.u('super_admin'));
SELECT pg_temp.ok((SELECT total = 662200 AND (detail ->> 'capped')::boolean FROM pricing.quote((SELECT id FROM d1), 1, 2)), 'harga berhenti di batas atas');
SELECT pg_temp.fails(format('INSERT INTO pricing.rule (name, public_label, kind, value, valid, status, created_by, approved_by) VALUES (''x'',''x'',''PERCENT'',5,''[2026-01-01,2027-01-01)'',''APPROVED'',%1$L,%1$L)', pg_temp.u('admin')), 'SELF_APPROVAL', 'pembuat harga tidak bisa menyetujui sendiri');
SELECT pg_temp.fails('UPDATE pricing.rule SET value = 1 WHERE name = ''Uji besar''', 'PRICE_FROZEN', 'harga disetujui tidak bisa diedit');
SELECT pg_temp.fails('UPDATE pricing.rule SET status = ''DRAFT'' WHERE name = ''Uji besar''', 'STATE_INVALID', 'status harga tidak bisa mundur');
UPDATE pricing.rule SET status = 'RETIRED' WHERE name = 'Uji besar';

-- pembayaran
SELECT pg_temp.sell(pg_temp.trip('DEMO-04'), 1, 2, '5', 'P1');
SELECT pg_temp.ok(sales.confirm_payment('T', 'e0', 'P1', 1) = 'AMOUNT_MISMATCH', 'nominal salah tidak menerbitkan tiket');
SELECT pg_temp.ok(sales.confirm_payment('T', 'e1', 'P1', 544000) = 'PAID', 'pembayaran benar diterima');
SELECT pg_temp.ok(sales.confirm_payment('T', 'e1', 'P1', 544000) = 'DUPLICATE', 'webhook ganda diabaikan');
SELECT pg_temp.ok(sales.confirm_payment('T', 'e2', 'P1', 544000) = 'ALREADY_PAID', 'event lain untuk tagihan lunas diabaikan');
SELECT pg_temp.ok((SELECT k.status FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE b.code = 'P1') = 'ISSUED', 'tiket terbit setelah bayar');
SELECT pg_temp.sell(pg_temp.trip('DEMO-04'), 1, 2, '6', 'P2');
UPDATE sales.booking SET expires_at = now() - interval '1 min' WHERE code = 'P2';
SELECT pg_temp.ok(sales.expire_bookings() = 1, 'pesanan lewat waktu dilepas');
SELECT pg_temp.ok(pg_temp.sell(pg_temp.trip('DEMO-04'), 1, 2, '6', 'P3') IS NOT NULL, 'kursi yang dilepas bisa dijual lagi');
SELECT pg_temp.ok(sales.confirm_payment('T', 'e3', 'P2', 544000) = 'PAID_LATE', 'bayar terlambat tidak merebut kursi');

-- promo, stok tambahan, dan jumlah kursi
SELECT pg_temp.ok((SELECT total = 40 AND free = 18 FROM ops.seat_count(pg_temp.trip('DEMO-01'), 1, 2)), 'sisa kursi: 40 - 21 terjual - 1 rusak');
SELECT pg_temp.sell(pg_temp.trip('DEMO-04'), 1, 2, '9', 'R1');
UPDATE sales.booking SET promo_id = (SELECT promo_id FROM pricing.promo_take('demohemat', 544000, NULL)) WHERE code = 'R1';
INSERT INTO sales.ticket_addon SELECT k.id, a.id, 2, a.price FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id, pricing.addon a WHERE b.code = 'R1' AND a.code = 'MEAL_STD';
UPDATE pricing.addon_stock SET sold = 2 WHERE trip_id = pg_temp.trip('DEMO-04');
SELECT pg_temp.ok((SELECT used = 1 FROM pricing.promo WHERE code = 'DEMOHEMAT'), 'kuota promo terpakai');
UPDATE sales.booking SET status = 'CANCELLED' WHERE code = 'R1';
SELECT pg_temp.ok((SELECT used = 0 FROM pricing.promo WHERE code = 'DEMOHEMAT') AND (SELECT sold = 0 FROM pricing.addon_stock WHERE trip_id = pg_temp.trip('DEMO-04')), 'pesanan batal mengembalikan kuota dan stok');
SELECT pg_temp.ok((SELECT discount = 50000 FROM pricing.promo_check('DEMOHEMAT', 900000, NULL)) AND (SELECT reason = 'MIN_SPEND' FROM pricing.promo_check('DEMOHEMAT', 1000, NULL)), 'batas promo dipatuhi');

-- refund
SAVEPOINT office;
CREATE FUNCTION pg_temp.tk(c text) RETURNS uuid LANGUAGE sql AS $$ SELECT k.id FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE b.code = c ORDER BY k.id LIMIT 1 $$;
CREATE FUNCTION pg_temp.ask(c text, who text) RETURNS uuid LANGUAGE sql AS $$ INSERT INTO sales.refund (ticket_id, amount, fee, reason, bank_code, account_enc, account_last4, requested_by)
  VALUES (pg_temp.tk(c), 999999999, 0, 'uji', 'BCA', '\x00', '0000', pg_temp.u(who)) RETURNING id $$;
UPDATE sales.booking SET discount = 100000 WHERE code = 'P1';
SELECT pg_temp.ok((SELECT amount = round(444000 * 0.75) - 2775 FROM sales.refund_quote(pg_temp.tk('P1'))), 'refund dihitung dari uang yang dibayar, bukan harga sebelum promo');
UPDATE ops.trip SET status = 'CANCELLED' WHERE id = (SELECT trip_id FROM sales.ticket WHERE id = pg_temp.tk('P1'));
SELECT pg_temp.ok((SELECT amount = 444000 AND fee = 0 FROM sales.refund_quote(pg_temp.tk('P1'))), 'dibatalkan DAMRI: kembali penuh, tidak lebih dari yang dibayar');
ROLLBACK TO office;
CREATE FUNCTION pg_temp.tk(c text) RETURNS uuid LANGUAGE sql AS $$ SELECT k.id FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE b.code = c ORDER BY k.id LIMIT 1 $$;
CREATE FUNCTION pg_temp.ask(c text, who text) RETURNS uuid LANGUAGE sql AS $$ INSERT INTO sales.refund (ticket_id, amount, fee, reason, bank_code, account_enc, account_last4, requested_by)
  VALUES (pg_temp.tk(c), 999999999, 0, 'uji', 'BCA', '\x00', '0000', pg_temp.u(who)) RETURNING id $$;
CREATE TEMP TABLE rf AS SELECT pg_temp.ask('P1', 'admin') AS id;
SELECT pg_temp.ok((SELECT amount = 544000 * 0.75 - 2775 AND fee = 2775 FROM sales.refund WHERE id = (SELECT id FROM rf)), 'jumlah refund selalu dari database, bukan dari pengirim');
SELECT pg_temp.fails('SELECT pg_temp.ask(''P1'', ''admin'')', 'refund_once', 'satu tiket satu pengajuan refund');
SELECT pg_temp.fails('UPDATE sales.refund SET amount = 1 WHERE id = (SELECT id FROM rf)', 'REFUND_FROZEN', 'pengajuan refund tidak bisa diubah');
SELECT pg_temp.fails(format('UPDATE sales.refund SET status = ''APPROVED'', approved_by = %L WHERE id = (SELECT id FROM rf)', pg_temp.u('admin')), 'SELF_APPROVAL', 'pengaju tidak bisa menyetujui refund sendiri');
SELECT pg_temp.fails('UPDATE sales.refund SET status = ''PAID'' WHERE id = (SELECT id FROM rf)', 'STATE_INVALID', 'refund tidak bisa dibayar sebelum disetujui');
UPDATE sales.ticket SET status = 'BOARDED' WHERE id = pg_temp.tk('P1');
SELECT pg_temp.fails(format('UPDATE sales.refund SET status = ''APPROVED'', approved_by = %L WHERE id = (SELECT id FROM rf)', pg_temp.u('super_admin')), 'REFUND_NOT_ALLOWED', 'tiket yang sudah dipakai naik tidak bisa direfund');
UPDATE sales.ticket SET status = 'ISSUED' WHERE id = pg_temp.tk('P1');
UPDATE sales.refund SET status = 'APPROVED', approved_by = pg_temp.u('super_admin') WHERE id = (SELECT id FROM rf);
SELECT pg_temp.ok((SELECT status FROM sales.ticket WHERE id = pg_temp.tk('P1')) = 'REFUNDED', 'refund disetujui, kursi dilepas');
DROP TABLE rf; ROLLBACK TO office;

-- kas loket
INSERT INTO sales.cash_session (counter_id, cashier_id, opening_cash) SELECT id, pg_temp.u('admin_jkt'), 100000 FROM network.counter LIMIT 1;
CREATE TEMP TABLE cs AS SELECT id FROM sales.cash_session WHERE closed_at IS NULL;
INSERT INTO sales.booking (code, channel, cash_session_id, contact_name, contact_phone, fare_total, expires_at, idempotency_key) SELECT 'KAS1', 'COUNTER', id, 'x', '0', 50000, now() + interval '9 min', 'kas1' FROM cs;
SELECT pg_temp.fails('INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount, cash_received) SELECT id, ''COUNTER'', ''CASH'', ''k0'', 50000, 40000 FROM sales.booking WHERE code = ''KAS1''', 'payment_cash', 'uang tunai kurang ditolak');
INSERT INTO sales.payment (booking_id, provider, method, provider_ref, amount, cash_received) SELECT id, 'COUNTER', 'CASH', 'k1', 50000, 100000 FROM sales.booking WHERE code = 'KAS1';
SELECT pg_temp.ok(sales.confirm_payment('COUNTER', 'ke1', 'k1', 50000) = 'PAID', 'penjualan tunai langsung lunas');
SELECT pg_temp.ok(sales.cash_expected((SELECT id FROM cs)) = 150000, 'kas seharusnya = modal + penjualan tunai');
SELECT pg_temp.fails('UPDATE sales.cash_session SET closed_at = now(), counted_cash = 149000, expected_cash = 149000 WHERE id = (SELECT id FROM cs)', 'CASH_NOTE_REQUIRED', 'selisih kas wajib dijelaskan, angka seharusnya tidak bisa dipalsukan');
UPDATE sales.cash_session SET closed_at = now(), counted_cash = 149000, note = 'kurang seribu' WHERE id = (SELECT id FROM cs);
SELECT pg_temp.fails('INSERT INTO sales.booking (code, channel, cash_session_id, contact_name, contact_phone, fare_total, expires_at, idempotency_key) SELECT ''KAS2'', ''COUNTER'', id, ''x'', ''0'', 1, now(), ''kas2'' FROM cs', 'CASH_CLOSED', 'kas tertutup tidak bisa menjual');
SELECT pg_temp.fails('UPDATE sales.cash_session SET counted_cash = 150000 WHERE id = (SELECT id FROM cs)', 'CASH_FROZEN', 'kas tertutup tidak bisa diedit');
SELECT pg_temp.fails(format('UPDATE sales.cash_session SET approved_by = %L WHERE id = (SELECT id FROM cs)', pg_temp.u('admin_jkt')), 'SELF_APPROVAL', 'kasir tidak bisa menyetujui kasnya sendiri');
SELECT pg_temp.ok(iam.role_conflict(ARRAY['ADMIN','AUDITOR']) IS NOT NULL AND iam.role_conflict(ARRAY['ADMIN','DRIVER']) IS NULL AND iam.role_conflict(ARRAY['SUPER_ADMIN','AUDITOR']) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM iam.role WHERE iam.role_conflict(ARRAY[code]) IS NOT NULL), 'pemisahan tugas antarperan');
DROP TABLE cs; ROLLBACK TO office;
SELECT pg_temp.ok((SELECT eligible AND amount = 544000 * 0.75 - 2775 AND fee = 2775 FROM sales.refund_quote((SELECT k.id FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE b.code = 'P1'))), 'refund 75% dikurangi admin + PPN');
SELECT pg_temp.ok((SELECT NOT eligible FROM sales.refund_quote((SELECT k.id FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE b.code = 'P1'), (SELECT depart_at - interval '5 hours' FROM ops.trip WHERE id = pg_temp.trip('DEMO-04')))), 'refund ditolak kurang dari 6 jam');
SELECT sales.confirm_payment('T', 'e4', 'CGK1', 80000);
SELECT pg_temp.ok((SELECT NOT eligible AND reason LIKE '%Bandara%' FROM sales.refund_quote((SELECT k.id FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE b.code = 'CGK1'))), 'tiket bandara tidak bisa refund');

-- armada: dokumen, bentrok, kunci otomatis, bus pengganti (cerita demo)
SELECT pg_temp.fails(format('INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at) SELECT ''X1'', route_id, vehicle_type_id, %L, service_date, depart_at, arrive_at FROM ops.trip WHERE id = %L', pg_temp.v('DEMO-03'), pg_temp.trip('DEMO-01')), 'Uji berkala', 'uji berkala lewat: bus tidak bisa ditugaskan');
SELECT pg_temp.fails(format('INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at) SELECT ''X2'', route_id, vehicle_type_id, vehicle_id, service_date, depart_at + interval ''1 hour'', arrive_at FROM ops.trip WHERE id = %L', pg_temp.trip('DEMO-01')), 'vehicle_one_place', 'bus tidak bisa di dua perjalanan');
INSERT INTO charter.request (code, contact_name, phone, email, purpose, pickup, destination, pickup_at, return_at, passengers) SELECT 'SW1', 'Uji', '0', 'u@demo.invalid', 'Wisata', 'A', 'B', depart_at, arrive_at, 30 FROM ops.trip WHERE id = pg_temp.trip('DEMO-01');
SELECT pg_temp.fails(format('INSERT INTO charter.vehicle (request_id, vehicle_id) SELECT id, %L FROM charter.request WHERE code = ''SW1''', pg_temp.v('DEMO-01')), 'vehicle_one_place', 'sewa tidak bentrok dengan rute');
SELECT pg_temp.fails(format('INSERT INTO ops.trip_crew (trip_id, crew_id, duty) SELECT %L, crew_id, ''DRIVER'' FROM ops.trip_crew WHERE trip_id = %L', pg_temp.trip('DEMO-04'), pg_temp.trip('DEMO-01')), 'conflicting key', 'pramudi tidak bisa di dua bus');
UPDATE ops.trip SET status = 'BOARDING' WHERE id = pg_temp.trip('DEMO-01');
SELECT pg_temp.fails(format('UPDATE ops.trip SET status = ''DEPARTED'' WHERE id = %L', pg_temp.trip('DEMO-01')), 'INSPECTION_REQUIRED', 'tidak bisa berangkat tanpa checklist');
CREATE FUNCTION pg_temp.inspect(veh uuid, tr uuid, bad int) RETURNS text LANGUAGE plpgsql AS $$ DECLARE i uuid; foto uuid := gen_random_uuid(); BEGIN
  INSERT INTO maint.inspection_photo (id, uploaded_by, body_enc, sha384, bytes) VALUES (foto, pg_temp.u('driver1'), 'x', 'x', 1);
  INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, trip_id, inspector_id, odometer_km, started_at) SELECT gen_random_uuid(), id, veh, tr, pg_temp.u('driver1'), 311000, now() FROM maint.checklist WHERE code = 'PRE_TRIP' RETURNING id INTO i;
  INSERT INTO maint.inspection_answer SELECT i, x.id, CASE WHEN x.seq = bad THEN 'NOT_OK' ELSE 'OK' END, CASE WHEN x.seq = bad THEN 'Bermasalah' END, CASE WHEN x.seq = bad THEN foto || '.jpg' END FROM maint.checklist_item x JOIN maint.checklist c ON c.id = x.checklist_id WHERE c.code = 'PRE_TRIP';
  RETURN maint.submit_inspection(i); END $$;
SELECT pg_temp.ok(pg_temp.inspect(pg_temp.v('DEMO-01'), pg_temp.trip('DEMO-01'), 1) = 'CRITICAL', 'rem bermasalah = hasil kritis');
SELECT pg_temp.ok(fleet.block_reason(pg_temp.v('DEMO-01'), current_date) LIKE 'Bus terkunci%', 'bus terkunci otomatis');
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM ops.v_trip_attention WHERE id = pg_temp.trip('DEMO-01')), 'pusat kendali melihat perjalanan bermasalah');
SELECT pg_temp.fails(format('UPDATE ops.trip SET status = ''DEPARTED'' WHERE id = %L', pg_temp.trip('DEMO-01')), 'VEHICLE_BLOCKED', 'bus terkunci tidak bisa berangkat');
SELECT pg_temp.fails('UPDATE maint.inspection_answer SET answer = ''OK''', 'INSPECTION_LOCKED', 'laporan terkirim tidak bisa diubah');
UPDATE fleet.vehicle_document SET expires_on = current_date + 100 WHERE vehicle_id = pg_temp.v('DEMO-04');
INSERT INTO fleet.vehicle (code, plate_no, type_id, branch_id, year_made) SELECT 'T-ROYAL', 'T 1', id, (SELECT id FROM iam.branch LIMIT 1), 2024 FROM fleet.vehicle_type WHERE code = 'BUS_ROYAL';
INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on) SELECT pg_temp.v('T-ROYAL'), k, k, current_date - 1, current_date + 100 FROM unnest(ARRAY['STNK','BLUE','KPS']) k;
SELECT pg_temp.fails(format('UPDATE ops.trip SET vehicle_id = %L WHERE id = %L', pg_temp.v('T-ROYAL'), pg_temp.trip('DEMO-01')), 'SEAT_MISMATCH', 'bus pengganti dengan denah tidak cocok ditolak');
UPDATE ops.trip SET vehicle_id = pg_temp.v('DEMO-07') WHERE id = pg_temp.trip('DEMO-01');
SELECT pg_temp.ok((SELECT count(*) FROM sales.ticket WHERE trip_id = pg_temp.trip('DEMO-01') AND status = 'ISSUED') = 21, 'bus diganti, 21 kursi penumpang tetap');
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM core.outbox WHERE topic = 'trip.changed' AND (payload ->> 'vehicleChanged')::boolean), 'kabar ke penumpang masuk antrean');
SELECT pg_temp.ok(pg_temp.inspect(pg_temp.v('DEMO-07'), pg_temp.trip('DEMO-01'), 0) = 'PASS', 'bus pengganti lulus checklist');
UPDATE ops.trip SET status = 'DEPARTED' WHERE id = pg_temp.trip('DEMO-01');
SELECT pg_temp.ok(true, 'bus pengganti berangkat');
SELECT pg_temp.fails(format('UPDATE fleet.vehicle_hold SET released_at = now(), released_by = %L', pg_temp.u('auditor')), 'HOLD_NOT_CLEARED', 'kunci tidak bisa dibuka sebelum disahkan');
UPDATE maint.finding SET status = 'FIXED', fixed_by = pg_temp.u('admin');
SELECT pg_temp.fails(format('UPDATE maint.finding SET status = ''VERIFIED'', verified_by = %L', pg_temp.u('admin')), 'check constraint', 'mekanik tidak bisa mengesahkan sendiri');
UPDATE maint.finding SET status = 'VERIFIED', verified_by = pg_temp.u('auditor');
UPDATE fleet.vehicle_hold SET released_at = now(), released_by = pg_temp.u('auditor');
SELECT pg_temp.ok(fleet.block_reason(pg_temp.v('DEMO-01'), current_date) IS NULL, 'kunci terbuka setelah disahkan auditor');
SELECT pg_temp.ok((SELECT score FROM maint.v_vehicle_risk WHERE code = 'DEMO-03') > (SELECT score FROM maint.v_vehicle_risk WHERE code = 'DEMO-04'), 'bus tua dan dokumen lewat lebih berisiko');

-- empat peran
SELECT pg_temp.ok((SELECT array_agg(code ORDER BY code) = ARRAY['ADMIN','AUDITOR','DRIVER','SUPER_ADMIN'] FROM iam.role WHERE NOT retired) AND NOT EXISTS (SELECT 1 FROM iam.role_permission p JOIN iam.role r ON r.code = p.role_code WHERE r.retired), 'hanya empat peran yang punya izin');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM iam.role_permission WHERE role_code = 'ADMIN' AND permission_code IN ('cash.approve','refund.approve','price.approve','charter.approve','transaction.read','user.manage','user.approve','setting.write','setting.approve','audit.read','finding.verify','hold.release')), 'admin tidak mengesahkan uang, akun, pengaturan, atau kunci bus');
SELECT pg_temp.ok((SELECT array_agg(DISTINCT role_code) = ARRAY['AUDITOR'] FROM iam.role_permission WHERE permission_code IN ('finding.verify','hold.release')), 'kunci keselamatan hanya dibuka auditor');
SELECT pg_temp.fails('INSERT INTO iam.role_permission VALUES (''ADMIN'',''refund.approve'')', 'ROLE_CONFLICT', 'izin bentrok tidak bisa ditambahkan ke admin');
SELECT pg_temp.fails(format('INSERT INTO iam.user_role (user_id, role_code) VALUES (%L, ''AUDITOR'')', pg_temp.u('admin')), 'ROLE_CONFLICT', 'admin tidak bisa merangkap auditor');
SELECT set_config('app.user_id', pg_temp.u('super_admin')::text, true);
SELECT pg_temp.fails(format('INSERT INTO iam.user_role (user_id, role_code) VALUES (%L, ''FINANCE'')', pg_temp.u('driver1')), 'ROLE_RETIRED', 'peran lama tidak bisa diberikan lagi');
SELECT pg_temp.fails('UPDATE core.setting SET value = ''10'' WHERE key = ''refund.pct''', 'APPROVAL_REQUIRED', 'pengaturan tidak bisa diubah tanpa catatan alasan');
INSERT INTO core.setting_change_request (key, new_value, reason, requested_by) VALUES ('refund.pct', '10', 'uji pengaturan', pg_temp.u('admin'));
SELECT pg_temp.fails(format('UPDATE core.setting_change_request SET status = ''APPROVED'', approved_by = %L WHERE reason = ''uji pengaturan''', pg_temp.u('auditor')), 'APPROVAL_REQUIRED', 'pengesah pengaturan harus berwenang');
SELECT pg_temp.fails('UPDATE core.setting_change_request SET new_value = ''5'' WHERE reason = ''uji pengaturan''', 'CHANGE_FROZEN', 'isi pengajuan tidak bisa diubah');
UPDATE core.setting_change_request SET status = 'CANCELLED' WHERE reason = 'uji pengaturan';
SELECT set_config('app.user_id', '', true);

-- Super Admin boleh mengesahkan pengajuannya sendiri, peran lain tidak
SAVEPOINT solo;
INSERT INTO pricing.rule (name, public_label, kind, value, valid, status, created_by, approved_by) VALUES ('Uji sendiri', 'Uji', 'PERCENT', 5, '[2030-01-01,2031-01-01)', 'APPROVED', pg_temp.u('super_admin'), pg_temp.u('super_admin'));
INSERT INTO core.setting_change_request (key, new_value, reason, requested_by) VALUES ('refund.pct', '10', 'uji sendiri', pg_temp.u('super_admin'));
UPDATE core.setting_change_request SET status = 'APPROVED', approved_by = requested_by WHERE reason = 'uji sendiri';
SELECT pg_temp.ok(true, 'super admin mengesahkan harga dan pengaturan sendiri');
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM audit.log WHERE entity = 'core.setting_change_request' AND after ->> 'approved_by' = after ->> 'requested_by'), 'pengesahan sendiri tetap tercatat');
UPDATE iam.app_user SET status = 'SUSPENDED' WHERE id = pg_temp.u('super_admin');
SELECT pg_temp.fails(format('INSERT INTO pricing.rule (name, public_label, kind, value, valid, status, created_by, approved_by) VALUES (''x'',''x'',''PERCENT'',5,''[2030-01-01,2031-01-01)'',''APPROVED'',%1$L,%1$L)', pg_temp.u('super_admin')), 'SELF_APPROVAL', 'super admin nonaktif kehilangan haknya');
ROLLBACK TO solo;

-- driver
CREATE TEMP TABLE dt AS SELECT t.id, t.depart_at, t.arrive_at, t.service_date FROM ops.trip t WHERE t.code LIKE 'CGK-%' ORDER BY t.depart_at LIMIT 1;
CREATE FUNCTION pg_temp.crew(e text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ops.crew WHERE user_id = pg_temp.u(e) $$;
SELECT pg_temp.ok((SELECT ops.driver_block(pg_temp.crew('driver5'), depart_at, arrive_at) IS NULL AND ops.driver_block(pg_temp.crew('driver6'), depart_at, arrive_at) LIKE 'SIM habis%' FROM dt), 'alasan driver tidak bisa bertugas dihitung database');
SELECT pg_temp.fails('INSERT INTO ops.trip_crew (trip_id, crew_id, duty) SELECT id, pg_temp.crew(''driver6''), ''DRIVER'' FROM dt', 'DRIVER_NOT_READY', 'SIM habis tidak bisa ditugaskan');
INSERT INTO ops.trip_crew (trip_id, crew_id, duty) SELECT id, pg_temp.crew('driver5'), 'DRIVER' FROM dt;
SELECT pg_temp.ok((SELECT ops.driver_block(pg_temp.crew('driver5'), depart_at, arrive_at) LIKE 'Bertugas di CGK-%' AND ops.driver_block(pg_temp.crew('driver5'), depart_at, arrive_at, id) IS NULL AND ops.driver_hours(pg_temp.crew('driver5'), service_date) = 1 FROM dt), 'jadwal dan jam driver terbaca');
SELECT pg_temp.fails('INSERT INTO ops.trip_crew (trip_id, crew_id, duty) SELECT id, pg_temp.crew(''driver3''), ''DRIVER'' FROM dt', 'trip_one_driver', 'satu perjalanan satu driver utama');
SELECT pg_temp.fails('UPDATE ops.crew SET active = false WHERE id = pg_temp.crew(''driver5'')', 'DRIVER_ASSIGNED', 'driver yang masih bertugas tidak bisa dihentikan');
SELECT pg_temp.ok((SELECT sla_due_at = created_at + interval '4 hours' AND code LIKE 'CMP-%' FROM care.complaint WHERE category = 'DELAY'), 'kode dan batas waktu pengaduan dihitung database');
SELECT pg_temp.ok((SELECT first_reply_at IS NOT NULL FROM care.complaint WHERE category = 'FACILITY'), 'balasan pertama tercatat');
SELECT pg_temp.fails(format('UPDATE care.complaint SET escalated_at = now(), escalated_to = %L, escalation_note = ''x'' WHERE category = ''DELAY''', pg_temp.u('admin')), 'APPROVAL_REQUIRED', 'eskalasi hanya ke manajer');
SELECT pg_temp.ok((SELECT total FROM charter.quote) = 9800000, 'total penawaran sewa dihitung database');
SELECT pg_temp.fails(format('UPDATE charter.quote SET status = ''APPROVED'', approved_by = %L', pg_temp.u('admin')), 'APPROVAL_REQUIRED', 'pengesah penawaran harus berwenang');
UPDATE charter.quote SET status = 'APPROVED', approved_by = pg_temp.u('super_admin');
SELECT pg_temp.ok((SELECT status FROM charter.request WHERE code = 'SWA-DEMO000001') = 'QUOTED', 'penawaran terkirim setelah disetujui');
SELECT pg_temp.ok((SELECT sum(net) FROM sales.v_transaction) = (SELECT sum(amount) FROM sales.payment WHERE status = 'PAID') - (SELECT COALESCE(sum(amount), 0) FROM sales.refund WHERE status IN ('APPROVED','PAID')), 'netto transaksi sama dengan uang masuk dikurangi refund');
INSERT INTO audit.export_log (actor_id, report, format, filters, rows, sha384, request_id) VALUES (pg_temp.u('super_admin'), 'x', 'csv', '{}', 1, 'x', 'x');
SELECT pg_temp.fails('DELETE FROM audit.export_log', 'AUDIT_READONLY', 'catatan ekspor tidak bisa dihapus');

-- foto temuan
SELECT pg_temp.fails(format('WITH i AS (INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, inspector_id, odometer_km, started_at) SELECT gen_random_uuid(), k.id, v.id, %L, 999999, now() FROM maint.checklist k, fleet.vehicle v WHERE k.code = ''PRE_TRIP'' AND v.code = ''DEMO-01'' RETURNING id) SELECT 1 FROM i', pg_temp.u('driver1')) || '; INSERT INTO maint.inspection_answer (inspection_id, item_id, answer, note, photo_key) SELECT i.id, c.id, ''NOT_OK'', ''x'', gen_random_uuid() || ''.jpg'' FROM maint.inspection i JOIN maint.checklist_item c ON c.checklist_id = i.checklist_id WHERE i.odometer_km = 999999 LIMIT 1', 'PHOTO_MISSING', 'temuan tidak bisa menunjuk foto yang tidak ada');

-- jalur jalan
SELECT pg_temp.fails('UPDATE network.route_path SET points = points + 1 WHERE line_code = ''B01''', 'PATH_INVALID', 'jalur yang tidak cocok dengan haltenya ditolak');
SELECT pg_temp.ok((SELECT count(DISTINCT line_code) FROM network.route_path) = 160, 'setiap koridor punya jalur jalan');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM network.route_path p WHERE array_length(stop_idx, 1) <> (SELECT count(*) FROM network.route_stop s WHERE s.route_id = p.route_id)), 'setiap halte ada di jalurnya');
SELECT pg_temp.fails('UPDATE network.route_path SET corridors = ''{999999}'' WHERE line_code = ''B01''', 'PATH_INVALID', 'koridor yang tidak dikenal ditolak');
SELECT pg_temp.fails('UPDATE network.route_path SET check_found = check_listed + 1 WHERE line_code = ''B01''', '', 'titik cocok tidak boleh melebihi daftar');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM network.route_path WHERE cardinality(corridors) = 0 OR cardinality(roads) = 0), 'setiap arah punya koridor dan nama jalan');
SELECT pg_temp.ok(NOT has_table_privilege('damri_app', 'network.corridor', 'INSERT,UPDATE,DELETE') AND has_table_privilege('damri_app', 'network.corridor', 'SELECT'), 'aplikasi hanya boleh membaca koridor');

-- paspor armada, komponen, media audit, dan peringatan operasional
SELECT pg_temp.ok((SELECT count(*) FROM fleet.type_part_spec) > 0, 'katalog spesifikasi part terkecil terisi');
SELECT pg_temp.ok((SELECT count(*) FROM fleet.v_vehicle_component WHERE category = 'TIRE' AND measured_below_safe AND effective_status = 'CRITICAL') >= 3, 'ban di bawah batas aman otomatis berstatus CRITICAL');
SELECT pg_temp.ok((SELECT count(*) FROM maint.v_fleet_safety WHERE operating_warning) >= 3, 'bus beroperasi di bawah standar menghasilkan peringatan operasional');
SELECT pg_temp.ok((SELECT fleet_avg_health BETWEEN 1 AND 100 FROM maint.v_fleet_safety LIMIT 1), 'rata-rata kelaikan armada dihitung database');
SELECT pg_temp.fails('UPDATE maint.finding_media SET caption = ''diubah''', 'MEDIA_READONLY', 'bukti audit media tidak boleh diubah');
SELECT pg_temp.fails('DELETE FROM maint.finding_media', 'MEDIA_READONLY', 'bukti audit media tidak boleh dihapus');
-- ===== tindakan perjalanan (018) =====
CREATE FUNCTION pg_temp.crew2(e text) RETURNS uuid LANGUAGE sql AS $$ SELECT c.id FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id WHERE u.email = (e || '@demo.invalid')::citext $$;
CREATE TEMP TABLE ta AS SELECT t.id, t.route_id, t.vehicle_type_id, t.arrive_at, t.depart_at, v.id AS variant, v.extra_min[cardinality(v.extra_min)] AS extra, cardinality(v.extra_min) AS stops FROM ops.trip t JOIN network.route_variant v ON v.route_id = t.route_id WHERE false;
DO $$ DECLARE v network.route_variant; ty uuid; tr uuid; BEGIN
  SELECT x.* INTO v FROM network.route_variant x JOIN network.route r ON r.id = x.route_id WHERE cardinality(x.extra_min) >= 4 AND r.seat_selection AND x.extra_min[3] < x.extra_min[cardinality(x.extra_min)] ORDER BY r.code LIMIT 1;
  SELECT y.id INTO ty FROM fleet.vehicle_type y JOIN pricing.fare f ON f.class_code = y.class_code WHERE f.route_id = v.route_id AND f.status = 'APPROVED' AND y.layout_id IS NOT NULL LIMIT 1;
  INSERT INTO ops.trip (code, route_id, vehicle_type_id, service_date, depart_at, arrive_at) SELECT 'UJI-RUTE', v.route_id, ty, current_date + 5, now() + interval '5 days', now() + interval '5 days' + make_interval(mins => max(offset_min)) FROM network.route_stop WHERE route_id = v.route_id RETURNING id INTO tr;
  INSERT INTO ta SELECT id, route_id, vehicle_type_id, arrive_at, depart_at, v.id, v.extra_min[cardinality(v.extra_min)], cardinality(v.extra_min) FROM ops.trip WHERE id = tr; END $$;
SELECT pg_temp.ok((SELECT count(*) FROM ta) = 1 AND (SELECT count(*) FROM network.route_variant) > 50, 'jalur pengganti tersedia untuk banyak rute');
UPDATE ops.trip SET variant_id = (SELECT variant FROM ta) WHERE id = (SELECT id FROM ta);
SELECT pg_temp.ok((SELECT t.arrive_at = ta.arrive_at + make_interval(mins => ta.extra) AND (SELECT max(offset_min) FROM ops.trip_stop WHERE trip_id = t.id) = (SELECT max(offset_min) FROM network.route_stop WHERE route_id = t.route_id) + ta.extra FROM ops.trip t JOIN ta ON ta.id = t.id), 'ubah rute memundurkan jam tiba sesuai jalur pengganti');
UPDATE ops.trip SET variant_id = NULL WHERE id = (SELECT id FROM ta);
SELECT pg_temp.ok((SELECT t.arrive_at = ta.arrive_at AND t.variant_from = 1 FROM ops.trip t JOIN ta ON ta.id = t.id), 'kembali ke rute utama mengembalikan jam tiba');
SELECT pg_temp.fails('UPDATE ops.trip SET variant_id = (SELECT id FROM network.route_variant WHERE route_id <> (SELECT route_id FROM ta) LIMIT 1) WHERE id = (SELECT id FROM ta)', 'NOT_FOUND', 'jalur milik rute lain ditolak');
SELECT pg_temp.fails('UPDATE ops.trip SET delay_min = 721 WHERE id = (SELECT id FROM ta)', 'DELAY_TOO_LONG', 'tunda melebihi batas ditolak');
INSERT INTO ops.trip_stop_skip (trip_id, seq, reason) SELECT id, 2, 'Uji' FROM ta;
SELECT pg_temp.ok((SELECT NOT pickup AND NOT dropoff AND skipped FROM ops.trip_stop WHERE trip_id = (SELECT id FROM ta) AND seq = 2) AND (SELECT pickup FROM network.route_stop WHERE route_id = (SELECT route_id FROM ta) AND seq = 2), 'halte dilewati hanya di perjalanan itu');
SELECT pg_temp.fails('INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price) SELECT (SELECT id FROM sales.booking LIMIT 1), id, 2, stops, ''1'', ''Uji'', ''ADULT_MALE'', 1 FROM ta', 'STOP_INVALID', 'tiket dari halte yang dilewati ditolak');
SELECT pg_temp.fails('INSERT INTO ops.trip_stop_skip (trip_id, seq, reason) SELECT id, 1, ''Uji'' FROM ta', 'STOP_INVALID', 'halte awal tidak bisa dilewati');
SELECT pg_temp.fails('INSERT INTO ops.trip_stop_skip (trip_id, seq, reason) SELECT id, stops, ''Uji'' FROM ta', 'STOP_INVALID', 'halte akhir tidak bisa dilewati');
INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price) SELECT (SELECT id FROM sales.booking LIMIT 1), id, 1, 3, (SELECT min(seat_no) FROM ops.seat_state((SELECT id FROM ta), 1, 3) WHERE state = 'FREE'), 'Uji', 'ADULT_MALE', 1 FROM ta;
SELECT pg_temp.fails('INSERT INTO ops.trip_stop_skip (trip_id, seq, reason) SELECT id, 3, ''Uji'' FROM ta', 'STOP_HAS_PASSENGERS', 'halte yang dipakai penumpang tidak bisa dilewati');
SELECT pg_temp.fails('INSERT INTO ops.trip_seat_block (trip_id, seat_no, reason) SELECT trip_id, seat_no, ''Uji'' FROM sales.ticket WHERE trip_id = (SELECT id FROM ta)', 'SEAT_SOLD', 'kursi terjual tidak bisa ditutup');
CREATE TEMP TABLE fs AS SELECT max(seat_no) AS no, count(*) AS n FROM ops.seat_state((SELECT id FROM ta), 1, 3) WHERE state = 'FREE';
INSERT INTO ops.trip_seat_block (trip_id, seat_no, reason) SELECT ta.id, fs.no, 'Uji' FROM ta, fs;
SELECT pg_temp.ok((SELECT free FROM ops.seat_count((SELECT id FROM ta), 1, 3)) = (SELECT n - 1 FROM fs), 'kursi ditutup mengurangi kursi yang dijual');
SELECT pg_temp.fails('INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price) SELECT (SELECT id FROM sales.booking LIMIT 1), ta.id, 1, 3, fs.no, ''Uji'', ''ADULT_MALE'', 1 FROM ta, fs', 'SEAT_BLOCKED', 'kursi ditutup tidak bisa dijual');
SELECT pg_temp.fails('UPDATE ops.trip SET seats_closed = 1 WHERE id = (SELECT id FROM ta)', 'SEAT_INVALID', 'bus bernomor kursi harus menutup nomor tertentu');
SELECT pg_temp.fails(format('UPDATE ops.trip SET seats_closed = 1 WHERE id = %L', pg_temp.trip('CGK-')), 'SEAT_SOLD', 'bus tanpa nomor kursi: tidak bisa menutup melebihi kursi kosong');
CREATE TEMP TABLE fq AS SELECT t.id, f.amount, f.floor_amount AS lo, f.ceiling_amount AS hi, q.total, a.seq AS a, b.seq AS b FROM ta JOIN ops.trip t ON t.id = ta.id JOIN pricing.fare f ON f.route_id = t.route_id AND f.status = 'APPROVED' JOIN network.route_stop a ON a.route_id = t.route_id AND a.stop_id = f.from_stop JOIN network.route_stop b ON b.route_id = t.route_id AND b.stop_id = f.to_stop CROSS JOIN LATERAL (SELECT pricing.try_total(t.id, a.seq, b.seq) AS total) q WHERE q.total IS NOT NULL LIMIT 1;
INSERT INTO pricing.trip_price (trip_id, kind, value, public_label, reason) SELECT id, 'AMOUNT', 5000, 'Harga khusus', 'Uji' FROM ta;
SELECT pg_temp.ok((SELECT pricing.try_total(id, a, b) = LEAST(total + 5000, hi) AND pricing.try_total(id, a, b) > total FROM fq), 'harga khusus perjalanan dihitung database');
UPDATE pricing.trip_price SET kind = 'PERCENT', value = 300 WHERE trip_id = (SELECT id FROM ta);
SELECT pg_temp.ok((SELECT pricing.try_total(id, a, b) = hi FROM fq), 'harga khusus berhenti di batas atas');
UPDATE pricing.trip_price SET value = -90 WHERE trip_id = (SELECT id FROM ta);
SELECT pg_temp.ok((SELECT pricing.try_total(id, a, b) = lo FROM fq), 'harga khusus berhenti di batas bawah');
SELECT pg_temp.ok((SELECT price = 1 FROM sales.ticket WHERE trip_id = (SELECT id FROM ta) LIMIT 1), 'tiket yang sudah terjual tidak ikut berubah');
-- bus di jalan: hanya bagian yang belum dilalui. Trigger berangkat dilewati karena yang diuji hanya aturan perubahan.
ALTER TABLE ops.trip DISABLE TRIGGER b_guard;
UPDATE ops.trip SET status = 'BOARDING' WHERE id = (SELECT id FROM ta);
UPDATE ops.trip t SET status = 'DEPARTED', depart_at = now() - make_interval(mins => s.offset_min + 1), arrive_at = now() - make_interval(mins => s.offset_min + 1) + (ta.arrive_at - ta.depart_at) FROM ta, network.route_stop s WHERE t.id = ta.id AND s.route_id = t.route_id AND s.seq = 2;
ALTER TABLE ops.trip ENABLE TRIGGER b_guard;
SELECT pg_temp.ok(ops.next_seq((SELECT id FROM ta)) = 3, 'halte berikutnya dihitung dari jam dan keterlambatan');
UPDATE ops.trip SET variant_id = (SELECT variant FROM ta) WHERE id = (SELECT id FROM ta);
SELECT pg_temp.ok((SELECT variant_from = 3 FROM ops.trip WHERE id = (SELECT id FROM ta)) AND (SELECT s.offset_min = r.offset_min FROM ops.trip_stop s JOIN network.route_stop r ON r.route_id = s.route_id AND r.seq = 3 WHERE s.trip_id = (SELECT id FROM ta) AND s.seq = 3), 'bus di jalan pindah jalur mulai halte berikutnya');
SELECT pg_temp.fails('DELETE FROM ops.trip_stop_skip WHERE trip_id = (SELECT id FROM ta)', 'STOP_PASSED', 'halte yang sudah lewat tidak bisa diubah');
SELECT pg_temp.fails('DELETE FROM ops.trip_seat_block WHERE trip_id = (SELECT id FROM ta)', 'TRIP_CLOSED', 'kursi tidak bisa diatur setelah berangkat');
SELECT pg_temp.fails('DELETE FROM pricing.trip_price WHERE trip_id = (SELECT id FROM ta)', 'TRIP_CLOSED', 'harga tidak bisa diatur setelah berangkat');
-- rombongan
CREATE TEMP TABLE tg AS WITH g AS (INSERT INTO ops.trip_group (code, name, branch_id, created_by) SELECT 'RMB-UJI', 'Uji', id, pg_temp.u('admin') FROM iam.branch WHERE code = 'JKT' RETURNING id),
  t AS (INSERT INTO ops.trip (code, route_id, vehicle_type_id, service_date, depart_at, arrive_at, group_id) SELECT 'UJI-RMB', ta.route_id, ta.vehicle_type_id, current_date + 9, now() + interval '9 days', now() + interval '9 days 5 hours', g.id FROM ta, g RETURNING id) SELECT id FROM t;
SELECT pg_temp.fails('INSERT INTO sales.ticket (booking_id, trip_id, from_seq, to_seq, seat_no, passenger_name, title, price) SELECT (SELECT id FROM sales.booking LIMIT 1), id, 1, 3, ''1'', ''Uji'', ''ADULT_MALE'', 1 FROM tg', 'TRIP_CLOSED', 'bus rombongan tidak dijual umum');
INSERT INTO ops.trip_guest SELECT id, 1, 'Tamu Uji' FROM tg;
SELECT pg_temp.fails('INSERT INTO ops.trip_guest SELECT id, 500, ''Tamu Uji'' FROM tg', 'TRIP_FULL', 'penumpang rombongan tidak melebihi kursi bus');
SELECT pg_temp.fails(format('INSERT INTO ops.trip_guest VALUES (%L, 1, ''Tamu Uji'')', pg_temp.trip('DEMO-01')), 'TRIP_CLOSED', 'daftar tamu hanya untuk bus rombongan');
SELECT pg_temp.fails('UPDATE ops.trip SET group_id = NULL WHERE id = (SELECT id FROM tg)', 'STATE_INVALID', 'bus rombongan tidak bisa dilepas diam-diam');
SELECT pg_temp.ok((SELECT count(DISTINCT entity) = 4 FROM audit.log WHERE entity IN ('ops.trip_stop_skip','ops.trip_seat_block','pricing.trip_price','ops.trip_group')), 'semua tindakan perjalanan tercatat di jejak audit');

GRANT ALL ON r TO damri_app; GRANT ALL ON SEQUENCE r_n_seq TO damri_app;
SET LOCAL ROLE damri_app;
SELECT pg_temp.fails('DELETE FROM maint.finding_media', 'permission denied', 'akun aplikasi tidak punya hak hapus media');
RESET ROLE;

-- ===== tindakan armada =====
CREATE TEMP TABLE fa AS SELECT v.id, (SELECT id FROM fleet.vehicle WHERE code = 'CAD-01') AS cad, (SELECT id FROM iam.branch WHERE id <> v.branch_id LIMIT 1) AS other FROM fleet.vehicle v WHERE v.code = 'CAD-02';
SELECT pg_temp.ok((SELECT fleet.block_reason(cad, current_date) LIKE 'Sedang servis:%' AND fleet.block_reason(cad, current_date + 30) IS NULL FROM fa), 'bus servis tertutup hanya sampai perkiraan selesai');
SELECT pg_temp.ok((SELECT fleet.block_reason(id, current_date + 30) LIKE 'Tidak beroperasi:%' FROM fa), 'bus tanpa tanggal kembali tetap tertutup');
SELECT pg_temp.ok((SELECT state FROM fleet.v_vehicle_state s, fa WHERE s.id = fa.cad) = 'SERVICE' AND (SELECT state FROM fleet.v_vehicle_state s, fa WHERE s.id = fa.id) = 'PARKED', 'status bus dibaca dari satu tempat');
SELECT pg_temp.fails(format('INSERT INTO fleet.vehicle_pause (vehicle_id, kind, reason, opened_by) SELECT vehicle_id, ''PARKED'', ''Uji berhenti'', %L FROM ops.trip WHERE status = ''DEPARTED'' LIMIT 1', pg_temp.u('admin')), 'VEHICLE_IN_USE', 'bus di jalan tidak bisa diparkir lewat kantor');
SELECT pg_temp.fails('UPDATE fleet.vehicle_pause SET reason = ''Diubah diam-diam''', 'STATE_INVALID', 'alasan berhenti tidak bisa diganti');
SELECT pg_temp.fails('UPDATE fleet.vehicle SET status = ''RETIRED'' WHERE id = (SELECT vehicle_id FROM ops.trip WHERE status = ''DEPARTED'' LIMIT 1)', 'VEHICLE_IN_USE', 'bus yang masih bertugas tidak bisa pensiun');
SELECT pg_temp.fails('UPDATE fleet.vehicle SET branch_id = (SELECT id FROM iam.branch WHERE code = ''SBY'' OR true ORDER BY (id = fleet.vehicle.branch_id) LIMIT 1) WHERE id = (SELECT vehicle_id FROM ops.trip WHERE status = ''DEPARTED'' LIMIT 1)', 'VEHICLE_IN_USE', 'bus yang masih bertugas tidak bisa pindah cabang');
UPDATE fleet.vehicle SET branch_id = fa.other FROM fa WHERE vehicle.id = fa.id;
SELECT pg_temp.ok((SELECT v.branch_id = fa.other FROM fleet.vehicle v JOIN fa ON fa.id = v.id), 'bus tanpa tugas bisa pindah cabang');
SELECT pg_temp.fails('INSERT INTO fleet.seat_block (vehicle_id, seat_no, reason) SELECT id, ''999'', ''Uji'' FROM fa', 'SEAT_INVALID', 'kursi yang tidak ada tidak bisa ditutup');
SELECT pg_temp.fails('INSERT INTO fleet.seat_block (vehicle_id, seat_no, reason) SELECT t.vehicle_id, k.seat_no, ''Uji'' FROM ops.trip t JOIN sales.ticket k ON k.trip_id = t.id WHERE t.status = ''SCHEDULED'' AND t.vehicle_id IS NOT NULL AND k.status = ''ISSUED'' AND k.seat_no IS NOT NULL LIMIT 1', 'SEAT_SOLD', 'kursi yang sudah dibeli tidak bisa ditutup');
SELECT pg_temp.ok(maint.component_category('Rem kaki dan rem tangan bekerja') = 'BRAKE' AND maint.component_category('Lampu utama, rem, dan sein menyala') = 'ELECTRICAL' AND maint.component_category('Ban tidak gundul') = 'TIRE' AND maint.component_category(NULL) = 'OTHER', 'temuan masuk kelompok komponen yang benar');
INSERT INTO maint.finding (vehicle_id, severity, subsystem, description, reported_by) SELECT id, 'CRITICAL', 'Rem', 'Selang rem bocor (uji)', pg_temp.u('auditor') FROM fa;
SELECT pg_temp.ok((SELECT state = 'LOCKED' FROM fleet.v_vehicle_state s JOIN fa ON fa.id = s.id), 'temuan kritis auditor langsung mengunci bus');
SELECT pg_temp.ok((SELECT g.score = 60 AND g.state = 'BAD' FROM fleet.v_vehicle_group g JOIN fa ON fa.id = g.vehicle_id WHERE g.grp = 'BRAKE'), 'nilai kelompok turun sesuai aturan');
SELECT pg_temp.fails(format('UPDATE fleet.vehicle_hold SET released_at = now(), released_by = %L WHERE vehicle_id = (SELECT id FROM fa)', pg_temp.u('auditor')), 'HOLD_NOT_CLEARED', 'kunci dari temuan langsung juga menunggu pengesahan');
CREATE TEMP TABLE fc AS SELECT c.id FROM fleet.vehicle_component c JOIN fa ON fa.id = c.vehicle_id WHERE c.position = 'DEPAN_KIRI';
SELECT pg_temp.fails(format('SELECT fleet.replace_component(id, ''Merek'', ''PN-1'', 1.0, 0, ''Uji ganti'', %L) FROM fc', pg_temp.u('admin')), 'MEASURE_INVALID', 'komponen baru tidak boleh di bawah batas aman');
SELECT fleet.replace_component(id, 'Merek Baru', 'PN-1', 15, 4500000, 'Uji ganti', pg_temp.u('admin')) FROM fc;
SELECT pg_temp.ok((SELECT brand = 'Merek Baru' AND used_km = 0 AND effective_status = 'GOOD' FROM fleet.v_vehicle_component WHERE id = (SELECT id FROM fc)) AND EXISTS (SELECT 1 FROM fleet.component_replacement WHERE component_id = (SELECT id FROM fc) AND old_used_km = 9000), 'komponen lama tersimpan saat diganti');
SELECT pg_temp.fails('DELETE FROM fleet.component_replacement', 'AUDIT_READONLY', 'riwayat komponen tidak bisa dihapus');
SELECT pg_temp.fails('UPDATE fleet.vehicle_event SET reason = ''x''', 'AUDIT_READONLY', 'riwayat bus tidak bisa diubah');
WITH i AS (INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, inspector_id, odometer_km, started_at) SELECT gen_random_uuid(), c.id, v.id, pg_temp.u('auditor'), v.odometer_km, now() FROM maint.checklist c, fleet.vehicle v WHERE c.code = 'AUDIT' AND v.code = 'DEMO-03' RETURNING id, checklist_id)
INSERT INTO maint.inspection_answer (inspection_id, item_id, answer) SELECT i.id, x.id, 'OK' FROM i JOIN maint.checklist_item x ON x.checklist_id = i.checklist_id;
SELECT maint.submit_inspection((SELECT i.id FROM maint.inspection i JOIN fleet.vehicle v ON v.id = i.vehicle_id WHERE v.code = 'DEMO-03' AND i.submitted_at IS NULL LIMIT 1));
SELECT pg_temp.ok((SELECT inspection_id IS NOT NULL FROM maint.audit_request r JOIN fleet.vehicle v ON v.id = r.vehicle_id WHERE v.code = 'DEMO-03'), 'permintaan audit selesai saat auditor mengirim pemeriksaan');
SELECT pg_temp.ok((SELECT count(*) = 0 FROM iam.role_permission WHERE permission_code = 'fleet.retire' AND role_code <> 'SUPER_ADMIN'), 'pensiun hanya milik Super Admin');

-- ===== tahap 4: audit wajib, kru, dan biaya =====
SELECT pg_temp.ok((SELECT count(*) > 0 FROM maint.audit_request WHERE requested_by IS NULL) AND NOT EXISTS (SELECT 1 FROM fleet.v_vehicle_component c JOIN fleet.vehicle v ON v.id = c.vehicle_id WHERE v.status = 'ACTIVE' AND c.effective_status = 'CRITICAL' AND NOT EXISTS (SELECT 1 FROM maint.audit_request a WHERE a.vehicle_id = v.id)), 'komponen lewat batas aman selalu punya tugas audit');
SELECT pg_temp.ok((SELECT bool_and(due_on = current_date + 7) FROM maint.audit_request WHERE requested_by IS NULL) AND maint.require_audits() = 0, 'tenggat audit 7 hari dan tidak dobel');
SELECT pg_temp.ok((SELECT bool_or(fleet.block_reason(a.vehicle_id, current_date) IS NULL) FROM maint.audit_request a WHERE a.requested_by IS NULL), 'audit wajib tidak mengunci bus');
CREATE TEMP TABLE cv AS SELECT a.vehicle_id AS id FROM maint.audit_request a WHERE a.requested_by IS NULL AND NOT a.surprise ORDER BY 1 LIMIT 1;
WITH i AS (INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, inspector_id, odometer_km, started_at) SELECT gen_random_uuid(), c.id, v.id, pg_temp.u('auditor'), v.odometer_km, now() FROM maint.checklist c, fleet.vehicle v WHERE c.code = 'AUDIT' AND v.id = (SELECT id FROM cv) RETURNING id, checklist_id)
INSERT INTO maint.inspection_answer (inspection_id, item_id, answer) SELECT i.id, x.id, 'OK' FROM i JOIN maint.checklist_item x ON x.checklist_id = i.checklist_id;
SELECT maint.submit_inspection((SELECT i.id FROM maint.inspection i WHERE i.vehicle_id = (SELECT id FROM cv) AND i.submitted_at IS NULL LIMIT 1));
SELECT pg_temp.ok(maint.require_audits() = 0, 'setelah diaudit tidak langsung diminta lagi');
SAVEPOINT audit_lama;
UPDATE core.setting SET value = '0' WHERE key = 'fleet.audit_due_days';
SELECT maint.require_audits();
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM maint.audit_request WHERE vehicle_id = (SELECT id FROM cv) AND inspection_id IS NULL), 'diminta lagi bila komponen tetap belum diganti sesudah tenggat');
ROLLBACK TO audit_lama;
CREATE TEMP TABLE jt AS SELECT t.id, t.vehicle_id, x.crew_id, w.user_id FROM ops.trip t JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active AND x.duty = 'DRIVER' JOIN ops.crew w ON w.id = x.crew_id WHERE t.status = 'DEPARTED' AND t.is_demo AND t.depart_at < now() AND t.arrive_at > now() + interval '2 hours' ORDER BY t.code LIMIT 1;
SELECT ops.crew_end(id, crew_id) FROM jt;
SELECT pg_temp.ok((SELECT NOT x.active AND upper(x.during) = now() FROM ops.trip_crew x JOIN jt ON jt.id = x.trip_id AND jt.crew_id = x.crew_id), 'driver yang diganti di jalan berhenti dihitung saat itu');
UPDATE ops.trip SET delay_min = delay_min + 1 WHERE id = (SELECT id FROM jt);
SELECT pg_temp.ok((SELECT NOT x.active FROM ops.trip_crew x JOIN jt ON jt.id = x.trip_id AND jt.crew_id = x.crew_id), 'driver lama tidak hidup lagi saat perjalanan berubah');
SELECT pg_temp.fails('UPDATE ops.trip SET vehicle_id = NULL WHERE id = (SELECT id FROM jt)', 'STATE_INVALID', 'bus di jalan tidak bisa dilepas tanpa pengganti');
SAVEPOINT batal;
UPDATE ops.trip SET status = 'CANCELLED' WHERE id = (SELECT id FROM jt);
SELECT pg_temp.ok((SELECT cancelled_seq > 1 FROM ops.trip WHERE id = (SELECT id FROM jt)) AND NOT EXISTS (SELECT 1 FROM fleet.vehicle_assignment WHERE trip_id = (SELECT id FROM jt)), 'pembatalan di jalan mencatat halte terakhir dan melepas bus');
ROLLBACK TO batal;
SAVEPOINT naik;
CREATE TEMP TABLE bk AS SELECT k.id, k.trip_id FROM sales.ticket k JOIN ops.trip t ON t.id = k.trip_id WHERE k.status = 'BOARDED' AND t.status = 'DEPARTED' AND k.price > 0 AND t.depart_at < now() AND ops.next_seq(t.id) <= k.to_seq LIMIT 1;
SELECT pg_temp.fails('UPDATE sales.ticket SET status = ''REFUNDED'' WHERE id = (SELECT id FROM bk)', 'REFUND_NOT_ALLOWED', 'tiket yang sudah dipakai naik tidak bisa direfund');
SELECT pg_temp.ok((SELECT NOT q.eligible FROM bk, sales.refund_quote(bk.id) q), 'penumpang di bus yang jalan terus tidak berhak refund');
UPDATE ops.trip SET status = 'CANCELLED' WHERE id = (SELECT trip_id FROM bk);
SELECT pg_temp.ok((SELECT q.eligible AND q.reason = 'Dibatalkan DAMRI' FROM bk, sales.refund_quote(bk.id) q), 'penumpang yang sudah naik berhak refund saat perjalanan dihentikan');
UPDATE ops.trip SET cancelled_seq = 99 WHERE id = (SELECT trip_id FROM bk);
SELECT pg_temp.ok((SELECT NOT q.eligible FROM bk, sales.refund_quote(bk.id) q), 'yang sudah sampai sebelum dibatalkan tidak berhak');
ROLLBACK TO naik;
SELECT pg_temp.fails('UPDATE ops.incident SET description = ''diubah''', 'REPORT_FROZEN', 'isi laporan driver tidak bisa diubah');
SELECT pg_temp.fails('UPDATE ops.incident SET status = ''RESOLVED''', 'incident_done', 'laporan tidak bisa ditutup tanpa keterangan');
SELECT pg_temp.fails('UPDATE ops.crew_message SET body = ''diubah''', 'MESSAGE_FROZEN', 'pesan tidak bisa diubah');
INSERT INTO maint.inspection_photo (id, uploaded_by, body_enc, sha384, bytes) SELECT gen_random_uuid(), user_id, 'x', 'x', 1 FROM jt;
CREATE TEMP TABLE ex AS WITH e AS (INSERT INTO ops.expense_claim (client_uuid, trip_id, claimed_by, kind, amount, note, photo_id) SELECT gen_random_uuid(), jt.id, user_id, 'TOLL', 50000, 'Tol uji', (SELECT id FROM maint.inspection_photo WHERE uploaded_by = user_id ORDER BY created_at DESC LIMIT 1) FROM jt RETURNING id) SELECT id FROM e;
SELECT pg_temp.fails('INSERT INTO ops.expense_claim (client_uuid, trip_id, claimed_by, kind, amount, note, photo_id) SELECT gen_random_uuid(), trip_id, claimed_by, ''TOLL'', 99000000, ''Uji'', photo_id FROM ops.expense_claim LIMIT 1', 'EXPENSE_LIMIT', 'biaya dibatasi per pengajuan');
SELECT pg_temp.fails('UPDATE ops.expense_claim SET amount = 1 WHERE id = (SELECT id FROM ex)', 'EXPENSE_FROZEN', 'jumlah biaya tidak bisa diubah');
SELECT pg_temp.fails(format('UPDATE ops.expense_claim SET status = ''APPROVED'', approved_by = %L WHERE id = (SELECT id FROM ex)', pg_temp.u('super_admin')), 'STATE_INVALID', 'biaya harus diperiksa sebelum disahkan');
SELECT pg_temp.fails('UPDATE ops.expense_claim SET status = ''CHECKED'', checked_by = claimed_by WHERE id = (SELECT id FROM ex)', 'expense_not_self', 'driver tidak bisa memeriksa biayanya sendiri');
UPDATE ops.expense_claim SET status = 'CHECKED', checked_by = pg_temp.u('admin'), checked_at = now() WHERE id = (SELECT id FROM ex);
SELECT pg_temp.fails(format('UPDATE ops.expense_claim SET status = ''APPROVED'', approved_by = %L WHERE id = (SELECT id FROM ex)', pg_temp.u('admin')), 'SELF_APPROVAL', 'Admin tidak bisa mengesahkan biaya yang diperiksanya');
UPDATE ops.expense_claim SET status = 'APPROVED', approved_by = pg_temp.u('super_admin'), approved_at = now() WHERE id = (SELECT id FROM ex);
SELECT pg_temp.ok((SELECT count(*) >= 3 FROM audit.log WHERE entity = 'ops.expense_claim'), 'setiap langkah biaya tercatat');

-- tahap 5: audit KM, rute, dan kelaikan
SELECT pg_temp.ok((SELECT count(*) = 2 FROM iam.role_permission WHERE permission_code = 'tripaudit.decide' AND role_code IN ('AUDITOR','SUPER_ADMIN')) AND (SELECT array_agg(role_code) = ARRAY['AUDITOR'] FROM iam.role_permission WHERE permission_code = 'fitness.decide'), 'Admin tidak memutuskan audit; kelaikan hanya oleh Auditor');
CREATE TEMP TABLE au AS SELECT t.id, t.vehicle_id, c.user_id FROM ops.demo_track d JOIN ops.trip t ON t.id = d.trip_id JOIN ops.trip_crew x ON x.trip_id = t.id JOIN ops.crew c ON c.id = x.crew_id WHERE d.scene = 'CLEAR' LIMIT 1;
CREATE TEMP TABLE odo AS SELECT odometer_km AS km FROM fleet.vehicle WHERE id = (SELECT vehicle_id FROM au);
CREATE FUNCTION pg_temp.km(p text, n int, who uuid) RETURNS text LANGUAGE sql AS $$ SELECT format('INSERT INTO ops.odometer_reading (client_uuid, trip_id, vehicle_id, driver_id, phase, km, at) SELECT gen_random_uuid(), id, vehicle_id, %L, %L, %s, now() FROM au', who, p, n) $$;
SELECT pg_temp.fails(pg_temp.km('START', 100, pg_temp.u('admin')), 'NOT_FOUND', 'KM hanya dari driver perjalanan itu');
DO $$ BEGIN EXECUTE pg_temp.km('START', (SELECT km FROM odo), (SELECT user_id FROM au)); END $$;
SELECT pg_temp.fails(pg_temp.km('END', (SELECT km - 1 FROM odo), (SELECT user_id FROM au)), 'ODOMETER_INVALID', 'KM akhir tidak boleh di bawah KM awal');
SELECT pg_temp.fails('UPDATE ops.odometer_reading SET km = 1', 'AUDIT_READONLY', 'catatan KM tidak bisa diubah');
SELECT pg_temp.fails('INSERT INTO ops.trip_audit (trip_id, vehicle_id, start_at, end_at, samples, coverage_pct, status, decided_by, decided_at, decision_note) SELECT id, vehicle_id, now(), now(), 0, 0, ''ACCEPTED'', user_id, now(), ''lolos'' FROM au', 'STATE_INVALID', 'audit tidak bisa langsung diterima tanpa hitungan');
INSERT INTO ops.trip_audit (trip_id, vehicle_id, driver_id, start_at, end_at, samples, coverage_pct, status) SELECT id, vehicle_id, user_id, now(), now(), 0, 0, 'REVIEW' FROM au;
INSERT INTO ops.trip_audit_event (trip_id, no, kind, value) SELECT id, 1, 'KM_GAP', 40 FROM au;
DO $$ BEGIN EXECUTE pg_temp.km('END', (SELECT km + 50 FROM odo), (SELECT user_id FROM au)); END $$;
SELECT pg_temp.ok((SELECT stale FROM ops.trip_audit WHERE trip_id = (SELECT id FROM au)), 'foto KM yang menyusul membuat audit dihitung ulang');
SELECT pg_temp.ok((SELECT v.odometer_km = odo.km FROM fleet.vehicle v, odo WHERE v.id = (SELECT vehicle_id FROM au)), 'KM yang janggal belum mengubah odometer bus');
SELECT pg_temp.fails('UPDATE ops.trip_audit SET status = ''ACCEPTED'', decided_by = driver_id, decided_at = now(), decision_note = ''sendiri'' WHERE trip_id = (SELECT id FROM au)', 'trip_audit_not_self', 'driver tidak bisa memutuskan auditnya sendiri');
SELECT pg_temp.fails(format('UPDATE ops.trip_audit SET status = ''ACCEPTED'', gps_km = 1, decided_by = %L, decided_at = now(), decision_note = ''ubah'' WHERE trip_id = (SELECT id FROM au)', pg_temp.u('auditor')), 'STATE_INVALID', 'pemutus tidak bisa mengubah angka audit');
UPDATE ops.trip_audit SET status = 'ACCEPTED', decided_by = pg_temp.u('auditor'), decided_at = now(), decision_note = 'Salah ketik', confirmed_km = (SELECT km + 5 FROM odo) WHERE trip_id = (SELECT id FROM au);
SELECT pg_temp.ok((SELECT v.odometer_km = odo.km + 5 FROM fleet.vehicle v, odo WHERE v.id = (SELECT vehicle_id FROM au)), 'KM yang dikoreksi Auditor dipakai bus');
SELECT pg_temp.fails('UPDATE ops.trip_audit SET decision_note = ''ganti'' WHERE trip_id = (SELECT id FROM au)', 'STATE_INVALID', 'keputusan audit tidak bisa diubah');
SELECT pg_temp.fails('DELETE FROM ops.trip_audit_event WHERE trip_id = (SELECT id FROM au)', 'STATE_INVALID', 'bukti audit yang sudah diputuskan tidak bisa dihapus');
SELECT pg_temp.ok((SELECT count(*) > 0 AND bool_and(requested_by IS NULL) FROM maint.audit_request WHERE surprise) AND maint.pick_surprise() = 0, 'audit mendadak dipilih sistem sekali seminggu');
SELECT pg_temp.fails(format('INSERT INTO maint.audit_request (vehicle_id, reason, due_on, requested_by, surprise) SELECT id, ''x'', current_date, %L, true FROM fleet.vehicle LIMIT 1', pg_temp.u('auditor')), 'surprise_by_system', 'orang tidak bisa menitipkan audit mendadak');
CREATE TEMP TABLE fi AS SELECT s.id, (SELECT x.id FROM maint.v_fleet_safety x WHERE maint.fitness_basis(x.id) IS NULL LIMIT 1) AS other FROM maint.v_fleet_safety s WHERE maint.fitness_basis(s.id) IS NOT NULL AND s.safety_grade = 'A' AND s.blocked_by IS NULL LIMIT 1;
CREATE FUNCTION pg_temp.fit(v uuid, k text) RETURNS text LANGUAGE sql AS $$ SELECT format('INSERT INTO maint.fitness_verdict (vehicle_id, verdict, note, decided_by) VALUES (%L, %L, ''Uji kelaikan'', %L)', v, k, pg_temp.u('auditor')) $$;
SELECT pg_temp.fails(pg_temp.fit((SELECT other FROM fi), 'FIT'), 'FITNESS_NEEDS_AUDIT', 'bus yang belum diperiksa tidak bisa dinyatakan layak');
DO $$ BEGIN EXECUTE pg_temp.fit((SELECT id FROM fi), 'FIT'); END $$;
SELECT pg_temp.ok((SELECT state = 'FIT' AND valid_until > current_date AND score > 0 FROM maint.v_fitness WHERE vehicle_id = (SELECT id FROM fi)), 'penilaian layak mencatat nilai dan masa berlaku');
SELECT pg_temp.fails('UPDATE maint.fitness_verdict SET verdict = ''FIT''', 'AUDIT_READONLY', 'penilaian kelaikan tidak bisa diubah');
DO $$ BEGIN EXECUTE pg_temp.fit((SELECT id FROM fi), 'UNFIT'); END $$;
SELECT pg_temp.ok(fleet.block_reason((SELECT id FROM fi), current_date) IS NOT NULL, 'bus yang tidak layak langsung terkunci');
SELECT pg_temp.fails(pg_temp.fit((SELECT id FROM fi), 'CONDITIONAL'), 'FITNESS_NOT_MET', 'bus terkunci tidak bisa dinyatakan layak');

-- audit dan hak akses
SELECT pg_temp.fails('DELETE FROM audit.seal', 'AUDIT_READONLY', 'segel audit tidak bisa dihapus');
SELECT pg_temp.fails('DELETE FROM audit.log', 'AUDIT_READONLY', 'jejak audit tidak bisa dihapus');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM audit.log WHERE after ? 'password_hash'), 'audit tidak menyimpan hash kata sandi');
SET LOCAL ROLE damri_app;
UPDATE core.setting SET value = '75' WHERE key = 'refund.pct';
RESET ROLE;
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM audit.log WHERE entity = 'core.setting' AND entity_id = 'refund.pct' AND action = 'UPDATE'), 'akun aplikasi bisa bekerja dan tercatat');
GRANT ALL ON r TO damri_app; GRANT ALL ON SEQUENCE r_n_seq TO damri_app; SET LOCAL ROLE damri_app;
SELECT pg_temp.fails('INSERT INTO audit.log (action, entity) VALUES (''x'',''x'')', 'permission denied', 'aplikasi tidak bisa memalsukan audit');
RESET ROLE;

-- B-10: pengingat dokumen bus dan SIM pengemudi (H-30, H-14, H-7)
SELECT maint.sync_expiry_reminders();
CREATE TEMP TABLE rem_v AS SELECT v.id, v.branch_id FROM fleet.vehicle v WHERE v.status = 'ACTIVE' AND v.code = 'DEMO-01' LIMIT 1;
INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on)
  SELECT id, 'INSURANCE', 'REM-TEST-1', current_date - 10, current_date + 7 FROM rem_v;
CREATE TEMP TABLE rem_d AS SELECT c.id, c.licence_expires_on FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id WHERE c.kind = 'DRIVER' AND c.active AND u.status = 'ACTIVE' LIMIT 1;
UPDATE ops.crew SET licence_expires_on = current_date + 14 WHERE id = (SELECT id FROM rem_d);
SELECT maint.sync_expiry_reminders();
CREATE TEMP TABLE rem_cnt AS SELECT count(*)::int AS n FROM maint.expiry_reminder WHERE resolved_at IS NULL;
SELECT maint.sync_expiry_reminders();
SELECT pg_temp.ok((SELECT count(*)::int FROM maint.expiry_reminder WHERE resolved_at IS NULL) = (SELECT n FROM rem_cnt), 'sinkron pengingat berulang tidak membuat duplikasi');
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM maint.expiry_reminder WHERE target_kind = 'VEHICLE_DOC' AND vehicle_id = (SELECT id FROM rem_v) AND doc_kind = 'INSURANCE' AND tier_days = 7 AND resolved_at IS NULL), 'dokumen H-7 masuk pengingat tingkat 7');
SELECT pg_temp.ok(EXISTS (SELECT 1 FROM maint.expiry_reminder WHERE target_kind = 'DRIVER_LICENCE' AND driver_id = (SELECT id FROM rem_d) AND tier_days = 14 AND resolved_at IS NULL), 'SIM H-14 masuk pengingat tingkat 14');
INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on)
  SELECT id, 'INSURANCE', 'REM-TEST-2', current_date, current_date + 365 FROM rem_v;
UPDATE ops.crew SET licence_expires_on = current_date + 365 WHERE id = (SELECT id FROM rem_d);
SELECT maint.sync_expiry_reminders();
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM maint.expiry_reminder WHERE target_kind = 'VEHICLE_DOC' AND vehicle_id = (SELECT id FROM rem_v) AND doc_kind = 'INSURANCE' AND resolved_at IS NULL), 'dokumen yang diperpanjang menutup pengingatnya');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM maint.expiry_reminder WHERE target_kind = 'DRIVER_LICENCE' AND driver_id = (SELECT id FROM rem_d) AND resolved_at IS NULL), 'SIM yang diperpanjang menutup pengingatnya');

-- promo dari dashboard: harga dihitung database, disahkan dulu, dan hanya berlaku pada cakupannya
CREATE TEMP TABLE pt AS SELECT t.id AS trip, t.route_id, t.service_date AS d, y.class_code AS cls, r.service, (SELECT highest FROM pricing.promo_reference(r.service, t.route_id, y.class_code, daterange(t.service_date, t.service_date, '[]'))) AS top
  FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id WHERE t.id = pg_temp.trip('DEMO-04');
CREATE FUNCTION pg_temp.promo(p_code text, p_price bigint, p_extra text DEFAULT '') RETURNS text LANGUAGE sql AS $$ SELECT format('INSERT INTO pricing.promo (code, title, kind, value, max_discount, quota, valid, service, route_id, class_code, travel, original_price, created_by)
  SELECT %L, ''Uji'', ''PERCENT'', 25, 1000000, 5, tstzrange(now() - interval ''1 day'', now() + interval ''9 days''), service, route_id, cls, daterange(d, d, ''[]''), %s, pg_temp.u(''admin'') FROM pt', p_code, p_price) $$;
DO $$ BEGIN EXECUTE pg_temp.promo('UJI1', (SELECT top FROM pt)); END $$;
SELECT pg_temp.ok((SELECT promo_price = top - round(top * 0.25) AND NOT active FROM pricing.promo, pt WHERE code = 'UJI1'), 'harga promo dihitung database, draf belum berlaku');
SELECT pg_temp.ok((SELECT reason = 'INVALID' FROM pt, pricing.promo_check('UJI1', 900000, NULL, trip)), 'promo draf tidak memotong harga');
SELECT pg_temp.fails(pg_temp.promo('UJI2', (SELECT top + 1 FROM pt)), 'PROMO_PRICE', 'harga asli tidak boleh dilebihkan dari tarif sah');
SELECT pg_temp.fails('UPDATE pricing.promo SET active = true, status = ''APPROVED'' WHERE code = ''UJI1''', 'STATE_INVALID', 'promo tidak bisa langsung berlaku tanpa diajukan');
UPDATE pricing.promo SET active = true WHERE code = 'UJI1';
SELECT pg_temp.ok((SELECT NOT active FROM pricing.promo WHERE code = 'UJI1'), 'kolom aktif tidak bisa diakali');
UPDATE pricing.promo SET status = 'PENDING' WHERE code = 'UJI1';
SELECT pg_temp.fails('UPDATE pricing.promo SET value = 90 WHERE code = ''UJI1''', 'PROMO_FROZEN', 'promo yang diajukan tidak bisa diubah');
SELECT pg_temp.fails('UPDATE pricing.promo SET status = ''APPROVED'', approved_by = pg_temp.u(''admin'') WHERE code = ''UJI1''', 'SELF_APPROVAL', 'Admin tidak bisa mengesahkan promonya sendiri');
UPDATE pricing.promo SET status = 'APPROVED', approved_by = pg_temp.u('super_admin'), approved_at = now() WHERE code = 'UJI1';
SELECT pg_temp.ok((SELECT discount = 100000 FROM pt, pricing.promo_check('uji1', 400000, NULL, trip)), 'promo sah memotong perjalanan yang tercakup');
SELECT pg_temp.ok((SELECT reason = 'SCOPE' FROM pricing.promo_check('UJI1', 400000, NULL, (SELECT t.id FROM ops.trip t, pt WHERE t.route_id <> pt.route_id LIMIT 1))) AND (SELECT reason = 'SCOPE' FROM pricing.promo_check('UJI1', 400000, NULL)), 'promo ditolak di luar rutenya');
SELECT pg_temp.fails('UPDATE pricing.promo SET original_price = 1000 WHERE code = ''UJI1''', 'PROMO_FROZEN', 'promo yang berlaku tidak bisa diubah');
SELECT pg_temp.fails('INSERT INTO pricing.promo_image (promo_id, content_type, body, uploaded_by) SELECT id, ''image/png'', decode(repeat(''00'', 32), ''hex''), pg_temp.u(''admin'') FROM pricing.promo WHERE code = ''UJI1''', 'PROMO_FROZEN', 'gambar promo yang berlaku tidak bisa diganti');
UPDATE pricing.promo SET status = 'RETIRED' WHERE code = 'UJI1';
SELECT pg_temp.ok((SELECT reason = 'INVALID' FROM pt, pricing.promo_check('UJI1', 400000, NULL, trip)), 'promo yang dihentikan langsung tidak berlaku');

-- operasi harian (027)
CREATE TEMP TABLE w AS SELECT t.id AS trip, t.route_id AS route FROM ops.trip t WHERE t.code LIKE 'DEMO-01-%' AND t.status = 'SCHEDULED' AND t.depart_at > now() ORDER BY t.depart_at DESC LIMIT 1;
CREATE TEMP TABLE c2 AS WITH x AS (INSERT INTO iam.app_user (kind, full_name, phone) VALUES ('CUSTOMER', 'Uji Satu', '+628000000091'), ('CUSTOMER', 'Uji Dua', '+628000000092') RETURNING id, phone) SELECT * FROM x;
CREATE FUNCTION pg_temp.c(p text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM c2 WHERE phone LIKE '%' || p $$;
SELECT pg_temp.fails('DELETE FROM network.route_stop WHERE route_id = (SELECT route FROM w)', 'LOCKED', 'urutan halte terkunci setelah rute punya perjalanan');
INSERT INTO sales.waitlist (trip_id, customer_id, seats, from_seq, to_seq) SELECT trip, pg_temp.c('91'), 1, 1, 2 FROM w;
SELECT pg_temp.fails('INSERT INTO sales.waitlist (trip_id, customer_id, seats, from_seq, to_seq) SELECT trip, pg_temp.c(''91''), 1, 1, 2 FROM w', 'waitlist_one_open', 'satu pendaftaran terbuka per perjalanan');
UPDATE sales.waitlist SET status = 'CANCELLED' WHERE customer_id = pg_temp.c('91');
INSERT INTO sales.waitlist (trip_id, customer_id, seats, from_seq, to_seq) SELECT trip, pg_temp.c('91'), 1, 1, 2 FROM w;
CREATE TEMP TABLE offered AS SELECT sales.offer_waitlist() AS n;
SELECT pg_temp.ok((SELECT n FROM offered) = 1 AND (SELECT status FROM sales.waitlist WHERE customer_id = pg_temp.c('91') AND status <> 'CANCELLED') = 'OFFERED' AND EXISTS (SELECT 1 FROM care.notification WHERE user_id = pg_temp.c('91')), 'daftar tunggu: ada kursi, pendaftar dikabari sekali');
SELECT pg_temp.ok(sales.offer_waitlist() = 0, 'daftar tunggu: kabar tidak dikirim dua kali');
SELECT insight.record(pg_temp.c('92'), 'SEARCH', 'A', 'B', current_date);
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM insight.event WHERE user_id = pg_temp.c('92')), 'kebiasaan tidak dicatat tanpa persetujuan');
UPDATE iam.app_user SET personalize = true WHERE id = pg_temp.c('92');
SELECT insight.record(pg_temp.c('92'), 'SEARCH', 'A', 'B', current_date);
SELECT pg_temp.ok((SELECT count(*) FROM insight.event WHERE user_id = pg_temp.c('92')) = 1, 'kebiasaan dicatat setelah setuju');
UPDATE iam.app_user SET personalize = false WHERE id = pg_temp.c('92');
SELECT pg_temp.ok(NOT EXISTS (SELECT 1 FROM insight.event WHERE user_id = pg_temp.c('92')), 'menarik persetujuan menghapus catatan');

-- ===== pencarian pintar =====
SELECT pg_temp.ok(network.norm('  Bandara  Soekarno-Hatta ') = 'bandara soekarno hatta', 'nama tempat disamakan bentuknya');
SELECT pg_temp.ok((SELECT count(*) FROM network.place) > 30000 AND EXISTS (SELECT 1 FROM network.place WHERE norm = 'depok' AND kind = 'CITY'), 'daftar tempat terisi');
SELECT pg_temp.ok((SELECT means FROM network.search_alias WHERE word = 'jogja') = 'yogyakarta' AND core.num('search.near_km') > 0, 'sebutan sehari-hari dan batas jarak tersedia');
SELECT pg_temp.ok(has_table_privilege('damri_app','network.place','SELECT') AND NOT has_table_privilege('damri_app','network.place','INSERT'), 'aplikasi hanya membaca daftar tempat');

-- ===== data diri, cara bayar, chat, dan uang muka sewa =====
UPDATE sales.payment_method SET active = false WHERE code <> 'QRIS';
SELECT pg_temp.fails('UPDATE sales.payment_method SET active = false WHERE code = ''QRIS''', 'METHOD_LAST', 'selalu ada satu cara bayar yang menyala');
INSERT INTO care.chat (customer_id) VALUES (pg_temp.c('91'));
SELECT pg_temp.fails('INSERT INTO care.chat (customer_id) VALUES (pg_temp.c(''91''))', 'chat_one_open', 'satu chat terbuka per penumpang');
INSERT INTO care.chat_message (chat_id, author_id, body) SELECT id, customer_id, 'Halo' FROM care.chat;
INSERT INTO care.chat_message (chat_id, author_id, body) SELECT id, customer_id, 'Ada orang?' FROM care.chat;
SELECT pg_temp.ok((SELECT unread_staff FROM care.chat) = 2 AND (SELECT count(*) FROM care.staff_notification WHERE kind = 'CHAT') = 1, 'chat baru membunyikan lonceng sekali');
INSERT INTO care.chat_message (chat_id, author_id, body) SELECT id, pg_temp.u('admin'), 'Ada yang bisa dibantu?' FROM care.chat;
SELECT pg_temp.ok((SELECT unread_staff = 0 AND unread_customer = 1 AND handler_id = pg_temp.u('admin') FROM care.chat), 'balasan petugas menandai chat ditangani');
UPDATE care.chat SET status = 'CLOSED';
SELECT pg_temp.fails('INSERT INTO care.chat_message (chat_id, author_id, body) SELECT id, customer_id, ''lagi'' FROM care.chat', 'STATE_INVALID', 'chat tertutup tidak menerima pesan');
SELECT pg_temp.ok((SELECT total FROM charter.estimate('BUS_BUSINESS', 2, now(), now() + interval '36 hours')) = 40 * 2 * 110000 * 2, 'perkiraan sewa = kursi x hari x tarif x bus');
CREATE TEMP TABLE sw (id uuid);
WITH r AS (INSERT INTO charter.request (code, customer_id, contact_name, phone, email, purpose, pickup, destination, pickup_at, return_at, passengers, type_code, buses)
  VALUES ('SW-DP', pg_temp.c('91'), 'Uji', '0', 'u@demo.invalid', 'Uji', 'A', 'B', now() + interval '20 days', now() + interval '21 days', 40, 'BUS_BUSINESS', 1) RETURNING id) INSERT INTO sw SELECT id FROM r;
INSERT INTO charter.quote (request_id, version, lines, deposit, valid_until, created_by) SELECT id, 1, '[{"label":"Bus","qty":1,"unitPrice":10000000}]', 3000000, current_date + 5, pg_temp.u('admin') FROM sw;
UPDATE charter.quote SET status = 'APPROVED', approved_by = pg_temp.u('super_admin') WHERE request_id = (SELECT id FROM sw);
CREATE FUNCTION pg_temp.qt() RETURNS uuid LANGUAGE sql AS $$ SELECT q.id FROM charter.quote q JOIN sw ON sw.id = q.request_id $$;
SELECT pg_temp.fails('INSERT INTO charter.deposit_offer (quote_id, amount, reason) VALUES (pg_temp.qt(), 500000, ''kas kecil'')', 'DEPOSIT_RANGE', 'tawaran uang muka tidak boleh di bawah batas');
INSERT INTO charter.deposit_offer (quote_id, amount, reason) VALUES (pg_temp.qt(), 1000000, 'kas sekolah');
SELECT pg_temp.fails('UPDATE charter.deposit_offer SET status = ''APPROVED'', decided_by = pg_temp.c(''91'')', 'APPROVAL_REQUIRED', 'pelanggan tidak bisa mengesahkan tawarannya sendiri');
UPDATE charter.deposit_offer SET status = 'REJECTED', counter = 2000000, note = 'Paling rendah 2 juta', decided_by = pg_temp.u('admin');
SELECT pg_temp.ok((SELECT deposit = 2000000 AND balance = 8000000 FROM charter.v_bill b JOIN sw ON sw.id = b.request_id), 'uang muka mengikuti tawaran balik petugas');
UPDATE charter.request SET status = 'ACCEPTED' WHERE id = (SELECT id FROM sw);
SELECT pg_temp.fails('UPDATE charter.request SET status = ''CONFIRMED'' WHERE id = (SELECT id FROM sw)', 'DEPOSIT_REQUIRED', 'bus tidak dijadwalkan sebelum uang muka masuk');
INSERT INTO charter.payment (request_id, kind, provider, method, provider_ref, amount, expires_at) SELECT id, 'DEPOSIT', 'DEMO', 'QRIS', 'dp-1', 2000000, now() + interval '1 hour' FROM sw;
CREATE TEMP TABLE dp AS SELECT sales.settle_payment('DEMO','ev-dp0','dp-1',1) AS a;
ALTER TABLE dp ADD b text, ADD c text; UPDATE dp SET b = sales.settle_payment('DEMO','ev-dp1','dp-1',2000000); UPDATE dp SET c = sales.settle_payment('DEMO','ev-dp1','dp-1',2000000);
SELECT pg_temp.ok((SELECT (a, b, c) = ('AMOUNT_MISMATCH', 'PAID', 'DUPLICATE') FROM dp), 'uang muka dicatat sekali dan jumlahnya harus sama');
SELECT pg_temp.fails('INSERT INTO charter.deposit_offer (quote_id, amount, reason) VALUES (pg_temp.qt(), 1500000, ''lagi saja'')', 'STATE_INVALID', 'uang muka yang sudah dibayar tidak bisa ditawar');
CREATE TEMP TABLE bt AS SELECT charter.cancel(id) AS kembali FROM sw;
SELECT pg_temp.ok((SELECT kembali FROM bt) = 1000000 AND (SELECT status FROM charter.request WHERE code = 'SW-DP') = 'CANCELLED', 'batal lebih dari 7 hari: separuh uang muka kembali');
SELECT pg_temp.ok(NOT has_table_privilege('damri_app','charter.payment','DELETE') AND NOT has_table_privilege('damri_app','care.chat_message','UPDATE'), 'uang sewa dan isi chat tidak bisa dihapus atau diubah aplikasi');

SELECT currval('r_n_seq') || ' uji lulus' AS hasil;
ROLLBACK;
