-- Tata kelola v2: tingkat peran, persetujuan dua orang, catatan ekspor, transaksi, pengaduan, dan sewa.
BEGIN;
-- ===== tingkat peran =====
ALTER TABLE iam.role ADD COLUMN tier text CHECK (tier IN ('OPERATOR','ADMIN','MANAGER','SUPER_ADMIN')), ADD COLUMN requires_approval boolean NOT NULL DEFAULT false;
UPDATE iam.role SET tier = CASE WHEN code IN ('CASHIER','DISPATCHER','DRIVER','ATTENDANT','MECHANIC','CLEANER','CARGO') THEN 'OPERATOR' WHEN code IN ('COMMERCIAL','CS') THEN 'ADMIN'
  WHEN code IN ('EXECUTIVE','CONTROL','COMMERCIAL_HEAD','BRANCH_HEAD','WORKSHOP_HEAD','AUDITOR','FINANCE') THEN 'MANAGER' WHEN code = 'IT_ADMIN' THEN 'SUPER_ADMIN' END,
  requires_approval = code IN ('FINANCE','IT_ADMIN','EXECUTIVE','COMMERCIAL_HEAD','WORKSHOP_HEAD','BRANCH_HEAD');
ALTER TABLE iam.role ALTER COLUMN tier SET NOT NULL;

INSERT INTO iam.permission VALUES
 ('transaction.read','Lihat ringkasan transaksi'),('report.export','Ekspor laporan'),('user.approve','Setujui perubahan akun sensitif'),
 ('setting.approve','Setujui perubahan pengaturan'),('complaint.escalate','Tangani pengaduan yang dieskalasi'),('charter.approve','Setujui penawaran sewa');
INSERT INTO iam.role_permission SELECT r, p FROM (VALUES
 ('EXECUTIVE','transaction.read,report.export,user.approve,setting.approve'),('FINANCE','transaction.read,report.export'),
 ('BRANCH_HEAD','transaction.read,report.export,complaint.escalate'),('COMMERCIAL_HEAD','transaction.read,report.export,complaint.escalate,charter.approve'),
 ('WORKSHOP_HEAD','report.export'),('AUDITOR','report.export')) v(r, ps), unnest(string_to_array(ps, ',')) p;
DELETE FROM iam.role_permission WHERE role_code = 'COMMERCIAL_HEAD' AND permission_code = 'charter.manage';

INSERT INTO iam.duty_conflict VALUES
 ('user.manage','hold.release','Admin sistem tidak membuka kunci bus'),('user.manage','refund.request','Admin sistem tidak memegang uang'),
 ('user.manage','user.approve','Pengaju dan penyetuju akun harus berbeda orang'),('setting.write','setting.approve','Pengaju dan penyetuju pengaturan harus berbeda orang'),
 ('charter.manage','charter.approve','Pembuat dan penyetuju penawaran harus berbeda orang'),('user.manage','charter.approve','Admin sistem tidak menentukan harga'),
 ('user.manage','price.draft','Admin sistem tidak menentukan harga'),('user.manage','finding.verify','Admin sistem tidak mengesahkan kelaikan bus');
REVOKE INSERT, UPDATE, DELETE ON iam.role, iam.permission, iam.role_permission FROM damri_app;

-- Dijaga di sini juga, supaya API yang keliru tetap ditolak.
CREATE FUNCTION iam.user_role_duty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE why text;
BEGIN
  why := iam.role_conflict(ARRAY(SELECT role_code FROM iam.user_role WHERE user_id = NEW.user_id));
  IF why IS NOT NULL THEN RAISE EXCEPTION 'ROLE_CONFLICT: %', why; END IF; RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER z_duty AFTER INSERT OR UPDATE ON iam.user_role DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION iam.user_role_duty();
CREATE FUNCTION iam.role_permission_duty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE why text;
BEGIN
  why := iam.role_conflict(ARRAY[NEW.role_code]);
  IF why IS NOT NULL THEN RAISE EXCEPTION 'ROLE_CONFLICT: %', why; END IF; RETURN NULL;
