-- Aturan bisnis yang dijaga database, supaya tetap benar walau ada bug di aplikasi.
BEGIN;

CREATE FUNCTION core.num(k text) RETURNS numeric LANGUAGE sql STABLE AS
$$ SELECT (value #>> '{}')::numeric FROM core.setting WHERE key = k $$;

-- ===== status hanya boleh berpindah sesuai core.state_transition =====
CREATE FUNCTION core.check_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
    SELECT 1 FROM core.state_transition WHERE entity = TG_ARGV[0] AND from_status = OLD.status AND to_status = NEW.status) THEN
    RAISE EXCEPTION 'STATE_INVALID: % tidak boleh dari % ke %', TG_ARGV[0], OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_state BEFORE UPDATE OF status ON ops.trip          FOR EACH ROW EXECUTE FUNCTION core.check_transition('trip');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON sales.booking     FOR EACH ROW EXECUTE FUNCTION core.check_transition('booking');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON sales.ticket      FOR EACH ROW EXECUTE FUNCTION core.check_transition('ticket');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON sales.refund      FOR EACH ROW EXECUTE FUNCTION core.check_transition('refund');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON maint.finding     FOR EACH ROW EXECUTE FUNCTION core.check_transition('finding');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON maint.work_order  FOR EACH ROW EXECUTE FUNCTION core.check_transition('work_order');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON charter.request   FOR EACH ROW EXECUTE FUNCTION core.check_transition('charter');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON pricing.rule      FOR EACH ROW EXECUTE FUNCTION core.check_transition('price');
CREATE TRIGGER a_state BEFORE UPDATE OF status ON pricing.fare      FOR EACH ROW EXECUTE FUNCTION core.check_transition('price');

-- Harga yang sudah disetujui tidak boleh diedit; buat versi baru.
CREATE FUNCTION pricing.freeze_approved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('APPROVED','RETIRED') AND to_jsonb(NEW) - 'status' IS DISTINCT FROM to_jsonb(OLD) - 'status' THEN
    RAISE EXCEPTION 'PRICE_FROZEN: harga yang sudah disetujui tidak boleh diubah';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_freeze BEFORE UPDATE ON pricing.rule FOR EACH ROW EXECUTE FUNCTION pricing.freeze_approved();
CREATE TRIGGER b_freeze BEFORE UPDATE ON pricing.fare FOR EACH ROW EXECUTE FUNCTION pricing.freeze_approved();

-- ===== kelaikan bus: NULL = boleh jalan =====
CREATE FUNCTION fleet.block_reason(v uuid, on_date date) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN (SELECT status FROM fleet.vehicle WHERE id = v) <> 'ACTIVE' THEN 'Bus sudah tidak aktif'
    WHEN EXISTS (SELECT 1 FROM fleet.vehicle_hold WHERE vehicle_id = v AND released_at IS NULL)
      THEN 'Bus terkunci: ' || (SELECT reason FROM fleet.vehicle_hold WHERE vehicle_id = v AND released_at IS NULL ORDER BY opened_at LIMIT 1)
    ELSE (SELECT 'Dokumen tidak berlaku: ' || string_agg(k, ', ' ORDER BY k)
          FROM (SELECT jsonb_array_elements_text(value) AS k FROM core.setting WHERE key = 'fleet.required_documents') r
          WHERE NOT EXISTS (SELECT 1 FROM fleet.vehicle_document d
            WHERE d.vehicle_id = v AND d.kind = r.k AND on_date BETWEEN d.issued_on AND d.expires_on))
  END $$;

CREATE FUNCTION ops.trip_layout(t ops.trip) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT layout_id FROM fleet.vehicle_type
  WHERE id = COALESCE((SELECT type_id FROM fleet.vehicle WHERE id = t.vehicle_id), t.vehicle_type_id) $$;

