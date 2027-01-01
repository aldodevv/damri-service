-- Tahap 4: kantor dan kru bus saling terhubung. Pesan, laporan jalan, SOS, penggantian biaya, dan perubahan di tengah jalan.
-- Juga keputusan pemilik proyek 29 Desember 2026: komponen melewati batas aman = wajib audit, bus tidak dikunci.
BEGIN;
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
 ('crew.confirm_minutes', '2', 'Pesan yang belum dikonfirmasi driver muncul lagi di antrean (menit)', true),
 ('crew.moving_kmh', '5', 'Bus dianggap berjalan di atas kecepatan ini (km/jam)', true),
 ('road.closure_radius_m', '500', 'Jarak jalur bus lain ke titik jalan tertutup (meter)', true),
 ('road.closure_hours', '12', 'Bus lain yang diperiksa berangkat dalam (jam)', true),
 ('expense.max_amount', '2000000', 'Batas satu pengajuan biaya driver (rupiah)', true),
 ('expense.claim_days', '3', 'Biaya bisa diajukan sampai sekian hari setelah perjalanan', true);

-- ===== izin =====
INSERT INTO iam.permission VALUES ('expense.claim','Ajukan penggantian biaya'),('expense.check','Periksa penggantian biaya'),('expense.approve','Sahkan dan bayar penggantian biaya');
INSERT INTO iam.role_permission VALUES ('DRIVER','expense.claim'),('ADMIN','expense.check'),('SUPER_ADMIN','expense.check'),('SUPER_ADMIN','expense.approve');
-- Admin yang juga Driver tetap boleh; memeriksa biaya sendiri ditolak per pengajuan oleh expense_not_self.
INSERT INTO iam.duty_conflict VALUES ('expense.check','expense.approve','Yang memeriksa biaya tidak boleh mengesahkannya');

-- ===== audit wajib =====
ALTER TABLE maint.audit_request ALTER COLUMN requested_by DROP NOT NULL, ADD COLUMN component_ids uuid[] NOT NULL DEFAULT '{}';
-- Diminta sistem bila tidak ada pemintanya. Setelah diaudit, komponen yang sama baru diminta lagi bila tetap belum diganti sesudah masa tenggat.
CREATE FUNCTION maint.require_audits() RETURNS int LANGUAGE plpgsql AS $$
DECLARE d int := core.num('fleet.audit_due_days'); n int;
BEGIN
  WITH bad AS (SELECT c.vehicle_id, array_agg(c.id ORDER BY c.id) AS ids, string_agg(DISTINCT c.name, ', ') AS names FROM fleet.v_vehicle_component c JOIN fleet.vehicle v ON v.id = c.vehicle_id
    WHERE v.status = 'ACTIVE' AND c.effective_status = 'CRITICAL' AND NOT EXISTS (SELECT 1 FROM maint.audit_request a JOIN maint.inspection i ON i.id = a.inspection_id
      WHERE a.vehicle_id = c.vehicle_id AND c.id = ANY (a.component_ids) AND i.submitted_at > now() - make_interval(days => d)) GROUP BY c.vehicle_id)
  INSERT INTO maint.audit_request (vehicle_id, reason, due_on, component_ids) SELECT vehicle_id, left('Melewati batas aman: ' || names, 200), current_date + d, ids FROM bad
  ON CONFLICT (vehicle_id) WHERE inspection_id IS NULL DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT; RETURN n;
END $$;

-- Audit yang diminta orang juga menilai komponen yang sama, jadi yang dilihat auditor dicatat saat permintaan ditutup.
CREATE FUNCTION maint.audit_request_seen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.component_ids := ARRAY(SELECT id FROM fleet.v_vehicle_component WHERE vehicle_id = NEW.vehicle_id AND effective_status = 'CRITICAL' ORDER BY id); RETURN NEW; END $$;
CREATE TRIGGER b_seen BEFORE UPDATE ON maint.audit_request FOR EACH ROW WHEN (OLD.inspection_id IS NULL AND NEW.inspection_id IS NOT NULL) EXECUTE FUNCTION maint.audit_request_seen();

