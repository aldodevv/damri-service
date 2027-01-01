-- DAMRI Terintegrasi: DDL. PostgreSQL 17, tanpa PostGIS.
-- Satu schema per modul backend. Uang = bigint rupiah. Waktu = timestamptz.
-- Kolom *_enc dienkripsi oleh backend (kunci di KMS), bukan oleh database.
BEGIN;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE SCHEMA core;    CREATE SCHEMA iam;     CREATE SCHEMA network; CREATE SCHEMA fleet;
CREATE SCHEMA ops;     CREATE SCHEMA pricing; CREATE SCHEMA sales;   CREATE SCHEMA maint;
CREATE SCHEMA charter; CREATE SCHEMA cargo;   CREATE SCHEMA care;    CREATE SCHEMA audit;
CREATE SCHEMA staging;

-- ===== core =====
CREATE TABLE core.setting (
  key text PRIMARY KEY, value jsonb NOT NULL, description text NOT NULL,
  is_assumption boolean NOT NULL DEFAULT false,  -- true = belum dikonfirmasi DAMRI
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
CREATE TABLE core.state_transition (
  entity text NOT NULL, from_status text NOT NULL, to_status text NOT NULL,
  PRIMARY KEY (entity, from_status, to_status)
);
-- Outbox: ditulis satu transaksi dengan perubahan data, dikirim oleh worker.
CREATE TABLE core.outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, topic text NOT NULL, payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), published_at timestamptz, attempts int NOT NULL DEFAULT 0
);
CREATE INDEX ON core.outbox (id) WHERE published_at IS NULL;
CREATE TABLE core.idempotency_key (
  scope text NOT NULL, key text NOT NULL, request_hash text NOT NULL, response jsonb, status_code int,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (scope, key)
);

-- ===== iam =====
CREATE TABLE iam.branch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, name text NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Jakarta', active boolean NOT NULL DEFAULT true
);
CREATE TABLE iam.app_user (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('CUSTOMER','STAFF','SYSTEM')),
  full_name text NOT NULL, email citext UNIQUE, phone text UNIQUE, password_hash text,
  employee_no text UNIQUE, branch_id uuid REFERENCES iam.branch,
  mfa_enabled boolean NOT NULL DEFAULT false, easy_mode boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','DELETED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'STAFF' OR employee_no IS NOT NULL)
);
CREATE TABLE iam.role (code text PRIMARY KEY, name text NOT NULL, mfa_required boolean NOT NULL DEFAULT false);
CREATE TABLE iam.permission (code text PRIMARY KEY, description text NOT NULL);
CREATE TABLE iam.role_permission (
  role_code text REFERENCES iam.role, permission_code text REFERENCES iam.permission,
  PRIMARY KEY (role_code, permission_code)
);
CREATE TABLE iam.user_role (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES iam.app_user, role_code text NOT NULL REFERENCES iam.role,
  branch_id uuid REFERENCES iam.branch,          -- NULL = semua cabang
  UNIQUE NULLS NOT DISTINCT (user_id, role_code, branch_id)
);
CREATE TABLE iam.session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES iam.app_user,
  refresh_hash text NOT NULL UNIQUE, device_name text, created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE INDEX ON iam.session (user_id);
CREATE TABLE iam.saved_passenger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES iam.app_user,
  full_name text NOT NULL, title text NOT NULL, phone text, relation text,
  nik_enc bytea, nik_last4 text CHECK (nik_last4 ~ '^\d{4}$'), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON iam.saved_passenger (owner_id);

