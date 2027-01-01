-- Tindakan pada satu perjalanan: rute pengganti, halte dilewati, kursi ditutup, harga khusus, tunda, dan rombongan.
-- Semua layar membaca halte dari ops.trip_stop, bukan network.route_stop, supaya perubahan satu perjalanan terlihat sama di mana pun.
BEGIN;
INSERT INTO iam.permission VALUES ('trip.price','Atur harga satu perjalanan di dalam batas tarif');
INSERT INTO iam.role_permission VALUES ('SUPER_ADMIN','trip.price'), ('ADMIN','trip.price');
INSERT INTO core.setting (key, value, description, is_assumption) VALUES ('trip.max_delay_minutes', '720', 'Penundaan paling lama untuk satu perjalanan (menit)', true), ('trip.group_max_buses', '20', 'Bus paling banyak dalam satu rombongan', true);

-- ===== jalur pengganti: urutan halte sama, jalannya berbeda. Dihitung sekali oleh tools/peta =====
CREATE TABLE network.route_variant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), route_id uuid NOT NULL REFERENCES network.route ON DELETE CASCADE, name text NOT NULL, distance_km int NOT NULL CHECK (distance_km > 0),
  path text NOT NULL, secs text NOT NULL, points int NOT NULL CHECK (points >= 2), stop_idx int[] NOT NULL,
  extra_min int[] NOT NULL,                       -- menit tambahan kumulatif di tiap halte dibanding jalur utama
  source text NOT NULL, active boolean NOT NULL DEFAULT true, UNIQUE (route_id, name)
);
CREATE FUNCTION network.variant_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.extra_min) <> cardinality(NEW.stop_idx) OR NEW.extra_min[1] <> 0 OR EXISTS (SELECT 1 FROM generate_series(2, cardinality(NEW.extra_min)) i WHERE NEW.extra_min[i] < NEW.extra_min[i - 1]) THEN
    RAISE EXCEPTION 'PATH_INVALID: waktu tambahan tidak cocok dengan halte'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR UPDATE ON network.route_variant FOR EACH ROW EXECUTE FUNCTION network.path_guard();
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON network.route_variant FOR EACH ROW EXECUTE FUNCTION network.variant_guard();

-- ===== rombongan: beberapa bus, satu keberangkatan, tidak dijual umum =====
CREATE TABLE ops.trip_group (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, name text NOT NULL, branch_id uuid NOT NULL REFERENCES iam.branch,
  charter_request_id uuid REFERENCES charter.request, created_by uuid NOT NULL REFERENCES iam.app_user, created_at timestamptz NOT NULL DEFAULT now(), cancelled_at timestamptz
);
CREATE UNIQUE INDEX group_one_per_charter ON ops.trip_group (charter_request_id) WHERE cancelled_at IS NULL;
CREATE INDEX ON ops.trip_group (branch_id, created_at DESC);

ALTER TABLE ops.trip ADD COLUMN variant_id uuid REFERENCES network.route_variant, ADD COLUMN variant_from int NOT NULL DEFAULT 1 CHECK (variant_from >= 1),
  ADD COLUMN seats_closed int NOT NULL DEFAULT 0 CHECK (seats_closed >= 0), ADD COLUMN group_id uuid REFERENCES ops.trip_group;
CREATE INDEX ON ops.trip (group_id) WHERE group_id IS NOT NULL;

