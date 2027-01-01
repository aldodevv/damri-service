-- Tindakan pada satu bus: servis, tidak beroperasi, kunci, pensiun, pindah cabang, kursi rusak, minta audit, ganti komponen, dan foto.
-- Kelaikan tetap satu pintu di fleet.block_reason. Migrasi ini hanya menambah alasan bus tidak boleh jalan, tidak menghapus yang lama.
BEGIN;
INSERT INTO iam.permission VALUES ('fleet.retire','Pensiunkan atau aktifkan lagi bus');
INSERT INTO iam.role_permission VALUES ('SUPER_ADMIN','fleet.retire');
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
  ('fleet.group_penalty', '{"componentCritical":40,"componentWarning":20,"componentMonitor":5,"findingCritical":40,"findingMinor":10}', 'Pengurang nilai 100 untuk tiap komponen atau temuan terbuka dalam satu kelompok', true),
  ('fleet.audit_due_days', '7', 'Batas waktu awal untuk permintaan audit (hari)', true);

-- ===== berhenti sementara: servis atau tidak beroperasi =====
ALTER TABLE maint.work_order ADD COLUMN plan_id uuid REFERENCES maint.service_plan;
CREATE TABLE fleet.vehicle_pause (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, kind text NOT NULL CHECK (kind IN ('SERVICE','PARKED')),
  reason text NOT NULL CHECK (length(trim(reason)) >= 5), until date, work_order_id uuid REFERENCES maint.work_order,
  opened_at timestamptz NOT NULL DEFAULT now(), opened_by uuid NOT NULL REFERENCES iam.app_user, closed_at timestamptz, closed_by uuid REFERENCES iam.app_user,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL)), CHECK ((kind = 'SERVICE') = (work_order_id IS NOT NULL))
);
CREATE UNIQUE INDEX vehicle_pause_one_open ON fleet.vehicle_pause (vehicle_id) WHERE closed_at IS NULL;
CREATE FUNCTION fleet.pause_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.closed_at IS NOT NULL OR to_jsonb(NEW) - 'closed_at' - 'closed_by' IS DISTINCT FROM to_jsonb(OLD) - 'closed_at' - 'closed_by' THEN RAISE EXCEPTION 'STATE_INVALID: catatan berhenti tidak boleh diubah'; END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM fleet.vehicle WHERE id = NEW.vehicle_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STATE_INVALID: bus sudah pensiun'; END IF;
  IF EXISTS (SELECT 1 FROM ops.trip WHERE vehicle_id = NEW.vehicle_id AND status IN ('BOARDING','DEPARTED')) THEN RAISE EXCEPTION 'VEHICLE_IN_USE: bus sedang jalan'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR UPDATE ON fleet.vehicle_pause FOR EACH ROW EXECUTE FUNCTION fleet.pause_guard();

-- Alasan lama tidak berubah. Berhenti dengan tanggal selesai hanya menutup sampai tanggal itu, tetapi bus yang belum dinyatakan selesai tetap tertutup hari ini.
CREATE OR REPLACE FUNCTION fleet.block_reason(v uuid, on_date date) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN (SELECT status FROM fleet.vehicle WHERE id = v) <> 'ACTIVE' THEN 'Bus sudah tidak aktif'
    WHEN EXISTS (SELECT 1 FROM fleet.vehicle_hold WHERE vehicle_id = v AND released_at IS NULL)
      THEN 'Bus terkunci: ' || (SELECT reason FROM fleet.vehicle_hold WHERE vehicle_id = v AND released_at IS NULL ORDER BY opened_at LIMIT 1)
    WHEN EXISTS (SELECT 1 FROM fleet.vehicle_pause p WHERE p.vehicle_id = v AND p.closed_at IS NULL AND (p.until IS NULL OR on_date <= GREATEST(p.until, current_date)))
      THEN (SELECT CASE kind WHEN 'SERVICE' THEN 'Sedang servis: ' ELSE 'Tidak beroperasi: ' END || reason FROM fleet.vehicle_pause WHERE vehicle_id = v AND closed_at IS NULL)
    ELSE (SELECT 'Dokumen tidak berlaku: ' || string_agg(CASE k WHEN 'BLUE' THEN 'Uji berkala' WHEN 'KPS' THEN 'Kartu Pengawasan' WHEN 'INSURANCE' THEN 'Asuransi' ELSE k END, ', ' ORDER BY k)
          FROM (SELECT jsonb_array_elements_text(value) AS k FROM core.setting WHERE key = 'fleet.required_documents') r
          WHERE NOT EXISTS (SELECT 1 FROM fleet.vehicle_document d
            WHERE d.vehicle_id = v AND d.kind = r.k AND on_date BETWEEN d.issued_on AND d.expires_on))
  END $$;

