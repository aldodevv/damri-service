-- Promo rekaan untuk demo. Bukan penawaran DAMRI. Kode selalu diawali DEMO.
BEGIN;
DO $$ DECLARE a uuid; s uuid; r record; h bigint; d date := (now() AT TIME ZONE 'Asia/Jakarta')::date; w tstzrange := tstzrange(date_trunc('day', now()) - interval '1 day', date_trunc('day', now()) + interval '45 days'); BEGIN
  SELECT u.id INTO a FROM iam.app_user u JOIN iam.user_role x ON x.user_id = u.id AND x.role_code = 'ADMIN' ORDER BY u.email LIMIT 1;
  SELECT u.id INTO s FROM iam.app_user u JOIN iam.user_role x ON x.user_id = u.id AND x.role_code = 'SUPER_ADMIN' ORDER BY u.email LIMIT 1;
  SELECT highest INTO h FROM pricing.promo_reference(NULL, NULL, NULL, daterange(d, d + 45));
  UPDATE pricing.promo SET title = 'Hemat 10% semua rute (demo)', description = 'Potongan 10% untuk semua layanan. Cukup masukkan kodenya saat membayar di aplikasi.', terms = E'Potongan paling besar Rp50.000 per pesanan.\nBelanja paling sedikit Rp200.000.\nSatu kali untuk tiap penumpang.',
    badge = 'Semua rute', sort_order = 20, created_by = a WHERE code = 'DEMOHEMAT';
  UPDATE pricing.promo SET status = 'PENDING' WHERE code = 'DEMOHEMAT'; UPDATE pricing.promo SET status = 'APPROVED', approved_by = s, approved_at = now() WHERE code = 'DEMOHEMAT';
  FOR r IN SELECT * FROM (VALUES
    ('DEMOLIBUR','Liburan antar kota lebih hemat (demo)','Pulang kampung atau jalan-jalan, harga tiket lebih ringan.','Pilihan',  'INTERCITY','PERCENT',25,75000,10),
    ('DEMOBANDARA','Ke bandara tanpa macet pikiran (demo)','Potongan langsung untuk semua rute bandara.','Bandara','AIRPORT','AMOUNT',10000,NULL,30),
    ('DEMOUSULAN','Usulan awal bulan (demo)','Contoh promo yang masih menunggu pengesahan.',NULL,'INTERCITY','PERCENT',15,60000,40)) v(code, title, descr, badge, service, kind, value, cap, ord) LOOP
    SELECT highest INTO h FROM pricing.promo_reference(r.service, NULL, NULL, daterange(d, d + 45)); CONTINUE WHEN h IS NULL;
    INSERT INTO pricing.promo (code, title, description, terms, badge, service, kind, value, max_discount, min_spend, quota, per_user, valid, travel, original_price, sort_order, created_by)
      VALUES (r.code, r.title, r.descr, E'Berlaku untuk pembelian di aplikasi DAMRI.\nTidak bisa digabung dengan promo lain.', r.badge, r.service, r.kind, r.value, r.cap, 0, 500, 2, w, daterange(d, d + 60), h, r.ord, a);
    UPDATE pricing.promo SET status = 'PENDING' WHERE code = r.code;
    IF r.code <> 'DEMOUSULAN' THEN UPDATE pricing.promo SET status = 'APPROVED', approved_by = s, approved_at = now() WHERE code = r.code; END IF;
  END LOOP; END $$;
COMMIT;
