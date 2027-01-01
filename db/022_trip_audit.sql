-- Tahap 5: audit KM, kepatuhan rute, dan kelaikan.
-- Sistem membandingkan rencana, jejak posisi, dan foto odometer. Auditor yang memutuskan; tidak ada hukuman otomatis.
BEGIN;
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
 ('audit.km_tolerance_pct', '10', 'Selisih KM driver dan GPS yang dianggap wajar (persen)', true),
 ('audit.km_tolerance_km', '5', 'Selisih KM di bawah ini selalu dianggap wajar (km)', true),
 ('audit.km_idle_km', '20', 'KM yang bertambah di antara dua perjalanan sebelum ditandai (km)', true),
 ('audit.route_radius_m', '300', 'Jarak dari jalur rencana sebelum dianggap keluar jalur (meter)', true),
 ('audit.off_route_minutes', '3', 'Lama di luar jalur sebelum ditandai (menit)', true),
 ('audit.stop_radius_m', '500', 'Jarak ke halte yang dihitung singgah (meter)', true),
 ('audit.stop_minutes', '10', 'Lama berhenti di luar halte sebelum ditandai (menit)', true),
 ('audit.max_speed_kmh', '100', 'Kecepatan paling tinggi (km/jam)', true),
 ('audit.speed_minutes', '1', 'Lama melebihi kecepatan sebelum ditandai (menit)', true),
 ('audit.gap_minutes', '10', 'Lama posisi hilang sebelum ditandai (menit)', true),
 ('audit.min_coverage_pct', '70', 'Cakupan posisi paling sedikit agar KM GPS dipakai membandingkan (persen)', true),
 ('audit.reading_minutes', '60', 'Waktu tunggu foto KM akhir setelah bus tiba (menit)', true),
 ('audit.surprise_per_week', '1', 'Audit mendadak tiap cabang tiap minggu (bus)', true),
 ('audit.inspection_days', '7', 'Umur pemeriksaan yang boleh dipakai menilai kelaikan (hari)', true),
 ('audit.fit_days', '30', 'Masa berlaku penilaian layak (hari)', true);

-- ===== izin =====
INSERT INTO iam.permission VALUES ('tripaudit.read','Lihat audit KM dan rute'),('tripaudit.decide','Putuskan audit KM dan rute'),('fitness.decide','Nilai kelaikan bus');
INSERT INTO iam.role_permission VALUES ('SUPER_ADMIN','tripaudit.read'),('ADMIN','tripaudit.read'),('AUDITOR','tripaudit.read'),('SUPER_ADMIN','tripaudit.decide'),('AUDITOR','tripaudit.decide'),('AUDITOR','fitness.decide');

-- ===== foto odometer dari driver =====
CREATE TABLE ops.odometer_reading (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_uuid uuid NOT NULL UNIQUE, trip_id uuid NOT NULL REFERENCES ops.trip, vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, driver_id uuid NOT NULL REFERENCES iam.app_user,
  phase text NOT NULL CHECK (phase IN ('START','END')), km int NOT NULL CHECK (km BETWEEN 0 AND 3000000), photo_id uuid UNIQUE REFERENCES maint.inspection_photo, at timestamptz NOT NULL DEFAULT now(), UNIQUE (trip_id, vehicle_id, phase)
);
CREATE INDEX ON ops.odometer_reading (vehicle_id, at DESC);
CREATE FUNCTION ops.odometer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ops.trip; first int;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = NEW.trip_id;
  IF t.vehicle_id IS DISTINCT FROM NEW.vehicle_id OR NOT EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.crew c ON c.id = x.crew_id WHERE x.trip_id = t.id AND x.until IS NULL AND c.user_id = NEW.driver_id) THEN RAISE EXCEPTION 'NOT_FOUND: bukan perjalanan driver ini'; END IF;
  IF t.status = 'CANCELLED' OR ((NEW.phase = 'END') <> (t.status = 'ARRIVED') AND NOT (t.is_demo AND NEW.photo_id IS NULL)) THEN RAISE EXCEPTION 'STATE_INVALID: KM awal sebelum tiba, KM akhir setelah tiba'; END IF;
  -- Foto wajib. Hanya contoh rekaan di perjalanan demo yang boleh tanpa foto.
  IF NEW.photo_id IS NULL AND NOT t.is_demo THEN RAISE EXCEPTION 'PHOTO_MISSING: foto odometer wajib'; END IF;
  SELECT km INTO first FROM ops.odometer_reading WHERE trip_id = t.id AND vehicle_id = NEW.vehicle_id AND phase = 'START';
  IF NEW.phase = 'END' AND NEW.km < first THEN RAISE EXCEPTION 'ODOMETER_INVALID: KM akhir lebih kecil dari KM awal'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT ON ops.odometer_reading FOR EACH ROW EXECUTE FUNCTION ops.odometer_guard();