-- ===== network: halte, rute, loket =====
CREATE TABLE network.stop (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('TERMINAL','POOL','STATION','AIRPORT','REST_AREA','PORT','BORDER','STOP')),
  city text NOT NULL, address text, landmark text, timezone text NOT NULL DEFAULT 'Asia/Jakarta',
  lat double precision CHECK (lat BETWEEN -90 AND 90), lng double precision CHECK (lng BETWEEN -180 AND 180),
  wheelchair boolean, active boolean NOT NULL DEFAULT true
);
CREATE TABLE network.route (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, name text NOT NULL,
  service text NOT NULL CHECK (service IN ('CITY','INTERCITY','CROSS_BORDER','AIRPORT','TOURISM','LOGISTICS','PIONEER')),
  branch_id uuid NOT NULL REFERENCES iam.branch, distance_km int CHECK (distance_km > 0),
  passport_required boolean NOT NULL DEFAULT false, seat_selection boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE network.route_stop (
  route_id uuid REFERENCES network.route ON DELETE CASCADE, seq int CHECK (seq > 0),
  stop_id uuid NOT NULL REFERENCES network.stop, offset_min int NOT NULL CHECK (offset_min >= 0),
  pickup boolean NOT NULL DEFAULT true, dropoff boolean NOT NULL DEFAULT true,
  PRIMARY KEY (route_id, seq), UNIQUE (route_id, stop_id)
);
CREATE TABLE network.counter (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, city text NOT NULL, address text NOT NULL,
  branch_id uuid REFERENCES iam.branch, stop_id uuid REFERENCES network.stop, phone text, open_hours jsonb,
  lat double precision, lng double precision, active boolean NOT NULL DEFAULT true,
  verified_at timestamptz                         -- NULL = hasil riset, belum dicek cabang
);
CREATE INDEX ON network.counter (city);

-- ===== fleet: armada =====
CREATE TABLE fleet.service_class (code text PRIMARY KEY, name text NOT NULL, rank int NOT NULL);
CREATE TABLE fleet.seat_layout (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL, version int NOT NULL DEFAULT 1,
  name text NOT NULL, verified boolean NOT NULL DEFAULT false, UNIQUE (code, version)
);
CREATE TABLE fleet.seat_layout_cell (
  layout_id uuid REFERENCES fleet.seat_layout ON DELETE CASCADE, deck int NOT NULL DEFAULT 1,
  row_no int NOT NULL, col_no int NOT NULL,
  kind text NOT NULL CHECK (kind IN ('SEAT','DRIVER','TOILET','DOOR','STAIR','AISLE')),
  seat_no text, position text CHECK (position IN ('WINDOW','AISLE','SINGLE')),
  PRIMARY KEY (layout_id, deck, row_no, col_no), UNIQUE (layout_id, seat_no),
  CHECK ((kind = 'SEAT') = (seat_no IS NOT NULL))
);
CREATE TABLE fleet.vehicle_type (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, name text NOT NULL,
  body text NOT NULL CHECK (body IN ('BIG_BUS','MEDIUM_BUS','MICRO_BUS','SHUTTLE','TRUCK')),
  class_code text REFERENCES fleet.service_class, layout_id uuid REFERENCES fleet.seat_layout,
  capacity int NOT NULL CHECK (capacity >= 0), amenities text[] NOT NULL DEFAULT '{}'
);
CREATE TABLE fleet.vehicle (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, plate_no text NOT NULL UNIQUE,
  type_id uuid NOT NULL REFERENCES fleet.vehicle_type, branch_id uuid NOT NULL REFERENCES iam.branch,
  year_made int NOT NULL CHECK (year_made BETWEEN 1990 AND 2100), odometer_km int NOT NULL DEFAULT 0 CHECK (odometer_km >= 0),
  chassis_no text UNIQUE, engine_no text, gps_device_id text UNIQUE,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RETIRED')),
  is_demo boolean NOT NULL DEFAULT false
);
CREATE INDEX ON fleet.vehicle (branch_id);
CREATE TABLE fleet.vehicle_document (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  kind text NOT NULL CHECK (kind IN ('STNK','BLUE','KPS','INSURANCE')),  -- BLUE = uji berkala, KPS = kartu pengawasan
  number text NOT NULL, issued_on date NOT NULL, expires_on date NOT NULL, file_key text,
  CHECK (expires_on > issued_on)
);
CREATE INDEX ON fleet.vehicle_document (vehicle_id, kind, expires_on DESC);
CREATE INDEX ON fleet.vehicle_document (expires_on);
CREATE TABLE fleet.seat_block (                    -- kursi rusak / ditutup
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  seat_no text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz
);
CREATE UNIQUE INDEX ON fleet.seat_block (vehicle_id, seat_no) WHERE released_at IS NULL;
CREATE TABLE fleet.vehicle_hold (                  -- bus terkunci selama ada baris tanpa released_at
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  source text NOT NULL CHECK (source IN ('INSPECTION','MANUAL','INCIDENT')), inspection_id uuid,
  reason text NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(), opened_by uuid REFERENCES iam.app_user,
  released_at timestamptz, released_by uuid REFERENCES iam.app_user, release_note text,
  CHECK ((released_at IS NULL) = (released_by IS NULL))
);
CREATE INDEX ON fleet.vehicle_hold (vehicle_id) WHERE released_at IS NULL;

-- ===== ops: perjalanan dan kru =====
CREATE TABLE ops.crew (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL UNIQUE REFERENCES iam.app_user,
  branch_id uuid NOT NULL REFERENCES iam.branch, kind text NOT NULL CHECK (kind IN ('DRIVER','ATTENDANT')),
  licence_class text, licence_expires_on date, active boolean NOT NULL DEFAULT true,
  CHECK (kind <> 'DRIVER' OR licence_expires_on IS NOT NULL)
);
CREATE TABLE ops.trip_template (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), route_id uuid NOT NULL REFERENCES network.route,
  vehicle_type_id uuid NOT NULL REFERENCES fleet.vehicle_type, depart_time time NOT NULL,
  weekdays int[] NOT NULL DEFAULT '{1,2,3,4,5,6,7}', valid_from date NOT NULL, valid_until date,
  UNIQUE (route_id, vehicle_type_id, depart_time, valid_from)
);
CREATE TABLE ops.trip (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE,
  template_id uuid REFERENCES ops.trip_template, route_id uuid NOT NULL REFERENCES network.route,
  vehicle_type_id uuid NOT NULL REFERENCES fleet.vehicle_type, vehicle_id uuid REFERENCES fleet.vehicle,
  service_date date NOT NULL, depart_at timestamptz NOT NULL, arrive_at timestamptz NOT NULL,
  delay_min int NOT NULL DEFAULT 0 CHECK (delay_min >= 0),
  status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED','BOARDING','DEPARTED','ARRIVED','CANCELLED')),
  inventory_owner text NOT NULL DEFAULT 'LOCAL' CHECK (inventory_owner IN ('LOCAL','DAMRI')),
  external_ref text, is_demo boolean NOT NULL DEFAULT false,
  CHECK (arrive_at > depart_at), CHECK (inventory_owner = 'LOCAL' OR external_ref IS NOT NULL)
);
CREATE INDEX ON ops.trip (route_id, service_date);
CREATE INDEX ON ops.trip (vehicle_id, depart_at);
CREATE INDEX ON ops.trip (status, depart_at);
CREATE TABLE ops.trip_crew (
  trip_id uuid REFERENCES ops.trip, crew_id uuid REFERENCES ops.crew,
  duty text NOT NULL CHECK (duty IN ('DRIVER','CO_DRIVER','ATTENDANT')),
  during tstzrange, active boolean NOT NULL DEFAULT true, confirmed_at timestamptz,
  PRIMARY KEY (trip_id, crew_id),
  EXCLUDE USING gist (crew_id WITH =, during WITH &&) WHERE (active)   -- kru tidak bisa di dua bus
);
CREATE TABLE ops.trip_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, client_uuid uuid UNIQUE, trip_id uuid NOT NULL REFERENCES ops.trip,
  kind text NOT NULL, at timestamptz NOT NULL DEFAULT now(), by_user uuid REFERENCES iam.app_user,
  lat double precision, lng double precision, data jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX ON ops.trip_event (trip_id, at);
