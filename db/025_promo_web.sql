-- Promo lengkap dari dashboard ke web: isi tampilan, harga asli dan harga promo, cakupan, masa berlaku, persetujuan, dan gambar.
-- Harga promo SELALU dihitung database dengan rumus yang sama dengan penjualan. Tidak mengubah migrasi sebelumnya.
BEGIN;
INSERT INTO iam.permission VALUES ('promo.approve','Sahkan promo');
INSERT INTO iam.role_permission VALUES ('SUPER_ADMIN','promo.approve');

ALTER TABLE pricing.promo
  ADD COLUMN status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PENDING','APPROVED','REJECTED','RETIRED')),
  ADD COLUMN description text NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  ADD COLUMN terms text NOT NULL DEFAULT '' CHECK (length(terms) <= 1000),
  ADD COLUMN badge text CHECK (length(badge) <= 24),
  ADD COLUMN service text CHECK (service IN ('CITY','INTERCITY','CROSS_BORDER','AIRPORT','TOURISM','PIONEER')),
  ADD COLUMN route_id uuid REFERENCES network.route, ADD COLUMN class_code text REFERENCES fleet.service_class,   -- NULL = semua
  ADD COLUMN travel daterange,                                       -- NULL = semua tanggal berangkat
  ADD COLUMN original_price bigint CHECK (original_price > 0),       -- harga 1 tiket sebelum promo
  ADD COLUMN promo_price bigint,                                     -- diisi trigger, bukan orang
  ADD COLUMN published boolean NOT NULL DEFAULT true,                -- tampil di web dan aplikasi; false = kode khusus
  ADD COLUMN sort_order int NOT NULL DEFAULT 100 CHECK (sort_order BETWEEN 1 AND 999),
  ADD COLUMN image_sha384 text,
  ADD COLUMN created_by uuid REFERENCES iam.app_user, ADD COLUMN approved_by uuid REFERENCES iam.app_user,
  ADD COLUMN approved_at timestamptz, ADD COLUMN decision_note text CHECK (length(decision_note) <= 300),
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT promo_percent CHECK (kind <> 'PERCENT' OR value <= 100),
  ADD CONSTRAINT promo_limits CHECK (min_spend >= 0 AND per_user > 0 AND (max_discount IS NULL OR max_discount > 0)),
  ADD CONSTRAINT promo_example CHECK (original_price IS NULL OR original_price >= min_spend),
  ADD CONSTRAINT promo_people CHECK (status <> 'APPROVED' OR (approved_by IS NOT NULL AND created_by IS NOT NULL));

-- Satu rumus potongan untuk contoh di web, pemeriksaan, dan pesanan.
CREATE FUNCTION pricing.promo_discount(p_kind text, p_value numeric, p_max bigint, p_spend bigint) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT LEAST(CASE p_kind WHEN 'PERCENT' THEN round(p_spend * p_value / 100) ELSE p_value END::bigint, COALESCE(p_max, p_spend), p_spend) $$;

-- Tarif sah yang tercakup promo. Ruas termahal dipakai sebagai contoh.
CREATE FUNCTION pricing.promo_reference(p_service text, p_route uuid, p_class text, p_days daterange)
RETURNS TABLE (lowest bigint, highest bigint, from_stop uuid, to_stop uuid, class_code text) LANGUAGE sql STABLE AS $$
  WITH f AS (SELECT f.* FROM pricing.fare f JOIN network.route r ON r.id = f.route_id AND r.active
    WHERE f.status = 'APPROVED' AND f.valid && p_days AND (p_service IS NULL OR r.service = p_service) AND (p_route IS NULL OR r.id = p_route) AND (p_class IS NULL OR f.class_code = p_class))
  SELECT (SELECT min(amount) FROM f), x.amount, x.from_stop, x.to_stop, x.class_code FROM f x ORDER BY x.amount DESC, x.id LIMIT 1 $$;