CREATE TRIGGER b_photo BEFORE INSERT ON ops.odometer_reading FOR EACH ROW EXECUTE FUNCTION ops.own_photo('driver_id');
CREATE TRIGGER a_ro BEFORE UPDATE OR DELETE ON ops.odometer_reading FOR EACH ROW EXECUTE FUNCTION audit.readonly();

-- Posisi dari GPS atau HP driver disimpan sebagai jejak. Posisi simulasi tidak; jejak contohnya dibuat saat bus demo tiba.
CREATE FUNCTION ops.keep_position() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ops.position_history (vehicle_id, recorded_at, lat, lng, speed_kmh, heading, source) VALUES (NEW.vehicle_id, NEW.recorded_at, NEW.lat, NEW.lng, NEW.speed_kmh, NEW.heading, NEW.source) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER z_keep AFTER INSERT OR UPDATE ON ops.position_latest FOR EACH ROW WHEN (NEW.source <> 'SIMULATED') EXECUTE FUNCTION ops.keep_position();

-- ===== hasil audit satu perjalanan =====
CREATE TABLE ops.trip_audit (
  trip_id uuid PRIMARY KEY REFERENCES ops.trip, vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, driver_id uuid REFERENCES iam.app_user, analysed_at timestamptz NOT NULL DEFAULT now(), stale boolean NOT NULL DEFAULT false,
  start_at timestamptz NOT NULL, end_at timestamptz NOT NULL, planned_km numeric(8,1), gps_km numeric(8,1), driver_km int, samples int NOT NULL, coverage_pct int NOT NULL CHECK (coverage_pct BETWEEN 0 AND 100), max_speed int, source text,
  status text NOT NULL CHECK (status IN ('CLEAR','REVIEW','ASKED','ACCEPTED','VIOLATION')), question text, asked_by uuid REFERENCES iam.app_user, asked_at timestamptz, explanation text, explained_at timestamptz,
  decision_note text, decided_by uuid REFERENCES iam.app_user, decided_at timestamptz, confirmed_km int CHECK (confirmed_km BETWEEN 0 AND 3000000),
  CONSTRAINT trip_audit_not_self CHECK (decided_by IS DISTINCT FROM driver_id OR decided_by IS NULL), CHECK ((status IN ('ACCEPTED','VIOLATION')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_note IS NOT NULL)),
  CHECK (status <> 'ASKED' OR (question IS NOT NULL AND asked_by IS NOT NULL)), CHECK (explanation IS NULL OR question IS NOT NULL), CHECK (confirmed_km IS NULL OR status IN ('ACCEPTED','VIOLATION'))
);
CREATE INDEX ON ops.trip_audit (status, end_at DESC); CREATE INDEX ON ops.trip_audit (vehicle_id, end_at DESC); CREATE INDEX ON ops.trip_audit (driver_id, status);
CREATE TABLE ops.trip_audit_event (
  trip_id uuid REFERENCES ops.trip_audit ON DELETE CASCADE, no int, kind text NOT NULL CHECK (kind IN ('KM_GAP','KM_IDLE','KM_MISSING','OFF_ROUTE','MISSED_STOP','LONG_STOP','OVERSPEED','SIGNAL_GAP')),
  at timestamptz, until timestamptz, lat double precision, lng double precision, value numeric(8,1) NOT NULL, place text, PRIMARY KEY (trip_id, no)
);
-- Angka hanya boleh dihitung ulang selama belum disentuh orang. Keputusan tidak bisa diubah.
CREATE FUNCTION ops.trip_audit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE human text[] := ARRAY['status','stale','question','asked_by','asked_at','explanation','explained_at','decision_note','decided_by','decided_at','confirmed_km'];
BEGIN
  IF TG_OP = 'INSERT' THEN IF NEW.status NOT IN ('CLEAR','REVIEW') THEN RAISE EXCEPTION 'STATE_INVALID: audit selalu mulai dari hitungan sistem'; END IF; RETURN NEW; END IF;
  IF OLD.status IN ('ACCEPTED','VIOLATION') AND to_jsonb(NEW) - 'stale' IS DISTINCT FROM to_jsonb(OLD) - 'stale' THEN RAISE EXCEPTION 'STATE_INVALID: audit sudah diputuskan'; END IF;
  IF OLD.status = 'ASKED' AND (NEW.status NOT IN ('ASKED','ACCEPTED','VIOLATION') OR (NEW.question, NEW.asked_by, NEW.asked_at) IS DISTINCT FROM (OLD.question, OLD.asked_by, OLD.asked_at)) THEN RAISE EXCEPTION 'STATE_INVALID: pertanyaan sudah dikirim'; END IF;
  IF OLD.explanation IS NOT NULL AND NEW.explanation IS DISTINCT FROM OLD.explanation THEN RAISE EXCEPTION 'STATE_INVALID: penjelasan driver tidak boleh diubah'; END IF;
  IF (OLD.status = 'ASKED' OR NEW.status NOT IN ('CLEAR','REVIEW')) AND to_jsonb(NEW) - human IS DISTINCT FROM to_jsonb(OLD) - human THEN RAISE EXCEPTION 'STATE_INVALID: angka audit tidak boleh diubah bersama keputusan'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR UPDATE ON ops.trip_audit FOR EACH ROW EXECUTE FUNCTION ops.trip_audit_guard();