CREATE TABLE ops.incident (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_uuid uuid UNIQUE, trip_id uuid REFERENCES ops.trip,
  vehicle_id uuid REFERENCES fleet.vehicle, reported_by uuid NOT NULL REFERENCES iam.app_user,
  kind text NOT NULL CHECK (kind IN ('BREAKDOWN','ACCIDENT','MEDICAL','SECURITY','TRAFFIC','WEATHER','OTHER')),
  severity text NOT NULL CHECK (severity IN ('LOW','HIGH','EMERGENCY')), description text NOT NULL,
  lat double precision, lng double precision, photo_keys text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','HANDLING','RESOLVED')),
  at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz
);
CREATE INDEX ON ops.incident (status, at);
CREATE TABLE ops.position_latest (                 -- dibaca peta
  vehicle_id uuid PRIMARY KEY REFERENCES fleet.vehicle, trip_id uuid REFERENCES ops.trip,
  lat double precision NOT NULL, lng double precision NOT NULL, speed_kmh real, heading real,
  recorded_at timestamptz NOT NULL, source text NOT NULL CHECK (source IN ('GPS','DRIVER_APP','SIMULATED'))
);
CREATE TABLE ops.position_history (
  vehicle_id uuid NOT NULL, recorded_at timestamptz NOT NULL, lat double precision NOT NULL, lng double precision NOT NULL,
  speed_kmh real, heading real, source text NOT NULL, PRIMARY KEY (vehicle_id, recorded_at)
) PARTITION BY RANGE (recorded_at);
CREATE TABLE ops.position_history_default PARTITION OF ops.position_history DEFAULT; -- worker membuat partisi bulanan