-- ===== bus dan driver yang berganti di tengah jalan =====
ALTER TABLE ops.trip ADD COLUMN vehicle_since timestamptz, ADD COLUMN cancelled_seq int;
ALTER TABLE ops.trip_crew ADD COLUMN since timestamptz, ADD COLUMN until timestamptz, ADD COLUMN declined_reason text, ADD CONSTRAINT decline_ends CHECK (declined_reason IS NULL OR until IS NOT NULL);
CREATE FUNCTION ops.trip_journey() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'DEPARTED' AND NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id THEN
    IF NEW.vehicle_id IS NULL OR NEW.status <> 'DEPARTED' THEN RAISE EXCEPTION 'STATE_INVALID: bus di jalan hanya bisa diganti bus lain'; END IF;
    NEW.vehicle_since := now(); END IF;
  -- Penumpang yang sudah turun sebelum pembatalan tidak berhak atas dana.
  IF OLD.status = 'DEPARTED' AND NEW.status = 'CANCELLED' THEN NEW.cancelled_seq := ops.next_seq(OLD.id);
    IF NEW.cancelled_seq IS NULL THEN RAISE EXCEPTION 'STATE_INVALID: bus sudah sampai'; END IF; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_journey BEFORE UPDATE ON ops.trip FOR EACH ROW EXECUTE FUNCTION ops.trip_journey();
-- Waktu pakai mulai saat pergantian, bukan sejak berangkat. Bila sudah lewat jadwal, dipesan satu jam ke depan.
CREATE FUNCTION ops.use_range(p_from timestamptz, p_to timestamptz, p_since timestamptz, p_until timestamptz) RETURNS tstzrange LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_until IS NOT NULL THEN tstzrange(GREATEST(p_from, COALESCE(p_since, p_from)), GREATEST(p_until, p_from, COALESCE(p_since, p_from)))
    WHEN p_since > p_from THEN tstzrange(p_since, GREATEST(p_to, p_since + interval '1 hour')) ELSE tstzrange(p_from, p_to) END $$;