END $$;
CREATE TRIGGER z_duty AFTER INSERT OR UPDATE ON iam.role_permission FOR EACH ROW EXECUTE FUNCTION iam.role_permission_duty();
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT code, iam.role_conflict(ARRAY[code]) AS why FROM iam.role LOOP IF r.why IS NOT NULL THEN RAISE EXCEPTION 'peran % bentrok: %', r.code, r.why; END IF; END LOOP; END $$;

-- ===== persetujuan dua orang =====
INSERT INTO core.setting (key, value, description, is_assumption) VALUES ('approval.expiry_hours', '72', 'Masa berlaku pengajuan akun dan pengaturan', true);
CREATE FUNCTION iam.has_permission(p_user uuid, p_code text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM iam.app_user u JOIN iam.user_role r ON r.user_id = u.id JOIN iam.role_permission p ON p.role_code = r.role_code WHERE u.id = p_user AND u.status = 'ACTIVE' AND p.permission_code = p_code) $$;
CREATE FUNCTION iam.is_sensitive(p_user uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM iam.user_role r JOIN iam.role x ON x.code = r.role_code WHERE r.user_id = p_user AND x.requires_approval) $$;

CREATE TABLE iam.user_change_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL CHECK (kind IN ('CREATE','ROLES','PASSWORD','MFA','ACTIVATE')),
  target_id uuid REFERENCES iam.app_user, payload jsonb NOT NULL DEFAULT '{}', reason text NOT NULL CHECK (length(btrim(reason)) >= 5),
  status text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','APPROVED','REJECTED','CANCELLED')),
  requested_by uuid NOT NULL REFERENCES iam.app_user, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid REFERENCES iam.app_user, decided_at timestamptz, decision_note text, applied_at timestamptz,
  CONSTRAINT user_change_two_people CHECK (approved_by <> requested_by), CONSTRAINT user_change_not_self CHECK (approved_by <> target_id AND requested_by <> target_id),
  CHECK (kind = 'CREATE' OR target_id IS NOT NULL), CHECK ((status IN ('APPROVED','REJECTED')) = (approved_by IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR decision_note IS NOT NULL), CHECK (applied_at IS NULL OR status = 'APPROVED')
);
CREATE UNIQUE INDEX user_change_one_open ON iam.user_change_request (target_id, kind) WHERE status = 'REQUESTED';
CREATE INDEX ON iam.user_change_request (status, created_at DESC);

CREATE TABLE core.setting_change_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), key text NOT NULL REFERENCES core.setting, old_value jsonb NOT NULL DEFAULT 'null', new_value jsonb NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) >= 5), status text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','APPROVED','REJECTED','CANCELLED')),
  requested_by uuid NOT NULL REFERENCES iam.app_user, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid REFERENCES iam.app_user, decided_at timestamptz, decision_note text,
  CONSTRAINT setting_change_two_people CHECK (approved_by <> requested_by), CHECK ((status IN ('APPROVED','REJECTED')) = (approved_by IS NOT NULL)), CHECK (status <> 'REJECTED' OR decision_note IS NOT NULL)
);
CREATE UNIQUE INDEX setting_change_one_open ON core.setting_change_request (key) WHERE status = 'REQUESTED';

INSERT INTO core.state_transition VALUES ('change','REQUESTED','APPROVED'),('change','REQUESTED','REJECTED'),('change','REQUESTED','CANCELLED'),
 ('complaint','NEW','IN_PROGRESS'),('complaint','NEW','WAITING_CUSTOMER'),('complaint','NEW','RESOLVED'),('complaint','IN_PROGRESS','WAITING_CUSTOMER'),('complaint','WAITING_CUSTOMER','IN_PROGRESS'),
 ('complaint','IN_PROGRESS','RESOLVED'),('complaint','WAITING_CUSTOMER','RESOLVED'),('complaint','RESOLVED','CLOSED'),('complaint','RESOLVED','IN_PROGRESS'),
 ('charter_quote','PENDING','APPROVED'),('charter_quote','PENDING','REJECTED');

