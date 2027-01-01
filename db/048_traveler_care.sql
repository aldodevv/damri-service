-- Data diri penumpang, cara bayar dan layanan dinamis, chat bantuan, serta uang muka sewa bus.
BEGIN;
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
  ('seat.priority_rows', '1', 'Jumlah baris paling depan yang disarankan untuk lansia dan disabilitas', true),
  ('nearby.max_km', '60', 'Jarak lurus terjauh untuk halte dan loket terdekat (km)', true),
  ('charter.deposit_pct', '30', 'Uang muka sewa bus (% dari total penawaran)', true),
  ('charter.deposit_min_pct', '10', 'Uang muka terendah yang boleh diajukan pelanggan (%)', true),
  ('charter.max_offers', '3', 'Berapa kali pelanggan boleh menawar uang muka untuk satu penawaran', true),
  ('charter.max_buses', '20', 'Jumlah bus terbanyak dalam satu pengajuan sewa', true),
  ('charter.cancel_free_days', '7', 'Batal lebih dari sekian hari sebelum jemput: sebagian uang muka kembali', true),
  ('charter.cancel_back_pct', '50', 'Bagian uang muka yang kembali bila batal sebelum batas hari (%)', true),
  ('charter.balance_due_days', '3', 'Sisa sewa dilunasi paling lambat sekian hari sebelum jemput', true);

INSERT INTO iam.permission VALUES
  ('payment.manage','Nyalakan atau matikan cara bayar'),('addon.manage','Kelola layanan tambahan'),('chat.reply','Balas chat bantuan');
INSERT INTO iam.role_permission (role_code, permission_code) SELECT r, p FROM unnest(ARRAY['SUPER_ADMIN','ADMIN']) r, unnest(ARRAY['payment.manage','addon.manage','chat.reply']) p;

-- ===== data diri pemilik akun: terpisah dari iam.app_user supaya NIK tidak ikut jejak audit =====
CREATE TABLE iam.profile (
  user_id uuid PRIMARY KEY REFERENCES iam.app_user ON DELETE CASCADE,
  title text CHECK (title IN ('ADULT_MALE','ADULT_FEMALE','CHILD_MALE','CHILD_FEMALE','ELDERLY_MALE','ELDERLY_FEMALE')),
  disability boolean NOT NULL DEFAULT false, email citext,
  nik_enc bytea, nik_last4 text CHECK (nik_last4 ~ '^\d{4}$'), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((nik_enc IS NULL) = (nik_last4 IS NULL))
);
ALTER TABLE iam.saved_passenger ADD COLUMN disability boolean NOT NULL DEFAULT false;
ALTER TABLE sales.ticket ADD COLUMN disability boolean NOT NULL DEFAULT false;

-- ===== cara bayar: bisa dimatikan saat ada gangguan tanpa membuat ulang aplikasi =====
CREATE TABLE sales.payment_method (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z]{2,12}$'), label text NOT NULL, active boolean NOT NULL DEFAULT true,
  note text CHECK (length(note) <= 120), sort_order int NOT NULL DEFAULT 100,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid REFERENCES iam.app_user
);
INSERT INTO sales.payment_method (code, label, sort_order) VALUES
  ('QRIS','QRIS',10),('VA','Transfer Virtual Account',20),('GOPAY','GoPay',30),('OVO','OVO',40),('SHOPEEPAY','ShopeePay',50),('LINKAJA','LinkAja',60);
CREATE FUNCTION sales.method_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.active THEN
    PERFORM pg_advisory_xact_lock(hashtext('damri.payment_method'));
    IF NOT EXISTS (SELECT 1 FROM sales.payment_method WHERE active AND code <> NEW.code) THEN RAISE EXCEPTION 'METHOD_LAST: harus ada satu cara bayar yang menyala'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE UPDATE ON sales.payment_method FOR EACH ROW EXECUTE FUNCTION sales.method_guard();