CREATE OR REPLACE FUNCTION ops.trip_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.vehicle_id IS NULL OR NEW.status = 'CANCELLED' THEN DELETE FROM fleet.vehicle_assignment WHERE trip_id = NEW.id;
  ELSE INSERT INTO fleet.vehicle_assignment (vehicle_id, during, trip_id)
       VALUES (NEW.vehicle_id, ops.use_range(NEW.depart_at, NEW.arrive_at, NEW.vehicle_since, NULL), NEW.id)
       ON CONFLICT (trip_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, during = EXCLUDED.during;
  END IF;
  UPDATE ops.trip_crew SET during = ops.use_range(NEW.depart_at, NEW.arrive_at, since, until), active = NEW.status <> 'CANCELLED' AND until IS NULL WHERE trip_id = NEW.id;
  IF TG_OP = 'UPDATE' AND (NEW.status, NEW.vehicle_id, NEW.delay_min, NEW.variant_id) IS DISTINCT FROM (OLD.status, OLD.vehicle_id, OLD.delay_min, OLD.variant_id) THEN
    INSERT INTO core.outbox (topic, payload) VALUES ('trip.changed', jsonb_build_object('tripId', NEW.id, 'status', NEW.status,
      'vehicleChanged', NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id, 'delayMin', NEW.delay_min,
      'delayChanged', NEW.delay_min IS DISTINCT FROM OLD.delay_min, 'routeChanged', NEW.variant_id IS DISTINCT FROM OLD.variant_id));
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION ops.crew_range() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN SELECT ops.use_range(depart_at, arrive_at, NEW.since, NEW.until), status <> 'CANCELLED' AND NEW.until IS NULL INTO NEW.during, NEW.active FROM ops.trip WHERE id = NEW.trip_id; RETURN NEW; END $$;
-- Tugas diakhiri lewat sini: ditolak driver, atau diserahkan ke driver lain di jalan.
CREATE FUNCTION ops.crew_end(p_trip uuid, p_crew uuid, p_declined text DEFAULT NULL) RETURNS void LANGUAGE sql AS $$
  UPDATE ops.trip_crew x SET until = now(), active = false, declined_reason = p_declined, during = ops.use_range(t.depart_at, t.arrive_at, x.since, now()) FROM ops.trip t WHERE t.id = x.trip_id AND x.trip_id = p_trip AND x.crew_id = p_crew AND x.until IS NULL $$;
-- Jam mengemudi yang sudah dijalani tetap dihitung walau tugasnya diserahkan.
CREATE OR REPLACE FUNCTION ops.driver_hours(p_crew uuid, p_day date, p_except uuid DEFAULT NULL) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE(round(sum(extract(epoch FROM upper(x.during) - lower(x.during))) / 3600, 1), 0) FROM ops.trip_crew x JOIN ops.trip t ON t.id = x.trip_id
  WHERE x.crew_id = p_crew AND (x.active OR x.until IS NOT NULL) AND NOT isempty(x.during) AND t.status <> 'CANCELLED' AND x.duty IN ('DRIVER','CO_DRIVER') AND t.service_date = p_day AND x.trip_id IS DISTINCT FROM p_except $$;

-- ===== refund saat perjalanan dibatalkan di tengah jalan =====
CREATE OR REPLACE FUNCTION sales.refund_quote(p_ticket uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (eligible boolean, reason text, amount bigint, fee bigint) LANGUAGE plpgsql STABLE AS $$
DECLARE k sales.ticket; b sales.booking; t ops.trip; svc text; extra bigint; paid numeric; ratio numeric;
BEGIN
  SELECT * INTO k FROM sales.ticket WHERE id = p_ticket; SELECT * INTO b FROM sales.booking WHERE id = k.booking_id;
  SELECT * INTO t FROM ops.trip WHERE id = k.trip_id; SELECT service INTO svc FROM network.route WHERE id = t.route_id;
  SELECT COALESCE(sum(qty * unit_price), 0) INTO extra FROM sales.ticket_addon WHERE ticket_id = k.id;
  ratio := b.discount::numeric / GREATEST(b.fare_total + b.addon_total, 1);
  eligible := false; amount := 0; fee := 0;
  IF k.status IS DISTINCT FROM 'ISSUED' AND NOT (k.status IS NOT DISTINCT FROM 'BOARDED' AND t.status = 'CANCELLED') THEN reason := 'Tiket tidak aktif';
  ELSIF t.status = 'CANCELLED' AND k.to_seq < t.cancelled_seq THEN reason := 'Penumpang sudah sampai sebelum perjalanan dibatalkan';
  ELSIF t.status = 'CANCELLED' THEN eligible := true; reason := 'Dibatalkan DAMRI';
    paid := k.price + extra - ceil((k.price + extra) * ratio); amount := round(paid * core.num('refund.operator_cancel_pct') / 100);
  ELSIF b.channel NOT IN ('APP','WEB') THEN reason := 'Refund hanya untuk pembelian lewat aplikasi atau web';
  ELSIF svc = 'AIRPORT' THEN reason := 'Angkutan Bandara tidak dapat direfund';
  ELSIF k.price <= core.num('refund.min_price') THEN reason := 'Nilai tiket di bawah batas refund';
  ELSIF p_at > t.depart_at - make_interval(hours => core.num('refund.cutoff_hours')::int) THEN reason := 'Batas waktu refund sudah lewat';
  ELSE eligible := true; reason := 'Sesuai ketentuan'; paid := k.price - ceil(k.price * ratio);
    fee := round(core.num('refund.admin_fee') * (1 + core.num('refund.admin_fee_vat_pct') / 100));
    amount := round(paid * core.num('refund.pct') / 100) - fee;
  END IF;
  IF eligible AND amount <= 0 THEN eligible := false; amount := 0; fee := 0; reason := 'Tidak ada dana yang bisa dikembalikan'; END IF;
  RETURN NEXT;
END $$;
-- Bus mogok di jalan: perjalanan bisa dihentikan, dan hanya karena itu tiket yang sudah dipakai naik bisa direfund.
INSERT INTO core.state_transition (entity, from_status, to_status) VALUES ('trip','DEPARTED','CANCELLED'),('ticket','BOARDED','REFUNDED');
CREATE FUNCTION sales.boarded_refund_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ops.trip WHERE id = NEW.trip_id AND status = 'CANCELLED') THEN RAISE EXCEPTION 'REFUND_NOT_ALLOWED: tiket sudah dipakai'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_boarded BEFORE UPDATE ON sales.ticket FOR EACH ROW WHEN (OLD.status = 'BOARDED' AND NEW.status = 'REFUNDED') EXECUTE FUNCTION sales.boarded_refund_guard();
CREATE OR REPLACE FUNCTION sales.refund_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'REQUESTED' OR NEW.approved_by IS NOT NULL THEN RAISE EXCEPTION 'STATE_INVALID: refund selalu mulai dari pengajuan'; END IF;
    PERFORM 1 FROM sales.ticket WHERE id = NEW.ticket_id FOR NO KEY UPDATE;
    SELECT * INTO q FROM sales.refund_quote(NEW.ticket_id);
    IF NOT q.eligible THEN RAISE EXCEPTION 'REFUND_NOT_ALLOWED: %', q.reason; END IF;
    NEW.amount := q.amount; NEW.fee := q.fee; RETURN NEW;
  END IF;
  IF (NEW.ticket_id, NEW.amount, NEW.fee, NEW.reason, NEW.bank_code, NEW.account_enc, NEW.account_last4, NEW.requested_by, NEW.created_at)
    IS DISTINCT FROM (OLD.ticket_id, OLD.amount, OLD.fee, OLD.reason, OLD.bank_code, OLD.account_enc, OLD.account_last4, OLD.requested_by, OLD.created_at)
    OR (OLD.status <> 'REQUESTED' AND NEW.approved_by IS DISTINCT FROM OLD.approved_by) OR NEW.status = OLD.status THEN
    RAISE EXCEPTION 'REFUND_FROZEN: pengajuan refund tidak boleh diubah'; END IF;
  IF NEW.status IN ('APPROVED','REJECTED') THEN NEW.decided_at := now(); END IF;
  IF NEW.status = 'APPROVED' THEN
    UPDATE sales.ticket k SET status = 'REFUNDED' FROM ops.trip t WHERE k.id = NEW.ticket_id AND t.id = k.trip_id AND (k.status = 'ISSUED' OR (k.status = 'BOARDED' AND t.status = 'CANCELLED'));
    IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_NOT_ALLOWED: tiket sudah dipakai atau tidak aktif'; END IF;
  END IF;
  RETURN NEW;
END $$;

-- ===== laporan driver =====
ALTER TABLE ops.incident DROP CONSTRAINT incident_kind_check, ADD CONSTRAINT incident_kind_check CHECK (kind IN ('SOS','BREAKDOWN','ACCIDENT','MEDICAL','SECURITY','ROAD_CLOSED','TRAFFIC','WEATHER','LOST_ITEM','OTHER')),
  ADD COLUMN photo_id uuid REFERENCES maint.inspection_photo, ADD COLUMN handled_by uuid REFERENCES iam.app_user, ADD COLUMN handled_at timestamptz,
  ADD COLUMN help_name text, ADD COLUMN help_eta timestamptz, ADD COLUMN resolution text, ADD COLUMN resolved_by uuid REFERENCES iam.app_user,
  ADD CONSTRAINT incident_done CHECK (status <> 'RESOLVED' OR (resolved_at IS NOT NULL AND resolved_by IS NOT NULL AND resolution IS NOT NULL)), ADD CONSTRAINT incident_help CHECK ((help_name IS NULL) = (help_eta IS NULL)), ADD CONSTRAINT incident_sos CHECK (kind <> 'SOS' OR severity = 'EMERGENCY');
CREATE FUNCTION ops.own_photo() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.photo_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM maint.inspection_photo WHERE id = NEW.photo_id AND uploaded_by::text = to_jsonb(NEW) ->> TG_ARGV[0]) THEN RAISE EXCEPTION 'PHOTO_MISSING: foto belum diunggah'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_photo BEFORE INSERT ON ops.incident FOR EACH ROW EXECUTE FUNCTION ops.own_photo('reported_by');
CREATE FUNCTION ops.incident_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'RESOLVED' OR (OLD.status = 'HANDLING' AND NEW.status = 'OPEN') THEN RAISE EXCEPTION 'STATE_INVALID: laporan sudah ditutup'; END IF;
  IF (NEW.trip_id, NEW.vehicle_id, NEW.reported_by, NEW.kind, NEW.severity, NEW.description, NEW.at, NEW.photo_id, NEW.lat, NEW.lng) IS DISTINCT FROM (OLD.trip_id, OLD.vehicle_id, OLD.reported_by, OLD.kind, OLD.severity, OLD.description, OLD.at, OLD.photo_id, OLD.lat, OLD.lng) THEN RAISE EXCEPTION 'REPORT_FROZEN: isi laporan driver tidak boleh diubah'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE UPDATE ON ops.incident FOR EACH ROW EXECUTE FUNCTION ops.incident_guard();