CREATE FUNCTION core.change_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o jsonb; n jsonb; free text[] := ARRAY['status','approved_by','decided_at','decision_note','applied_at'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'REQUESTED' OR NEW.approved_by IS NOT NULL THEN RAISE EXCEPTION 'STATE_INVALID: pengajuan selalu mulai dari menunggu'; END IF;
    NEW.created_at := now(); NEW.expires_at := now() + make_interval(hours => core.num('approval.expiry_hours')::int); RETURN NEW;
  END IF;
  -- target_id hanya boleh diisi sekali, saat akun baru dibuat dari pengajuan ini.
  o := to_jsonb(OLD) - free; n := to_jsonb(NEW) - free;
  IF o -> 'target_id' = 'null'::jsonb THEN o := o - 'target_id'; n := n - 'target_id'; END IF;
  IF o IS DISTINCT FROM n OR (OLD.status <> 'REQUESTED' AND (NEW.approved_by, NEW.decision_note, NEW.decided_at) IS DISTINCT FROM (OLD.approved_by, OLD.decision_note, OLD.decided_at)) THEN
    RAISE EXCEPTION 'CHANGE_FROZEN: isi pengajuan tidak boleh diubah'; END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'APPROVED' AND OLD.expires_at < now() THEN RAISE EXCEPTION 'REQUEST_EXPIRED: pengajuan kedaluwarsa'; END IF;
    IF NEW.status IN ('APPROVED','REJECTED') AND NOT iam.has_permission(NEW.approved_by, TG_ARGV[0]) THEN RAISE EXCEPTION 'APPROVAL_REQUIRED: pengesah tidak berwenang'; END IF;
    NEW.decided_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_state BEFORE UPDATE OF status ON iam.user_change_request FOR EACH ROW EXECUTE FUNCTION core.check_transition('change');
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON iam.user_change_request FOR EACH ROW EXECUTE FUNCTION core.change_guard('user.approve');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON core.setting_change_request FOR EACH ROW EXECUTE FUNCTION core.check_transition('change');
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON core.setting_change_request FOR EACH ROW EXECUTE FUNCTION core.change_guard('setting.approve');

-- Pelaku = app.user_id. Migrasi dan seed tidak punya pelaku, jadi tidak lewat pintu ini.
CREATE FUNCTION iam.change_allowed(p_target uuid, p_kinds text[]) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '') IS NULL OR EXISTS (SELECT 1 FROM iam.user_change_request c
    WHERE c.target_id = p_target AND c.kind = ANY (p_kinds) AND c.status = 'APPROVED' AND c.applied_at IS NULL AND c.expires_at > now()) $$;
CREATE FUNCTION iam.sensitive_role_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE x iam.user_role := COALESCE(NEW, OLD);
BEGIN
  IF (SELECT requires_approval FROM iam.role WHERE code = x.role_code) AND NOT iam.change_allowed(x.user_id, ARRAY['CREATE','ROLES']) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: peran sensitif butuh persetujuan'; END IF;
  RETURN x;
END $$;
CREATE TRIGGER b_sensitive BEFORE INSERT OR DELETE ON iam.user_role FOR EACH ROW EXECUTE FUNCTION iam.sensitive_role_guard();
REVOKE UPDATE ON iam.user_role FROM damri_app;

