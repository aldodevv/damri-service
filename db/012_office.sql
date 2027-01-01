-- Kantor: kas loket, refund, dan akun pegawai. Aturan uang dijaga di sini, bukan hanya di aplikasi.
BEGIN;
-- ===== kas loket =====
ALTER TABLE sales.cash_session ADD COLUMN approved_at timestamptz;
ALTER TABLE sales.payment ADD COLUMN cash_received bigint, ADD CONSTRAINT payment_cash CHECK (
  (method = 'CASH' AND cash_received IS NOT NULL AND cash_received >= amount) OR (method <> 'CASH' AND cash_received IS NULL));
CREATE INDEX ON sales.booking (cash_session_id) WHERE cash_session_id IS NOT NULL;

-- Menjual butuh kas yang masih terbuka. FOR SHARE membuat penjualan dan tutup kas saling menunggu.
CREATE FUNCTION sales.booking_cash_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sales.cash_session s WHERE s.id = NEW.cash_session_id AND s.closed_at IS NULL FOR SHARE) THEN
    RAISE EXCEPTION 'CASH_CLOSED: kas belum dibuka atau sudah ditutup'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_cash BEFORE INSERT ON sales.booking FOR EACH ROW WHEN (NEW.cash_session_id IS NOT NULL) EXECUTE FUNCTION sales.booking_cash_guard();

CREATE FUNCTION sales.cash_expected(p_session uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT s.opening_cash + COALESCE((SELECT sum(y.amount) FROM sales.booking b JOIN sales.payment y ON y.booking_id = b.id
    WHERE b.cash_session_id = s.id AND y.method = 'CASH' AND y.status = 'PAID'), 0)::bigint FROM sales.cash_session s WHERE s.id = p_session $$;

-- Uang seharusnya selalu dihitung di sini. Setelah ditutup, kas hanya bisa disahkan sekali.
CREATE FUNCTION sales.cash_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.counter_id, NEW.cashier_id, NEW.opened_at, NEW.opening_cash) IS DISTINCT FROM (OLD.counter_id, OLD.cashier_id, OLD.opened_at, OLD.opening_cash) THEN
    RAISE EXCEPTION 'CASH_FROZEN: data buka kas tidak boleh diubah'; END IF;
  IF OLD.closed_at IS NULL THEN
    IF NEW.closed_at IS NULL OR NEW.approved_by IS NOT NULL THEN RAISE EXCEPTION 'STATE_INVALID: kas harus ditutup dulu'; END IF;
    NEW.closed_at := now(); NEW.expected_cash := sales.cash_expected(OLD.id);
    IF NEW.counted_cash IS DISTINCT FROM NEW.expected_cash AND COALESCE(btrim(NEW.note), '') = '' THEN RAISE EXCEPTION 'CASH_NOTE_REQUIRED: selisih wajib dijelaskan'; END IF;
  ELSE
    IF OLD.approved_by IS NOT NULL OR NEW.approved_by IS NULL
      OR (NEW.closed_at, NEW.expected_cash, NEW.counted_cash, NEW.note) IS DISTINCT FROM (OLD.closed_at, OLD.expected_cash, OLD.counted_cash, OLD.note) THEN
      RAISE EXCEPTION 'CASH_FROZEN: kas sudah ditutup'; END IF;
    NEW.approved_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE UPDATE ON sales.cash_session FOR EACH ROW EXECUTE FUNCTION sales.cash_guard();
REVOKE DELETE ON sales.cash_session FROM damri_app;

