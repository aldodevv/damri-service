-- Skema Paspor Armada, komponen kritis per posisi, katalog part terkecil per tipe bus,
-- bukti audit foto/video (Before/After) tahan-ubah, dan view peringatan kelaikan operasional.
-- Tidak mengubah rumus maint.v_vehicle_risk maupun fleet.block_reason agar kontrak lama tetap utuh.
BEGIN;

-- 1. Ambang batas keselamatan (asumsi; wajib dikonfirmasi DAMRI)
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
  ('safety.min_health_score', '60', 'Skor kelaikan minimum (0-100) agar bus beroperasi tanpa peringatan keselamatan di pusat kendali', true),
  ('safety.min_tire_tread_mm', '3.0', 'Ketebalan minimum alur ban (mm) sesuai standar keselamatan internal DAMRI', true),
  ('safety.min_brake_pad_mm', '4.0', 'Ketebalan minimum kampas rem (mm) sebelum wajib ganti', true)
ON CONFLICT (key) DO NOTHING;

-- 2. Identitas teknis lengkap pada fleet.vehicle
ALTER TABLE fleet.vehicle
  ADD COLUMN IF NOT EXISTS chassis_brand text,
  ADD COLUMN IF NOT EXISTS chassis_model text,
  ADD COLUMN IF NOT EXISTS body_builder text,
  ADD COLUMN IF NOT EXISTS engine_spec text,
  ADD COLUMN IF NOT EXISTS transmission text,
  ADD COLUMN IF NOT EXISTS fuel_type text NOT NULL DEFAULT 'DIESEL' CHECK (fuel_type IN ('DIESEL','EV','HYBRID','CNG')),
  ADD COLUMN IF NOT EXISTS tank_or_battery_spec text,
  ADD COLUMN IF NOT EXISTS dimensions_mm text,
  ADD COLUMN IF NOT EXISTS gvwr_kg int CHECK (gvwr_kg IS NULL OR gvwr_kg > 0),
  ADD COLUMN IF NOT EXISTS commissioned_on date;