-- ===== layanan tambahan: keterangan dan jenis layanan yang memakainya (kosong = semua) =====
ALTER TABLE pricing.addon ADD COLUMN description text NOT NULL DEFAULT '' CHECK (length(description) <= 200),
  ADD COLUMN services text[] CHECK (services <@ ARRAY['CITY','INTERCITY','CROSS_BORDER','AIRPORT','TOURISM','PIONEER'] AND cardinality(services) > 0);

-- ===== promo sewa tidak bisa dipakai untuk tiket, dan sebaliknya =====
ALTER TABLE pricing.promo ADD COLUMN for_charter boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT promo_charter CHECK (NOT for_charter OR num_nonnulls(service, route_id, class_code, travel, original_price) = 0);
ALTER FUNCTION pricing.promo_check(text, bigint, uuid, uuid) RENAME TO promo_check_ticket;
CREATE FUNCTION pricing.promo_check(p_code text, p_spend bigint, p_user uuid, p_trip uuid DEFAULT NULL)
  RETURNS TABLE(promo_id uuid, discount bigint, reason text) LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pricing.promo p WHERE p.code = p_code::public.citext AND p.for_charter) THEN
    promo_id := NULL; discount := 0; reason := 'SCOPE'; RETURN NEXT; RETURN;
  END IF;
  RETURN QUERY SELECT * FROM pricing.promo_check_ticket(p_code, p_spend, p_user, p_trip);
END $$;

-- ===== chat bantuan: satu percakapan terbuka per penumpang =====
CREATE TABLE care.chat (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES iam.app_user,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')), handler_id uuid REFERENCES iam.app_user,
  unread_staff int NOT NULL DEFAULT 0, unread_customer int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), last_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz
);
CREATE UNIQUE INDEX chat_one_open ON care.chat (customer_id) WHERE status = 'OPEN';
CREATE INDEX ON care.chat (status, last_at DESC);
CREATE TABLE care.chat_message (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, chat_id uuid NOT NULL REFERENCES care.chat, author_id uuid NOT NULL REFERENCES iam.app_user,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000), at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON care.chat_message (chat_id, id);
ALTER TABLE care.staff_notification DROP CONSTRAINT staff_notification_kind_check,
  ADD CONSTRAINT staff_notification_kind_check CHECK (kind IN ('COMPLAINT','CHARTER','REFUND','INCIDENT','EXPENSE','CHAT'));
CREATE FUNCTION care.chat_sync() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c care.chat; who text;
BEGIN
  SELECT * INTO c FROM care.chat WHERE id = NEW.chat_id FOR UPDATE;
  IF c.status <> 'OPEN' THEN RAISE EXCEPTION 'STATE_INVALID: chat sudah ditutup'; END IF;
  IF NEW.author_id = c.customer_id THEN
    UPDATE care.chat SET last_at = NEW.at, unread_staff = unread_staff + 1, unread_customer = 0 WHERE id = c.id;
    -- lonceng cukup sekali sampai petugas membacanya
    IF c.unread_staff = 0 THEN
      SELECT full_name INTO who FROM iam.app_user WHERE id = c.customer_id;
      PERFORM care.staff_notify('chat.reply', NULL, 'CHAT', 'Chat dari ' || left(who, 40), left(NEW.body, 90), '/bantuan/' || c.id);
    END IF;
  ELSE
    UPDATE care.chat SET last_at = NEW.at, unread_customer = unread_customer + 1, unread_staff = 0, handler_id = NEW.author_id WHERE id = c.id;
    IF c.unread_customer = 0 THEN INSERT INTO care.notification (user_id, title, body, link) VALUES (c.customer_id, 'Balasan dari petugas', left(NEW.body, 90), '/chat'); END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER z_sync AFTER INSERT ON care.chat_message FOR EACH ROW EXECUTE FUNCTION care.chat_sync();
CREATE FUNCTION care.chat_signal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM core.signal(jsonb_build_object('t', 'chat', 'id', NEW.id, 'user', NEW.customer_id)); RETURN NULL; END $$;
CREATE TRIGGER z_signal AFTER INSERT OR UPDATE ON care.chat FOR EACH ROW EXECUTE FUNCTION care.chat_signal();