-- ===== pricing =====
CREATE TABLE pricing.fare (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), route_id uuid NOT NULL REFERENCES network.route,
  class_code text NOT NULL REFERENCES fleet.service_class,
  from_stop uuid NOT NULL REFERENCES network.stop, to_stop uuid NOT NULL REFERENCES network.stop,
  amount bigint NOT NULL CHECK (amount > 0), floor_amount bigint NOT NULL CHECK (floor_amount > 0), ceiling_amount bigint NOT NULL,
  valid daterange NOT NULL, status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PENDING','APPROVED','REJECTED','RETIRED')),
  created_by uuid NOT NULL REFERENCES iam.app_user, approved_by uuid REFERENCES iam.app_user,
  CHECK (amount BETWEEN floor_amount AND ceiling_amount), CHECK (from_stop <> to_stop),
  CHECK (status <> 'APPROVED' OR approved_by IS NOT NULL), CHECK (approved_by <> created_by),
  EXCLUDE USING gist (route_id WITH =, class_code WITH =, from_stop WITH =, to_stop WITH =, valid WITH &&) WHERE (status = 'APPROVED')
);
CREATE TABLE pricing.holiday (day date PRIMARY KEY, name text NOT NULL, verified boolean NOT NULL DEFAULT false);
CREATE TABLE pricing.rule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, public_label text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('PERCENT','AMOUNT')), value numeric(12,2) NOT NULL CHECK (value <> 0),
  service text, route_id uuid REFERENCES network.route, class_code text REFERENCES fleet.service_class, -- NULL = semua
  valid daterange NOT NULL, weekdays int[], holiday_only boolean NOT NULL DEFAULT false,
  min_occupancy_pct int CHECK (min_occupancy_pct BETWEEN 0 AND 100), priority int NOT NULL DEFAULT 100,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PENDING','APPROVED','REJECTED','RETIRED')),
  created_by uuid NOT NULL REFERENCES iam.app_user, approved_by uuid REFERENCES iam.app_user, approved_at timestamptz,
  CHECK (status <> 'APPROVED' OR approved_by IS NOT NULL), CHECK (approved_by <> created_by)
);
CREATE TABLE pricing.addon (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('MEAL','BAGGAGE','INSURANCE','FLEX','SEAT','OTHER')),
  price bigint NOT NULL CHECK (price >= 0), unit text NOT NULL DEFAULT 'tiket', active boolean NOT NULL DEFAULT true
);
CREATE TABLE pricing.addon_stock (
  trip_id uuid REFERENCES ops.trip, addon_id uuid REFERENCES pricing.addon,
  qty int NOT NULL CHECK (qty >= 0), sold int NOT NULL DEFAULT 0, PRIMARY KEY (trip_id, addon_id), CHECK (sold BETWEEN 0 AND qty)
);
CREATE TABLE pricing.promo (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code citext NOT NULL UNIQUE, title text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('PERCENT','AMOUNT')), value numeric(12,2) NOT NULL CHECK (value > 0),
  max_discount bigint, min_spend bigint NOT NULL DEFAULT 0, quota int NOT NULL CHECK (quota >= 0),
  used int NOT NULL DEFAULT 0, per_user int NOT NULL DEFAULT 1, valid tstzrange NOT NULL,
  active boolean NOT NULL DEFAULT false, CHECK (used BETWEEN 0 AND quota)
);

