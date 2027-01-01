-- DML demo: spesifikasi teknis lengkap, komponen per posisi (ban, rem, aki/baterai, keselamatan),
-- katalog part terkecil per tipe bus, bukti foto audit (Before/After), dan skenario peringatan kelaikan operasional.
-- PENTING: Tidak mengunci DEMO-02 atau membuat vehicle_hold baru pada perjalanan JLN-* agar uji lama tetap lulus.
-- SEMUA data di sini REKAAN. Jangan dijalankan di produksi.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';

-- 1. Lengkapi identitas teknis seluruh armada demo
UPDATE fleet.vehicle v SET
  chassis_brand = CASE
    WHEN y.code = 'HIACE' THEN 'Toyota'
    WHEN y.code IN ('BUS_ROYAL', 'BUS_SLEEPER') THEN 'Mercedes-Benz'
    WHEN y.code = 'BUS_EXECUTIVE' AND abs(hashtext(v.code)) % 2 = 0 THEN 'Mercedes-Benz'
    WHEN y.code = 'MEDIUM_LONG' AND abs(hashtext(v.code)) % 4 = 0 THEN 'BYD'
    WHEN y.code = 'MEDIUM_LONG' THEN 'Hino'
    WHEN y.code = 'BUS_BUSINESS' AND abs(hashtext(v.code)) % 3 = 0 THEN 'Scania'
    ELSE 'Hino'
  END,
  chassis_model = CASE
    WHEN y.code = 'HIACE' THEN 'HiAce Premio 2.8'
    WHEN y.code IN ('BUS_ROYAL', 'BUS_SLEEPER') THEN 'O500RS 1836 Euro 4'
    WHEN y.code = 'BUS_EXECUTIVE' AND abs(hashtext(v.code)) % 2 = 0 THEN 'OH 1626 Air Suspension'
    WHEN y.code = 'MEDIUM_LONG' AND abs(hashtext(v.code)) % 4 = 0 THEN 'K9 Low-Floor EV'
    WHEN y.code = 'MEDIUM_LONG' THEN 'GB 150 L Euro 4'
    WHEN y.code = 'BUS_BUSINESS' AND abs(hashtext(v.code)) % 3 = 0 THEN 'K360iB Opticruise'
    ELSE 'RK 280 ABS Euro 4'
  END,
  body_builder = CASE
    WHEN y.code = 'HIACE' THEN 'Toyota OEM'
    WHEN y.code = 'BUS_ROYAL' THEN 'Adiputro Jetbus 5 MHD'
    WHEN y.code = 'BUS_SLEEPER' THEN 'Laksana Legacy SR3 Suite'
    WHEN y.code = 'MEDIUM_LONG' AND abs(hashtext(v.code)) % 4 = 0 THEN 'VKTR / BYD OEM'
    WHEN abs(hashtext(v.code)) % 2 = 0 THEN 'Laksana Legacy SR3 HD'
    ELSE 'Adiputro Jetbus 5 HDD'
  END,
  engine_spec = CASE
    WHEN y.code = 'HIACE' THEN '1GD-FTV 2.755 cc · 156 PS'
    WHEN y.code IN ('BUS_ROYAL', 'BUS_SLEEPER') THEN 'OM 457 LA 11.967 cc · 360 HP'
    WHEN y.code = 'MEDIUM_LONG' AND abs(hashtext(v.code)) % 4 = 0 THEN 'Dual Hub Motor Listrik · 300 kW'
    WHEN y.code = 'MEDIUM_LONG' THEN 'N04C-WY 4.009 cc · 150 PS'
    WHEN y.code = 'BUS_BUSINESS' AND abs(hashtext(v.code)) % 3 = 0 THEN 'DC13 114 12.742 cc · 360 HP'
    ELSE 'J08E-WD 7.684 cc · 280 PS'
  END,
  transmission = CASE
    WHEN y.code = 'HIACE' THEN 'Manual 6-percepatan'
    WHEN y.code IN ('BUS_ROYAL', 'BUS_SLEEPER') THEN 'ZF EcoLife Otomatis 6-percepatan'
    WHEN y.code = 'MEDIUM_LONG' AND abs(hashtext(v.code)) % 4 = 0 THEN 'Direct Drive EV'
    WHEN y.code = 'BUS_BUSINESS' AND abs(hashtext(v.code)) % 3 = 0 THEN 'Opticruise 8-percepatan'
    ELSE 'Manual MX06 6-percepatan'
  END,
  fuel_type = CASE
    WHEN y.code = 'MEDIUM_LONG' AND abs(hashtext(v.code)) % 4 = 0 THEN 'EV'
    ELSE 'DIESEL'
  END,
  tank_or_battery_spec = CASE
    WHEN y.code = 'HIACE' THEN 'Tangki Solar 70 L'
    WHEN y.code = 'MEDIUM_LONG' AND abs(hashtext(v.code)) % 4 = 0 THEN 'Baterai LFP 324 kWh · CCS2'
    WHEN y.code = 'MEDIUM_LONG' THEN 'Tangki Solar 130 L'
    ELSE 'Tangki Solar 270 L'
  END,
  dimensions_mm = CASE
    WHEN y.code = 'HIACE' THEN '5.915 × 1.950 × 2.280 mm'
    WHEN y.code = 'MEDIUM_LONG' THEN '8.500 × 2.150 × 2.950 mm'
    ELSE '12.000 × 2.500 × 3.850 mm'
  END,
  gvwr_kg = CASE
    WHEN y.code = 'HIACE' THEN 3500
    WHEN y.code = 'MEDIUM_LONG' THEN 8500
    ELSE 16000
  END,
  commissioned_on = make_date(v.year_made, 1 + abs(hashtext(v.code)) % 12, 1 + abs(hashtext(v.plate_no)) % 27),
  chassis_no = COALESCE(v.chassis_no, 'DEMO-CHS-' || upper(replace(v.code, '-', ''))),
  engine_no = COALESCE(v.engine_no, 'DEMO-ENG-' || upper(replace(v.code, '-', ''))),
  gps_device_id = COALESCE(v.gps_device_id, 'GPS-' || upper(replace(v.code, '-', '')))
