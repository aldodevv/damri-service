-- Empat peran: Super Admin, Admin, Auditor, Driver. Keputusan pemilik proyek 29 Desember 2026:
-- satu Super Admin boleh mengajukan DAN mengesahkan sendiri. Semua tindakannya tetap tercatat di audit.log.
BEGIN;
-- ===== peran =====
ALTER TABLE iam.role ADD COLUMN retired boolean NOT NULL DEFAULT false, ADD COLUMN self_approve boolean NOT NULL DEFAULT false;
INSERT INTO iam.role (code, name, mfa_required, tier, self_approve) VALUES ('SUPER_ADMIN','Super Admin',true,'SUPER_ADMIN',true), ('ADMIN','Admin',true,'ADMIN',false);
UPDATE iam.role SET name = CASE code WHEN 'DRIVER' THEN 'Driver' ELSE 'Auditor' END WHERE code IN ('DRIVER','AUDITOR');
UPDATE iam.role SET retired = true, requires_approval = false WHERE code NOT IN ('SUPER_ADMIN','ADMIN','AUDITOR','DRIVER');

INSERT INTO iam.permission VALUES ('driver.read','Lihat data driver'),('driver.manage','Kelola data driver');

-- Pengajuan akun dua orang tidak dipakai lagi; riwayatnya disimpan.
UPDATE iam.user_change_request SET status = 'CANCELLED' WHERE status = 'REQUESTED';
REVOKE INSERT, UPDATE ON iam.user_change_request FROM damri_app;

-- Hanya padanan yang tidak menambah wewenang keuangan yang dipindahkan otomatis. Peran lama lain kehilangan akses
-- sampai Super Admin memberi peran baru.
INSERT INTO iam.user_role (user_id, role_code, branch_id) SELECT user_id, CASE role_code WHEN 'IT_ADMIN' THEN 'SUPER_ADMIN' ELSE 'ADMIN' END, CASE WHEN role_code <> 'IT_ADMIN' THEN branch_id END
  FROM iam.user_role WHERE role_code IN ('IT_ADMIN','CONTROL','BRANCH_HEAD') ON CONFLICT DO NOTHING;
DELETE FROM iam.user_role WHERE role_code IN (SELECT code FROM iam.role WHERE retired);

-- Pemisahan tugas tetap berlaku, kecuali untuk akun yang hanya berperan Super Admin.
CREATE OR REPLACE FUNCTION iam.role_conflict(p_roles text[]) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT c.reason FROM iam.duty_conflict c WHERE EXISTS (SELECT 1 FROM iam.role WHERE code = ANY (p_roles) AND NOT self_approve)
    AND EXISTS (SELECT 1 FROM iam.role_permission WHERE role_code = ANY (p_roles) AND permission_code = c.a)
    AND EXISTS (SELECT 1 FROM iam.role_permission WHERE role_code = ANY (p_roles) AND permission_code = c.b) ORDER BY 1 LIMIT 1 $$;

DELETE FROM iam.role_permission;
-- Mengesahkan perbaikan dan membuka kunci keselamatan hanya milik Auditor.
INSERT INTO iam.role_permission SELECT 'SUPER_ADMIN', code FROM iam.permission WHERE code NOT IN ('finding.verify','hold.release');
INSERT INTO iam.role_permission SELECT r, p FROM (VALUES
 ('ADMIN','report.read,report.export,map.read,trip.read,trip.assign,trip.operate,trip.cancel,fleet.read,fleet.write,driver.read,driver.manage,inspection.read,workorder.write,workorder.manage,incident.report,incident.manage,'
   || 'ticket.sell,ticket.scan,ticket.read,refund.request,price.draft,promo.write,content.write,complaint.manage,charter.manage,cargo.write'),
 ('AUDITOR','map.read,trip.read,fleet.read,driver.read,inspection.submit,inspection.read,finding.verify,hold.release,report.export'),
 ('DRIVER','inspection.submit,incident.report,trip.operate,ticket.scan')) v(r, ps), unnest(string_to_array(ps, ',')) p;

INSERT INTO iam.duty_conflict VALUES ('workorder.write','finding.verify','Yang memperbaiki tidak boleh mengesahkan'), ('trip.operate','hold.release','Yang menjalankan bus tidak boleh membuka kuncinya');
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT code, iam.role_conflict(ARRAY[code]) AS why FROM iam.role LOOP IF r.why IS NOT NULL THEN RAISE EXCEPTION 'peran % bentrok: %', r.code, r.why; END IF; END LOOP; END $$;

-- Seed dan migrasi tidak punya pelaku, jadi tidak lewat pintu ini.
CREATE FUNCTION iam.retired_role_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NULLIF(current_setting('app.user_id', true), '') IS NOT NULL AND (SELECT retired FROM iam.role WHERE code = NEW.role_code) THEN RAISE EXCEPTION 'ROLE_RETIRED: peran lama tidak dipakai lagi'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER c_retired BEFORE INSERT ON iam.user_role FOR EACH ROW EXECUTE FUNCTION iam.retired_role_guard();

-- ===== mengesahkan pengajuan sendiri: hanya Super Admin =====
DO $$ DECLARE x record; n int := 0; BEGIN
  FOR x IN SELECT conrelid::regclass AS t, conname FROM pg_constraint WHERE contype = 'c' AND pg_get_constraintdef(oid) ~ 'approved_by <> (created_by|cashier_id|requested_by)'
      AND conrelid IN ('pricing.fare'::regclass, 'pricing.rule'::regclass, 'sales.cash_session'::regclass, 'sales.refund'::regclass, 'charter.quote'::regclass, 'core.setting_change_request'::regclass) LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', x.t, x.conname); n := n + 1; END LOOP;
  IF n <> 6 THEN RAISE EXCEPTION 'aturan dua orang: ditemukan %, seharusnya 6', n; END IF; END $$;