-- ===== sales =====
CREATE TABLE sales.cash_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), counter_id uuid NOT NULL REFERENCES network.counter,
  cashier_id uuid NOT NULL REFERENCES iam.app_user, opened_at timestamptz NOT NULL DEFAULT now(), opening_cash bigint NOT NULL CHECK (opening_cash >= 0),
  closed_at timestamptz, expected_cash bigint, counted_cash bigint, approved_by uuid REFERENCES iam.app_user, note text,
  CHECK (approved_by <> cashier_id), CHECK (closed_at IS NULL OR (expected_cash IS NOT NULL AND counted_cash IS NOT NULL))
);
CREATE UNIQUE INDEX ON sales.cash_session (cashier_id) WHERE closed_at IS NULL;
CREATE TABLE sales.booking (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, customer_id uuid REFERENCES iam.app_user,
  channel text NOT NULL CHECK (channel IN ('APP','WEB','COUNTER','PARTNER')), cash_session_id uuid REFERENCES sales.cash_session,
  contact_name text NOT NULL, contact_phone text NOT NULL, contact_email citext,
  fare_total bigint NOT NULL CHECK (fare_total >= 0), addon_total bigint NOT NULL DEFAULT 0 CHECK (addon_total >= 0),
  discount bigint NOT NULL DEFAULT 0 CHECK (discount >= 0),
  total bigint GENERATED ALWAYS AS (fare_total + addon_total - discount) STORED, promo_id uuid REFERENCES pricing.promo,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL, idempotency_key text NOT NULL UNIQUE, external_ref text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), CHECK (discount <= fare_total + addon_total),
  CHECK (channel <> 'COUNTER' OR cash_session_id IS NOT NULL)
);
CREATE INDEX ON sales.booking (customer_id, created_at DESC);
CREATE INDEX ON sales.booking (expires_at) WHERE status = 'PENDING';
CREATE TABLE sales.ticket (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid NOT NULL REFERENCES sales.booking,
  trip_id uuid NOT NULL REFERENCES ops.trip, from_seq int NOT NULL, to_seq int NOT NULL, seat_no text,
  passenger_name text NOT NULL,
  title text NOT NULL CHECK (title IN ('ADULT_MALE','ADULT_FEMALE','CHILD_MALE','CHILD_FEMALE','ELDERLY_MALE','ELDERLY_FEMALE')),
  phone text, nik_enc bytea, nik_last4 text, passport_enc bytea,
  price bigint NOT NULL CHECK (price >= 0), price_detail jsonb NOT NULL DEFAULT '{}',  -- salinan rincian saat dibeli
  status text NOT NULL DEFAULT 'HELD' CHECK (status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW','RESCHEDULED','REFUNDED','CANCELLED')),
  boarded_at timestamptz, boarded_by uuid REFERENCES iam.app_user, CHECK (to_seq > from_seq),
  -- Inti sistem: kursi yang sama tidak bisa terjual dua kali di ruas yang sama.
  CONSTRAINT ticket_seat_once EXCLUDE USING gist (trip_id WITH =, seat_no WITH =, int4range(from_seq, to_seq) WITH &&)
    WHERE (status IN ('HELD','ISSUED','BOARDED','COMPLETED','NO_SHOW'))
);
CREATE INDEX ON sales.ticket (booking_id);
CREATE INDEX ON sales.ticket (trip_id, status);
CREATE TABLE sales.ticket_addon (
  ticket_id uuid REFERENCES sales.ticket, addon_id uuid REFERENCES pricing.addon,
  qty int NOT NULL CHECK (qty > 0), unit_price bigint NOT NULL, PRIMARY KEY (ticket_id, addon_id)
);
CREATE TABLE sales.payment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid NOT NULL REFERENCES sales.booking,
  provider text NOT NULL, method text NOT NULL, provider_ref text NOT NULL, amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','PAID_LATE','FAILED','EXPIRED')),
  created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz, UNIQUE (provider, provider_ref)
);
CREATE INDEX ON sales.payment (booking_id);
CREATE UNIQUE INDEX payment_one_paid ON sales.payment (booking_id) WHERE status = 'PAID';
CREATE TABLE sales.payment_event (                 -- webhook; satu event diproses sekali
  provider text NOT NULL, event_id text NOT NULL, provider_ref text NOT NULL, amount bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(), outcome text, PRIMARY KEY (provider, event_id)
);
CREATE TABLE sales.refund (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid NOT NULL REFERENCES sales.ticket,
  amount bigint NOT NULL CHECK (amount > 0), fee bigint NOT NULL CHECK (fee >= 0), reason text NOT NULL,
  bank_code text NOT NULL, account_enc bytea NOT NULL, account_last4 text NOT NULL,
  status text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','APPROVED','PAID','REJECTED')),
  auto_approved boolean NOT NULL DEFAULT false, requested_by uuid NOT NULL REFERENCES iam.app_user,
  approved_by uuid REFERENCES iam.app_user, created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz,
  CHECK (approved_by <> requested_by), CHECK (status NOT IN ('APPROVED','PAID') OR auto_approved OR approved_by IS NOT NULL)
);
CREATE UNIQUE INDEX refund_once ON sales.refund (ticket_id) WHERE status <> 'REJECTED';
CREATE TABLE sales.reschedule (                    -- PK menjamin 1 kali per tiket
  old_ticket_id uuid PRIMARY KEY REFERENCES sales.ticket, new_ticket_id uuid NOT NULL UNIQUE REFERENCES sales.ticket,
  fee bigint NOT NULL CHECK (fee >= 0), fare_diff bigint NOT NULL CHECK (fare_diff >= 0),
  operator_fault boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sales.waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), trip_id uuid NOT NULL REFERENCES ops.trip, customer_id uuid NOT NULL REFERENCES iam.app_user,
  seats int NOT NULL CHECK (seats BETWEEN 1 AND 4), created_at timestamptz NOT NULL DEFAULT now(), offered_at timestamptz, UNIQUE (trip_id, customer_id)
);