CREATE FUNCTION iam.sensitive_user_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor text := NULLIF(current_setting('app.user_id', true), '');
BEGIN
  IF actor IS NULL OR NOT iam.is_sensitive(OLD.id) THEN RETURN NEW; END IF;
  IF actor <> OLD.id::text AND (NEW.password_hash IS DISTINCT FROM OLD.password_hash OR NEW.email IS DISTINCT FROM OLD.email) AND NOT iam.change_allowed(OLD.id, ARRAY['CREATE','PASSWORD']) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: kata sandi akun sensitif butuh persetujuan'; END IF;
  IF NEW.status = 'ACTIVE' AND OLD.status <> 'ACTIVE' AND NOT iam.change_allowed(OLD.id, ARRAY['ACTIVATE']) THEN RAISE EXCEPTION 'APPROVAL_REQUIRED: mengaktifkan akun sensitif butuh persetujuan'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_sensitive BEFORE UPDATE ON iam.app_user FOR EACH ROW EXECUTE FUNCTION iam.sensitive_user_guard();
CREATE FUNCTION iam.sensitive_mfa_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM OLD.user_id::text AND iam.is_sensitive(OLD.user_id) AND NOT iam.change_allowed(OLD.user_id, ARRAY['MFA']) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: verifikasi akun sensitif butuh persetujuan'; END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER b_sensitive BEFORE DELETE ON iam.mfa FOR EACH ROW EXECUTE FUNCTION iam.sensitive_mfa_guard();

CREATE FUNCTION core.setting_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NULLIF(current_setting('app.user_id', true), '') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.setting_change_request c
      WHERE c.key = NEW.key AND c.new_value = NEW.value AND c.status = 'APPROVED' AND c.decided_at = now()) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: pengaturan butuh persetujuan'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON core.setting FOR EACH ROW EXECUTE FUNCTION core.setting_guard();
REVOKE DELETE ON core.setting FROM damri_app;
GRANT SELECT, INSERT, UPDATE ON iam.user_change_request, core.setting_change_request TO damri_app;

-- ===== catatan ekspor: hanya bisa ditambah =====
CREATE TABLE audit.export_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), actor_id uuid NOT NULL REFERENCES iam.app_user,
  report text NOT NULL, format text NOT NULL CHECK (format IN ('csv','xlsx')), filters jsonb NOT NULL, rows int NOT NULL CHECK (rows >= 0), sha384 text NOT NULL, request_id text NOT NULL
);
CREATE INDEX ON audit.export_log (at DESC);
CREATE TRIGGER a_ro BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.export_log FOR EACH STATEMENT EXECUTE FUNCTION audit.readonly();
REVOKE ALL ON audit.export_log FROM damri_app;
GRANT SELECT, INSERT ON audit.export_log TO damri_app;

-- Data pelapor tidak disalin ke jejak audit.
CREATE OR REPLACE FUNCTION audit.capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE hide text[] := ARRAY['password_hash','nik_enc','passport_enc','account_enc','contact_enc','contact_hash','contact_name','description']; o jsonb; n jsonb;
BEGIN
  IF TG_TABLE_SCHEMA <> 'care' THEN hide := hide[1:4]; END IF;
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD) - hide; END IF; IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW) - hide; END IF;
  INSERT INTO audit.log (actor_id, action, entity, entity_id, before, after) VALUES (NULLIF(current_setting('app.user_id', true), '')::uuid, TG_OP,
    TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, COALESCE(n, o) ->> COALESCE(TG_ARGV[0], 'id'), o, n);
  RETURN NULL;
END $$;
DO $$ DECLARE x text; BEGIN
  FOREACH x IN ARRAY ARRAY['iam.user_change_request','core.setting_change_request','care.complaint'] LOOP
    EXECUTE format('CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', x); END LOOP; END $$;

-- ===== pengaduan =====
ALTER TABLE care.complaint RENAME COLUMN due_at TO sla_due_at;
ALTER TABLE care.complaint ALTER COLUMN sla_due_at SET DEFAULT now(), ALTER COLUMN code SET DEFAULT '',
  ADD COLUMN branch_id uuid REFERENCES iam.branch, ADD COLUMN contact_name text, ADD COLUMN contact_enc bytea, ADD COLUMN contact_hash text,
  ADD COLUMN first_reply_at timestamptz, ADD COLUMN escalated_at timestamptz, ADD COLUMN escalated_to uuid REFERENCES iam.app_user, ADD COLUMN escalation_note text,
  ADD CONSTRAINT complaint_contact CHECK (customer_id IS NOT NULL OR (contact_name IS NOT NULL AND contact_enc IS NOT NULL AND contact_hash IS NOT NULL)),
  ADD CONSTRAINT complaint_escalation CHECK ((escalated_at IS NULL) = (escalated_to IS NULL) AND (escalated_at IS NULL OR escalation_note IS NOT NULL));
