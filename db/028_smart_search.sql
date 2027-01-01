-- Pencarian pintar: nama tempat umum diarahkan ke halte DAMRI terdekat yang benar-benar dilewati bus.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
  ('search.near_km', '40', 'Jarak lurus terjauh dari tempat yang dicari ke halte yang disarankan (km)', true);

CREATE FUNCTION network.norm(p text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT btrim(regexp_replace(lower(p), '[^[:alnum:]]+', ' ', 'g')) $$;

-- Isinya dari OpenStreetMap (029), bukan data DAMRI.
CREATE TABLE network.place (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('CITY','TOWN','AREA','AIRPORT','STATION','TERMINAL','PORT','MALL','CAMPUS','HOSPITAL','TOURISM')),
  weight int NOT NULL CHECK (weight BETWEEN 1 AND 9),
  near_city text,
  lat double precision NOT NULL CHECK (lat BETWEEN -12 AND 8),
  lng double precision NOT NULL CHECK (lng BETWEEN 94 AND 142),
  norm text NOT NULL GENERATED ALWAYS AS (network.norm(name)) STORED
);
CREATE INDEX place_norm_trgm ON network.place USING gin (norm gin_trgm_ops);

-- Sebutan sehari-hari yang berbeda dari nama resminya.
CREATE TABLE network.search_alias (word text PRIMARY KEY CHECK (word = network.norm(word)), means text NOT NULL CHECK (means = network.norm(means)));
INSERT INTO network.search_alias VALUES
  ('jogja','yogyakarta'), ('jogjakarta','yogyakarta'), ('yogya','yogyakarta'), ('solo','surakarta'), ('soetta','soekarno hatta'), ('suta','soekarno hatta'),
  ('bandara jakarta','soekarno hatta'), ('bandara surabaya','bandara juanda'), ('bandara medan','bandara kualanamu'), ('bandara padang','bandara minangkabau'),
  ('bdg','bandung'), ('jkt','jakarta'), ('sby','surabaya'), ('plg','palembang'), ('mks','makassar'), ('smg','semarang'), ('dps','denpasar'), ('bali','denpasar'),
  ('dufan','ancol'), ('airport','bandara'), ('ujung pandang','makassar'), ('bsd','bsd'), ('whoosh','kcic'), ('kereta cepat','kcic');

GRANT SELECT ON network.place, network.search_alias TO damri_app;
COMMIT;