FROM fleet.vehicle_type y
WHERE y.id = v.type_id AND v.is_demo;

-- 2. Katalog spesifikasi part terkecil per tipe bus (acuan teknis bengkel / BOM)
INSERT INTO fleet.type_part_spec (vehicle_type_id, subsystem, part_name, spec_detail, oem_code, replace_interval, seq)
SELECT y.id, s.subsystem, s.part_name,
  CASE WHEN y.code = 'HIACE' THEN s.small_spec WHEN y.code = 'MEDIUM_LONG' THEN s.med_spec ELSE s.big_spec END,
  s.oem_code, s.replace_interval, s.seq
FROM fleet.vehicle_type y
CROSS JOIN (VALUES
  (1,  'Roda & Ban',  'Ukuran & tekanan ban',       '235/65R16C · Depan 50 / Belakang 55 PSI', '225/70R19.5 · Depan 90 / Belakang 95 PSI', '295/80R22.5 · Depan 115 / Belakang 110 PSI', 'TIRE-STD', 'Ganti bila alur < 3,0 mm / 5 tahun'),
  (2,  'Roda & Ban',  'Baut roda & torsi',          'M14×1,5 · Kunci 21 mm · Torsi 140 Nm',    'M20×1,5 · Kunci 27 mm · Torsi 380 Nm',     'M22×1,5 · Kunci 32 mm · Torsi 600 Nm',       'BOLT-WHL', 'Periksa torsi tiap 10.000 km'),
  (3,  'Rem',         'Kampas rem depan',           'Ceramic Disc 162×64×17 mm (min 4 mm)',    'Disc Pad 210×92×24 mm (min 4 mm)',         'Lining Tromol/Disc 410×180×20 mm (min 4 mm)','BRK-FR',   'Ganti bila tebal < 4,0 mm'),
  (4,  'Rem',         'Kampas rem belakang',        'Shoe 295×50×6 mm (min 4 mm)',             'Lining 320×110×16 mm (min 4 mm)',          'Lining 410×220×20 mm (min 4 mm)',            'BRK-RR',   'Ganti bila tebal < 4,0 mm'),
  (5,  'Mesin',       'Oli mesin & kapasitas',      'SAE 5W-30 CJ-4 · 7,5 liter',              'SAE 15W-40 CI-4 · 12 liter',               'SAE 15W-40 CJ-4 · 28 liter',                 'OIL-ENG',  'Tiap 10.000 km / 3 bulan'),
  (6,  'Mesin',       'Filter oli / solar / udara', 'Elemen 90915-YZZD4 / 23390-0L070',        '15607-2190 / 23401-1690 / P778989',        'A4571840125 / A5410900151 / P781039',        'FLT-SET',  'Tiap 10.000–20.000 km'),
  (7,  'Mesin',       'V-belt / Fan belt',          '7PK1516 EPDM',                            'B-48 × 2 pcs + A-36',                      '8PK1640 + 8PK2120 EPDM',                     'BLT-DRV',  'Tiap 60.000 km / ada retak'),
  (8,  'Kelistrikan', 'Sekring utama & cabang',     'Blade Mini 10A/15A/20A · Utama 100A',     'Blade ATO 10A/15A/25A · Utama 120A',       'Mega Fuse 150A/200A · Mini 7,5A/10A/15A/20A','FUS-KIT',  'Ganti sesuai ampere asli'),
  (9,  'Kelistrikan', 'Bohlam lampu utama',         'H4 / LED 12V 55W · Sein PY21W',           'H4 / H7 24V 70W · Rem P21/5W',             'H7 24V 70W / Projector LED · Rem 24V',       'LMP-24V',  'Ganti segera bila redup/putus'),
  (10, 'Kaca & Bodi', 'Karet wiper depan',          '550 mm (22") & 500 mm (20")',             '650 mm (26") Heavy Duty sepasang',         '800 mm (32") Pantograph sepasang',           'WPR-BLD',  'Tiap 6 bulan / bergaris'),
  (11, 'Keselamatan', 'APAR & palu darurat',        'ABC Dry Powder 2 kg · 1 palu',            'ABC Dry Powder 6 kg · 4 palu',             'ABC Dry Powder 9 kg · 6 palu kaca',          'SAF-KIT',  'Uji tekan tiap 6 bulan')
) AS s(seq, subsystem, part_name, small_spec, med_spec, big_spec, oem_code, replace_interval)
ON CONFLICT (vehicle_type_id, subsystem, part_name) DO NOTHING;