CREATE TABLE ops.trip_stop_skip (
  trip_id uuid REFERENCES ops.trip, seq int, reason text NOT NULL, by_user uuid REFERENCES iam.app_user, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (trip_id, seq)
);
CREATE TABLE ops.trip_seat_block (                -- ditutup hanya untuk perjalanan ini; kursi rusak di busnya ada di fleet.seat_block
  trip_id uuid REFERENCES ops.trip, seat_no text, reason text NOT NULL, by_user uuid REFERENCES iam.app_user, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (trip_id, seat_no)
);
CREATE TABLE ops.trip_guest (                     -- daftar penumpang rombongan, tanpa NIK
  trip_id uuid REFERENCES ops.trip, no int CHECK (no > 0), name text NOT NULL, PRIMARY KEY (trip_id, no)
);
CREATE TABLE pricing.trip_price (
  trip_id uuid PRIMARY KEY REFERENCES ops.trip, kind text NOT NULL CHECK (kind IN ('PERCENT','AMOUNT')), value numeric(12,2) NOT NULL CHECK (value <> 0), public_label text NOT NULL,
  reason text NOT NULL, set_by uuid REFERENCES iam.app_user, at timestamptz NOT NULL DEFAULT now(), CHECK (kind <> 'PERCENT' OR value BETWEEN -90 AND 300)
);

-- Halte satu perjalanan, setelah jalur pengganti dan halte yang dilewati diperhitungkan.
CREATE VIEW ops.trip_stop AS
SELECT t.id AS trip_id, s.route_id, s.seq, s.stop_id, s.offset_min + CASE WHEN v.id IS NULL OR s.seq <= t.variant_from THEN 0 ELSE v.extra_min[s.seq] - v.extra_min[t.variant_from] END AS offset_min,
  s.pickup AND k.seq IS NULL AS pickup, s.dropoff AND k.seq IS NULL AS dropoff, k.seq IS NOT NULL AS skipped
FROM ops.trip t JOIN network.route_stop s ON s.route_id = t.route_id LEFT JOIN network.route_variant v ON v.id = t.variant_id LEFT JOIN ops.trip_stop_skip k ON k.trip_id = t.id AND k.seq = s.seq;

-- Halte berikutnya bagi bus yang sudah berangkat. Keterlambatan dibagi rata sepanjang jalan, sama seperti peta langsung. NULL = semua sudah dilewati.
CREATE FUNCTION ops.next_seq(p_trip uuid) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN t.status IN ('SCHEDULED','BOARDING') THEN 1 WHEN t.status = 'DEPARTED' THEN (SELECT min(s.seq) FROM ops.trip_stop s WHERE s.trip_id = t.id AND s.seq > 1
    AND t.depart_at + make_interval(secs => (s.offset_min * 60 * (1 + t.delay_min * 60 / GREATEST(60, extract(epoch FROM t.arrive_at - t.depart_at))))::float8) > now()) END
  FROM ops.trip t WHERE t.id = p_trip $$;

