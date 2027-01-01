-- DML demo: contoh status armada (servis, tidak beroperasi), permintaan audit, dan jadwal servis. SEMUA REKAAN. Jangan dijalankan di produksi.
-- Memakai bus cadangan tersendiri supaya jadwal dan bus lain tidak terganggu.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
INSERT INTO fleet.vehicle (code, plate_no, type_id, branch_id, year_made, odometer_km, chassis_no, engine_no, gps_device_id, is_demo, chassis_brand, chassis_model, body_builder, engine_spec, transmission, fuel_type, tank_or_battery_spec, dimensions_mm, gvwr_kg, commissioned_on)
SELECT n.code, n.plate, v.type_id, v.branch_id, n.y, n.km, 'DEMO-CHS-' || replace(n.code, '-', ''), 'DEMO-ENG-' || replace(n.code, '-', ''), 'GPS-' || replace(n.code, '-', ''), true, v.chassis_brand, v.chassis_model, v.body_builder, v.engine_spec, v.transmission, v.fuel_type, v.tank_or_battery_spec, v.dimensions_mm, v.gvwr_kg, make_date(n.y, 3, 1)
FROM (VALUES ('CAD-01','B 7901 DMO','DEMO-01',2021,182400), ('CAD-02','B 7902 DMO','DEMO-01',2018,415300)) n(code, plate, src, y, km) JOIN fleet.vehicle v ON v.code = n.src;
INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on)
  SELECT v.id, k, 'DEMO-' || v.code || '-' || k, current_date - 60, current_date + 240 FROM fleet.vehicle v, unnest(ARRAY['STNK','BLUE','KPS','INSURANCE']) k WHERE v.code LIKE 'CAD-%';
INSERT INTO fleet.vehicle_component (vehicle_id, category, position, name, brand, part_number, spec_size, installed_on, installed_km, max_life_km, max_life_days, measured_value, measured_unit, min_safe_value, retread_count, condition_status, notes)
  SELECT n.id, c.category, c.position, c.name, c.brand, c.part_number, c.spec_size, current_date - CASE c.category WHEN 'ENGINE' THEN 20 ELSE 90 END, n.odometer_km - CASE c.category WHEN 'ENGINE' THEN 1500 ELSE 9000 END, c.max_life_km, c.max_life_days, c.measured_value, c.measured_unit, c.min_safe_value, 0, 'GOOD', c.notes
  FROM fleet.vehicle n JOIN fleet.vehicle s ON s.code = 'DEMO-01' JOIN fleet.vehicle_component c ON c.vehicle_id = s.id WHERE n.code LIKE 'CAD-%';
INSERT INTO maint.service_record (vehicle_id, plan_id, done_on, odometer_km) SELECT v.id, p.id, current_date - 20, v.odometer_km - 1500 FROM fleet.vehicle v JOIN maint.service_plan p ON p.vehicle_type_id = v.type_id WHERE v.code LIKE 'CAD-%';

WITH w AS (INSERT INTO maint.work_order (code, vehicle_id, kind, description, status) SELECT 'WO-DEMO-CAD01', id, 'CORRECTIVE', 'Ganti kampas kopling dan cek rembesan oli', 'IN_PROGRESS' FROM fleet.vehicle WHERE code = 'CAD-01' RETURNING id, vehicle_id, description)
INSERT INTO fleet.vehicle_pause (vehicle_id, kind, reason, until, work_order_id, opened_by, opened_at) SELECT w.vehicle_id, 'SERVICE', w.description, current_date + 2, w.id, u.id, now() - interval '1 day' FROM w, iam.app_user u WHERE u.email = 'admin@demo.invalid';
INSERT INTO fleet.vehicle_pause (vehicle_id, kind, reason, opened_by, opened_at) SELECT v.id, 'PARKED', 'Cadangan musim mudik', u.id, now() - interval '5 days' FROM fleet.vehicle v, iam.app_user u WHERE v.code = 'CAD-02' AND u.email = 'admin@demo.invalid';
INSERT INTO fleet.vehicle_event (vehicle_id, kind, detail, reason, by_user, at) SELECT p.vehicle_id, CASE p.kind WHEN 'SERVICE' THEN 'SERVICE' ELSE 'PARK' END, CASE p.kind WHEN 'SERVICE' THEN 'Masuk bengkel' ELSE 'Tidak beroperasi' END, p.reason, p.opened_by, p.opened_at FROM fleet.vehicle_pause p;
INSERT INTO maint.audit_request (vehicle_id, reason, due_on, requested_by) SELECT v.id, 'Tiga keluhan rem dalam seminggu', current_date + 2, u.id FROM fleet.vehicle v, iam.app_user u WHERE v.code = 'DEMO-03' AND u.email = 'admin@demo.invalid';
COMMIT;