CREATE FUNCTION care.complaint_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.code := 'CMP-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)); NEW.status := 'NEW';
    NEW.sla_due_at := NEW.created_at + make_interval(hours => (SELECT (value ->> NEW.category)::int FROM core.setting WHERE key = 'care.sla_hours'));
    IF NEW.branch_id IS NULL AND NEW.ticket_id IS NOT NULL THEN SELECT r.branch_id INTO NEW.branch_id FROM sales.ticket k JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id WHERE k.id = NEW.ticket_id; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.code, NEW.category, NEW.description, NEW.created_at, NEW.sla_due_at, NEW.contact_hash) IS DISTINCT FROM (OLD.code, OLD.category, OLD.description, OLD.created_at, OLD.sla_due_at, OLD.contact_hash) THEN
    RAISE EXCEPTION 'COMPLAINT_FROZEN: isi pengaduan tidak boleh diubah'; END IF;
  IF NEW.escalated_to IS NOT NULL AND NEW.escalated_to IS DISTINCT FROM OLD.escalated_to AND NOT iam.has_permission(NEW.escalated_to, 'complaint.escalate') THEN RAISE EXCEPTION 'APPROVAL_REQUIRED: hanya manajer'; END IF;
  NEW.resolved_at := CASE WHEN NEW.status IN ('RESOLVED','CLOSED') THEN COALESCE(OLD.resolved_at, now()) END;
  RETURN NEW;
END $$;
CREATE TRIGGER a_state BEFORE UPDATE OF status ON care.complaint FOR EACH ROW EXECUTE FUNCTION core.check_transition('complaint');
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON care.complaint FOR EACH ROW EXECUTE FUNCTION care.complaint_guard();
CREATE FUNCTION care.message_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.internal AND EXISTS (SELECT 1 FROM iam.app_user WHERE id = NEW.author_id AND kind = 'STAFF') THEN UPDATE care.complaint SET first_reply_at = COALESCE(first_reply_at, NEW.at) WHERE id = NEW.complaint_id; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER z_sync AFTER INSERT ON care.complaint_message FOR EACH ROW EXECUTE FUNCTION care.message_sync();
REVOKE DELETE ON care.complaint FROM damri_app; REVOKE UPDATE, DELETE ON care.complaint_message FROM damri_app;

-- ===== sewa: total dihitung di sini, dan penawaran baru terlihat pelanggan setelah disetujui =====
ALTER TABLE charter.request ADD COLUMN branch_id uuid REFERENCES iam.branch;
ALTER TABLE charter.quote ALTER COLUMN total SET DEFAULT 1, ADD COLUMN status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  ADD COLUMN approved_by uuid REFERENCES iam.app_user, ADD COLUMN decided_at timestamptz, ADD COLUMN decision_note text, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT charter_quote_two_people CHECK (approved_by <> created_by), ADD CONSTRAINT charter_quote_decided CHECK ((status <> 'PENDING') = (approved_by IS NOT NULL)),
  ADD CONSTRAINT charter_quote_reject CHECK (status <> 'REJECTED' OR decision_note IS NOT NULL);
