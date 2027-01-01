-- Jalur jalan tiap rute untuk peta langsung. Dihitung sekali dari OpenStreetMap oleh tools/peta, lalu hanya dibaca aplikasi.
CREATE TABLE network.route_path (
  route_id uuid PRIMARY KEY REFERENCES network.route ON DELETE CASCADE,
  line_code text NOT NULL CHECK (line_code ~ '^[A-Z][0-9]{2,3}$'),       -- kode singkat di peta; arah pergi dan pulang memakai kode yang sama
  color text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  path text NOT NULL, secs text NOT NULL,                                 -- polyline 5 desimal dan detik kumulatif di tiap titiknya
  points int NOT NULL CHECK (points >= 2), stop_idx int[] NOT NULL,       -- titik ke berapa tiap halte berada
  source text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON network.route_path (line_code);
CREATE FUNCTION network.path_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.stop_idx) IS DISTINCT FROM (SELECT count(*)::int FROM network.route_stop WHERE route_id = NEW.route_id)
     OR NEW.stop_idx[1] <> 0 OR NEW.stop_idx[cardinality(NEW.stop_idx)] <> NEW.points - 1
     OR EXISTS (SELECT 1 FROM generate_series(2, cardinality(NEW.stop_idx)) i WHERE NEW.stop_idx[i] <= NEW.stop_idx[i - 1]) THEN
    RAISE EXCEPTION 'PATH_INVALID: jalur tidak cocok dengan urutan halte';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard BEFORE INSERT OR UPDATE ON network.route_path FOR EACH ROW EXECUTE FUNCTION network.path_guard();
REVOKE ALL ON network.route_path FROM damri_app;
GRANT SELECT ON network.route_path TO damri_app;
GRANT EXECUTE ON FUNCTION network.path_guard() TO damri_app;
CREATE INDEX ON ops.trip (vehicle_id, depart_at) WHERE status = 'DEPARTED';