-- ===== pensiun dan pindah cabang: hanya bila tidak ada tugas tersisa =====
CREATE FUNCTION fleet.vehicle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'ACTIVE') OR NEW.branch_id IS DISTINCT FROM OLD.branch_id THEN
    IF EXISTS (SELECT 1 FROM ops.trip WHERE vehicle_id = NEW.id AND status IN ('SCHEDULED','BOARDING','DEPARTED') AND arrive_at + make_interval(mins => delay_min) > now())
      OR EXISTS (SELECT 1 FROM fleet.vehicle_assignment WHERE vehicle_id = NEW.id AND trip_id IS NULL AND upper(during) > now()) THEN RAISE EXCEPTION 'VEHICLE_IN_USE: bus masih punya tugas'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE UPDATE ON fleet.vehicle FOR EACH ROW EXECUTE FUNCTION fleet.vehicle_guard();

-- ===== kursi rusak: tidak boleh menutup kursi yang sudah dibeli =====
CREATE FUNCTION fleet.seat_block_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id JOIN fleet.seat_layout_cell c ON c.layout_id = y.layout_id AND c.seat_no = NEW.seat_no WHERE v.id = NEW.vehicle_id) THEN RAISE EXCEPTION 'SEAT_INVALID: kursi tidak ada di bus ini'; END IF;
  -- Kunci perjalanannya dulu supaya tidak balapan dengan pembeli.
  PERFORM 1 FROM ops.trip WHERE vehicle_id = NEW.vehicle_id AND status IN ('SCHEDULED','BOARDING') ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM ops.trip t JOIN sales.ticket k ON k.trip_id = t.id WHERE t.vehicle_id = NEW.vehicle_id AND t.status IN ('SCHEDULED','BOARDING') AND k.seat_no = NEW.seat_no AND k.status IN ('HELD','ISSUED','BOARDED')) THEN RAISE EXCEPTION 'SEAT_SOLD: kursi sudah dibeli'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT ON fleet.seat_block FOR EACH ROW EXECUTE FUNCTION fleet.seat_block_guard();

-- ===== temuan: kelompok komponen, pelapor, dan kunci otomatis =====
CREATE FUNCTION maint.component_category(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN t IS NULL THEN 'OTHER' WHEN t ~* 'lampu|listrik|\maki\M|gps' THEN 'ELECTRICAL' WHEN t ~* '\moli\M|mesin|emisi|radiator' THEN 'ENGINE' WHEN t ~* '\mrem\M|pengereman' THEN 'BRAKE' WHEN t ~* '\mban\M|\mroda\M' THEN 'TIRE'
    WHEN t ~* 'setir|kemudi' THEN 'STEERING' WHEN t ~* 'suspensi|shockbreaker|balon udara' THEN 'SUSPENSION' WHEN t ~* 'darurat|apar|p3k|sabuk|keselamatan' THEN 'SAFETY' WHEN t ~* 'bodi|kaca|wiper|rangka|kabin|toilet|\mac\M' THEN 'BODY' ELSE 'OTHER' END $$;
ALTER TABLE maint.finding ADD COLUMN category text CHECK (category IN ('TIRE','BRAKE','ENGINE','SUSPENSION','ELECTRICAL','SAFETY','BODY','STEERING','OTHER')), ADD COLUMN reported_by uuid REFERENCES iam.app_user;
CREATE FUNCTION maint.finding_category() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.category := COALESCE(NEW.category, maint.component_category(COALESCE(NEW.subsystem, (SELECT label FROM maint.checklist_item WHERE id = NEW.item_id)))); RETURN NEW; END $$;
CREATE TRIGGER a_category BEFORE INSERT ON maint.finding FOR EACH ROW EXECUTE FUNCTION maint.finding_category();
UPDATE maint.finding f SET category = maint.component_category(COALESCE(f.subsystem, (SELECT label FROM maint.checklist_item WHERE id = f.item_id)));
ALTER TABLE maint.finding ALTER COLUMN category SET NOT NULL;

-- Temuan kritis yang dicatat langsung oleh auditor mengunci bus, sama seperti lewat checklist.
ALTER TABLE fleet.vehicle_hold ADD COLUMN finding_id uuid REFERENCES maint.finding;
CREATE FUNCTION maint.finding_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO fleet.vehicle_hold (vehicle_id, source, finding_id, reason, opened_by) VALUES (NEW.vehicle_id, 'MANUAL', NEW.id, NEW.description, NEW.reported_by);
  RETURN NULL;
END $$;
CREATE TRIGGER c_hold AFTER INSERT ON maint.finding FOR EACH ROW WHEN (NEW.severity = 'CRITICAL' AND NEW.inspection_id IS NULL AND NEW.reported_by IS NOT NULL) EXECUTE FUNCTION maint.finding_hold();
CREATE OR REPLACE FUNCTION fleet.hold_release_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.released_at IS NOT NULL AND OLD.released_at IS NULL AND EXISTS (SELECT 1 FROM maint.finding
    WHERE (inspection_id = NEW.inspection_id OR id = NEW.finding_id) AND severity = 'CRITICAL' AND status <> 'VERIFIED') THEN
  RAISE EXCEPTION 'HOLD_NOT_CLEARED: temuan kritis belum disahkan'; END IF; RETURN NEW; END $$;

-- ===== ganti komponen: yang lama tetap tersimpan =====
CREATE TABLE fleet.component_replacement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), component_id uuid NOT NULL REFERENCES fleet.vehicle_component, vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  old_brand text NOT NULL, old_part_number text NOT NULL, old_installed_on date NOT NULL, old_used_km int NOT NULL, old_measured numeric(8,2),
  new_brand text NOT NULL, new_part_number text NOT NULL, odometer_km int NOT NULL, cost bigint NOT NULL CHECK (cost >= 0), note text NOT NULL,
  by_user uuid NOT NULL REFERENCES iam.app_user, at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON fleet.component_replacement (vehicle_id, at DESC);