-- ===== penjaga perubahan =====
CREATE FUNCTION ops.trip_change_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v network.route_variant; o network.route_variant; last int; nx int; busy int; cap int;
BEGIN
  IF (NEW.variant_id, NEW.variant_from, NEW.seats_closed, NEW.delay_min, NEW.group_id) IS NOT DISTINCT FROM (OLD.variant_id, OLD.variant_from, OLD.seats_closed, OLD.delay_min, OLD.group_id) THEN RETURN NEW; END IF;
  IF OLD.status IN ('ARRIVED','CANCELLED') THEN RAISE EXCEPTION 'TRIP_CLOSED: perjalanan sudah selesai'; END IF;
  IF NEW.group_id IS DISTINCT FROM OLD.group_id THEN RAISE EXCEPTION 'STATE_INVALID: rombongan ditentukan saat perjalanan dibuat'; END IF;
  IF NEW.delay_min IS DISTINCT FROM OLD.delay_min AND NEW.delay_min > core.num('trip.max_delay_minutes') THEN RAISE EXCEPTION 'DELAY_TOO_LONG: tunda terlalu lama, batalkan saja'; END IF;
  IF NEW.seats_closed IS DISTINCT FROM OLD.seats_closed THEN
    IF OLD.status NOT IN ('SCHEDULED','BOARDING') THEN RAISE EXCEPTION 'TRIP_CLOSED: bus sudah berangkat'; END IF;
    IF NEW.seats_closed > 0 AND (SELECT seat_selection FROM network.route WHERE id = NEW.route_id) THEN RAISE EXCEPTION 'SEAT_INVALID: pilih nomor kursinya'; END IF;
    SELECT capacity INTO cap FROM fleet.vehicle_type WHERE id = COALESCE((SELECT type_id FROM fleet.vehicle WHERE id = NEW.vehicle_id), NEW.vehicle_type_id);
    SELECT COALESCE(max(n), 0) INTO busy FROM (SELECT count(k.id) AS n FROM network.route_stop s LEFT JOIN sales.ticket k ON k.trip_id = NEW.id AND k.status IN ('HELD','ISSUED','BOARDED') AND s.seq >= k.from_seq AND s.seq < k.to_seq WHERE s.route_id = NEW.route_id GROUP BY s.seq) x;
    IF NEW.seats_closed > cap - busy THEN RAISE EXCEPTION 'SEAT_SOLD: kursi yang ditutup melebihi kursi kosong'; END IF;
  END IF;
  IF (NEW.variant_id, NEW.variant_from) IS DISTINCT FROM (OLD.variant_id, OLD.variant_from) THEN
    SELECT max(seq) INTO last FROM network.route_stop WHERE route_id = NEW.route_id; nx := ops.next_seq(NEW.id);
    IF OLD.status = 'DEPARTED' AND (nx IS NULL OR (OLD.variant_id IS NOT NULL AND nx > OLD.variant_from)) THEN RAISE EXCEPTION 'STOP_PASSED: bus sudah melewati titik pindah jalur'; END IF;
    IF NEW.variant_id IS NULL THEN NEW.variant_from := 1;
    ELSE
      SELECT * INTO v FROM network.route_variant WHERE id = NEW.variant_id AND route_id = NEW.route_id AND active;
      IF v.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: jalur bukan milik rute ini'; END IF;
      NEW.variant_from := nx;                     -- bus di jalan pindah jalur mulai halte berikutnya
      IF v.extra_min[last] = v.extra_min[NEW.variant_from] THEN RAISE EXCEPTION 'STOP_PASSED: tidak ada lagi bagian jalan yang bisa dialihkan'; END IF;
    END IF;
    SELECT * INTO o FROM network.route_variant WHERE id = OLD.variant_id;
    NEW.arrive_at := NEW.arrive_at + make_interval(mins => COALESCE(v.extra_min[last] - v.extra_min[NEW.variant_from], 0) - COALESCE(o.extra_min[last] - o.extra_min[OLD.variant_from], 0));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_change BEFORE UPDATE ON ops.trip FOR EACH ROW EXECUTE FUNCTION ops.trip_change_guard();

CREATE FUNCTION ops.stop_skip_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ops.trip; s int := COALESCE(NEW.seq, OLD.seq); n int;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = COALESCE(NEW.trip_id, OLD.trip_id) FOR NO KEY UPDATE;   -- antre dengan penjualan tiket
  IF t.status NOT IN ('SCHEDULED','BOARDING','DEPARTED') THEN RAISE EXCEPTION 'TRIP_CLOSED: perjalanan sudah selesai'; END IF;
  IF t.status = 'DEPARTED' AND s < COALESCE(ops.next_seq(t.id), 1000000) THEN RAISE EXCEPTION 'STOP_PASSED: halte sudah dilewati'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF s <= 1 OR s >= (SELECT max(seq) FROM network.route_stop WHERE route_id = t.route_id) OR NOT EXISTS (SELECT 1 FROM network.route_stop WHERE route_id = t.route_id AND seq = s) THEN RAISE EXCEPTION 'STOP_INVALID: halte awal dan akhir tidak bisa dilewati'; END IF;
  SELECT count(*) INTO n FROM sales.ticket WHERE trip_id = t.id AND status IN ('HELD','ISSUED','BOARDED') AND s IN (from_seq, to_seq);
  IF n > 0 THEN RAISE EXCEPTION 'STOP_HAS_PASSENGERS: % penumpang naik atau turun di halte ini', n; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR DELETE ON ops.trip_stop_skip FOR EACH ROW EXECUTE FUNCTION ops.stop_skip_guard();

