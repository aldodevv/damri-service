-- Bahan Peta rute dan bukti pencocokan jalur: jalan yang dilalui, hasil cocok dengan daftar rute resmi DAMRI, dan koridor bersama.
CREATE TABLE network.corridor (
  id int PRIMARY KEY CHECK (id > 0), path text NOT NULL,                  -- polyline 5 desimal, bentuk jalan asli
  points int NOT NULL CHECK (points >= 2), source text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE network.corridor IS 'Satu ruas jalan yang dipakai satu atau beberapa rute. Rute yang berbagi jalan digambar berdampingan di Peta rute.';
ALTER TABLE network.route_path
  ADD COLUMN roads text[] NOT NULL DEFAULT '{}',                          -- nama jalan utama, berurutan
  ADD COLUMN corridors int[] NOT NULL DEFAULT '{}',                       -- koridor berurutan; negatif = dilewati dari ujung ke pangkal
  ADD COLUMN check_source text NOT NULL DEFAULT 'NONE' CHECK (check_source IN ('LIST','POINTS','NONE')),
  ADD COLUMN check_listed int NOT NULL DEFAULT 0 CHECK (check_listed >= 0),
  ADD COLUMN check_found int NOT NULL DEFAULT 0 CHECK (check_found BETWEEN 0 AND check_listed),
  ADD COLUMN check_missing text[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN network.route_path.check_source IS 'LIST: dicocokkan dengan nama jalan dan tempat di daftar rute DAMRI. POINTS: DAMRI hanya memberi titik awal dan akhir. NONE: DAMRI tidak menulis lintasannya';
CREATE FUNCTION network.corridor_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM unnest(NEW.corridors) c LEFT JOIN network.corridor k ON k.id = abs(c) WHERE k.id IS NULL) THEN
    RAISE EXCEPTION 'PATH_INVALID: koridor tidak dikenal'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_corridor BEFORE INSERT OR UPDATE OF corridors ON network.route_path FOR EACH ROW EXECUTE FUNCTION network.corridor_guard();
REVOKE ALL ON network.corridor FROM damri_app;
GRANT SELECT ON network.corridor TO damri_app;
GRANT EXECUTE ON FUNCTION network.corridor_guard() TO damri_app;