CREATE FUNCTION fleet.replace_component(p_component uuid, p_brand text, p_part text, p_measured numeric, p_cost bigint, p_note text, p_user uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE c fleet.vehicle_component; km int; r uuid;
BEGIN
  SELECT * INTO c FROM fleet.vehicle_component WHERE id = p_component FOR UPDATE;
  IF c.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: komponen tidak ada'; END IF;
  -- Barang baru tidak mungkin sudah di bawah batas aman, dan ukuran wajib diisi bila komponennya diukur.
  IF c.min_safe_value IS NOT NULL AND (p_measured IS NULL OR p_measured < c.min_safe_value) THEN RAISE EXCEPTION 'MEASURE_INVALID: ukuran di bawah batas aman'; END IF;
  SELECT odometer_km INTO km FROM fleet.vehicle WHERE id = c.vehicle_id;
  INSERT INTO fleet.component_replacement (component_id, vehicle_id, old_brand, old_part_number, old_installed_on, old_used_km, old_measured, new_brand, new_part_number, odometer_km, cost, note, by_user)
    VALUES (c.id, c.vehicle_id, c.brand, c.part_number, c.installed_on, GREATEST(0, km - c.installed_km), c.measured_value, p_brand, p_part, km, p_cost, p_note, p_user) RETURNING id INTO r;
  UPDATE fleet.vehicle_component SET brand = p_brand, part_number = p_part, installed_on = current_date, installed_km = km, measured_value = CASE WHEN measured_unit IS NULL THEN NULL ELSE p_measured END,
    retread_count = 0, condition_status = 'GOOD', notes = p_note, updated_at = now() WHERE id = c.id;
  RETURN r;
END $$;

-- ===== permintaan audit: tertutup sendiri saat auditor mengirim pemeriksaannya =====
CREATE TABLE maint.audit_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, reason text NOT NULL, due_on date NOT NULL,
  requested_by uuid NOT NULL REFERENCES iam.app_user, requested_at timestamptz NOT NULL DEFAULT now(), inspection_id uuid REFERENCES maint.inspection
);
CREATE UNIQUE INDEX audit_request_one_open ON maint.audit_request (vehicle_id) WHERE inspection_id IS NULL;
CREATE FUNCTION maint.audit_request_close() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE maint.audit_request SET inspection_id = NEW.id WHERE vehicle_id = NEW.vehicle_id AND inspection_id IS NULL
    AND EXISTS (SELECT 1 FROM maint.checklist WHERE id = NEW.checklist_id AND kind NOT IN ('PRE_TRIP','CLEANING'));
  RETURN NULL;
END $$;
CREATE TRIGGER z_audit_request AFTER UPDATE OF submitted_at ON maint.inspection FOR EACH ROW WHEN (OLD.submitted_at IS NULL AND NEW.submitted_at IS NOT NULL) EXECUTE FUNCTION maint.audit_request_close();

-- ===== riwayat tindakan dan foto bus =====
CREATE TABLE fleet.vehicle_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, kind text NOT NULL, detail text NOT NULL, reason text NOT NULL,
  by_user uuid NOT NULL REFERENCES iam.app_user, at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON fleet.vehicle_event (vehicle_id, at DESC);
