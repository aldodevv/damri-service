-- Kebutuhan backend: sesi, MFA, OTP, kunci data, batas laju, segel audit, dan data siap tampil.
BEGIN;
-- ===== sesi: token acak, hanya hash-nya yang disimpan =====
ALTER TABLE iam.session ADD COLUMN surface text NOT NULL CHECK (surface IN ('CUSTOMER','STAFF')),
  ADD COLUMN access_hash text NOT NULL UNIQUE, ADD COLUMN access_expires_at timestamptz NOT NULL, ADD COLUMN mfa_ok boolean NOT NULL DEFAULT false;
CREATE TABLE iam.refresh_used (hash text PRIMARY KEY, session_id uuid NOT NULL REFERENCES iam.session ON DELETE CASCADE, at timestamptz NOT NULL DEFAULT now());
CREATE TABLE iam.mfa (user_id uuid PRIMARY KEY REFERENCES iam.app_user, secret_enc bytea NOT NULL, last_step bigint NOT NULL DEFAULT 0, enabled_at timestamptz);
CREATE TABLE iam.otp (
  id uuid PRIMARY KEY, phone_hash text NOT NULL, payload_enc bytea NOT NULL, code_mac text NOT NULL, attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE INDEX ON iam.otp (phone_hash, created_at DESC);

-- ===== kunci data AES-256 yang dibungkus ML-KEM-1024 + X25519 =====
CREATE TABLE core.data_key (
  id uuid PRIMARY KEY, kek_id text NOT NULL, kem_ct bytea NOT NULL, eph_pub bytea NOT NULL, wrapped bytea NOT NULL,
  active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX data_key_one_active ON core.data_key (active) WHERE active;

ALTER TABLE core.outbox ADD COLUMN next_at timestamptz NOT NULL DEFAULT now();

-- ===== batas laju, sama untuk semua server =====
CREATE UNLOGGED TABLE core.rate_limit (key text, bucket bigint, n int NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY (key, bucket));
CREATE FUNCTION core.hit(p_key text, p_limit int, p_seconds int) RETURNS boolean LANGUAGE sql AS $$
  INSERT INTO core.rate_limit AS r VALUES (p_key, floor(extract(epoch FROM now()) / p_seconds)::bigint, 1, now() + make_interval(secs => p_seconds))
  ON CONFLICT (key, bucket) DO UPDATE SET n = r.n + 1 RETURNING n <= p_limit $$;

-- ===== segel audit: hash berantai, ditandatangani ML-DSA oleh worker =====
CREATE TABLE audit.seal (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, from_id bigint NOT NULL, to_id bigint NOT NULL UNIQUE, rows int NOT NULL,
  prev_hash text NOT NULL, hash text NOT NULL, signature bytea NOT NULL, key_id text NOT NULL, at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER a_ro BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.seal FOR EACH STATEMENT EXECUTE FUNCTION audit.readonly();
-- Menunggu transaksi yang sedang menulis audit selesai, supaya tidak ada baris yang menyusul di bawah batas segel.
CREATE FUNCTION audit.seal_upto() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN LOCK TABLE audit.log IN SHARE MODE; RETURN (SELECT COALESCE(max(id), 0) FROM audit.log); END $$;
REVOKE EXECUTE ON FUNCTION audit.seal_upto() FROM PUBLIC;

-- ===== jumlah kursi: satu-satunya sumber untuk semua layar =====
ALTER TABLE pricing.addon ADD COLUMN max_per_ticket int NOT NULL DEFAULT 1 CHECK (max_per_ticket > 0);

CREATE FUNCTION ops.seat_state(p_trip uuid, p_from int, p_to int)
RETURNS TABLE (deck int, row_no int, col_no int, kind text, seat_no text, "position" text, state text) LANGUAGE sql STABLE AS $$
  SELECT c.deck, c.row_no, c.col_no, c.kind, c.seat_no, c.position,
    CASE WHEN c.kind <> 'SEAT' THEN NULL
         WHEN EXISTS (SELECT 1 FROM fleet.seat_block b WHERE b.vehicle_id = t.vehicle_id AND b.seat_no = c.seat_no AND b.released_at IS NULL) THEN 'CLOSED'
         ELSE COALESCE((SELECT CASE WHEN bool_or(k.status <> 'HELD') THEN 'TAKEN' ELSE 'HELD' END FROM sales.ticket k
           WHERE k.trip_id = t.id AND k.seat_no = c.seat_no AND k.status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW')
             AND int4range(k.from_seq, k.to_seq) && int4range(p_from, p_to) HAVING count(*) > 0), 'FREE') END
  FROM ops.trip t JOIN fleet.seat_layout_cell c ON c.layout_id = ops.trip_layout(t) WHERE t.id = p_trip $$;

CREATE FUNCTION ops.seat_count(p_trip uuid, p_from int, p_to int) RETURNS TABLE (total int, free int) LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF (SELECT r.seat_selection FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = p_trip) THEN
    RETURN QUERY SELECT count(*)::int, (count(*) FILTER (WHERE s.state = 'FREE'))::int FROM ops.seat_state(p_trip, p_from, p_to) s WHERE s.kind = 'SEAT';
  ELSE
    RETURN QUERY SELECT y.capacity, GREATEST(y.capacity - (SELECT count(*)::int FROM sales.ticket k WHERE k.trip_id = t.id
        AND k.status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW') AND int4range(k.from_seq, k.to_seq) && int4range(p_from, p_to)), 0)
      FROM ops.trip t JOIN fleet.vehicle_type y ON y.id = COALESCE((SELECT type_id FROM fleet.vehicle WHERE id = t.vehicle_id), t.vehicle_type_id) WHERE t.id = p_trip;
  END IF;
END $$;

-- Untuk daftar jadwal: tarif yang belum ada tidak menggagalkan seluruh pencarian.
CREATE FUNCTION pricing.try_total(p_trip uuid, p_from int, p_to int) RETURNS bigint LANGUAGE plpgsql STABLE AS $$
BEGIN RETURN (SELECT q.total FROM pricing.quote(p_trip, p_from, p_to) q);
EXCEPTION WHEN raise_exception THEN RETURN NULL; END $$;

-- ===== promo dan stok tambahan =====
CREATE FUNCTION pricing.promo_check(p_code text, p_spend bigint, p_user uuid) RETURNS TABLE (promo_id uuid, discount bigint, reason text) LANGUAGE plpgsql STABLE AS $$
DECLARE p pricing.promo;
BEGIN
  SELECT * INTO p FROM pricing.promo WHERE code = p_code::public.citext;
  discount := 0;
  IF p.id IS NULL OR NOT p.active OR NOT p.valid @> now() THEN reason := 'INVALID';
  ELSIF p.used >= p.quota THEN reason := 'QUOTA';
  ELSIF p_spend < p.min_spend THEN reason := 'MIN_SPEND';
  ELSIF p_user IS NOT NULL AND (SELECT count(*) FROM sales.booking b WHERE b.customer_id = p_user AND b.promo_id = p.id AND b.status IN ('PENDING','PAID')) >= p.per_user THEN reason := 'USED';
  ELSE promo_id := p.id;
    discount := LEAST(CASE p.kind WHEN 'PERCENT' THEN round(p_spend * p.value / 100) ELSE p.value END::bigint, COALESCE(p.max_discount, p_spend), p_spend);
  END IF; RETURN NEXT;
END $$;
-- Mengunci promo dulu, supaya dua pesanan bersamaan tidak melewati kuota.
CREATE FUNCTION pricing.promo_take(p_code text, p_spend bigint, p_user uuid) RETURNS TABLE (promo_id uuid, discount bigint, reason text) LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM pricing.promo WHERE code = p_code::public.citext FOR UPDATE;
  SELECT c.promo_id, c.discount, c.reason INTO promo_id, discount, reason FROM pricing.promo_check(p_code, p_spend, p_user) c;
  IF promo_id IS NOT NULL THEN UPDATE pricing.promo SET used = used + 1 WHERE id = promo_id; END IF;
  RETURN NEXT;
END $$;
-- Pesanan batal atau habis waktu: kuota promo dan stok tambahan kembali sendiri.
CREATE FUNCTION sales.booking_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'PENDING' AND NEW.status IN ('EXPIRED','CANCELLED') THEN
    IF NEW.promo_id IS NOT NULL THEN UPDATE pricing.promo SET used = used - 1 WHERE id = NEW.promo_id; END IF;
    UPDATE pricing.addon_stock s SET sold = s.sold - x.qty FROM (SELECT k.trip_id, a.addon_id, sum(a.qty)::int AS qty FROM sales.ticket k
      JOIN sales.ticket_addon a ON a.ticket_id = k.id WHERE k.booking_id = NEW.id GROUP BY 1, 2) x WHERE s.trip_id = x.trip_id AND s.addon_id = x.addon_id;
  END IF; RETURN NULL;
END $$;
CREATE TRIGGER z_release AFTER UPDATE OF status ON sales.booking FOR EACH ROW EXECUTE FUNCTION sales.booking_release();

-- Bus yang jam naiknya sudah lewat tidak bisa dijual, walau statusnya belum diubah petugas.
CREATE FUNCTION sales.ticket_time_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT t.depart_at + make_interval(mins => s.offset_min + t.delay_min) FROM ops.trip t JOIN network.route_stop s ON s.route_id = t.route_id AND s.seq = NEW.from_seq
      WHERE t.id = NEW.trip_id) <= now() THEN RAISE EXCEPTION 'TRIP_CLOSED: sudah lewat jam berangkat'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER c_time BEFORE INSERT ON sales.ticket FOR EACH ROW EXECUTE FUNCTION sales.ticket_time_guard();

GRANT SELECT, INSERT, UPDATE, DELETE ON iam.refresh_used, iam.mfa, iam.otp, core.rate_limit TO damri_app;
GRANT SELECT, INSERT, UPDATE ON core.data_key TO damri_app;
GRANT SELECT, INSERT ON audit.seal TO damri_app;
GRANT EXECUTE ON FUNCTION audit.seal_upto() TO damri_app;
COMMIT;