-- ===== pesan kantor dan driver =====
CREATE TABLE ops.crew_message (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_uuid uuid UNIQUE, broadcast_id uuid, trip_id uuid REFERENCES ops.trip, vehicle_id uuid REFERENCES fleet.vehicle, driver_id uuid NOT NULL REFERENCES iam.app_user,
  direction text NOT NULL CHECK (direction IN ('TO_DRIVER','FROM_DRIVER')), kind text NOT NULL DEFAULT 'TEXT' CHECK (kind IN ('TEXT','ROUTE','STOPS','DELAY','VEHICLE','DRIVER','CANCEL','HELP','DECLINE')),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 500), must_confirm boolean NOT NULL DEFAULT false, sent_by uuid NOT NULL REFERENCES iam.app_user, sent_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz, confirmed_at timestamptz, handled_at timestamptz, handled_by uuid REFERENCES iam.app_user,
  CHECK (direction = 'TO_DRIVER' OR (sent_by = driver_id AND NOT must_confirm)), CHECK ((handled_at IS NULL) = (handled_by IS NULL)), CHECK (confirmed_at IS NULL OR received_at IS NOT NULL)
);
CREATE INDEX ON ops.crew_message (driver_id, sent_at DESC);
CREATE INDEX ON ops.crew_message (vehicle_id, sent_at DESC);
CREATE INDEX crew_message_waiting ON ops.crew_message (sent_at) WHERE handled_at IS NULL AND confirmed_at IS NULL;
CREATE FUNCTION ops.message_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - ARRAY['received_at','confirmed_at','handled_at','handled_by'] <> to_jsonb(OLD) - ARRAY['received_at','confirmed_at','handled_at','handled_by'] OR (OLD.received_at IS NOT NULL AND NEW.received_at IS DISTINCT FROM OLD.received_at)
    OR (OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at) OR (OLD.handled_at IS NOT NULL AND NEW.handled_at IS DISTINCT FROM OLD.handled_at) THEN RAISE EXCEPTION 'MESSAGE_FROZEN: pesan tidak boleh diubah'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE UPDATE ON ops.crew_message FOR EACH ROW EXECUTE FUNCTION ops.message_guard();