CREATE FUNCTION ops.trip_audit_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ops.trip_audit WHERE trip_id = COALESCE(NEW.trip_id, OLD.trip_id) AND status NOT IN ('CLEAR','REVIEW')) THEN RAISE EXCEPTION 'STATE_INVALID: catatan audit sudah dipakai'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR UPDATE OR DELETE ON ops.trip_audit_event FOR EACH ROW EXECUTE FUNCTION ops.trip_audit_event_guard();
-- Foto KM yang datang belakangan membuat hitungannya diulang.
CREATE FUNCTION ops.odometer_stale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN UPDATE ops.trip_audit SET stale = true WHERE trip_id = NEW.trip_id AND status IN ('CLEAR','REVIEW'); RETURN NULL; END $$;
CREATE TRIGGER z_stale AFTER INSERT ON ops.odometer_reading FOR EACH ROW EXECUTE FUNCTION ops.odometer_stale();
-- Odometer bus baru naik setelah angkanya wajar atau diterima Auditor, supaya salah ketik tidak merusak umur komponen.
CREATE FUNCTION ops.odometer_apply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e ops.odometer_reading;
BEGIN
  IF NEW.status NOT IN ('CLEAR','ACCEPTED','VIOLATION') THEN RETURN NULL; END IF;
  SELECT * INTO e FROM ops.odometer_reading WHERE trip_id = NEW.trip_id AND vehicle_id = NEW.vehicle_id AND phase = 'END';
  IF NEW.confirmed_km IS NOT NULL THEN
    UPDATE fleet.vehicle v SET odometer_km = CASE WHEN EXISTS (SELECT 1 FROM ops.odometer_reading o WHERE o.vehicle_id = v.id AND o.at > NEW.end_at AND o.trip_id <> NEW.trip_id)
      OR EXISTS (SELECT 1 FROM maint.inspection i WHERE i.vehicle_id = v.id AND i.submitted_at > NEW.end_at) THEN GREATEST(v.odometer_km, NEW.confirmed_km) ELSE NEW.confirmed_km END WHERE v.id = NEW.vehicle_id;
  ELSIF NEW.status IN ('CLEAR','ACCEPTED') THEN UPDATE fleet.vehicle SET odometer_km = e.km WHERE id = NEW.vehicle_id AND odometer_km < e.km; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER z_odometer AFTER INSERT OR UPDATE ON ops.trip_audit FOR EACH ROW EXECUTE FUNCTION ops.odometer_apply();