-- ===== sewa bus: tarif = kursi x hari x bus. Kunci memakai kode tipe karena tipe bus diisi setelah migrasi =====
CREATE TABLE charter.rate (
  type_code text PRIMARY KEY, seat_day bigint NOT NULL CHECK (seat_day BETWEEN 1000 AND 10000000), active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid REFERENCES iam.app_user
);
INSERT INTO charter.rate (type_code, seat_day) VALUES  -- asumsi, menunggu tarif resmi DAMRI
  ('BUS_BUSINESS',110000),('BUS_EXECUTIVE',150000),('BUS_ROYAL',220000),('MEDIUM_LONG',90000),('HIACE',110000),('SPRINTER',170000);
CREATE FUNCTION charter.days(p_from timestamptz, p_to timestamptz) RETURNS int LANGUAGE sql IMMUTABLE AS
$$ SELECT GREATEST(1, ceil(extract(epoch FROM p_to - p_from) / 86400))::int $$;
CREATE FUNCTION charter.estimate(p_type text, p_buses int, p_from timestamptz, p_to timestamptz)
  RETURNS TABLE(seats int, days int, seat_day bigint, total bigint) LANGUAGE sql STABLE AS $$
  SELECT y.capacity, charter.days(p_from, p_to), r.seat_day, y.capacity * charter.days(p_from, p_to) * r.seat_day * p_buses
  FROM charter.rate r JOIN fleet.vehicle_type y ON y.code = r.type_code WHERE r.type_code = p_type AND r.active $$;

ALTER TABLE charter.request ADD COLUMN type_code text, ADD COLUMN buses int CHECK (buses > 0), ADD COLUMN estimate bigint CHECK (estimate > 0),
  ADD COLUMN promo_id uuid REFERENCES pricing.promo, ADD COLUMN refund_due bigint CHECK (refund_due >= 0), ADD COLUMN refund_paid_at timestamptz,
  ADD COLUMN refund_paid_by uuid REFERENCES iam.app_user, ADD CONSTRAINT request_bus CHECK ((type_code IS NULL) = (buses IS NULL));
ALTER TABLE charter.quote ADD COLUMN discount bigint NOT NULL DEFAULT 0 CHECK (discount >= 0);

CREATE FUNCTION charter.promo_check(p_code text, p_spend bigint, p_user uuid) RETURNS TABLE(promo_id uuid, discount bigint, reason text) LANGUAGE plpgsql STABLE AS $$
DECLARE p pricing.promo;
BEGIN
  SELECT * INTO p FROM pricing.promo WHERE code = p_code::public.citext;
  discount := 0;
  IF p.id IS NULL OR NOT p.active OR NOT p.valid @> now() THEN reason := 'INVALID';
  ELSIF NOT p.for_charter THEN reason := 'SCOPE';
  ELSIF p.used >= p.quota THEN reason := 'QUOTA';
  ELSIF p_spend < p.min_spend THEN reason := 'MIN_SPEND';
  ELSIF (SELECT count(*) FROM charter.request x WHERE x.customer_id = p_user AND x.promo_id = p.id AND x.status <> 'CANCELLED') >= p.per_user THEN reason := 'USED';
  ELSE promo_id := p.id; discount := pricing.promo_discount(p.kind, p.value, p.max_discount, p_spend);
  END IF; RETURN NEXT;