-- ===== refund =====
-- Memperbaiki rumus lama: dasar refund adalah uang yang benar-benar dibayar. Potongan promo dibagi rata ke tiket dan tambahan.
-- Bila DAMRI yang membatalkan, tambahan (makan, bagasi) ikut dikembalikan.
CREATE OR REPLACE FUNCTION sales.refund_quote(p_ticket uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (eligible boolean, reason text, amount bigint, fee bigint) LANGUAGE plpgsql STABLE AS $$
DECLARE k sales.ticket; b sales.booking; t ops.trip; svc text; extra bigint; paid numeric; ratio numeric;
BEGIN
  SELECT * INTO k FROM sales.ticket WHERE id = p_ticket; SELECT * INTO b FROM sales.booking WHERE id = k.booking_id;
  SELECT * INTO t FROM ops.trip WHERE id = k.trip_id; SELECT service INTO svc FROM network.route WHERE id = t.route_id;
  SELECT COALESCE(sum(qty * unit_price), 0) INTO extra FROM sales.ticket_addon WHERE ticket_id = k.id;
  ratio := b.discount::numeric / GREATEST(b.fare_total + b.addon_total, 1);
  eligible := false; amount := 0; fee := 0;
  IF k.status IS DISTINCT FROM 'ISSUED' THEN reason := 'Tiket tidak aktif';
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

ALTER TABLE sales.refund ADD COLUMN decided_at timestamptz, ADD COLUMN decision_note text, ADD COLUMN transfer_ref text, ADD COLUMN paid_by uuid REFERENCES iam.app_user,
  ADD CONSTRAINT refund_paid CHECK (status <> 'PAID' OR (paid_at IS NOT NULL AND paid_by IS NOT NULL AND transfer_ref IS NOT NULL)),
  ADD CONSTRAINT refund_reject CHECK (status <> 'REJECTED' OR (approved_by IS NOT NULL AND decision_note IS NOT NULL));

-- Jumlah refund tidak pernah datang dari aplikasi. Kursi dilepas tepat saat refund disetujui.
CREATE FUNCTION sales.refund_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
    UPDATE sales.ticket SET status = 'REFUNDED' WHERE id = NEW.ticket_id AND status = 'ISSUED';
    IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_NOT_ALLOWED: tiket sudah dipakai atau tidak aktif'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON sales.refund FOR EACH ROW EXECUTE FUNCTION sales.refund_guard();

-- Siapa membuka nomor rekening lengkap, dan kapan.
CREATE TABLE sales.refund_account_view (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, refund_id uuid NOT NULL REFERENCES sales.refund, viewer_id uuid NOT NULL REFERENCES iam.app_user, at timestamptz NOT NULL DEFAULT now());
CREATE TRIGGER zz_audit AFTER INSERT ON sales.refund_account_view FOR EACH ROW EXECUTE FUNCTION audit.capture('refund_id');
GRANT SELECT, INSERT ON sales.refund_account_view TO damri_app;

-- ===== akun pegawai =====
ALTER TABLE iam.app_user ADD COLUMN must_change_password boolean NOT NULL DEFAULT false, ADD COLUMN password_expires_at timestamptz;
-- Pemisahan tugas: dua wewenang ini tidak boleh dipegang satu orang.
CREATE TABLE iam.duty_conflict (a text REFERENCES iam.permission, b text REFERENCES iam.permission, reason text NOT NULL, PRIMARY KEY (a, b));
INSERT INTO iam.duty_conflict VALUES
 ('refund.request','refund.approve','Pengaju dan penyetuju refund harus berbeda orang'),('ticket.sell','cash.approve','Kasir tidak boleh menyetujui kas'),
 ('price.draft','price.approve','Pembuat dan penyetuju harga harus berbeda orang'),('ticket.sell','refund.approve','Kasir tidak boleh menyetujui refund'),
 ('user.manage','refund.approve','Admin sistem tidak memegang uang'),('user.manage','cash.approve','Admin sistem tidak memegang uang'),
 ('user.manage','ticket.sell','Admin sistem tidak memegang uang'),('user.manage','price.approve','Admin sistem tidak menentukan harga');
GRANT SELECT ON iam.duty_conflict TO damri_app;
CREATE FUNCTION iam.role_conflict(p_roles text[]) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT c.reason FROM iam.duty_conflict c WHERE EXISTS (SELECT 1 FROM iam.role_permission WHERE role_code = ANY (p_roles) AND permission_code = c.a)
    AND EXISTS (SELECT 1 FROM iam.role_permission WHERE role_code = ANY (p_roles) AND permission_code = c.b) ORDER BY 1 LIMIT 1 $$;
INSERT INTO core.setting (key, value, description, is_assumption) VALUES ('staff.temp_password_hours', '24', 'Masa berlaku kata sandi sementara pegawai', true);
COMMIT;