CREATE UNIQUE INDEX charter_quote_one_open ON charter.quote (request_id) WHERE status = 'PENDING';
CREATE FUNCTION charter.quote_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free text[] := ARRAY['status','approved_by','decided_at','decision_note','accepted_at'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.accepted_at IS NOT NULL THEN RAISE EXCEPTION 'STATE_INVALID: penawaran mulai dari menunggu'; END IF;
    IF (SELECT status FROM charter.request WHERE id = NEW.request_id FOR UPDATE) NOT IN ('NEW','QUOTED') THEN RAISE EXCEPTION 'STATE_INVALID: sewa sudah diproses'; END IF;
    SELECT sum((l ->> 'qty')::bigint * (l ->> 'unitPrice')::bigint) INTO NEW.total FROM jsonb_array_elements(NEW.lines) l;
    SELECT COALESCE(max(version), 0) + 1 INTO NEW.version FROM charter.quote WHERE request_id = NEW.request_id; RETURN NEW;
  END IF;
  IF to_jsonb(NEW) - free IS DISTINCT FROM to_jsonb(OLD) - free THEN RAISE EXCEPTION 'QUOTE_FROZEN: penawaran tidak boleh diubah'; END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT iam.has_permission(NEW.approved_by, 'charter.approve') THEN RAISE EXCEPTION 'APPROVAL_REQUIRED: pengesah tidak berwenang'; END IF;
    NEW.decided_at := now();
    IF NEW.status = 'APPROVED' THEN UPDATE charter.request SET status = 'QUOTED' WHERE id = NEW.request_id; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_state BEFORE UPDATE OF status ON charter.quote FOR EACH ROW EXECUTE FUNCTION core.check_transition('charter_quote');
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON charter.quote FOR EACH ROW EXECUTE FUNCTION charter.quote_guard();
REVOKE DELETE ON charter.quote, charter.request FROM damri_app;

-- ===== transaksi: satu sumber untuk layar, cetak, dan ekspor =====
-- Netto = uang yang masuk dikurangi refund yang disetujui. Uang yang masuk terlambat ditampilkan, tetapi bukan pendapatan.
CREATE VIEW sales.v_transaction AS
SELECT b.id, b.code, b.channel, b.created_at, y.paid_at, y.method, r.branch_id, r.id AS route_id, r.name AS route, r.service, t.code AS trip_code, t.depart_at, t.is_demo,
  k.tickets, b.contact_name, b.fare_total + b.addon_total AS gross, b.discount, b.total, COALESCE(f.refunded, 0)::bigint AS refunded, CASE WHEN b.status = 'PAID' THEN b.total - COALESCE(f.refunded, 0) ELSE 0 END::bigint AS net,
  CASE WHEN b.status = 'PAID' AND k.refunded_tickets = k.tickets THEN 'REFUNDED' ELSE b.status END AS status
FROM sales.booking b
JOIN LATERAL (SELECT count(*)::int AS tickets, (count(*) FILTER (WHERE status = 'REFUNDED'))::int AS refunded_tickets, (array_agg(trip_id ORDER BY id))[1] AS trip_id FROM sales.ticket WHERE booking_id = b.id) k ON k.tickets > 0
JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id
LEFT JOIN LATERAL (SELECT method, paid_at FROM sales.payment WHERE booking_id = b.id ORDER BY (status = 'PAID') DESC, created_at DESC LIMIT 1) y ON true
LEFT JOIN LATERAL (SELECT sum(x.amount) AS refunded FROM sales.refund x JOIN sales.ticket z ON z.id = x.ticket_id WHERE z.booking_id = b.id AND x.status IN ('APPROVED','PAID')) f ON true;
GRANT SELECT ON sales.v_transaction TO damri_app;

CREATE INDEX ON sales.booking (created_at DESC, channel, status);
CREATE INDEX ON sales.payment (booking_id, status);
CREATE INDEX ON sales.payment (paid_at DESC) WHERE status = 'PAID';
CREATE INDEX ON sales.ticket (booking_id, status);
CREATE INDEX ON ops.trip (service_date DESC, route_id, status);
CREATE INDEX ON care.complaint (status, sla_due_at);
CREATE INDEX ON care.complaint (branch_id, created_at DESC);
CREATE INDEX ON charter.request (status, created_at DESC);
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA core, iam, care, charter TO damri_app;
COMMIT;