CREATE FUNCTION ops.trip_seat_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ops.trip;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = COALESCE(NEW.trip_id, OLD.trip_id) FOR NO KEY UPDATE;
  IF t.status NOT IN ('SCHEDULED','BOARDING') THEN RAISE EXCEPTION 'TRIP_CLOSED: bus sudah berangkat'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT EXISTS (SELECT 1 FROM fleet.seat_layout_cell WHERE layout_id = ops.trip_layout(t) AND kind = 'SEAT' AND seat_no = NEW.seat_no) THEN RAISE EXCEPTION 'SEAT_INVALID: kursi tidak ada'; END IF;
  IF EXISTS (SELECT 1 FROM sales.ticket WHERE trip_id = t.id AND seat_no = NEW.seat_no AND status IN ('HELD','ISSUED','BOARDED')) THEN RAISE EXCEPTION 'SEAT_SOLD: pindahkan penumpangnya dulu'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR DELETE ON ops.trip_seat_block FOR EACH ROW EXECUTE FUNCTION ops.trip_seat_guard();

CREATE FUNCTION pricing.trip_price_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT status FROM ops.trip WHERE id = COALESCE(NEW.trip_id, OLD.trip_id) FOR NO KEY UPDATE) NOT IN ('SCHEDULED','BOARDING') THEN RAISE EXCEPTION 'TRIP_CLOSED: bus sudah berangkat'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR UPDATE OR DELETE ON pricing.trip_price FOR EACH ROW EXECUTE FUNCTION pricing.trip_price_guard();

CREATE FUNCTION ops.trip_guest_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ops.trip;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = COALESCE(NEW.trip_id, OLD.trip_id) FOR NO KEY UPDATE;
  IF t.group_id IS NULL OR t.status NOT IN ('SCHEDULED','BOARDING') THEN RAISE EXCEPTION 'TRIP_CLOSED: daftar hanya untuk bus rombongan yang belum berangkat'; END IF;
  IF TG_OP = 'INSERT' AND NEW.no > (SELECT capacity FROM fleet.vehicle_type WHERE id = COALESCE((SELECT type_id FROM fleet.vehicle WHERE id = t.vehicle_id), t.vehicle_type_id)) THEN RAISE EXCEPTION 'TRIP_FULL: penumpang melebihi kursi bus'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR DELETE ON ops.trip_guest FOR EACH ROW EXECUTE FUNCTION ops.trip_guest_guard();

-- Tiket lama yang diganti (RESCHEDULED) selalu punya tiket penerus di kursi baru.
ALTER TABLE sales.ticket ADD COLUMN replaces uuid UNIQUE REFERENCES sales.ticket;