CREATE TABLE fleet.vehicle_photo (
  id uuid PRIMARY KEY, vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, content_type text NOT NULL CHECK (content_type IN ('image/jpeg','image/png')),
  body_enc bytea NOT NULL CHECK (octet_length(body_enc) <= 6000000), sha384 text NOT NULL, bytes int NOT NULL CHECK (bytes BETWEEN 1 AND 3000000),
  uploaded_by uuid NOT NULL REFERENCES iam.app_user, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON fleet.vehicle_photo (vehicle_id, created_at DESC);

-- ===== status dan nilai per kelompok =====
CREATE VIEW fleet.v_vehicle_state AS
SELECT v.id, CASE WHEN v.status <> 'ACTIVE' THEN 'RETIRED'
    WHEN EXISTS (SELECT 1 FROM fleet.vehicle_hold h WHERE h.vehicle_id = v.id AND h.released_at IS NULL) THEN 'LOCKED'
    WHEN EXISTS (SELECT 1 FROM ops.trip t WHERE t.vehicle_id = v.id AND t.status IN ('BOARDING','DEPARTED')) THEN 'RUNNING'
    WHEN p.kind = 'SERVICE' THEN 'SERVICE' WHEN p.kind = 'PARKED' THEN 'PARKED'
    WHEN fleet.block_reason(v.id, current_date) IS NOT NULL THEN 'LOCKED' ELSE 'READY' END AS state
FROM fleet.vehicle v LEFT JOIN fleet.vehicle_pause p ON p.vehicle_id = v.id AND p.closed_at IS NULL;

CREATE FUNCTION fleet.group_of(category text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN category IN ('SUSPENSION','STEERING') THEN 'CHASSIS' ELSE category END $$;
CREATE VIEW fleet.v_vehicle_group AS
WITH w AS (SELECT value AS p FROM core.setting WHERE key = 'fleet.group_penalty'),
c AS (SELECT vehicle_id, fleet.group_of(category) AS grp, count(*)::int AS components, (count(*) FILTER (WHERE effective_status = 'CRITICAL'))::int AS critical, (count(*) FILTER (WHERE effective_status = 'WARNING'))::int AS warning, (count(*) FILTER (WHERE effective_status = 'MONITOR'))::int AS monitor FROM fleet.v_vehicle_component GROUP BY 1, 2),
f AS (SELECT vehicle_id, fleet.group_of(category) AS grp, (count(*) FILTER (WHERE status <> 'VERIFIED'))::int AS open_findings, (count(*) FILTER (WHERE status <> 'VERIFIED' AND severity = 'CRITICAL'))::int AS open_critical, count(*)::int AS findings FROM maint.finding GROUP BY 1, 2),
j AS (SELECT v.id AS vehicle_id, g.grp, g.seq, COALESCE(c.components, 0) AS components, COALESCE(c.critical, 0) AS critical, COALESCE(c.warning, 0) AS warning, COALESCE(c.monitor, 0) AS monitor, COALESCE(f.open_findings, 0) AS open_findings, COALESCE(f.open_critical, 0) AS open_critical, COALESCE(f.findings, 0) AS findings
  FROM fleet.vehicle v CROSS JOIN (VALUES ('TIRE',1),('BRAKE',2),('ENGINE',3),('CHASSIS',4),('ELECTRICAL',5),('SAFETY',6),('BODY',7),('OTHER',8)) g(grp, seq) LEFT JOIN c ON c.vehicle_id = v.id AND c.grp = g.grp LEFT JOIN f ON f.vehicle_id = v.id AND f.grp = g.grp)
SELECT j.*, CASE WHEN components + findings = 0 THEN NULL ELSE GREATEST(0, 100 - critical * (p ->> 'componentCritical')::int - warning * (p ->> 'componentWarning')::int - monitor * (p ->> 'componentMonitor')::int
    - open_critical * (p ->> 'findingCritical')::int - (open_findings - open_critical) * (p ->> 'findingMinor')::int) END AS score,
  CASE WHEN components + findings = 0 THEN 'NONE' WHEN critical + open_critical > 0 THEN 'BAD' WHEN warning + open_findings > 0 THEN 'WARN' ELSE 'OK' END AS state
FROM j CROSS JOIN w;

DO $$ DECLARE x text; BEGIN
  FOREACH x IN ARRAY ARRAY['fleet.vehicle_pause','fleet.component_replacement','maint.audit_request'] LOOP
    EXECUTE format('CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', x); END LOOP;
  FOREACH x IN ARRAY ARRAY['fleet.vehicle_event','fleet.vehicle_photo','fleet.component_replacement'] LOOP
    EXECUTE format('CREATE TRIGGER a_ro BEFORE UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.readonly()', x); END LOOP; END $$;
REVOKE ALL ON fleet.vehicle_pause, fleet.component_replacement, maint.audit_request, fleet.vehicle_event, fleet.vehicle_photo FROM damri_app;
GRANT SELECT, INSERT, UPDATE ON fleet.vehicle_pause, maint.audit_request TO damri_app;
GRANT SELECT, INSERT ON fleet.component_replacement, fleet.vehicle_event, fleet.vehicle_photo TO damri_app;
GRANT SELECT ON fleet.v_vehicle_state, fleet.v_vehicle_group TO damri_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA fleet TO damri_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA fleet, maint TO damri_app;
COMMIT;