-- ===== maint: inspeksi, audit, bengkel =====
CREATE TABLE maint.checklist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL, version int NOT NULL DEFAULT 1, name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('PRE_TRIP','WEEKLY','MONTHLY','CLEANING','AUDIT')),
  active boolean NOT NULL DEFAULT true, UNIQUE (code, version)
);
CREATE TABLE maint.checklist_item (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), checklist_id uuid NOT NULL REFERENCES maint.checklist,
  seq int NOT NULL, section text NOT NULL, label text NOT NULL, critical boolean NOT NULL DEFAULT false, UNIQUE (checklist_id, seq)
);
CREATE TABLE maint.inspection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_uuid uuid NOT NULL UNIQUE, -- dibuat di HP, aman dikirim ulang
  checklist_id uuid NOT NULL REFERENCES maint.checklist, vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  trip_id uuid REFERENCES ops.trip, inspector_id uuid NOT NULL REFERENCES iam.app_user, odometer_km int NOT NULL CHECK (odometer_km >= 0),
  started_at timestamptz NOT NULL, submitted_at timestamptz, lat double precision, lng double precision,
  result text CHECK (result IN ('PASS','MINOR','CRITICAL')), CHECK ((submitted_at IS NULL) = (result IS NULL))
);
CREATE INDEX ON maint.inspection (vehicle_id, submitted_at DESC);
CREATE INDEX ON maint.inspection (trip_id);
ALTER TABLE fleet.vehicle_hold ADD FOREIGN KEY (inspection_id) REFERENCES maint.inspection;
CREATE TABLE maint.inspection_answer (
  inspection_id uuid REFERENCES maint.inspection, item_id uuid REFERENCES maint.checklist_item,
  answer text NOT NULL CHECK (answer IN ('OK','NOT_OK','NA')), note text, photo_key text, PRIMARY KEY (inspection_id, item_id),
  CHECK (answer <> 'NOT_OK' OR (note IS NOT NULL AND photo_key IS NOT NULL))  -- temuan wajib foto dan catatan
);
CREATE TABLE maint.work_order (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  kind text NOT NULL CHECK (kind IN ('CORRECTIVE','PREVENTIVE')), description text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','WAITING_PART','DONE','CANCELLED')),
  mechanic_id uuid REFERENCES iam.app_user, planned tstzrange, labor_cost bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), done_at timestamptz, CHECK (status <> 'DONE' OR (mechanic_id IS NOT NULL AND done_at IS NOT NULL))
);
CREATE INDEX ON maint.work_order (vehicle_id, status);
CREATE TABLE maint.finding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  inspection_id uuid REFERENCES maint.inspection, item_id uuid REFERENCES maint.checklist_item, work_order_id uuid REFERENCES maint.work_order,
  severity text NOT NULL CHECK (severity IN ('MINOR','CRITICAL')), description text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','FIXED','VERIFIED')),
  due_on date, created_at timestamptz NOT NULL DEFAULT now(), fixed_by uuid REFERENCES iam.app_user, verified_by uuid REFERENCES iam.app_user,
  CHECK (status NOT IN ('FIXED','VERIFIED') OR fixed_by IS NOT NULL), CHECK (status <> 'VERIFIED' OR verified_by IS NOT NULL),
  CHECK (verified_by <> fixed_by)                 -- yang memperbaiki tidak boleh mengesahkan sendiri
);
CREATE INDEX ON maint.finding (vehicle_id, status);
CREATE TABLE maint.part (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text NOT NULL UNIQUE, name text NOT NULL, unit text NOT NULL,
  stock int NOT NULL DEFAULT 0 CHECK (stock >= 0), min_stock int NOT NULL DEFAULT 0
);
CREATE TABLE maint.work_order_part (
  work_order_id uuid REFERENCES maint.work_order, part_id uuid REFERENCES maint.part,
  qty int NOT NULL CHECK (qty > 0), unit_cost bigint NOT NULL CHECK (unit_cost >= 0), PRIMARY KEY (work_order_id, part_id)
);
CREATE TABLE maint.service_plan (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_type_id uuid NOT NULL REFERENCES fleet.vehicle_type, name text NOT NULL,
  every_km int CHECK (every_km > 0), every_days int CHECK (every_days > 0), CHECK (every_km IS NOT NULL OR every_days IS NOT NULL)
);
CREATE TABLE maint.service_record (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, plan_id uuid NOT NULL REFERENCES maint.service_plan,
  work_order_id uuid REFERENCES maint.work_order, done_on date NOT NULL, odometer_km int NOT NULL
);
CREATE INDEX ON maint.service_record (vehicle_id, plan_id, done_on DESC);