-- ===== fungsi lama, sekarang memakai halte, kursi, dan harga perjalanan =====
CREATE OR REPLACE FUNCTION sales.ticket_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ops.trip; r network.route; cap int; used int;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = NEW.trip_id FOR NO KEY UPDATE;  -- antre per perjalanan
  SELECT * INTO r FROM network.route WHERE id = t.route_id;
  IF t.status NOT IN ('SCHEDULED','BOARDING') THEN RAISE EXCEPTION 'TRIP_CLOSED: perjalanan sudah ditutup'; END IF;
  IF t.group_id IS NOT NULL THEN RAISE EXCEPTION 'TRIP_CLOSED: bus rombongan tidak dijual umum'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.trip_stop WHERE trip_id = t.id AND seq = NEW.from_seq AND pickup)
     OR NOT EXISTS (SELECT 1 FROM ops.trip_stop WHERE trip_id = t.id AND seq = NEW.to_seq AND dropoff) THEN
    RAISE EXCEPTION 'STOP_INVALID: titik naik atau turun tidak valid'; END IF;
  IF r.seat_selection THEN
    IF NEW.seat_no IS NULL OR NOT EXISTS (SELECT 1 FROM fleet.seat_layout_cell WHERE layout_id = ops.trip_layout(t) AND seat_no = NEW.seat_no) THEN
      RAISE EXCEPTION 'SEAT_INVALID: kursi tidak ada'; END IF;
    IF EXISTS (SELECT 1 FROM fleet.seat_block WHERE vehicle_id = t.vehicle_id AND seat_no = NEW.seat_no AND released_at IS NULL)
      OR EXISTS (SELECT 1 FROM ops.trip_seat_block WHERE trip_id = t.id AND seat_no = NEW.seat_no) THEN
      RAISE EXCEPTION 'SEAT_BLOCKED: kursi sedang ditutup'; END IF;
  ELSE
    IF NEW.seat_no IS NOT NULL THEN RAISE EXCEPTION 'SEAT_INVALID: layanan ini tanpa pilih kursi'; END IF;
    SELECT capacity INTO cap FROM fleet.vehicle_type WHERE id = COALESCE((SELECT type_id FROM fleet.vehicle WHERE id = t.vehicle_id), t.vehicle_type_id);
    SELECT count(*) INTO used FROM sales.ticket WHERE trip_id = t.id AND status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW')
      AND int4range(from_seq, to_seq) && int4range(NEW.from_seq, NEW.to_seq);
    IF used >= cap - t.seats_closed THEN RAISE EXCEPTION 'TRIP_FULL: bus sudah penuh'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION sales.ticket_time_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT t.depart_at + make_interval(mins => s.offset_min + t.delay_min) FROM ops.trip t JOIN ops.trip_stop s ON s.trip_id = t.id AND s.seq = NEW.from_seq
      WHERE t.id = NEW.trip_id) <= now() THEN RAISE EXCEPTION 'TRIP_CLOSED: sudah lewat jam berangkat'; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION ops.seat_state(p_trip uuid, p_from int, p_to int)
RETURNS TABLE (deck int, row_no int, col_no int, kind text, seat_no text, "position" text, state text) LANGUAGE sql STABLE AS $$
  SELECT c.deck, c.row_no, c.col_no, c.kind, c.seat_no, c.position,
    CASE WHEN c.kind <> 'SEAT' THEN NULL
         WHEN EXISTS (SELECT 1 FROM fleet.seat_block b WHERE b.vehicle_id = t.vehicle_id AND b.seat_no = c.seat_no AND b.released_at IS NULL)
           OR EXISTS (SELECT 1 FROM ops.trip_seat_block b WHERE b.trip_id = t.id AND b.seat_no = c.seat_no) THEN 'CLOSED'
         ELSE COALESCE((SELECT CASE WHEN bool_or(k.status <> 'HELD') THEN 'TAKEN' ELSE 'HELD' END FROM sales.ticket k
           WHERE k.trip_id = t.id AND k.seat_no = c.seat_no AND k.status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW')
             AND int4range(k.from_seq, k.to_seq) && int4range(p_from, p_to) HAVING count(*) > 0), 'FREE') END
  FROM ops.trip t JOIN fleet.seat_layout_cell c ON c.layout_id = ops.trip_layout(t) WHERE t.id = p_trip $$;
