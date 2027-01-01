-- Operasi harian: jeda OTP, daftar tunggu, pemberitahuan pegawai, kebiasaan perjalanan, kelola jaringan, dan sinyal WebSocket.
BEGIN;
INSERT INTO iam.permission VALUES ('network.write','Kelola rute dan halte');
INSERT INTO iam.role_permission VALUES ('SUPER_ADMIN','network.write'), ('ADMIN','network.write');
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
  ('auth.otp_resend_seconds', '180', 'Jeda sebelum kode masuk boleh dikirim ulang (detik)', false),
  ('waitlist.notice_minutes', '15', 'Lama giliran satu pendaftar daftar tunggu sebelum kabar diteruskan ke pendaftar berikutnya (menit)', true),
  ('waitlist.max_open', '5', 'Daftar tunggu terbuka paling banyak untuk satu penumpang', true),
  ('passenger.max_saved', '10', 'Penumpang tersimpan paling banyak untuk satu akun', true),
  ('insight.keep_days', '365', 'Lama catatan pencarian disimpan sebelum dihapus (hari)', true);

-- ===== sinyal ke WebSocket: hanya penunjuk, tidak pernah berisi data orang =====
CREATE FUNCTION core.signal(p jsonb) RETURNS void LANGUAGE sql AS $$ SELECT pg_notify('damri', p::text) $$;

CREATE FUNCTION sales.ticket_signal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM core.signal(jsonb_build_object('t', 'trip', 'id', NEW.trip_id)); RETURN NULL; END $$;
CREATE TRIGGER z_signal AFTER INSERT OR UPDATE OF status ON sales.ticket FOR EACH ROW EXECUTE FUNCTION sales.ticket_signal();

CREATE FUNCTION care.notification_signal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM core.signal(jsonb_build_object('t', 'user', 'id', NEW.user_id)); RETURN NULL; END $$;
CREATE TRIGGER z_signal AFTER INSERT ON care.notification FOR EACH ROW EXECUTE FUNCTION care.notification_signal();

CREATE FUNCTION ops.fleet_signal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM core.signal(jsonb_build_object('t', 'fleet')); RETURN NULL; END $$;
CREATE TRIGGER z_signal AFTER INSERT OR UPDATE ON fleet.vehicle_hold FOR EACH STATEMENT EXECUTE FUNCTION ops.fleet_signal();
CREATE TRIGGER z_signal AFTER INSERT OR UPDATE ON fleet.vehicle_pause FOR EACH STATEMENT EXECUTE FUNCTION ops.fleet_signal();
CREATE TRIGGER z_signal AFTER UPDATE OF status, delay_min, variant_id ON ops.trip FOR EACH STATEMENT EXECUTE FUNCTION ops.fleet_signal();

-- Browser tidak bisa mengirim header saat membuka WebSocket, jadi dashboard menukar sesinya dengan tiket sekali pakai.
CREATE TABLE iam.ws_ticket (hash text PRIMARY KEY, session_id uuid NOT NULL REFERENCES iam.session ON DELETE CASCADE, expires_at timestamptz NOT NULL);
GRANT SELECT, INSERT, DELETE ON iam.ws_ticket TO damri_app;