CREATE FUNCTION iam.may_self_approve(p_user uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM iam.app_user u JOIN iam.user_role r ON r.user_id = u.id JOIN iam.role x ON x.code = r.role_code WHERE u.id = p_user AND u.status = 'ACTIVE' AND x.self_approve) $$;
CREATE FUNCTION iam.two_people() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.approved_by IS NOT NULL AND NEW.approved_by::text = to_jsonb(NEW) ->> TG_ARGV[0] AND (TG_OP = 'INSERT' OR NEW.approved_by IS DISTINCT FROM OLD.approved_by)
    AND NOT iam.may_self_approve(NEW.approved_by) THEN RAISE EXCEPTION 'SELF_APPROVAL: harus disahkan orang lain'; END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE x text[]; BEGIN
  FOREACH x SLICE 1 IN ARRAY ARRAY[['pricing.fare','created_by'],['pricing.rule','created_by'],['sales.cash_session','cashier_id'],['sales.refund','requested_by'],['charter.quote','created_by'],['core.setting_change_request','requested_by']] LOOP
    EXECUTE format('CREATE TRIGGER a_two_people BEFORE INSERT OR UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION iam.two_people(%L)', x[1], x[2]); END LOOP; END $$;

-- ===== driver =====
ALTER TABLE ops.crew ADD COLUMN default_vehicle_id uuid REFERENCES fleet.vehicle;
CREATE INDEX ON ops.crew (branch_id) WHERE kind = 'DRIVER';
CREATE UNIQUE INDEX trip_one_driver ON ops.trip_crew (trip_id) WHERE active AND duty = 'DRIVER';
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON ops.crew FOR EACH ROW EXECUTE FUNCTION audit.capture();

-- Alasan driver tidak bisa bertugas di rentang waktu itu. NULL = bisa.
CREATE FUNCTION ops.driver_block(p_crew uuid, p_from timestamptz, p_to timestamptz, p_except uuid DEFAULT NULL) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN c.kind <> 'DRIVER' THEN 'Bukan driver' WHEN NOT c.active THEN 'Tidak bertugas' WHEN u.status <> 'ACTIVE' THEN 'Akun dinonaktifkan'
    WHEN c.licence_expires_on < (p_to AT TIME ZONE b.timezone)::date THEN 'SIM habis ' || to_char(c.licence_expires_on, 'DD-MM-YYYY')
    ELSE (SELECT 'Bertugas di ' || t.code FROM ops.trip_crew x JOIN ops.trip t ON t.id = x.trip_id WHERE x.crew_id = c.id AND x.active AND x.trip_id IS DISTINCT FROM p_except AND x.during && tstzrange(p_from, p_to) ORDER BY t.depart_at LIMIT 1) END
  FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id JOIN iam.branch b ON b.id = c.branch_id WHERE c.id = p_crew $$;
-- Jam mengemudi pada satu hari dinas.
CREATE FUNCTION ops.driver_hours(p_crew uuid, p_day date, p_except uuid DEFAULT NULL) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE(round(sum(extract(epoch FROM t.arrive_at - t.depart_at)) / 3600, 1), 0) FROM ops.trip_crew x JOIN ops.trip t ON t.id = x.trip_id
  WHERE x.crew_id = p_crew AND x.active AND x.duty IN ('DRIVER','CO_DRIVER') AND t.service_date = p_day AND x.trip_id IS DISTINCT FROM p_except $$;
-- Bentrok jadwal sudah ditolak oleh EXCLUDE di ops.trip_crew; SIM dan status dijaga di sini.
CREATE FUNCTION ops.driver_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c ops.crew; t ops.trip; tz text;
BEGIN
  SELECT * INTO c FROM ops.crew WHERE id = NEW.crew_id FOR SHARE; SELECT * INTO t FROM ops.trip WHERE id = NEW.trip_id; SELECT timezone INTO tz FROM iam.branch WHERE id = c.branch_id;
  IF c.kind <> 'DRIVER' OR NOT c.active OR c.licence_expires_on < (t.arrive_at AT TIME ZONE tz)::date OR NOT EXISTS (SELECT 1 FROM iam.app_user WHERE id = c.user_id AND status = 'ACTIVE') THEN
    RAISE EXCEPTION 'DRIVER_NOT_READY: SIM, status, atau akun driver tidak berlaku'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_driver BEFORE INSERT ON ops.trip_crew FOR EACH ROW WHEN (NEW.duty IN ('DRIVER','CO_DRIVER')) EXECUTE FUNCTION ops.driver_guard();
-- Driver yang masih punya tugas tidak bisa dihentikan diam-diam.
CREATE FUNCTION ops.crew_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.active AND NOT NEW.active AND EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.trip t ON t.id = x.trip_id WHERE x.crew_id = NEW.id AND x.active AND t.status IN ('SCHEDULED','BOARDING','DEPARTED')) THEN
    RAISE EXCEPTION 'DRIVER_ASSIGNED: driver masih punya tugas'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE UPDATE ON ops.crew FOR EACH ROW EXECUTE FUNCTION ops.crew_guard();
INSERT INTO core.setting (key, value, description, is_assumption) VALUES ('driver.licence_warn_days', '30', 'Peringatan SIM akan habis (hari)', true);
REVOKE DELETE ON ops.crew FROM damri_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA iam, ops TO damri_app;
COMMIT;