END $$;
CREATE FUNCTION charter.promo_take(p_code text, p_spend bigint, p_user uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE got uuid;
BEGIN
  PERFORM 1 FROM pricing.promo WHERE code = p_code::public.citext FOR UPDATE;
  SELECT c.promo_id INTO got FROM charter.promo_check(p_code, p_spend, p_user) c;
  IF got IS NOT NULL THEN UPDATE pricing.promo SET used = used + 1 WHERE id = got; END IF;
  RETURN got;
END $$;

-- Potongan promo dihitung dari penawaran petugas, bukan dari perkiraan.
CREATE FUNCTION charter.quote_discount() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT CASE WHEN p.id IS NULL THEN 0 ELSE pricing.promo_discount(p.kind, p.value, p.max_discount, NEW.total) END INTO NEW.discount
  FROM charter.request r LEFT JOIN pricing.promo p ON p.id = r.promo_id AND NEW.total >= p.min_spend WHERE r.id = NEW.request_id;
  NEW.total := NEW.total - NEW.discount; RETURN NEW;
END $$;
CREATE TRIGGER c_discount BEFORE INSERT ON charter.quote FOR EACH ROW EXECUTE FUNCTION charter.quote_discount();

-- ===== tawar-menawar uang muka: diajukan pelanggan, ditinjau admin =====
CREATE TABLE charter.deposit_offer (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL REFERENCES charter.quote, amount bigint NOT NULL CHECK (amount > 0),
  reason text NOT NULL CHECK (length(reason) BETWEEN 5 AND 200), status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  counter bigint CHECK (counter > 0), note text CHECK (length(note) <= 200), created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES iam.app_user, decided_at timestamptz,
  CHECK ((status = 'PENDING') = (decided_by IS NULL)), CHECK (counter IS NULL OR status = 'REJECTED'), CHECK (status <> 'REJECTED' OR note IS NOT NULL)
);
CREATE UNIQUE INDEX deposit_offer_one_open ON charter.deposit_offer (quote_id) WHERE status = 'PENDING';
CREATE INDEX ON charter.deposit_offer (quote_id, created_at);

CREATE TABLE charter.payment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES charter.request, kind text NOT NULL CHECK (kind IN ('DEPOSIT','BALANCE')),
  provider text NOT NULL, method text NOT NULL, provider_ref text NOT NULL, amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','PAID_LATE')), created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, paid_at timestamptz, UNIQUE (provider, provider_ref)
);
CREATE INDEX ON charter.payment (request_id);
CREATE UNIQUE INDEX charter_payment_once ON charter.payment (request_id, kind) WHERE status = 'PAID';

-- Satu sumber tagihan: uang muka yang berlaku, sisanya, dan yang sudah dibayar.
CREATE VIEW charter.v_bill AS
SELECT r.id AS request_id, q.id AS quote_id, q.total, x.deposit, d.amount AS deposit_paid, d.paid_at AS deposit_paid_at,
  q.total - COALESCE(d.amount, x.deposit) AS balance, b.amount AS balance_paid, b.paid_at AS balance_paid_at,
  r.pickup_at - make_interval(days => core.num('charter.balance_due_days')::int) AS balance_due_at
FROM charter.request r
JOIN LATERAL (SELECT * FROM charter.quote WHERE request_id = r.id AND status = 'APPROVED' ORDER BY version DESC LIMIT 1) q ON true
LEFT JOIN LATERAL (SELECT CASE status WHEN 'APPROVED' THEN amount ELSE counter END AS amount FROM charter.deposit_offer
  WHERE quote_id = q.id AND (status = 'APPROVED' OR counter IS NOT NULL) ORDER BY decided_at DESC LIMIT 1) o ON true
CROSS JOIN LATERAL (SELECT COALESCE(o.amount, q.deposit) AS deposit) x
LEFT JOIN charter.payment d ON d.request_id = r.id AND d.kind = 'DEPOSIT' AND d.status = 'PAID'
LEFT JOIN charter.payment b ON b.request_id = r.id AND b.kind = 'BALANCE' AND b.status = 'PAID';

