-- Foto temuan pemeriksaan. Isi terenkripsi, tidak bisa diganti atau dihapus oleh aplikasi.
CREATE TABLE maint.inspection_photo (
  id uuid PRIMARY KEY, uploaded_by uuid NOT NULL REFERENCES iam.app_user, body_enc bytea NOT NULL CHECK (octet_length(body_enc) <= 2200000),
  sha384 text NOT NULL, bytes int NOT NULL CHECK (bytes BETWEEN 1 AND 1500000), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON maint.inspection_photo (uploaded_by, created_at);
REVOKE ALL ON maint.inspection_photo FROM damri_app;
GRANT SELECT, INSERT ON maint.inspection_photo TO damri_app;

-- Jawaban bermasalah harus menunjuk foto sungguhan milik pemeriksanya sendiri.
CREATE FUNCTION maint.answer_photo() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.photo_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM maint.inspection_photo p JOIN maint.inspection i ON i.id = NEW.inspection_id
      WHERE p.id::text || '.jpg' = NEW.photo_key AND p.uploaded_by = i.inspector_id) THEN
    RAISE EXCEPTION 'PHOTO_MISSING: foto temuan belum diunggah';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_photo BEFORE INSERT ON maint.inspection_answer FOR EACH ROW EXECUTE FUNCTION maint.answer_photo();
GRANT EXECUTE ON FUNCTION maint.answer_photo() TO damri_app;