CREATE FUNCTION ops.trip_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE why text; missing text; tz text; new_vehicle boolean;
BEGIN
  new_vehicle := NEW.vehicle_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id);
  SELECT b.timezone INTO tz FROM network.route r JOIN iam.branch b ON b.id = r.branch_id WHERE r.id = NEW.route_id;
  IF new_vehicle OR (NEW.status IN ('BOARDING','DEPARTED') AND TG_OP = 'UPDATE' AND NEW.status <> OLD.status) THEN
    IF NEW.vehicle_id IS NULL THEN RAISE EXCEPTION 'TRIP_NO_VEHICLE: bus belum ditentukan'; END IF;
    why := fleet.block_reason(NEW.vehicle_id, (NEW.arrive_at AT TIME ZONE tz)::date);
    IF why IS NOT NULL THEN RAISE EXCEPTION 'VEHICLE_BLOCKED: %', why; END IF;
  END IF;
  IF new_vehicle THEN   -- bus pengganti harus punya semua kursi yang sudah terjual
    SELECT string_agg(DISTINCT k.seat_no, ', ') INTO missing FROM sales.ticket k
    WHERE k.trip_id = NEW.id AND k.seat_no IS NOT NULL AND k.status IN ('HELD','ISSUED','BOARDED')
      AND (NOT EXISTS (SELECT 1 FROM fleet.seat_layout_cell c WHERE c.layout_id = ops.trip_layout(NEW) AND c.seat_no = k.seat_no)
        OR EXISTS (SELECT 1 FROM fleet.seat_block b WHERE b.vehicle_id = NEW.vehicle_id AND b.seat_no = k.seat_no AND b.released_at IS NULL));
    IF missing IS NOT NULL THEN RAISE EXCEPTION 'SEAT_MISMATCH: kursi % tidak ada di bus pengganti', missing; END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status = 'DEPARTED' AND OLD.status <> 'DEPARTED' THEN
    IF NOT EXISTS (SELECT 1 FROM ops.trip_crew tc JOIN ops.crew c ON c.id = tc.crew_id
        WHERE tc.trip_id = NEW.id AND tc.active AND tc.duty = 'DRIVER' AND tc.confirmed_at IS NOT NULL AND c.active
          AND c.licence_expires_on >= (NEW.arrive_at AT TIME ZONE tz)::date) THEN
      RAISE EXCEPTION 'DRIVER_NOT_READY: pramudi belum konfirmasi atau SIM tidak berlaku'; END IF;
    IF NOT EXISTS (SELECT 1 FROM maint.inspection i JOIN maint.checklist c ON c.id = i.checklist_id
        WHERE i.trip_id = NEW.id AND i.vehicle_id = NEW.vehicle_id AND c.kind = 'PRE_TRIP' AND i.result IN ('PASS','MINOR')) THEN
      RAISE EXCEPTION 'INSPECTION_REQUIRED: pemeriksaan sebelum berangkat belum lulus'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE INSERT OR UPDATE ON ops.trip FOR EACH ROW EXECUTE FUNCTION ops.trip_guard();