-- 3. Komponen per posisi untuk semua bus demo
-- 3a. Ban (6 posisi untuk bus besar/medium, 4 untuk HIACE, plus cadangan)
INSERT INTO fleet.vehicle_component (
  vehicle_id, category, position, name, brand, part_number, spec_size,
  installed_on, installed_km, max_life_km, max_life_days,
  measured_value, measured_unit, min_safe_value, retread_count, condition_status, notes
)
SELECT v.id, 'TIRE', pos.position, pos.name,
  (ARRAY['Bridgestone','Michelin','Gajah Tunggal'])[1 + abs(hashtext(v.code || pos.position)) % 3],
  'DOT-' || (2023 + abs(hashtext(v.code)) % 3) || lpad((1 + abs(hashtext(v.code || pos.position)) % 50)::text, 2, '0'),
  CASE WHEN y.code = 'HIACE' THEN '235/65R16C 115/113R' WHEN y.code = 'MEDIUM_LONG' THEN '225/70R19.5 128/126M' ELSE '295/80R22.5 152/148M' END,
  current_date - (60 + abs(hashtext(v.code || pos.position)) % 420),
  GREATEST(0, v.odometer_km - (8000 + abs(hashtext(v.code || pos.position)) % 52000)),
  80000, 1095,
  round((5.2 + (abs(hashtext(v.code || pos.position)) % 60) / 10.0)::numeric, 1),
  'mm', 3.0,
  CASE WHEN pos.position LIKE 'BELAKANG%' AND abs(hashtext(v.code || pos.position)) % 4 = 0 THEN 1 ELSE 0 END,
  'GOOD',
  CASE WHEN pos.position = 'CADANGAN' THEN 'Ban siap pakai di rak bagasi bawah' ELSE 'Tekanan diperiksa saat servis terakhir' END
FROM fleet.vehicle v
JOIN fleet.vehicle_type y ON y.id = v.type_id
CROSS JOIN (VALUES
  ('DEPAN_KIRI', 'Ban Depan Kiri'),
  ('DEPAN_KANAN', 'Ban Depan Kanan'),
  ('BELAKANG_KIRI_LUAR', 'Ban Belakang Kiri Luar'),
  ('BELAKANG_KIRI_DALAM', 'Ban Belakang Kiri Dalam'),
  ('BELAKANG_KANAN_LUAR', 'Ban Belakang Kanan Luar'),
  ('BELAKANG_KANAN_DALAM', 'Ban Belakang Kanan Dalam'),
  ('CADANGAN', 'Ban Cadangan')
) AS pos(position, name)
WHERE v.is_demo AND (y.code <> 'HIACE' OR pos.position NOT LIKE '%_DALAM');