CREATE OR REPLACE FUNCTION ops.seat_count(p_trip uuid, p_from int, p_to int) RETURNS TABLE (total int, free int) LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF (SELECT r.seat_selection FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = p_trip) THEN
    RETURN QUERY SELECT count(*)::int, (count(*) FILTER (WHERE s.state = 'FREE'))::int FROM ops.seat_state(p_trip, p_from, p_to) s WHERE s.kind = 'SEAT';
  ELSE
    RETURN QUERY SELECT y.capacity, GREATEST(y.capacity - t.seats_closed - (SELECT count(*)::int FROM sales.ticket k WHERE k.trip_id = t.id
        AND k.status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW') AND int4range(k.from_seq, k.to_seq) && int4range(p_from, p_to)), 0)
      FROM ops.trip t JOIN fleet.vehicle_type y ON y.id = COALESCE((SELECT type_id FROM fleet.vehicle WHERE id = t.vehicle_id), t.vehicle_type_id) WHERE t.id = p_trip;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION pricing.quote(p_trip uuid, p_from int, p_to int)
RETURNS TABLE (base bigint, total bigint, detail jsonb) LANGUAGE plpgsql STABLE AS $$
DECLARE t ops.trip; r network.route; f pricing.fare; cls text; cap int; occ numeric; adj numeric := 0; items jsonb := '[]'; x record; d numeric;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = p_trip; SELECT * INTO r FROM network.route WHERE id = t.route_id;
  SELECT class_code, capacity INTO cls, cap FROM fleet.vehicle_type WHERE id = t.vehicle_type_id;
  SELECT fr.* INTO f FROM pricing.fare fr JOIN network.route_stop a ON a.route_id = r.id AND a.seq = p_from AND a.stop_id = fr.from_stop
    JOIN network.route_stop b ON b.route_id = r.id AND b.seq = p_to AND b.stop_id = fr.to_stop
    WHERE fr.route_id = r.id AND fr.class_code = cls AND fr.status = 'APPROVED' AND fr.valid @> t.service_date;
  IF f.id IS NULL THEN RAISE EXCEPTION 'FARE_NOT_FOUND: tarif belum tersedia'; END IF;
  SELECT 100.0 * count(*) / GREATEST(cap, 1) INTO occ FROM sales.ticket k WHERE k.trip_id = t.id
    AND k.status IN ('HELD','ISSUED','BOARDED') AND int4range(k.from_seq, k.to_seq) && int4range(p_from, p_to);
  FOR x IN SELECT * FROM pricing.rule u WHERE u.status = 'APPROVED' AND u.valid @> t.service_date
      AND (u.service IS NULL OR u.service = r.service) AND (u.route_id IS NULL OR u.route_id = r.id) AND (u.class_code IS NULL OR u.class_code = cls)
      AND (u.weekdays IS NULL OR extract(isodow FROM t.service_date)::int = ANY (u.weekdays))
      AND (NOT u.holiday_only OR EXISTS (SELECT 1 FROM pricing.holiday h WHERE h.day = t.service_date))
      AND (u.min_occupancy_pct IS NULL OR occ >= u.min_occupancy_pct) ORDER BY u.priority, u.id LOOP
    d := CASE x.kind WHEN 'PERCENT' THEN round(f.amount * x.value / 100) ELSE x.value END;  -- persen selalu dari tarif dasar
    adj := adj + d; items := items || jsonb_build_object('ruleId', x.id, 'label', x.public_label, 'amount', d::bigint);
  END LOOP;
  FOR x IN SELECT * FROM pricing.trip_price p WHERE p.trip_id = t.id LOOP   -- harga khusus perjalanan ini; tetap di dalam batas bawah dan atas
    d := CASE x.kind WHEN 'PERCENT' THEN round(f.amount * x.value / 100) ELSE x.value END;
    adj := adj + d; items := items || jsonb_build_object('ruleId', NULL, 'label', x.public_label, 'amount', d::bigint);
  END LOOP;
  base := f.amount;
  total := LEAST(GREATEST((round((f.amount + adj) / 500) * 500)::bigint, f.floor_amount), f.ceiling_amount);
  detail := jsonb_build_object('fareId', f.id, 'base', base, 'adjustments', items, 'capped', total <> (round((f.amount + adj) / 500) * 500)::bigint, 'total', total);
  RETURN NEXT;
END $$;
CREATE OR REPLACE FUNCTION ops.trip_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.vehicle_id IS NULL OR NEW.status = 'CANCELLED' THEN DELETE FROM fleet.vehicle_assignment WHERE trip_id = NEW.id;
  ELSE INSERT INTO fleet.vehicle_assignment (vehicle_id, during, trip_id)
       VALUES (NEW.vehicle_id, tstzrange(NEW.depart_at, NEW.arrive_at), NEW.id)
       ON CONFLICT (trip_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, during = EXCLUDED.during;
  END IF;
  UPDATE ops.trip_crew SET during = tstzrange(NEW.depart_at, NEW.arrive_at), active = NEW.status <> 'CANCELLED' WHERE trip_id = NEW.id;
  IF TG_OP = 'UPDATE' AND (NEW.status, NEW.vehicle_id, NEW.delay_min, NEW.variant_id) IS DISTINCT FROM (OLD.status, OLD.vehicle_id, OLD.delay_min, OLD.variant_id) THEN
    INSERT INTO core.outbox (topic, payload) VALUES ('trip.changed', jsonb_build_object('tripId', NEW.id, 'status', NEW.status,
      'vehicleChanged', NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id, 'delayMin', NEW.delay_min,
      'delayChanged', NEW.delay_min IS DISTINCT FROM OLD.delay_min, 'routeChanged', NEW.variant_id IS DISTINCT FROM OLD.variant_id));
  END IF;
  RETURN NULL;
END $$;
-- Tiket yang diganti karena pindah kursi tidak dihitung dua kali.
CREATE OR REPLACE VIEW sales.v_transaction AS
SELECT b.id, b.code, b.channel, b.created_at, y.paid_at, y.method, r.branch_id, r.id AS route_id, r.name AS route, r.service, t.code AS trip_code, t.depart_at, t.is_demo,
  k.tickets, b.contact_name, b.fare_total + b.addon_total AS gross, b.discount, b.total, COALESCE(f.refunded, 0)::bigint AS refunded, CASE WHEN b.status = 'PAID' THEN b.total - COALESCE(f.refunded, 0) ELSE 0 END::bigint AS net,
  CASE WHEN b.status = 'PAID' AND k.refunded_tickets = k.tickets THEN 'REFUNDED' ELSE b.status END AS status
FROM sales.booking b
JOIN LATERAL (SELECT count(*)::int AS tickets, (count(*) FILTER (WHERE status = 'REFUNDED'))::int AS refunded_tickets, (array_agg(trip_id ORDER BY id))[1] AS trip_id FROM sales.ticket WHERE booking_id = b.id AND status <> 'RESCHEDULED') k ON k.tickets > 0
JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id
LEFT JOIN LATERAL (SELECT method, paid_at FROM sales.payment WHERE booking_id = b.id ORDER BY (status = 'PAID') DESC, created_at DESC LIMIT 1) y ON true
LEFT JOIN LATERAL (SELECT sum(x.amount) AS refunded FROM sales.refund x JOIN sales.ticket z ON z.id = x.ticket_id WHERE z.booking_id = b.id AND x.status IN ('APPROVED','PAID')) f ON true;

CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON ops.trip_stop_skip FOR EACH ROW EXECUTE FUNCTION audit.capture('trip_id');
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON ops.trip_seat_block FOR EACH ROW EXECUTE FUNCTION audit.capture('trip_id');
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON pricing.trip_price FOR EACH ROW EXECUTE FUNCTION audit.capture('trip_id');
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON ops.trip_group FOR EACH ROW EXECUTE FUNCTION audit.capture();
GRANT SELECT ON network.route_variant, ops.trip_stop TO damri_app;
GRANT SELECT, INSERT, DELETE ON ops.trip_stop_skip, ops.trip_seat_block, ops.trip_guest TO damri_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON pricing.trip_price TO damri_app;
GRANT SELECT, INSERT, UPDATE ON ops.trip_group TO damri_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA network, ops, pricing, sales TO damri_app;
COMMIT;