CREATE FUNCTION pricing.promo_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE top bigint; frozen text[] := ARRAY['used','status','active','published','sort_order','decision_note'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status IN ('PENDING','APPROVED','RETIRED') THEN
    IF OLD.status = 'PENDING' THEN frozen := frozen || ARRAY['approved_by','approved_at']; END IF;
    -- Seed dan migrasi tidak punya pelaku; lewat aplikasi, kuota pun ikut terkunci.
    IF NULLIF(current_setting('app.user_id', true), '') IS NULL THEN frozen := frozen || 'quota'::text; END IF;
    IF to_jsonb(NEW) - frozen IS DISTINCT FROM to_jsonb(OLD) - frozen THEN RAISE EXCEPTION 'PROMO_FROZEN: promo yang sudah diajukan tidak boleh diubah'; END IF;
  END IF;
  IF NEW.route_id IS NOT NULL AND NEW.service IS NOT NULL AND NOT EXISTS (SELECT 1 FROM network.route WHERE id = NEW.route_id AND service = NEW.service) THEN
    RAISE EXCEPTION 'PROMO_SCOPE: rute bukan milik layanan itu'; END IF;
  IF TG_OP = 'INSERT' OR NEW.status IN ('DRAFT','PENDING') THEN
    NEW.promo_price := NEW.original_price - pricing.promo_discount(NEW.kind, NEW.value, NEW.max_discount, NEW.original_price);
    IF NEW.original_price IS NOT NULL THEN
      -- Harga coret tidak boleh dilebihkan: paling tinggi sama dengan tarif sah pada cakupan promo.
      SELECT highest INTO top FROM pricing.promo_reference(NEW.service, NEW.route_id, NEW.class_code,
        COALESCE(NEW.travel, daterange((lower(NEW.valid) AT TIME ZONE 'Asia/Jakarta')::date, (upper(NEW.valid) AT TIME ZONE 'Asia/Jakarta')::date, '[]')));
      IF top IS NULL OR NEW.original_price > top THEN RAISE EXCEPTION 'PROMO_PRICE: harga asli di atas tarif yang sah'; END IF;
      IF NEW.promo_price <= 0 THEN RAISE EXCEPTION 'PROMO_PRICE: harga promo harus di atas nol'; END IF;
    END IF;
  END IF;
  NEW.active := NEW.status = 'APPROVED';                             -- hanya promo yang sudah disahkan yang memotong harga
  RETURN NEW;
END $$;
CREATE TRIGGER a_state BEFORE UPDATE OF status ON pricing.promo FOR EACH ROW EXECUTE FUNCTION core.check_transition('price');
CREATE TRIGGER a_two_people BEFORE INSERT OR UPDATE ON pricing.promo FOR EACH ROW EXECUTE FUNCTION iam.two_people('created_by');
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON pricing.promo FOR EACH ROW EXECUTE FUNCTION pricing.promo_guard();

-- Gambar promo memang untuk umum, jadi tidak dienkripsi. Hanya bisa diganti selama masih draf.
CREATE TABLE pricing.promo_image (
  promo_id uuid PRIMARY KEY REFERENCES pricing.promo ON DELETE CASCADE, content_type text NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp')),
  body bytea NOT NULL CHECK (octet_length(body) BETWEEN 16 AND 2000000), uploaded_by uuid NOT NULL REFERENCES iam.app_user, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION pricing.promo_image_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT status FROM pricing.promo WHERE id = NEW.promo_id) <> 'DRAFT' THEN RAISE EXCEPTION 'PROMO_FROZEN: gambar hanya bisa diganti selama draf'; END IF;
  UPDATE pricing.promo SET image_sha384 = encode(sha384(NEW.body), 'hex') WHERE id = NEW.promo_id; RETURN NEW;   -- ikut tercatat di jejak audit
END $$;
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON pricing.promo_image FOR EACH ROW EXECUTE FUNCTION pricing.promo_image_guard();

-- Pemeriksaan promo sekarang mengenal perjalanan: rute, kelas, layanan, dan tanggal berangkat.
DROP FUNCTION pricing.promo_take(text, bigint, uuid); DROP FUNCTION pricing.promo_check(text, bigint, uuid);
CREATE FUNCTION pricing.promo_check(p_code text, p_spend bigint, p_user uuid, p_trip uuid DEFAULT NULL) RETURNS TABLE (promo_id uuid, discount bigint, reason text) LANGUAGE plpgsql STABLE AS $$
DECLARE p pricing.promo;
BEGIN
  SELECT * INTO p FROM pricing.promo WHERE code = p_code::public.citext;
  discount := 0;
  IF p.id IS NULL OR NOT p.active OR NOT p.valid @> now() THEN reason := 'INVALID';
  ELSIF (p.service IS NOT NULL OR p.route_id IS NOT NULL OR p.class_code IS NOT NULL OR p.travel IS NOT NULL) AND NOT EXISTS (
    SELECT 1 FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id WHERE t.id = p_trip
      AND (p.service IS NULL OR r.service = p.service) AND (p.route_id IS NULL OR r.id = p.route_id) AND (p.class_code IS NULL OR y.class_code = p.class_code) AND (p.travel IS NULL OR p.travel @> t.service_date)) THEN reason := 'SCOPE';
  ELSIF p.used >= p.quota THEN reason := 'QUOTA';
  ELSIF p_spend < p.min_spend THEN reason := 'MIN_SPEND';
  ELSIF p_user IS NOT NULL AND (SELECT count(*) FROM sales.booking b WHERE b.customer_id = p_user AND b.promo_id = p.id AND b.status IN ('PENDING','PAID')) >= p.per_user THEN reason := 'USED';
  ELSE promo_id := p.id; discount := pricing.promo_discount(p.kind, p.value, p.max_discount, p_spend);
  END IF; RETURN NEXT;
END $$;
CREATE FUNCTION pricing.promo_take(p_code text, p_spend bigint, p_user uuid, p_trip uuid DEFAULT NULL) RETURNS TABLE (promo_id uuid, discount bigint, reason text) LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM pricing.promo WHERE code = p_code::public.citext FOR UPDATE;
  SELECT c.promo_id, c.discount, c.reason INTO promo_id, discount, reason FROM pricing.promo_check(p_code, p_spend, p_user, p_trip) c;
  IF promo_id IS NOT NULL THEN UPDATE pricing.promo SET used = used + 1 WHERE id = promo_id; END IF;
  RETURN NEXT;
END $$;
CREATE INDEX promo_public ON pricing.promo (sort_order) WHERE status = 'APPROVED' AND published;
GRANT SELECT, INSERT, UPDATE ON pricing.promo_image TO damri_app; REVOKE DELETE ON pricing.promo FROM damri_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pricing TO damri_app;
COMMIT;