CREATE FUNCTION charter.offer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r charter.request; b charter.v_bill; low bigint;
BEGIN
  SELECT x.* INTO r FROM charter.request x JOIN charter.quote q ON q.request_id = x.id WHERE q.id = NEW.quote_id FOR UPDATE OF x;
  SELECT * INTO b FROM charter.v_bill WHERE request_id = r.id;
  IF b.quote_id IS DISTINCT FROM NEW.quote_id OR r.status NOT IN ('QUOTED','ACCEPTED') OR b.deposit_paid IS NOT NULL THEN RAISE EXCEPTION 'STATE_INVALID: uang muka tidak bisa ditawar lagi'; END IF;
  low := ceil(b.total * core.num('charter.deposit_min_pct') / 100);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN RAISE EXCEPTION 'STATE_INVALID: tawaran mulai dari menunggu'; END IF;
    IF NEW.amount NOT BETWEEN low AND b.deposit - 1 THEN RAISE EXCEPTION 'DEPOSIT_RANGE: di luar batas uang muka'; END IF;
    IF (SELECT count(*) FROM charter.deposit_offer WHERE quote_id = NEW.quote_id) >= core.num('charter.max_offers') THEN RAISE EXCEPTION 'DEPOSIT_OFFERS: batas tawaran habis'; END IF;
  ELSE
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING' OR (NEW.quote_id, NEW.amount, NEW.reason) IS DISTINCT FROM (OLD.quote_id, OLD.amount, OLD.reason) THEN RAISE EXCEPTION 'STATE_INVALID: tawaran sudah diputuskan'; END IF;
    IF NOT iam.has_permission(NEW.decided_by, 'charter.manage') THEN RAISE EXCEPTION 'APPROVAL_REQUIRED: peninjau tidak berwenang'; END IF;
    IF NEW.counter IS NOT NULL AND NEW.counter NOT BETWEEN low AND b.total THEN RAISE EXCEPTION 'DEPOSIT_RANGE: di luar batas uang muka'; END IF;
    NEW.decided_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON charter.deposit_offer FOR EACH ROW EXECUTE FUNCTION charter.offer_guard();

-- Bus baru dijadwalkan setelah uang muka masuk. Pengajuan tanpa akun tetap diurus kantor.
CREATE FUNCTION charter.deposit_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'CONFIRMED' AND OLD.status <> 'CONFIRMED' AND NEW.customer_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM charter.v_bill WHERE request_id = NEW.id AND deposit > 0 AND deposit_paid IS NULL) THEN RAISE EXCEPTION 'DEPOSIT_REQUIRED: uang muka belum dibayar'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_deposit BEFORE UPDATE OF status ON charter.request FOR EACH ROW EXECUTE FUNCTION charter.deposit_gate();

CREATE FUNCTION charter.confirm_payment(p_provider text, p_event text, p_ref text, p_amount bigint) RETURNS text LANGUAGE plpgsql AS $$
DECLARE p charter.payment; r charter.request; res text;
BEGIN
  INSERT INTO sales.payment_event (provider, event_id, provider_ref, amount) VALUES (p_provider, p_event, p_ref, p_amount) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN 'DUPLICATE'; END IF;
  SELECT x.* INTO r FROM charter.request x JOIN charter.payment y ON y.request_id = x.id WHERE y.provider = p_provider AND y.provider_ref = p_ref FOR UPDATE OF x;
  SELECT * INTO p FROM charter.payment WHERE provider = p_provider AND provider_ref = p_ref FOR UPDATE;
  IF p.id IS NULL THEN res := 'UNKNOWN';
  ELSIF p.status <> 'PENDING' THEN res := 'ALREADY_PAID';
  ELSIF p.amount <> p_amount THEN res := 'AMOUNT_MISMATCH';
  ELSIF r.status IN ('ACCEPTED','CONFIRMED') AND NOT EXISTS (SELECT 1 FROM charter.payment WHERE request_id = r.id AND kind = p.kind AND status = 'PAID') THEN res := 'PAID';
  ELSE res := 'PAID_LATE';
  END IF;
  IF res IN ('PAID','PAID_LATE') THEN
    UPDATE charter.payment SET status = res, paid_at = now() WHERE id = p.id;
    PERFORM care.staff_notify('charter.manage', r.branch_id, 'CHARTER', CASE WHEN res = 'PAID_LATE' THEN 'Uang sewa perlu dikembalikan' WHEN p.kind = 'DEPOSIT' THEN 'Uang muka sewa masuk' ELSE 'Sewa bus lunas' END, r.code, '/sewa/' || r.id, res = 'PAID_LATE');
    IF r.customer_id IS NOT NULL THEN INSERT INTO care.notification (user_id, title, body, link) VALUES (r.customer_id,
      CASE WHEN res = 'PAID_LATE' THEN 'Pembayaran akan dikembalikan' WHEN p.kind = 'DEPOSIT' THEN 'Uang muka diterima' ELSE 'Sewa bus lunas' END, r.code || ': Rp' || replace(to_char(p.amount, 'FM999,999,999,999'), ',', '.'), '/charter/' || r.id); END IF;
  END IF;
  UPDATE sales.payment_event SET outcome = res WHERE provider = p_provider AND event_id = p_event;
  RETURN res;