-- 3b. Sistem rem, kelistrikan, suspensi, mesin, dan keselamatan kabin
INSERT INTO fleet.vehicle_component (
  vehicle_id, category, position, name, brand, part_number, spec_size,
  installed_on, installed_km, max_life_km, max_life_days,
  measured_value, measured_unit, min_safe_value, retread_count, condition_status, notes
)
SELECT v.id, c.category, c.position, c.name, c.brand, c.part_number,
  CASE WHEN c.category = 'ELECTRICAL' AND v.fuel_type = 'EV' THEN 'LFP 324 kWh · CCS2' ELSE c.spec_size END,
  current_date - CASE WHEN c.position = 'OLI_FILTER' THEN (5 + abs(hashtext(v.code)) % 45) ELSE (30 + abs(hashtext(v.code || c.position)) % 180) END,
  GREATEST(0, v.odometer_km - CASE WHEN c.position = 'OLI_FILTER' THEN (500 + abs(hashtext(v.code)) % 5500) ELSE (5000 + abs(hashtext(v.code || c.position)) % 22000) END),
  c.max_life_km, c.max_life_days,
  CASE WHEN c.category = 'ELECTRICAL' AND v.fuel_type = 'EV' THEN 94.0 ELSE c.measured_value END,
  CASE WHEN c.category = 'ELECTRICAL' AND v.fuel_type = 'EV' THEN '% SoH' ELSE c.measured_unit END,
  CASE WHEN c.category = 'ELECTRICAL' AND v.fuel_type = 'EV' THEN 80.0 ELSE c.min_safe_value END,
  0, 'GOOD', c.notes
FROM fleet.vehicle v
CROSS JOIN (VALUES
  ('BRAKE',      'REM_DEPAN',      'Kampas Rem Depan',          'Knorr-Bremse', 'KB-FR-410',   '410×180×20 mm',        60000,  540,  11.5, 'mm',   4.0,  'Cakram/tromol bebas retak'),
  ('BRAKE',      'REM_BELAKANG',   'Kampas Rem Belakang',       'Akebono',      'AK-RR-410',   '410×220×20 mm',        70000,  540,  10.8, 'mm',   4.0,  'Setelan celah rem sesuai standar'),
  ('ELECTRICAL', 'AKI_UTAMA',      'Aki / Baterai Utama',       'GS Astra',     'N150-HD',     '24V (2×12V 150Ah)',    120000, 730,  24.6, 'V',    23.0, 'Tegangan stabil saat beban AC'),
  ('SUSPENSION', 'SUSPENSI_UDARA', 'Air Spring / Shockbreaker', 'Sachs',        'SC-AS-902',   'Bellow Ø310 mm',       100000, 1095, NULL, NULL,   NULL, 'Tidak ada rembesan udara atau oli'),
  ('ENGINE',     'OLI_FILTER',     'Oli Mesin & Paket Filter',  'Pertamina',    'MED-SX-1540', 'SAE 15W-40 · 28 L',    10000,  90,   NULL, NULL,   NULL, 'Paket servis berkala rutin'),
  ('SAFETY',     'APAR_KABIN',     'APAR Kabin Depan',          'Servvo',       'SV-ABC-9KG',  'Dry Powder 9 kg',      NULL,   365,  14.0, 'bar',  10.0, 'Pin segel utuh, tekanan area hijau'),
  ('SAFETY',     'PALU_DARURAT',   'Palu Pemecah Kaca (6 unit)','OEM Safety',   'EM-HMR-06',   '6 titik jendela',      NULL,   1825, NULL, NULL,   NULL, 'Semua palu terpasang di braket')
) AS c(category, position, name, brand, part_number, spec_size, max_life_km, max_life_days, measured_value, measured_unit, min_safe_value, notes)
WHERE v.is_demo;

-- 4. Pilih 3 bus BUS-* yang SEDANG BEROPERASI (DEPARTED) untuk skenario Peringatan Kelaikan Operasional
--    Tidak membuat vehicle_hold / temuan CRITICAL agar tidak mengganggu uji ganti bus DEMO-02.
CREATE TEMP TABLE warn_buses ON COMMIT DROP AS
SELECT v.id, v.code, row_number() OVER (ORDER BY v.year_made, v.odometer_km DESC, v.code) AS rn
FROM fleet.vehicle v
WHERE v.code LIKE 'BUS-%'
  AND EXISTS (SELECT 1 FROM ops.trip t WHERE t.vehicle_id = v.id AND t.status = 'DEPARTED')