-- 3. Pelacakan komponen kritis per bus & per posisi (ban, rem, aki/baterai, suspensi, APAR, dll.)
CREATE TABLE fleet.vehicle_component (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicle,
  category text NOT NULL CHECK (category IN ('TIRE','BRAKE','ENGINE','SUSPENSION','ELECTRICAL','SAFETY','BODY','STEERING')),
  position text NOT NULL,
  name text NOT NULL,
  brand text NOT NULL,
  part_number text NOT NULL,
  spec_size text NOT NULL,
  installed_on date NOT NULL,
  installed_km int NOT NULL DEFAULT 0 CHECK (installed_km >= 0),
  max_life_km int CHECK (max_life_km IS NULL OR max_life_km > 0),
  max_life_days int CHECK (max_life_days IS NULL OR max_life_days > 0),
  measured_value numeric(8,2),
  measured_unit text,
  min_safe_value numeric(8,2),
  retread_count int NOT NULL DEFAULT 0 CHECK (retread_count >= 0),
  condition_status text NOT NULL DEFAULT 'GOOD' CHECK (condition_status IN ('GOOD','MONITOR','WARNING','CRITICAL')),
  notes text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON fleet.vehicle_component (vehicle_id, category, position);
CREATE TRIGGER zz_audit AFTER INSERT OR UPDATE OR DELETE ON fleet.vehicle_component FOR EACH ROW EXECUTE FUNCTION audit.capture();
REVOKE ALL ON fleet.vehicle_component FROM damri_app;
GRANT SELECT, INSERT, UPDATE ON fleet.vehicle_component TO damri_app;

-- 4. View komponen terhitung (seluruh angka umur & status dihitung di database)
CREATE VIEW fleet.v_vehicle_component AS
WITH calc AS (
  SELECT c.*,
    GREATEST(0, v.odometer_km - c.installed_km)::int AS used_km,
    CASE WHEN c.max_life_km IS NOT NULL THEN (c.max_life_km - GREATEST(0, v.odometer_km - c.installed_km))::int END AS remaining_km,
    GREATEST(0, current_date - c.installed_on)::int AS age_days,
    CASE WHEN c.max_life_days IS NOT NULL THEN (c.max_life_days - GREATEST(0, current_date - c.installed_on))::int END AS remaining_days,
    LEAST(100, GREATEST(0, round(GREATEST(
      CASE WHEN c.max_life_km IS NOT NULL THEN 100.0 * GREATEST(0, v.odometer_km - c.installed_km) / c.max_life_km ELSE 0 END,
      CASE WHEN c.max_life_days IS NOT NULL THEN 100.0 * GREATEST(0, current_date - c.installed_on) / c.max_life_days ELSE 0 END
    ))))::int AS life_used_pct,
    (c.measured_value IS NOT NULL AND c.min_safe_value IS NOT NULL AND c.measured_value < c.min_safe_value) AS measured_below_safe
  FROM fleet.vehicle_component c
  JOIN fleet.vehicle v ON v.id = c.vehicle_id
)
SELECT calc.*,
  CASE
    WHEN calc.condition_status = 'CRITICAL' OR calc.measured_below_safe
      OR (calc.remaining_km IS NOT NULL AND calc.remaining_km <= 0)
      OR (calc.remaining_days IS NOT NULL AND calc.remaining_days <= 0) THEN 'CRITICAL'
    WHEN calc.condition_status = 'WARNING' OR calc.life_used_pct >= 85 THEN 'WARNING'
    WHEN calc.condition_status = 'MONITOR' OR calc.life_used_pct >= 70 THEN 'MONITOR'
    ELSE 'GOOD'
  END AS effective_status
FROM calc;
GRANT SELECT ON fleet.v_vehicle_component TO damri_app;

-- 5. Katalog spesifikasi part terkecil per tipe bus (Bill of Materials / acuan bengkel)
CREATE TABLE fleet.type_part_spec (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_type_id uuid NOT NULL REFERENCES fleet.vehicle_type,
  subsystem text NOT NULL,
  part_name text NOT NULL,
  spec_detail text NOT NULL,
  oem_code text,
  replace_interval text,
  seq int NOT NULL DEFAULT 1,
  UNIQUE (vehicle_type_id, subsystem, part_name)
);
CREATE INDEX ON fleet.type_part_spec (vehicle_type_id, seq, subsystem);
GRANT SELECT ON fleet.type_part_spec TO damri_app;

-- 6. Detail perbaikan & bukti audit multimedia (foto/video Sebelum & Sesudah, tahan-ubah)
ALTER TABLE maint.finding
  ADD COLUMN IF NOT EXISTS subsystem text,
  ADD COLUMN IF NOT EXISTS recommended_action text,
  ADD COLUMN IF NOT EXISTS fix_note text,
  ADD COLUMN IF NOT EXISTS fixed_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz;

CREATE TABLE maint.finding_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  finding_id uuid NOT NULL REFERENCES maint.finding,
  stage text NOT NULL CHECK (stage IN ('BEFORE','AFTER')),
  media_type text NOT NULL CHECK (media_type IN ('IMAGE','VIDEO')),
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg','image/png','video/mp4','video/webm')),
  caption text NOT NULL CHECK (length(trim(caption)) >= 3),
  duration_sec int CHECK (duration_sec IS NULL OR duration_sec BETWEEN 1 AND 30),
  body_enc bytea NOT NULL CHECK (octet_length(body_enc) <= 6000000),
  sha384 text NOT NULL,
  bytes int NOT NULL CHECK (bytes BETWEEN 1 AND 4500000),
  uploaded_by uuid NOT NULL REFERENCES iam.app_user,
  is_demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON maint.finding_media (finding_id, stage, created_at);
REVOKE ALL ON maint.finding_media FROM damri_app;
GRANT SELECT, INSERT ON maint.finding_media TO damri_app;

CREATE FUNCTION maint.media_readonly() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'MEDIA_READONLY: bukti audit tidak boleh diubah atau dihapus';
END $$;
CREATE TRIGGER a_ro_media BEFORE UPDATE OR DELETE ON maint.finding_media FOR EACH ROW EXECUTE FUNCTION maint.media_readonly();
GRANT EXECUTE ON FUNCTION maint.media_readonly() TO damri_app;

-- 7. View kelaikan & peringatan operasional (menggabungkan skor risiko, komponen, dan perjalanan aktif)
CREATE VIEW maint.v_fleet_safety AS
WITH base AS (
  SELECT r.id, r.code, r.plate_no, r.branch_id, r.score, r.blocked_by,
    GREATEST(0, 100 - r.score)::int AS health_score,
    round(avg(GREATEST(0, 100 - r.score)) OVER ())::int AS fleet_avg_health,
    core.num('safety.min_health_score')::int AS min_health_score,
    COALESCE((SELECT count(*) FROM fleet.v_vehicle_component c WHERE c.vehicle_id = r.id AND c.effective_status = 'WARNING'), 0)::int AS warning_component_count,
    COALESCE((SELECT count(*) FROM fleet.v_vehicle_component c WHERE c.vehicle_id = r.id AND c.effective_status = 'CRITICAL'), 0)::int AS critical_component_count,
    COALESCE((SELECT count(*) FROM maint.finding f WHERE f.vehicle_id = r.id AND f.status <> 'VERIFIED'), 0)::int AS open_findings_count,
    act.trip_id AS active_trip_id,
    act.trip_code AS active_trip_code,
    act.route_name AS active_route_name,
    COALESCE(act.passengers, 0)::int AS active_passengers,
    (act.trip_id IS NOT NULL) AS is_operating
  FROM maint.v_vehicle_risk r
  LEFT JOIN LATERAL (
    SELECT t.id AS trip_id, t.code AS trip_code, rt.name AS route_name,
      (SELECT count(*) FROM sales.ticket k WHERE k.trip_id = t.id AND k.status IN ('ISSUED','BOARDED'))::int AS passengers
    FROM ops.trip t
    JOIN network.route rt ON rt.id = t.route_id
    WHERE t.vehicle_id = r.id AND t.status IN ('BOARDING','DEPARTED')
    ORDER BY t.depart_at DESC
    LIMIT 1
  ) act ON true
),
eval AS (
  SELECT b.*,
    (b.health_score < b.fleet_avg_health) AS below_average,
    (b.health_score < b.min_health_score) AS below_safety_min,
    CASE
      WHEN b.blocked_by IS NOT NULL OR b.health_score < b.min_health_score OR b.critical_component_count > 0 THEN 'D'
      WHEN b.health_score < 70 OR b.warning_component_count > 0 THEN 'C'
      WHEN b.health_score < 85 THEN 'B'
      ELSE 'A'
    END AS safety_grade,
    (b.is_operating AND (b.health_score < b.min_health_score OR b.critical_component_count > 0 OR b.blocked_by IS NOT NULL)) AS operating_warning
  FROM base b
)
SELECT e.*,
  CASE
    WHEN e.operating_warning AND (e.blocked_by IS NOT NULL OR e.critical_component_count > 0 OR e.health_score < e.min_health_score - 10) THEN 'CRITICAL'
    WHEN e.operating_warning THEN 'WARNING'
    ELSE 'NONE'
  END AS warning_severity,
  CASE
    WHEN NOT e.operating_warning AND e.blocked_by IS NULL AND e.critical_component_count = 0 THEN NULL
    ELSE NULLIF(concat_ws(' · ',
      CASE WHEN e.blocked_by IS NOT NULL THEN e.blocked_by END,
      CASE WHEN e.health_score < e.min_health_score THEN 'Skor ' || e.health_score || '/100 (batas ' || e.min_health_score || ', rata-rata ' || e.fleet_avg_health || ')' END,
      CASE WHEN e.critical_component_count > 0 THEN e.critical_component_count || ' komponen melewati batas aman' END,
      CASE WHEN e.warning_component_count > 0 THEN e.warning_component_count || ' komponen perlu dipantau' END
    ), '')
  END AS warning_summary
FROM eval e;
GRANT SELECT ON maint.v_fleet_safety TO damri_app;

COMMIT;