END $$;
CREATE FUNCTION sales.settle_payment(p_provider text, p_event text, p_ref text, p_amount bigint) RETURNS text LANGUAGE sql AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM charter.payment WHERE provider = p_provider AND provider_ref = p_ref)
    THEN charter.confirm_payment(p_provider, p_event, p_ref, p_amount) ELSE sales.confirm_payment(p_provider, p_event, p_ref, p_amount) END $$;

-- Dana yang kembali bila batal sekarang: pelunasan selalu kembali penuh, uang muka mengikuti batas hari.
CREATE FUNCTION charter.cancel_refund(p_request uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT COALESCE(b.balance_paid, 0) + CASE WHEN r.pickup_at - now() > make_interval(days => core.num('charter.cancel_free_days')::int)
    THEN floor(COALESCE(b.deposit_paid, 0) * core.num('charter.cancel_back_pct') / 100) ELSE 0 END
  FROM charter.request r JOIN charter.v_bill b ON b.request_id = r.id WHERE r.id = p_request), 0)::bigint $$;
CREATE FUNCTION charter.cancel(p_request uuid) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE r charter.request; back bigint;
BEGIN
  SELECT * INTO r FROM charter.request WHERE id = p_request FOR UPDATE;
  IF r.id IS NULL OR r.status NOT IN ('NEW','QUOTED','ACCEPTED','CONFIRMED') OR (r.status IN ('ACCEPTED','CONFIRMED') AND r.pickup_at <= now()) THEN RAISE EXCEPTION 'STATE_INVALID: sewa tidak bisa dibatalkan'; END IF;
  back := charter.cancel_refund(r.id);
  UPDATE charter.request SET status = 'CANCELLED', refund_due = back WHERE id = r.id;
  IF r.promo_id IS NOT NULL THEN UPDATE pricing.promo SET used = used - 1 WHERE id = r.promo_id AND used > 0; END IF;
  PERFORM care.staff_notify('charter.manage', r.branch_id, 'CHARTER', 'Sewa dibatalkan pelanggan', r.code || CASE WHEN back > 0 THEN ': kembalikan Rp' || replace(to_char(back, 'FM999,999,999,999'), ',', '.') ELSE '' END
    || CASE WHEN r.status = 'CONFIRMED' THEN '. Lepas juga busnya' ELSE '' END, '/sewa/' || r.id, r.status = 'CONFIRMED');
  RETURN back;
END $$;

CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON sales.payment_method FOR EACH ROW EXECUTE FUNCTION audit.capture('code');
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON charter.rate FOR EACH ROW EXECUTE FUNCTION audit.capture('type_code');
DO $$ DECLARE x text; BEGIN
  FOREACH x IN ARRAY ARRAY['pricing.addon','charter.deposit_offer','charter.payment'] LOOP
    EXECUTE format('CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', x);
  END LOOP; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON iam.profile TO damri_app;
GRANT SELECT, UPDATE ON sales.payment_method, charter.rate TO damri_app;
GRANT SELECT, INSERT, UPDATE ON care.chat, charter.deposit_offer, charter.payment TO damri_app;
GRANT SELECT, INSERT ON care.chat_message TO damri_app;
GRANT SELECT ON charter.v_bill TO damri_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA care TO damri_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA care, charter, pricing, sales TO damri_app;
COMMIT;