ORDER BY v.year_made, v.odometer_km DESC, v.code
LIMIT 3;

-- Buat kondisi komponen melewati batas aman + servis terlambat + temuan ringan menumpuk sehingga skor kelaikan < 60
UPDATE fleet.vehicle_component c SET
  measured_value = 2.5,
  condition_status = 'CRITICAL',
  notes = 'Alur ban sudah di bawah batas aman 3,0 mm. Jadwalkan penggantian segera di pool tujuan.'
FROM warn_buses w
WHERE c.vehicle_id = w.id AND c.position = 'DEPAN_KANAN';

UPDATE fleet.vehicle_component c SET
  measured_value = 3.4,
  condition_status = 'WARNING',
  notes = 'Ketebalan kampas rem mendekati batas minimum 4,0 mm.'
FROM warn_buses w
WHERE c.vehicle_id = w.id AND c.position = 'REM_DEPAN';

UPDATE fleet.vehicle_component c SET
  measured_value = 3.6,
  condition_status = 'WARNING',
  notes = 'Alur ban mulai menipis, perlu pemantauan ketat.'
FROM warn_buses w
WHERE c.vehicle_id = w.id AND c.position = 'BELAKANG_KIRI_LUAR' AND w.rn = 1;

UPDATE maint.service_record r SET
  done_on = current_date - 135,
  odometer_km = GREATEST(0, (SELECT odometer_km - 12500 FROM fleet.vehicle v WHERE v.id = r.vehicle_id))
FROM warn_buses w
WHERE r.vehicle_id = w.id;

UPDATE fleet.vehicle_component c SET
  installed_on = current_date - 135,
  installed_km = GREATEST(0, (SELECT odometer_km - 12500 FROM fleet.vehicle v WHERE v.id = c.vehicle_id)),
  condition_status = 'CRITICAL',
  notes = 'Servis oli & filter sudah melewati batas 10.000 km / 90 hari.'
FROM warn_buses w
WHERE c.vehicle_id = w.id AND c.position = 'OLI_FILTER';

-- Temuan ringan pada 3 bus peringatan operasional + DEMO-03 + DEMO-07 (lengkap dengan subsistem & rencana perbaikan)
INSERT INTO maint.finding (vehicle_id, severity, subsystem, description, recommended_action, status, due_on, created_at)
SELECT w.id, 'MINOR', 'Roda & Ban',
  'Alur ban depan kanan menipis (2,5 mm) dan permukaan mulai tidak rata',
  'Ganti ban depan kanan ukuran 295/80R22.5, lakukan spooring & balancing roda depan, lalu verifikasi torsi baut 600 Nm.',
  'OPEN', current_date + 1, now() - interval '6 hours'
FROM warn_buses w;

INSERT INTO maint.finding (vehicle_id, severity, subsystem, description, recommended_action, status, due_on, created_at)
SELECT w.id, 'MINOR', 'Rem',
  'Kampas rem depan tersisa 3,4 mm disertai bunyi gesekan halus saat deselerasi',
  'Ganti kampas rem depan satu set kiri-kanan, bersihkan tromol/cakram, dan uji pengereman di pool.',
  'IN_PROGRESS', current_date + 2, now() - interval '12 hours'
FROM warn_buses w;

INSERT INTO maint.finding (vehicle_id, severity, subsystem, description, recommended_action, status, due_on, created_at)
SELECT w.id, 'MINOR', 'Kelistrikan',
  'Lampu kabin baris tengah berkedip dan satu konektor USB kursi kendor',
  'Periksa sambungan kabel sekring lampu kabin (15A) dan kencangkan soket modul USB kursi 12–14.',
  'OPEN', current_date + 3, now() - interval '1 day'
FROM warn_buses w;

INSERT INTO maint.finding (vehicle_id, severity, subsystem, description, recommended_action, status, due_on, created_at)
SELECT w.id, 'MINOR', 'Suspensi',
  'Karet bushing per belakang kanan mulai getas saat melewati jalan bergelombang',
  'Ganti bushing lengan suspensi belakang dan cek tekanan air spring.',
  'OPEN', current_date + 2, now() - interval '2 days'
FROM warn_buses w;