-- ===== pemberitahuan pegawai =====
CREATE TABLE care.staff_notification (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, permission text NOT NULL REFERENCES iam.permission, branch_id uuid REFERENCES iam.branch,
  kind text NOT NULL CHECK (kind IN ('COMPLAINT','CHARTER','REFUND','INCIDENT','EXPENSE')), title text NOT NULL, body text NOT NULL, link text NOT NULL CHECK (link LIKE '/%'),
  urgent boolean NOT NULL DEFAULT false, at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON care.staff_notification (at DESC);
CREATE TABLE care.staff_notification_read (
  user_id uuid REFERENCES iam.app_user, notification_id bigint REFERENCES care.staff_notification ON DELETE CASCADE, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, notification_id)
);
CREATE FUNCTION care.staff_notify(p_perm text, p_branch uuid, p_kind text, p_title text, p_body text, p_link text, p_urgent boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO care.staff_notification (permission, branch_id, kind, title, body, link, urgent) VALUES (p_perm, p_branch, p_kind, p_title, p_body, p_link, p_urgent);
  PERFORM core.signal(jsonb_build_object('t', 'staff', 'perm', p_perm, 'branch', p_branch));
END $$;

ALTER TABLE care.complaint ADD COLUMN source text NOT NULL DEFAULT 'WEB' CHECK (source IN ('WEB','APP','DRIVER'));
CREATE FUNCTION care.complaint_alert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM care.staff_notify('complaint.manage', NEW.branch_id, 'COMPLAINT', CASE NEW.source WHEN 'DRIVER' THEN 'Pengaduan baru dari driver' ELSE 'Pengaduan baru' END, NEW.code || ': ' || left(NEW.description, 90), '/pengaduan/' || NEW.id);
  RETURN NULL;
END $$;
CREATE TRIGGER z_alert AFTER INSERT ON care.complaint FOR EACH ROW EXECUTE FUNCTION care.complaint_alert();
-- Balasan pelapor memberi tahu petugas; pelapor bisa juga seorang driver, jadi yang dilihat pemilik pengaduannya.
CREATE OR REPLACE FUNCTION care.message_sync() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c care.complaint;
BEGIN
  SELECT * INTO c FROM care.complaint WHERE id = NEW.complaint_id;
  IF NEW.author_id IS NOT DISTINCT FROM c.customer_id THEN
    PERFORM care.staff_notify('complaint.manage', c.branch_id, 'COMPLAINT', 'Balasan pelapor', c.code || ': ' || left(NEW.body, 90), '/pengaduan/' || c.id);
  ELSIF NOT NEW.internal THEN UPDATE care.complaint SET first_reply_at = COALESCE(first_reply_at, NEW.at) WHERE id = c.id;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION charter.request_alert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM care.staff_notify('charter.manage', NEW.branch_id, 'CHARTER', 'Pengajuan sewa bus', NEW.code || ': ' || NEW.pickup || ' ke ' || NEW.destination || ', ' || NEW.passengers || ' orang', '/sewa/' || NEW.id); RETURN NULL; END $$;
CREATE TRIGGER z_alert AFTER INSERT ON charter.request FOR EACH ROW EXECUTE FUNCTION charter.request_alert();

CREATE FUNCTION sales.refund_alert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b uuid;
BEGIN
  SELECT r.branch_id INTO b FROM sales.ticket k JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id WHERE k.id = NEW.ticket_id;
  PERFORM care.staff_notify('refund.approve', b, 'REFUND', 'Permintaan refund', 'Rp' || replace(to_char(NEW.amount, 'FM999,999,999,999'), ',', '.') || ' menunggu keputusan', '/refund/' || NEW.id); RETURN NULL;
END $$;
CREATE TRIGGER z_alert AFTER INSERT ON sales.refund FOR EACH ROW EXECUTE FUNCTION sales.refund_alert();

CREATE FUNCTION ops.incident_alert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b uuid; v text;
BEGIN
  SELECT branch_id, code INTO b, v FROM fleet.vehicle WHERE id = NEW.vehicle_id;
  PERFORM care.staff_notify('incident.manage', b, 'INCIDENT', CASE WHEN NEW.kind = 'SOS' THEN 'SOS dari driver' ELSE 'Laporan dari driver' END, concat_ws(': ', v, left(NEW.description, 90)), '/kendali/laporan/' || NEW.id, NEW.severity = 'EMERGENCY'); RETURN NULL;
END $$;
CREATE TRIGGER z_alert AFTER INSERT ON ops.incident FOR EACH ROW EXECUTE FUNCTION ops.incident_alert();

CREATE FUNCTION ops.expense_alert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b uuid;
BEGIN
  SELECT branch_id INTO b FROM iam.app_user WHERE id = NEW.claimed_by;
  PERFORM care.staff_notify('expense.check', b, 'EXPENSE', 'Penggantian biaya driver', 'Rp' || replace(to_char(NEW.amount, 'FM999,999,999,999'), ',', '.') || ': ' || left(NEW.note, 90), '/biaya/' || NEW.id); RETURN NULL;
END $$;
CREATE TRIGGER z_alert AFTER INSERT ON ops.expense_claim FOR EACH ROW EXECUTE FUNCTION ops.expense_alert();

-- ===== daftar tunggu: memberi kabar bergiliran, tidak memesan kursi. Yang membayar lebih dulu yang mendapatkannya. =====
ALTER TABLE sales.waitlist ADD COLUMN from_seq int NOT NULL DEFAULT 1, ADD COLUMN to_seq int NOT NULL DEFAULT 2,
  ADD COLUMN status text NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING','OFFERED','BOOKED','PASSED','CANCELLED')), ADD CHECK (to_seq > from_seq);
ALTER TABLE sales.waitlist ALTER COLUMN from_seq DROP DEFAULT, ALTER COLUMN to_seq DROP DEFAULT;
-- Aturan lama melarang mendaftar lagi setelah batal; sekarang yang dilarang hanya dua pendaftaran terbuka.
ALTER TABLE sales.waitlist DROP CONSTRAINT waitlist_trip_id_customer_id_key;
CREATE UNIQUE INDEX waitlist_one_open ON sales.waitlist (trip_id, customer_id) WHERE status IN ('WAITING','OFFERED');
CREATE INDEX ON sales.waitlist (trip_id, created_at) WHERE status = 'WAITING';
CREATE FUNCTION sales.waitlist_booked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE sales.waitlist w SET status = 'BOOKED' FROM sales.booking b WHERE b.id = NEW.booking_id AND w.customer_id = b.customer_id AND w.trip_id = NEW.trip_id AND w.status IN ('WAITING','OFFERED'); RETURN NULL;
END $$;
CREATE TRIGGER z_waitlist AFTER INSERT ON sales.ticket FOR EACH ROW EXECUTE FUNCTION sales.waitlist_booked();
CREATE FUNCTION sales.offer_waitlist() RETURNS int LANGUAGE plpgsql AS $$
DECLARE w record; free int; held int; n int := 0; mins int := (SELECT (value #>> '{}')::int FROM core.setting WHERE key = 'waitlist.notice_minutes');
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('damri.waitlist')) THEN RETURN 0; END IF;
  UPDATE sales.waitlist SET status = 'PASSED' WHERE status = 'OFFERED' AND offered_at < now() - make_interval(mins => mins);
  UPDATE sales.waitlist x SET status = 'PASSED' FROM ops.trip t WHERE t.id = x.trip_id AND x.status IN ('WAITING','OFFERED') AND (t.status <> 'SCHEDULED' OR t.depart_at <= now());
  FOR w IN SELECT x.*, r.name AS route, b.name AS stop FROM sales.waitlist x JOIN ops.trip t ON t.id = x.trip_id JOIN network.route r ON r.id = t.route_id JOIN ops.trip_stop y ON y.trip_id = t.id AND y.seq = x.to_seq JOIN network.stop b ON b.id = y.stop_id
      WHERE x.status = 'WAITING' ORDER BY x.created_at, x.id LOOP
    SELECT s.free INTO free FROM ops.seat_count(w.trip_id, w.from_seq, w.to_seq) s;
    SELECT COALESCE(sum(o.seats), 0) INTO held FROM sales.waitlist o WHERE o.trip_id = w.trip_id AND o.status = 'OFFERED';
    CONTINUE WHEN free - held < w.seats;
    UPDATE sales.waitlist SET status = 'OFFERED', offered_at = now() WHERE id = w.id;
    INSERT INTO care.notification (user_id, title, body, link) VALUES (w.customer_id, 'Kursi tersedia', w.route || ': ' || w.seats || ' kursi kosong. Siapa cepat membayar, dia dapat.', '/waitlist/' || w.id);
    n := n + 1;
  END LOOP; RETURN n;
END $$;

-- ===== kebiasaan perjalanan: skema terpisah, hanya dicatat bila penumpang setuju =====
ALTER TABLE iam.app_user ADD COLUMN personalize boolean;      -- NULL = belum ditanya
CREATE SCHEMA insight;
CREATE TABLE insight.event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id uuid NOT NULL REFERENCES iam.app_user, kind text NOT NULL CHECK (kind IN ('SEARCH','BOOK')),
  from_place text NOT NULL, to_place text NOT NULL, travel_date date NOT NULL, service text, at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON insight.event (user_id, at DESC);
CREATE FUNCTION insight.record(p_user uuid, p_kind text, p_from text, p_to text, p_date date, p_service text DEFAULT NULL) RETURNS void LANGUAGE sql AS $$
  INSERT INTO insight.event (user_id, kind, from_place, to_place, travel_date, service) SELECT p_user, p_kind, p_from, p_to, p_date, p_service FROM iam.app_user WHERE id = p_user AND personalize
    AND NOT EXISTS (SELECT 1 FROM insight.event e WHERE e.user_id = p_user AND (e.kind, e.from_place, e.to_place, e.travel_date) = (p_kind, p_from, p_to, p_date) AND e.at > now() - interval '30 minutes') $$;
-- Setuju ditarik = catatannya langsung hilang.
CREATE FUNCTION insight.consent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM insight.event WHERE user_id = NEW.id; RETURN NULL; END $$;
CREATE TRIGGER z_consent AFTER UPDATE OF personalize ON iam.app_user FOR EACH ROW WHEN (NEW.personalize IS DISTINCT FROM true) EXECUTE FUNCTION insight.consent();
CREATE FUNCTION insight.booked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM insight.record(NEW.customer_id, 'BOOK', 'S:' || sa.code, 'S:' || sb.code, t.service_date, r.service) FROM (SELECT trip_id, from_seq, to_seq FROM sales.ticket WHERE booking_id = NEW.id LIMIT 1) k JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id
    JOIN ops.trip_stop a ON a.trip_id = t.id AND a.seq = k.from_seq JOIN network.stop sa ON sa.id = a.stop_id JOIN ops.trip_stop b ON b.trip_id = t.id AND b.seq = k.to_seq JOIN network.stop sb ON sb.id = b.stop_id;
  RETURN NULL;
END $$;
CREATE TRIGGER z_insight AFTER UPDATE OF status ON sales.booking FOR EACH ROW WHEN (NEW.status = 'PAID' AND OLD.status <> 'PAID' AND NEW.customer_id IS NOT NULL) EXECUTE FUNCTION insight.booked();

-- ===== jaringan: urutan halte tidak boleh berubah setelah rute punya perjalanan =====
CREATE FUNCTION network.route_stop_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ops.trip WHERE route_id = COALESCE(NEW.route_id, OLD.route_id)) THEN RAISE EXCEPTION 'LOCKED: rute sudah punya perjalanan'; END IF; RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR UPDATE OR DELETE ON network.route_stop FOR EACH ROW EXECUTE FUNCTION network.route_stop_guard();
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON network.route FOR EACH ROW EXECUTE FUNCTION audit.capture();
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON network.stop FOR EACH ROW EXECUTE FUNCTION audit.capture();

GRANT INSERT, DELETE ON network.route_path TO damri_app;
GRANT SELECT ON care.staff_notification TO damri_app; GRANT INSERT, DELETE ON care.staff_notification TO damri_app;
GRANT SELECT, INSERT ON care.staff_notification_read TO damri_app;
GRANT USAGE ON SCHEMA insight TO damri_app; GRANT SELECT, INSERT, DELETE ON insight.event TO damri_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA insight, care TO damri_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA core, care, charter, insight, network, ops, sales TO damri_app;
COMMIT;
