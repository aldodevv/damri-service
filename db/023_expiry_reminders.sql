-- Pengingat otomatis dokumen bus (STNK, BLU-e, KPS, asuransi) dan SIM pengemudi pada H-30, H-14, dan H-7.
-- Tidak mengubah migrasi sebelumnya.

INSERT INTO core.setting (key, value, description, is_assumption)
VALUES ('fleet.reminder_days', '[30, 14, 7]'::jsonb, 'Hari pengingat sebelum dokumen bus atau SIM habis (H-30, H-14, H-7)', true)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE maint.expiry_reminder (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES iam.branch,
  target_kind text NOT NULL CHECK (target_kind IN ('VEHICLE_DOC', 'DRIVER_LICENCE')),
  vehicle_id uuid REFERENCES fleet.vehicle ON DELETE CASCADE,
  driver_id uuid REFERENCES ops.crew ON DELETE CASCADE,
  doc_kind text NOT NULL,
  expires_on date NOT NULL,
  tier_days int NOT NULL CHECK (tier_days >= 0),
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK (
    (target_kind = 'VEHICLE_DOC' AND vehicle_id IS NOT NULL AND driver_id IS NULL)
    OR (target_kind = 'DRIVER_LICENCE' AND driver_id IS NOT NULL AND vehicle_id IS NULL)
  )
);

CREATE UNIQUE INDEX expiry_reminder_open_uq
  ON maint.expiry_reminder (target_kind, COALESCE(vehicle_id, driver_id), doc_kind)
  WHERE resolved_at IS NULL;

CREATE INDEX expiry_reminder_branch_open_idx
  ON maint.expiry_reminder (branch_id, tier_days, expires_on)
  WHERE resolved_at IS NULL;

CREATE OR REPLACE FUNCTION maint.sync_expiry_reminders() RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  v_tiers int[];
  v_max int;
  v_open int;
BEGIN
  SELECT COALESCE(array_agg(DISTINCT (x.val)::int ORDER BY (x.val)::int), ARRAY[7, 14, 30])
  INTO v_tiers
  FROM core.setting s
  CROSS JOIN LATERAL jsonb_array_elements_text(s.value) AS x(val)
  WHERE s.key = 'fleet.reminder_days' AND x.val ~ '^\d+$' AND (x.val)::int > 0;

  IF v_tiers IS NULL OR array_length(v_tiers, 1) IS NULL THEN
    v_tiers := ARRAY[7, 14, 30];
  END IF;
  v_max := v_tiers[array_length(v_tiers, 1)];

  -- Tutup pengingat dokumen bus yang sudah diperpanjang atau bus tidak lagi aktif.
  UPDATE maint.expiry_reminder r
  SET resolved_at = now()
  WHERE r.resolved_at IS NULL
    AND r.target_kind = 'VEHICLE_DOC'
    AND (
      NOT EXISTS (SELECT 1 FROM fleet.vehicle v WHERE v.id = r.vehicle_id AND v.status = 'ACTIVE')
      OR COALESCE((
        SELECT max(d.expires_on)
        FROM fleet.vehicle_document d
        WHERE d.vehicle_id = r.vehicle_id AND d.kind = r.doc_kind
      ), DATE '1970-01-01') > current_date + v_max
    );

  -- Tutup pengingat SIM pengemudi yang sudah diperpanjang atau pengemudi tidak lagi aktif.
  UPDATE maint.expiry_reminder r
  SET resolved_at = now()
  WHERE r.resolved_at IS NULL
    AND r.target_kind = 'DRIVER_LICENCE'
    AND NOT EXISTS (
      SELECT 1
      FROM ops.crew c
      JOIN iam.app_user u ON u.id = c.user_id
      WHERE c.id = r.driver_id AND c.kind = 'DRIVER' AND c.active AND u.status = 'ACTIVE'
        AND c.licence_expires_on <= current_date + v_max
    );

  -- Buat/perbarui pengingat dokumen bus.
  INSERT INTO maint.expiry_reminder (branch_id, target_kind, vehicle_id, driver_id, doc_kind, expires_on, tier_days)
  SELECT
    v.branch_id,
    'VEHICLE_DOC',
    v.id,
    NULL,
    d.kind,
    d.expires_on,
    CASE
      WHEN d.expires_on < current_date THEN 0
      ELSE COALESCE((SELECT min(t) FROM unnest(v_tiers) t WHERE t >= (d.expires_on - current_date)), v_max)
    END
  FROM (
    SELECT DISTINCT ON (vehicle_id, kind) vehicle_id, kind, expires_on
    FROM fleet.vehicle_document
    ORDER BY vehicle_id, kind, expires_on DESC
  ) d
  JOIN fleet.vehicle v ON v.id = d.vehicle_id
  WHERE v.status = 'ACTIVE'
    AND d.expires_on <= current_date + v_max
  ON CONFLICT (target_kind, COALESCE(vehicle_id, driver_id), doc_kind) WHERE resolved_at IS NULL
  DO UPDATE SET
    branch_id = EXCLUDED.branch_id,
    expires_on = EXCLUDED.expires_on,
    tier_days = EXCLUDED.tier_days;

  -- Buat/perbarui pengingat SIM pengemudi.
  INSERT INTO maint.expiry_reminder (branch_id, target_kind, vehicle_id, driver_id, doc_kind, expires_on, tier_days)
  SELECT
    c.branch_id,
    'DRIVER_LICENCE',
    NULL,
    c.id,
    'SIM',
    c.licence_expires_on,
    CASE
      WHEN c.licence_expires_on < current_date THEN 0
      ELSE COALESCE((SELECT min(t) FROM unnest(v_tiers) t WHERE t >= (c.licence_expires_on - current_date)), v_max)
    END
  FROM ops.crew c
  JOIN iam.app_user u ON u.id = c.user_id
  WHERE c.kind = 'DRIVER'
    AND c.active
    AND u.status = 'ACTIVE'
    AND c.licence_expires_on <= current_date + v_max
  ON CONFLICT (target_kind, COALESCE(vehicle_id, driver_id), doc_kind) WHERE resolved_at IS NULL
  DO UPDATE SET
    branch_id = EXCLUDED.branch_id,
    expires_on = EXCLUDED.expires_on,
    tier_days = EXCLUDED.tier_days;

  SELECT count(*)::int INTO v_open FROM maint.expiry_reminder WHERE resolved_at IS NULL;
  RETURN v_open;
END $$;

GRANT SELECT, INSERT, UPDATE ON maint.expiry_reminder TO damri_app;
GRANT EXECUTE ON FUNCTION maint.sync_expiry_reminders() TO damri_app;