-- ===== charter: sewa =====
CREATE TABLE charter.request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, customer_id uuid REFERENCES iam.app_user,
  contact_name text NOT NULL, company text, phone text NOT NULL, email citext NOT NULL, purpose text NOT NULL,
  pickup text NOT NULL, destination text NOT NULL, pickup_at timestamptz NOT NULL, return_at timestamptz NOT NULL,
  passengers int NOT NULL CHECK (passengers > 0),
  status text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','QUOTED','ACCEPTED','CONFIRMED','COMPLETED','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(), CHECK (return_at > pickup_at)
);
CREATE TABLE charter.quote (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES charter.request, version int NOT NULL,
  lines jsonb NOT NULL, total bigint NOT NULL CHECK (total > 0), deposit bigint NOT NULL CHECK (deposit BETWEEN 0 AND total),
  valid_until date NOT NULL, created_by uuid NOT NULL REFERENCES iam.app_user, accepted_at timestamptz, UNIQUE (request_id, version)
);
CREATE TABLE charter.vehicle (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES charter.request,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, driver_id uuid REFERENCES ops.crew, UNIQUE (request_id, vehicle_id)
);

-- Satu kalender untuk semua pemakaian bus: rute, sewa, dan bengkel tidak bisa bentrok.
CREATE TABLE fleet.vehicle_assignment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid NOT NULL REFERENCES fleet.vehicle, during tstzrange NOT NULL,
  trip_id uuid UNIQUE REFERENCES ops.trip, charter_vehicle_id uuid UNIQUE REFERENCES charter.vehicle ON DELETE CASCADE,
  work_order_id uuid UNIQUE REFERENCES maint.work_order, CHECK (num_nonnulls(trip_id, charter_vehicle_id, work_order_id) = 1),
  CONSTRAINT vehicle_one_place EXCLUDE USING gist (vehicle_id WITH =, during WITH &&)
);