-- ===== audit mendadak: dipilih sistem, bukan auditor =====
ALTER TABLE maint.audit_request ADD COLUMN surprise boolean NOT NULL DEFAULT false, ADD CONSTRAINT surprise_by_system CHECK (NOT surprise OR requested_by IS NULL);
CREATE FUNCTION maint.pick_surprise() RETURNS int LANGUAGE plpgsql AS $$
DECLARE b uuid; want int; got int; total int := 0; week timestamptz := date_trunc('week', now() AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'Asia/Jakarta';
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('damri.pick_surprise')) THEN RETURN 0; END IF;
  FOR b IN SELECT id FROM iam.branch WHERE active LOOP
    SELECT core.num('audit.surprise_per_week')::int - count(*) INTO want FROM maint.audit_request a JOIN fleet.vehicle v ON v.id = a.vehicle_id WHERE v.branch_id = b AND a.surprise AND a.requested_at >= week;
    CONTINUE WHEN want <= 0;
    -- Undian berbobot: makin tinggi risikonya makin mungkin terpilih, tetapi tidak bisa ditebak.
    INSERT INTO maint.audit_request (vehicle_id, reason, due_on, surprise) SELECT r.id, 'Audit mendadak', current_date + core.num('fleet.audit_due_days')::int, true
      FROM maint.v_vehicle_risk r JOIN fleet.vehicle v ON v.id = r.id WHERE v.branch_id = b AND v.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM maint.audit_request a WHERE a.vehicle_id = v.id AND (a.inspection_id IS NULL OR a.requested_at >= week))
      ORDER BY power(random(), 1.0 / GREATEST(1, r.score)) DESC LIMIT want ON CONFLICT (vehicle_id) WHERE inspection_id IS NULL DO NOTHING;
    GET DIAGNOSTICS got = ROW_COUNT; total := total + got;
  END LOOP;
  RETURN total;
END $$;