-- ===== penggantian biaya: driver mengajukan, Admin memeriksa, Super Admin mengesahkan =====
CREATE TABLE ops.expense_claim (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_uuid uuid NOT NULL UNIQUE, trip_id uuid NOT NULL REFERENCES ops.trip, vehicle_id uuid REFERENCES fleet.vehicle, claimed_by uuid NOT NULL REFERENCES iam.app_user,
  kind text NOT NULL CHECK (kind IN ('TIRE','TOLL','PARKING','FUEL','REPAIR','OTHER')), amount bigint NOT NULL CHECK (amount > 0), note text NOT NULL, photo_id uuid NOT NULL UNIQUE REFERENCES maint.inspection_photo, claimed_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','CHECKED','APPROVED','PAID','REJECTED')), checked_by uuid REFERENCES iam.app_user, checked_at timestamptz, approved_by uuid REFERENCES iam.app_user, approved_at timestamptz,
  decision_note text, paid_by uuid REFERENCES iam.app_user, paid_at timestamptz, transfer_ref text,
  CONSTRAINT expense_not_self CHECK (claimed_by IS DISTINCT FROM checked_by AND claimed_by IS DISTINCT FROM approved_by), CHECK (status NOT IN ('CHECKED','APPROVED','PAID') OR checked_by IS NOT NULL), CHECK (status NOT IN ('APPROVED','PAID') OR approved_by IS NOT NULL),
  CHECK (status <> 'PAID' OR (paid_by IS NOT NULL AND paid_at IS NOT NULL AND transfer_ref IS NOT NULL)), CHECK (status <> 'REJECTED' OR decision_note IS NOT NULL)
);
CREATE INDEX ON ops.expense_claim (status, claimed_at); CREATE INDEX ON ops.expense_claim (claimed_by, claimed_at DESC);
CREATE FUNCTION ops.expense_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'SUBMITTED' OR NEW.checked_by IS NOT NULL OR NEW.approved_by IS NOT NULL THEN RAISE EXCEPTION 'STATE_INVALID: biaya selalu mulai dari pengajuan'; END IF;
    IF NEW.amount > core.num('expense.max_amount') THEN RAISE EXCEPTION 'EXPENSE_LIMIT: melebihi batas satu pengajuan'; END IF;
    IF NOT EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.crew c ON c.id = x.crew_id JOIN ops.trip t ON t.id = x.trip_id WHERE x.trip_id = NEW.trip_id AND c.user_id = NEW.claimed_by AND x.declined_reason IS NULL
      AND t.arrive_at + make_interval(mins => t.delay_min) > now() - make_interval(days => core.num('expense.claim_days')::int)) THEN RAISE EXCEPTION 'NOT_FOUND: bukan perjalanan driver ini'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.client_uuid, NEW.trip_id, NEW.vehicle_id, NEW.claimed_by, NEW.kind, NEW.amount, NEW.note, NEW.photo_id, NEW.claimed_at) IS DISTINCT FROM (OLD.client_uuid, OLD.trip_id, OLD.vehicle_id, OLD.claimed_by, OLD.kind, OLD.amount, OLD.note, OLD.photo_id, OLD.claimed_at)
    OR (OLD.checked_by IS NOT NULL AND NEW.checked_by IS DISTINCT FROM OLD.checked_by) OR (OLD.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by) THEN RAISE EXCEPTION 'EXPENSE_FROZEN: pengajuan tidak boleh diubah'; END IF;
  IF (OLD.status, NEW.status) NOT IN (('SUBMITTED','CHECKED'),('SUBMITTED','REJECTED'),('CHECKED','APPROVED'),('CHECKED','REJECTED'),('APPROVED','PAID')) THEN RAISE EXCEPTION 'STATE_INVALID: urutan status biaya salah'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON ops.expense_claim FOR EACH ROW EXECUTE FUNCTION ops.expense_guard();
CREATE TRIGGER a_two_people BEFORE INSERT OR UPDATE ON ops.expense_claim FOR EACH ROW EXECUTE FUNCTION iam.two_people('checked_by');
CREATE TRIGGER b_photo BEFORE INSERT ON ops.expense_claim FOR EACH ROW EXECUTE FUNCTION ops.own_photo('claimed_by');

DO $$ DECLARE x text; BEGIN
  FOREACH x IN ARRAY ARRAY['ops.expense_claim','ops.incident'] LOOP EXECUTE format('CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', x); END LOOP;
  FOR x IN SELECT code FROM iam.role LOOP IF iam.role_conflict(ARRAY[x]) IS NOT NULL THEN RAISE EXCEPTION 'peran % bentrok', x; END IF; END LOOP; END $$;
REVOKE ALL ON ops.crew_message, ops.expense_claim FROM damri_app;
GRANT SELECT, INSERT, UPDATE ON ops.crew_message, ops.expense_claim TO damri_app;
REVOKE DELETE ON ops.incident FROM damri_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ops, maint, sales TO damri_app;
COMMIT;