-- ===== cargo dan care =====
CREATE TABLE cargo.shipment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), awb text NOT NULL UNIQUE, from_stop uuid NOT NULL REFERENCES network.stop, to_stop uuid NOT NULL REFERENCES network.stop,
  trip_id uuid REFERENCES ops.trip, sender_name text NOT NULL, sender_phone text NOT NULL, receiver_name text NOT NULL, receiver_phone text NOT NULL,
  weight_kg numeric(8,2) NOT NULL CHECK (weight_kg > 0), price bigint NOT NULL CHECK (price >= 0),
  status text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','LOADED','IN_TRANSIT','ARRIVED','DELIVERED','PROBLEM')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE cargo.shipment_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, client_uuid uuid UNIQUE, shipment_id uuid NOT NULL REFERENCES cargo.shipment,
  status text NOT NULL, at timestamptz NOT NULL DEFAULT now(), by_user uuid REFERENCES iam.app_user, photo_key text
);
CREATE TABLE care.complaint (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, customer_id uuid REFERENCES iam.app_user, ticket_id uuid REFERENCES sales.ticket,
  category text NOT NULL CHECK (category IN ('SERVICE','DELAY','PAYMENT','LOST_ITEM','DRIVER','FACILITY','OTHER')), description text NOT NULL,
  status text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','IN_PROGRESS','WAITING_CUSTOMER','RESOLVED','CLOSED')),
  assigned_to uuid REFERENCES iam.app_user, due_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz
);
CREATE INDEX ON care.complaint (status, due_at);
CREATE TABLE care.complaint_message (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, complaint_id uuid NOT NULL REFERENCES care.complaint, author_id uuid REFERENCES iam.app_user,
  internal boolean NOT NULL DEFAULT false, body text NOT NULL, at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE care.rating (
  ticket_id uuid PRIMARY KEY REFERENCES sales.ticket, score int NOT NULL CHECK (score BETWEEN 1 AND 5), tags text[] NOT NULL DEFAULT '{}', comment text, at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE care.notification (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES iam.app_user, title text NOT NULL, body text NOT NULL,
  link text, created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz
);
CREATE INDEX ON care.notification (user_id, created_at DESC);

-- ===== audit =====
CREATE TABLE audit.log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), actor_id uuid,
  action text NOT NULL, entity text NOT NULL, entity_id text, before jsonb, after jsonb
);
CREATE INDEX ON audit.log (entity, entity_id, at DESC);

-- Data mentah hasil riset; dibersihkan orang sebelum masuk network.route / pricing.fare
CREATE TABLE staging.route_raw (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, region text NOT NULL, name text NOT NULL, via text, departure_point text,
  times_raw text, times time[] NOT NULL DEFAULT '{}', fares jsonb NOT NULL DEFAULT '{}', raw jsonb NOT NULL, needs_review text[] NOT NULL DEFAULT '{}'
);
COMMIT;