INSERT INTO maint.finding (vehicle_id, severity, subsystem, description, recommended_action, status, due_on, created_at)
SELECT v.id, 'MINOR', 'Dokumen & Kelaikan',
  'Persiapan perpanjangan uji berkala (BLUE): lampu pelat nomor redup',
  'Ganti bohlam lampu pelat nomor 24V dan pastikan seluruh dokumen wajib aktif sebelum penjadwalan ulang.',
  'OPEN', current_date + 1, now() - interval '1 day'
FROM fleet.vehicle v WHERE v.code = 'DEMO-03';

-- Contoh temuan yang sudah diperbaiki & menunggu pengesahan (dengan bukti Before & After)
INSERT INTO maint.finding (vehicle_id, severity, subsystem, description, recommended_action, fix_note, status, fixed_by, fixed_at, due_on, created_at)
SELECT v.id, 'MINOR', 'Kaca & Wiper',
  'Karet wiper sisi pramudi getas dan meninggalkan garis saat hujan',
  'Ganti sepasang karet wiper heavy duty 800 mm dan isi penuh tabung air washer.',
  'Sudah diganti sepasang karet wiper 800 mm baru dan uji semprot air washer berfungsi bersih.',
  'FIXED',
  (SELECT id FROM iam.app_user WHERE email = 'mechanic@demo.invalid'),
  now() - interval '2 hours',
  current_date + 1,
  now() - interval '1 day'
FROM fleet.vehicle v WHERE v.code = 'DEMO-07';

-- 5. Bukti foto audit demo (is_demo = true, PNG valid berwarna sederhana agar tampil jelas tanpa file eksternal)
-- Gambar PNG 1x1 berwarna solid dari decode base64 (ringan & valid di semua browser).
INSERT INTO maint.finding_media (finding_id, stage, media_type, content_type, caption, body_enc, sha384, bytes, uploaded_by, is_demo)
SELECT f.id, 'BEFORE', 'IMAGE', 'image/png',
  CASE
    WHEN f.subsystem = 'Roda & Ban' THEN 'Foto awal alur ban depan kanan (2,5 mm) di bawah batas aman'
    WHEN f.subsystem = 'Rem' THEN 'Foto awal ketebalan kampas rem depan (3,4 mm)'
    WHEN f.subsystem = 'Kaca & Wiper' THEN 'Foto sebelum: karet wiper lama robek di ujung'
    ELSE 'Foto dokumentasi awal temuan audit lapangan'
  END,
  decode('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGP4z8BAOAAA1gQBqH4hR6kAAAAASUVORK5CYII=', 'base64'),
  encode(sha384(decode('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGP4z8BAOAAA1gQBqH4hR6kAAAAASUVORK5CYII=', 'base64')), 'hex'),
  octet_length(decode('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGP4z8BAOAAA1gQBqH4hR6kAAAAASUVORK5CYII=', 'base64')),
  (SELECT id FROM iam.app_user WHERE email = 'auditor@demo.invalid'),
  true
FROM maint.finding f
WHERE f.subsystem IS NOT NULL;

INSERT INTO maint.finding_media (finding_id, stage, media_type, content_type, caption, body_enc, sha384, bytes, uploaded_by, is_demo)
SELECT f.id, 'AFTER', 'IMAGE', 'image/png',
  'Foto sesudah: karet wiper 800 mm baru sudah terpasang rapi dan diuji',
  decode('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGNg+M/AQDgAAJ8EAZsW9b0AAAAASUVORK5CYII=', 'base64'),
  encode(sha384(decode('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGNg+M/AQDgAAJ8EAZsW9b0AAAAASUVORK5CYII=', 'base64')), 'hex'),
  octet_length(decode('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGNg+M/AQDgAAJ8EAZsW9b0AAAAASUVORK5CYII=', 'base64')),
  (SELECT id FROM iam.app_user WHERE email = 'mechanic@demo.invalid'),
  true
FROM maint.finding f
WHERE f.status = 'FIXED' AND f.subsystem = 'Kaca & Wiper';

-- Tambah demo media untuk 1 temuan wiper? Update DEMO-07 condition so it's tidy.
UPDATE fleet.vehicle_component c SET
  measured_value = 2.8,
  condition_status = 'CRITICAL',
  notes = 'Perlu pemeriksaan ulang saat perpanjangan uji berkala.'
FROM fleet.vehicle v
WHERE c.vehicle_id = v.id AND v.code = 'DEMO-03' AND c.position = 'DEPAN_KIRI';

COMMIT;