CREATE FUNCTION ops.trip_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.vehicle_id IS NULL OR NEW.status = 'CANCELLED' THEN DELETE FROM fleet.vehicle_assignment WHERE trip_id = NEW.id;
  ELSE INSERT INTO fleet.vehicle_assignment (vehicle_id, during, trip_id)
       VALUES (NEW.vehicle_id, tstzrange(NEW.depart_at, NEW.arrive_at), NEW.id)
       ON CONFLICT (trip_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, during = EXCLUDED.during;
  END IF;
  UPDATE ops.trip_crew SET during = tstzrange(NEW.depart_at, NEW.arrive_at), active = NEW.status <> 'CANCELLED' WHERE trip_id = NEW.id;
  IF TG_OP = 'UPDATE' AND (NEW.status, NEW.vehicle_id, NEW.delay_min) IS DISTINCT FROM (OLD.status, OLD.vehicle_id, OLD.delay_min) THEN
    INSERT INTO core.outbox (topic, payload) VALUES ('trip.changed', jsonb_build_object('tripId', NEW.id, 'status', NEW.status,
      'vehicleChanged', NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id, 'delayMin', NEW.delay_min));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER z_sync AFTER INSERT OR UPDATE ON ops.trip FOR EACH ROW EXECUTE FUNCTION ops.trip_sync();

CREATE FUNCTION ops.crew_range() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN SELECT tstzrange(depart_at, arrive_at), status <> 'CANCELLED' INTO NEW.during, NEW.active FROM ops.trip WHERE id = NEW.trip_id; RETURN NEW; END $$;
CREATE TRIGGER a_range BEFORE INSERT ON ops.trip_crew FOR EACH ROW EXECUTE FUNCTION ops.crew_range();

-- ===== sewa dan bengkel memakai kalender bus yang sama =====
CREATE FUNCTION charter.assign() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r charter.request; why text;
BEGIN
  SELECT * INTO r FROM charter.request WHERE id = NEW.request_id;
  why := fleet.block_reason(NEW.vehicle_id, r.return_at::date);
  IF why IS NOT NULL THEN RAISE EXCEPTION 'VEHICLE_BLOCKED: %', why; END IF;
  INSERT INTO fleet.vehicle_assignment (vehicle_id, during, charter_vehicle_id) VALUES (NEW.vehicle_id, tstzrange(r.pickup_at, r.return_at), NEW.id)
  ON CONFLICT (charter_vehicle_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, during = EXCLUDED.during;
  RETURN NULL;
END $$;
CREATE TRIGGER z_assign AFTER INSERT OR UPDATE ON charter.vehicle FOR EACH ROW EXECUTE FUNCTION charter.assign();
CREATE FUNCTION charter.request_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'CANCELLED' THEN DELETE FROM fleet.vehicle_assignment a USING charter.vehicle v WHERE a.charter_vehicle_id = v.id AND v.request_id = NEW.id;
  ELSE UPDATE fleet.vehicle_assignment a SET during = tstzrange(NEW.pickup_at, NEW.return_at) FROM charter.vehicle v WHERE a.charter_vehicle_id = v.id AND v.request_id = NEW.id;
  END IF; RETURN NULL;
END $$;
CREATE TRIGGER z_sync AFTER UPDATE ON charter.request FOR EACH ROW EXECUTE FUNCTION charter.request_sync();
CREATE FUNCTION maint.work_order_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.planned IS NULL OR NEW.status IN ('DONE','CANCELLED') THEN DELETE FROM fleet.vehicle_assignment WHERE work_order_id = NEW.id;
  ELSE INSERT INTO fleet.vehicle_assignment (vehicle_id, during, work_order_id) VALUES (NEW.vehicle_id, NEW.planned, NEW.id)
       ON CONFLICT (work_order_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, during = EXCLUDED.during;
  END IF; RETURN NULL;
END $$;
CREATE TRIGGER z_sync AFTER INSERT OR UPDATE ON maint.work_order FOR EACH ROW EXECUTE FUNCTION maint.work_order_sync();

-- ===== tiket =====
CREATE FUNCTION sales.ticket_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ops.trip; r network.route; cap int; used int;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = NEW.trip_id FOR NO KEY UPDATE;  -- antre per perjalanan
  SELECT * INTO r FROM network.route WHERE id = t.route_id;
  IF t.status NOT IN ('SCHEDULED','BOARDING') THEN RAISE EXCEPTION 'TRIP_CLOSED: perjalanan sudah ditutup'; END IF;
  IF NOT EXISTS (SELECT 1 FROM network.route_stop WHERE route_id = r.id AND seq = NEW.from_seq AND pickup)
     OR NOT EXISTS (SELECT 1 FROM network.route_stop WHERE route_id = r.id AND seq = NEW.to_seq AND dropoff) THEN
    RAISE EXCEPTION 'STOP_INVALID: titik naik atau turun tidak valid'; END IF;
  IF r.seat_selection THEN
    IF NEW.seat_no IS NULL OR NOT EXISTS (SELECT 1 FROM fleet.seat_layout_cell WHERE layout_id = ops.trip_layout(t) AND seat_no = NEW.seat_no) THEN
      RAISE EXCEPTION 'SEAT_INVALID: kursi tidak ada'; END IF;
    IF EXISTS (SELECT 1 FROM fleet.seat_block WHERE vehicle_id = t.vehicle_id AND seat_no = NEW.seat_no AND released_at IS NULL) THEN
      RAISE EXCEPTION 'SEAT_BLOCKED: kursi sedang ditutup'; END IF;
  ELSE
    IF NEW.seat_no IS NOT NULL THEN RAISE EXCEPTION 'SEAT_INVALID: layanan ini tanpa pilih kursi'; END IF;
    SELECT capacity INTO cap FROM fleet.vehicle_type WHERE id = COALESCE((SELECT type_id FROM fleet.vehicle WHERE id = t.vehicle_id), t.vehicle_type_id);
    SELECT count(*) INTO used FROM sales.ticket WHERE trip_id = t.id AND status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW')
      AND int4range(from_seq, to_seq) && int4range(NEW.from_seq, NEW.to_seq);
    IF used >= cap THEN RAISE EXCEPTION 'TRIP_FULL: bus sudah penuh'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_guard BEFORE INSERT ON sales.ticket FOR EACH ROW EXECUTE FUNCTION sales.ticket_guard();
-- Pindah kursi/perjalanan = tiket baru (reschedule), bukan edit.
CREATE FUNCTION sales.ticket_freeze() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF (NEW.trip_id, NEW.from_seq, NEW.to_seq, NEW.price, NEW.booking_id) IS DISTINCT FROM (OLD.trip_id, OLD.from_seq, OLD.to_seq, OLD.price, OLD.booking_id)
  OR NEW.seat_no IS DISTINCT FROM OLD.seat_no THEN RAISE EXCEPTION 'TICKET_FROZEN: tiket tidak boleh diedit'; END IF; RETURN NEW; END $$;
CREATE TRIGGER c_freeze BEFORE UPDATE ON sales.ticket FOR EACH ROW EXECUTE FUNCTION sales.ticket_freeze();

-- ===== harga: satu-satunya sumber perhitungan =====
CREATE FUNCTION pricing.quote(p_trip uuid, p_from int, p_to int)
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
  base := f.amount;
  total := LEAST(GREATEST((round((f.amount + adj) / 500) * 500)::bigint, f.floor_amount), f.ceiling_amount);
  detail := jsonb_build_object('fareId', f.id, 'base', base, 'adjustments', items, 'capped', total <> (round((f.amount + adj) / 500) * 500)::bigint, 'total', total);
  RETURN NEXT;
END $$;

-- ===== pembayaran: aman bila webhook datang berkali-kali =====
CREATE FUNCTION sales.confirm_payment(p_provider text, p_event text, p_ref text, p_amount bigint) RETURNS text LANGUAGE plpgsql AS $$
DECLARE p sales.payment; b sales.booking; res text;
BEGIN
  INSERT INTO sales.payment_event (provider, event_id, provider_ref, amount) VALUES (p_provider, p_event, p_ref, p_amount) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN 'DUPLICATE'; END IF;
  -- Urutan kunci selalu booking dulu, sama dengan expire_bookings.
  SELECT bk.* INTO b FROM sales.booking bk JOIN sales.payment y ON y.booking_id = bk.id WHERE y.provider = p_provider AND y.provider_ref = p_ref FOR UPDATE OF bk;
  SELECT * INTO p FROM sales.payment WHERE provider = p_provider AND provider_ref = p_ref FOR UPDATE;
  IF p.id IS NULL THEN res := 'UNKNOWN';
  ELSIF p.status IN ('PAID','PAID_LATE') THEN res := 'ALREADY_PAID';
  ELSIF p.amount <> p_amount THEN res := 'AMOUNT_MISMATCH';
  ELSIF b.status = 'PENDING' THEN
    UPDATE sales.payment SET status = 'PAID', paid_at = now() WHERE id = p.id;
    UPDATE sales.booking SET status = 'PAID' WHERE id = b.id;
    UPDATE sales.ticket SET status = 'ISSUED' WHERE booking_id = b.id AND status = 'HELD';
    INSERT INTO core.outbox (topic, payload) VALUES ('booking.paid', jsonb_build_object('bookingId', b.id)); res := 'PAID';
  ELSE  -- uang masuk setelah kursi dilepas: jangan terbitkan tiket, kembalikan dana
    UPDATE sales.payment SET status = 'PAID_LATE', paid_at = now() WHERE id = p.id;
    INSERT INTO core.outbox (topic, payload) VALUES ('payment.late', jsonb_build_object('paymentId', p.id)); res := 'PAID_LATE';
  END IF;
  UPDATE sales.payment_event SET outcome = res WHERE provider = p_provider AND event_id = p_event;
  RETURN res;
END $$;

CREATE FUNCTION sales.expire_bookings() RETURNS int LANGUAGE plpgsql AS $$
DECLARE x uuid; n int := 0;
BEGIN
  FOR x IN SELECT id FROM sales.booking WHERE status = 'PENDING' AND expires_at < now() ORDER BY id FOR UPDATE SKIP LOCKED LOOP
    UPDATE sales.booking SET status = 'EXPIRED' WHERE id = x;
    UPDATE sales.ticket SET status = 'CANCELLED' WHERE booking_id = x AND status = 'HELD';
    UPDATE sales.payment SET status = 'EXPIRED' WHERE booking_id = x AND status = 'PENDING';
    n := n + 1;
  END LOOP; RETURN n;
END $$;

CREATE FUNCTION sales.refund_quote(p_ticket uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (eligible boolean, reason text, amount bigint, fee bigint) LANGUAGE plpgsql STABLE AS $$
DECLARE k sales.ticket; b sales.booking; t ops.trip; svc text;
BEGIN
  SELECT * INTO k FROM sales.ticket WHERE id = p_ticket; SELECT * INTO b FROM sales.booking WHERE id = k.booking_id;
  SELECT * INTO t FROM ops.trip WHERE id = k.trip_id; SELECT service INTO svc FROM network.route WHERE id = t.route_id;
  eligible := false; amount := 0; fee := 0;
  IF k.status IS DISTINCT FROM 'ISSUED' THEN reason := 'Tiket tidak aktif';
  ELSIF t.status = 'CANCELLED' THEN eligible := true; reason := 'Dibatalkan DAMRI'; amount := round(k.price * core.num('refund.operator_cancel_pct') / 100);
  ELSIF b.channel NOT IN ('APP','WEB') THEN reason := 'Refund hanya untuk pembelian lewat aplikasi atau web';
  ELSIF svc = 'AIRPORT' THEN reason := 'Angkutan Bandara tidak dapat direfund';
  ELSIF k.price <= core.num('refund.min_price') THEN reason := 'Nilai tiket di bawah batas refund';
  ELSIF p_at > t.depart_at - make_interval(hours => core.num('refund.cutoff_hours')::int) THEN reason := 'Batas waktu refund sudah lewat';
  ELSE eligible := true; reason := 'Sesuai ketentuan';
    fee := round(core.num('refund.admin_fee') * (1 + core.num('refund.admin_fee_vat_pct') / 100));
    amount := round(k.price * core.num('refund.pct') / 100) - fee;
  END IF; RETURN NEXT;
END $$;

-- ===== inspeksi =====
CREATE FUNCTION maint.submit_inspection(p_id uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE i maint.inspection; missing int; res text;
BEGIN
  SELECT * INTO i FROM maint.inspection WHERE id = p_id FOR UPDATE;
  IF i.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: inspeksi tidak ada'; END IF;
  IF i.submitted_at IS NOT NULL THEN RETURN i.result; END IF;            -- kirim ulang aman
  SELECT count(*) INTO missing FROM maint.checklist_item c WHERE c.checklist_id = i.checklist_id
    AND NOT EXISTS (SELECT 1 FROM maint.inspection_answer a WHERE a.inspection_id = i.id AND a.item_id = c.id);
  IF missing > 0 THEN RAISE EXCEPTION 'CHECKLIST_INCOMPLETE: % butir belum diisi', missing; END IF;
  INSERT INTO maint.finding (vehicle_id, inspection_id, item_id, severity, description)
    SELECT i.vehicle_id, i.id, c.id, CASE WHEN c.critical THEN 'CRITICAL' ELSE 'MINOR' END, c.label || ': ' || a.note
    FROM maint.inspection_answer a JOIN maint.checklist_item c ON c.id = a.item_id WHERE a.inspection_id = i.id AND a.answer = 'NOT_OK';
  SELECT CASE WHEN count(*) = 0 THEN 'PASS' WHEN bool_or(severity = 'CRITICAL') THEN 'CRITICAL' ELSE 'MINOR' END INTO res FROM maint.finding WHERE inspection_id = i.id;
  IF res = 'CRITICAL' THEN
    INSERT INTO fleet.vehicle_hold (vehicle_id, source, inspection_id, reason, opened_by)
      SELECT i.vehicle_id, 'INSPECTION', i.id, string_agg(description, '; '), i.inspector_id FROM maint.finding WHERE inspection_id = i.id AND severity = 'CRITICAL';
    INSERT INTO core.outbox (topic, payload) VALUES ('vehicle.held', jsonb_build_object('vehicleId', i.vehicle_id, 'inspectionId', i.id, 'tripId', i.trip_id));
  END IF;
  UPDATE maint.inspection SET submitted_at = now(), result = res WHERE id = i.id;
  UPDATE fleet.vehicle SET odometer_km = GREATEST(odometer_km, i.odometer_km) WHERE id = i.vehicle_id;
  RETURN res;
END $$;
CREATE FUNCTION maint.answer_freeze() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF EXISTS (SELECT 1 FROM maint.inspection WHERE id = COALESCE(NEW.inspection_id, OLD.inspection_id) AND submitted_at IS NOT NULL) THEN
  RAISE EXCEPTION 'INSPECTION_LOCKED: laporan yang sudah dikirim tidak boleh diubah'; END IF; RETURN COALESCE(NEW, OLD); END $$;
CREATE TRIGGER a_freeze BEFORE INSERT OR UPDATE OR DELETE ON maint.inspection_answer FOR EACH ROW EXECUTE FUNCTION maint.answer_freeze();

CREATE FUNCTION fleet.hold_release_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.released_at IS NOT NULL AND OLD.released_at IS NULL AND EXISTS (SELECT 1 FROM maint.finding
    WHERE inspection_id = NEW.inspection_id AND severity = 'CRITICAL' AND status <> 'VERIFIED') THEN
  RAISE EXCEPTION 'HOLD_NOT_CLEARED: temuan kritis belum disahkan'; END IF; RETURN NEW; END $$;
CREATE TRIGGER a_guard BEFORE UPDATE ON fleet.vehicle_hold FOR EACH ROW EXECUTE FUNCTION fleet.hold_release_guard();

-- ===== skor risiko: terbuka dan bisa dijelaskan, bukan prediksi =====
CREATE VIEW maint.v_vehicle_risk AS
WITH s AS (
  SELECT v.id, v.code, v.plate_no, v.branch_id,
    LEAST((extract(year FROM current_date) - v.year_made) / core.num('risk.max_age_years'), 1) * 25 AS age_pts,
    LEAST(v.odometer_km / core.num('risk.max_odometer_km'), 1) * 15 AS odo_pts,
    LEAST((SELECT COALESCE(sum(CASE severity WHEN 'CRITICAL' THEN 15 ELSE 4 END), 0) FROM maint.finding f WHERE f.vehicle_id = v.id AND f.status <> 'VERIFIED'), 25) AS finding_pts,
    CASE WHEN fleet.block_reason(v.id, current_date) LIKE 'Dokumen%' THEN 20
         WHEN EXISTS (SELECT 1 FROM jsonb_array_elements_text((SELECT value FROM core.setting WHERE key = 'fleet.required_documents')) k
           WHERE (SELECT max(expires_on) FROM fleet.vehicle_document d WHERE d.vehicle_id = v.id AND d.kind = k) <= current_date + 30) THEN 10 ELSE 0 END AS doc_pts,
    CASE WHEN EXISTS (SELECT 1 FROM maint.service_plan p LEFT JOIN LATERAL (SELECT done_on, odometer_km FROM maint.service_record r
           WHERE r.vehicle_id = v.id AND r.plan_id = p.id ORDER BY done_on DESC LIMIT 1) l ON true
         WHERE p.vehicle_type_id = v.type_id AND (l.done_on IS NULL OR l.done_on + p.every_days < current_date OR l.odometer_km + p.every_km < v.odometer_km)) THEN 15 ELSE 0 END AS service_pts
  FROM fleet.vehicle v WHERE v.status = 'ACTIVE')
SELECT *, round(age_pts + odo_pts + finding_pts + doc_pts + service_pts)::int AS score, fleet.block_reason(id, current_date) AS blocked_by FROM s;

-- Pusat kendali: perjalanan yang perlu tindakan
CREATE VIEW ops.v_trip_attention AS
SELECT t.id, t.code, t.depart_at, t.vehicle_id, t.reason FROM (
  SELECT tr.*, CASE WHEN tr.vehicle_id IS NULL THEN 'Bus belum ditentukan' ELSE fleet.block_reason(tr.vehicle_id, tr.service_date) END AS reason
  FROM ops.trip tr WHERE tr.status IN ('SCHEDULED','BOARDING') AND tr.depart_at < now() + interval '48 hours') t WHERE t.reason IS NOT NULL;

-- ===== jejak audit =====
CREATE FUNCTION audit.capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE hide text[] := ARRAY['password_hash','nik_enc','passport_enc','account_enc']; o jsonb; n jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD) - hide; END IF; IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW) - hide; END IF;
  INSERT INTO audit.log (actor_id, action, entity, entity_id, before, after) VALUES (NULLIF(current_setting('app.user_id', true), '')::uuid, TG_OP,
    TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, COALESCE(n, o) ->> COALESCE(TG_ARGV[0], 'id'), o, n);
  RETURN NULL;
END $$;
DO $$ DECLARE x text; BEGIN
  FOREACH x IN ARRAY ARRAY['iam.app_user','iam.user_role','pricing.fare','pricing.rule','pricing.promo','fleet.vehicle','fleet.vehicle_document',
    'fleet.vehicle_hold','fleet.seat_block','ops.trip','sales.refund','sales.cash_session','maint.finding','maint.work_order','charter.quote'] LOOP
    EXECUTE format('CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', x);
  END LOOP; END $$;
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON core.setting FOR EACH ROW EXECUTE FUNCTION audit.capture('key');
CREATE FUNCTION audit.readonly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'AUDIT_READONLY: jejak audit tidak boleh diubah'; END $$;
CREATE TRIGGER a_ro BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.log FOR EACH STATEMENT EXECUTE FUNCTION audit.readonly();

-- Akun aplikasi: tidak bisa mengubah skema atau menulis langsung ke audit.
DO $$ DECLARE s text; BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'damri_app') THEN CREATE ROLE damri_app NOLOGIN; END IF;
  FOREACH s IN ARRAY ARRAY['core','iam','network','fleet','ops','pricing','sales','maint','charter','cargo','care'] LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %1$I TO damri_app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %1$I TO damri_app; GRANT USAGE ON ALL SEQUENCES IN SCHEMA %1$I TO damri_app; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %1$I TO damri_app', s);
  END LOOP;
  GRANT USAGE ON SCHEMA audit TO damri_app; GRANT SELECT ON audit.log TO damri_app;
  REVOKE INSERT, UPDATE, DELETE ON core.state_transition FROM damri_app; REVOKE DELETE ON sales.ticket, sales.payment, sales.booking, sales.refund FROM damri_app;
END $$;
COMMIT;