-- ===== penilaian kelaikan oleh Auditor =====
CREATE TABLE maint.fitness_verdict (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, inspection_id uuid NOT NULL REFERENCES maint.inspection, verdict text NOT NULL CHECK (verdict IN ('FIT','CONDITIONAL','UNFIT')),
  score int NOT NULL, grade text NOT NULL, note text NOT NULL CHECK (length(trim(note)) >= 5), valid_until date, decided_by uuid NOT NULL REFERENCES iam.app_user, decided_at timestamptz NOT NULL DEFAULT now(), CHECK ((verdict = 'UNFIT') = (valid_until IS NULL))
);
CREATE INDEX ON maint.fitness_verdict (vehicle_id, decided_at DESC);
-- Pemeriksaan auditor terbaru yang masih boleh dipakai menilai.
CREATE FUNCTION maint.fitness_basis(p_vehicle uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT i.id FROM maint.inspection i JOIN maint.checklist k ON k.id = i.checklist_id WHERE i.vehicle_id = p_vehicle AND k.kind IN ('WEEKLY','MONTHLY','AUDIT') AND i.submitted_at > now() - make_interval(days => core.num('audit.inspection_days')::int) ORDER BY i.submitted_at DESC LIMIT 1 $$;
-- Alasan bus belum boleh dinyatakan layak; kosong berarti boleh. Layak dengan catatan tetap ditolak bila bus terkunci atau ada temuan kritis.
CREATE FUNCTION maint.fitness_blockers(p_vehicle uuid, p_verdict text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_verdict = 'UNFIT' THEN '{}' ELSE array_remove(ARRAY[s.blocked_by,
    CASE WHEN EXISTS (SELECT 1 FROM maint.finding f WHERE f.vehicle_id = s.id AND f.severity = 'CRITICAL' AND f.status <> 'VERIFIED') THEN 'Masih ada temuan kritis yang belum disahkan' END,
    CASE WHEN p_verdict = 'FIT' AND s.critical_component_count > 0 THEN s.critical_component_count || ' komponen melewati batas aman' END,
    CASE WHEN p_verdict = 'FIT' AND s.below_safety_min THEN 'Nilai kelaikan di bawah ' || s.min_health_score END], NULL) END FROM maint.v_fleet_safety s WHERE s.id = p_vehicle $$;
CREATE FUNCTION maint.fitness_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.inspection_id := maint.fitness_basis(NEW.vehicle_id);
  IF NEW.inspection_id IS NULL THEN RAISE EXCEPTION 'FITNESS_NEEDS_AUDIT: bus belum diperiksa auditor'; END IF;
  IF cardinality(maint.fitness_blockers(NEW.vehicle_id, NEW.verdict)) > 0 THEN RAISE EXCEPTION 'FITNESS_NOT_MET: syarat layak belum terpenuhi'; END IF;
  SELECT health_score, safety_grade INTO NEW.score, NEW.grade FROM maint.v_fleet_safety WHERE id = NEW.vehicle_id;
  NEW.valid_until := CASE NEW.verdict WHEN 'FIT' THEN current_date + core.num('audit.fit_days')::int WHEN 'CONDITIONAL' THEN current_date + core.num('fleet.audit_due_days')::int END;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT ON maint.fitness_verdict FOR EACH ROW EXECUTE FUNCTION maint.fitness_guard();
CREATE TRIGGER a_ro BEFORE UPDATE OR DELETE ON maint.fitness_verdict FOR EACH ROW EXECUTE FUNCTION audit.readonly();
-- Tidak layak = pernyataan Auditor, jadi busnya langsung dikunci. Ini bukan kunci otomatis karena umur komponen.
CREATE FUNCTION maint.fitness_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO fleet.vehicle_hold (vehicle_id, source, reason, opened_by) VALUES (NEW.vehicle_id, 'MANUAL', 'Dinilai tidak layak: ' || NEW.note, NEW.decided_by); RETURN NULL; END $$;
CREATE TRIGGER b_hold AFTER INSERT ON maint.fitness_verdict FOR EACH ROW WHEN (NEW.verdict = 'UNFIT') EXECUTE FUNCTION maint.fitness_hold();
-- Penilaian gugur bila sesudahnya bus dikunci atau ada temuan kritis baru.
CREATE VIEW maint.v_fitness AS SELECT DISTINCT ON (f.vehicle_id) f.*, CASE WHEN f.verdict = 'UNFIT' THEN 'UNFIT' WHEN f.valid_until < current_date THEN 'EXPIRED'
    WHEN EXISTS (SELECT 1 FROM fleet.vehicle_hold h WHERE h.vehicle_id = f.vehicle_id AND h.opened_at > f.decided_at) OR EXISTS (SELECT 1 FROM maint.finding x WHERE x.vehicle_id = f.vehicle_id AND x.severity = 'CRITICAL' AND x.created_at > f.decided_at) THEN 'REVOKED' ELSE f.verdict END AS state
  FROM maint.fitness_verdict f ORDER BY f.vehicle_id, f.decided_at DESC;

DO $$ DECLARE x text; BEGIN
  FOREACH x IN ARRAY ARRAY['ops.odometer_reading','maint.fitness_verdict'] LOOP EXECUTE format('CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', x); END LOOP;
  FOR x IN SELECT code FROM iam.role LOOP IF iam.role_conflict(ARRAY[x]) IS NOT NULL THEN RAISE EXCEPTION 'peran % bentrok', x; END IF; END LOOP; END $$;
-- Hitungan sistem tidak memenuhi jejak audit; yang dicatat adalah tindakan orang.
CREATE TRIGGER zz_audit AFTER UPDATE ON ops.trip_audit FOR EACH ROW WHEN (NEW.status NOT IN ('CLEAR','REVIEW')) EXECUTE FUNCTION audit.capture('trip_id');
REVOKE ALL ON ops.odometer_reading, ops.trip_audit, ops.trip_audit_event, maint.fitness_verdict, maint.v_fitness FROM damri_app;
GRANT SELECT, INSERT ON ops.odometer_reading, maint.fitness_verdict TO damri_app;
GRANT SELECT, INSERT, UPDATE ON ops.trip_audit TO damri_app;
GRANT SELECT, INSERT, DELETE ON ops.trip_audit_event TO damri_app;
GRANT SELECT ON maint.v_fitness TO damri_app;
REVOKE UPDATE, DELETE ON ops.position_history, ops.position_history_default FROM damri_app;  -- jejak posisi adalah bukti
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ops, maint TO damri_app;
COMMIT;
