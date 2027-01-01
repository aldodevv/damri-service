-- DML demo: akun lama dijadikan empat peran. Semua orang REKAAN. Jangan dijalankan di produksi.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Jakarta';
UPDATE iam.user_change_request SET status = 'CANCELLED' WHERE status = 'REQUESTED';
DELETE FROM iam.user_role r USING iam.role x WHERE x.code = r.role_code AND x.retired;
UPDATE iam.app_user u SET email = v.n || '@demo.invalid', full_name = v.f, employee_no = 'DEMO-' || upper(v.n) FROM (VALUES
 ('it_admin','super_admin','Demo Super Admin'),('control','admin','Demo Admin'),('cashier','admin_jkt','Demo Admin Jakarta')) v(o, n, f) WHERE u.email = (v.o || '@demo.invalid')::citext;
INSERT INTO iam.user_role (user_id, role_code, branch_id) SELECT id, CASE WHEN email = 'super_admin@demo.invalid' THEN 'SUPER_ADMIN' ELSE 'ADMIN' END, CASE WHEN email = 'admin_jkt@demo.invalid' THEN branch_id END
  FROM iam.app_user WHERE email IN ('super_admin@demo.invalid','admin@demo.invalid','admin_jkt@demo.invalid');
UPDATE care.complaint SET assigned_to = (SELECT id FROM iam.app_user WHERE email = 'admin@demo.invalid') WHERE assigned_to = (SELECT id FROM iam.app_user WHERE email = 'cs@demo.invalid');
-- Akun peran lama tinggal sebagai nama di riwayat.
UPDATE ops.crew SET active = false WHERE kind = 'ATTENDANT';
UPDATE iam.app_user u SET status = 'DELETED' WHERE kind = 'STAFF' AND NOT EXISTS (SELECT 1 FROM iam.user_role r WHERE r.user_id = u.id);
UPDATE iam.app_user SET full_name = replace(full_name, 'Demo Pramudi', 'Demo Driver') WHERE full_name LIKE 'Demo Pramudi%';

-- Satu driver kosong yang siap ditugaskan, dan satu yang SIM-nya sudah habis.
INSERT INTO iam.app_user (kind, full_name, email, employee_no, branch_id) SELECT 'STAFF', v.n, v.c || '@demo.invalid', 'DEMO-' || upper(v.c), id FROM iam.branch, (VALUES ('Demo Driver Lima','driver5'),('Demo Driver Enam','driver6')) v(n, c) WHERE code = 'JKT';
INSERT INTO iam.user_role (user_id, role_code, branch_id) SELECT id, 'DRIVER', branch_id FROM iam.app_user WHERE email IN ('driver5@demo.invalid','driver6@demo.invalid');
INSERT INTO ops.crew (user_id, branch_id, kind, licence_class, licence_expires_on) SELECT id, branch_id, 'DRIVER', 'B2 Umum', current_date + CASE WHEN email = 'driver5@demo.invalid' THEN 300 ELSE -10 END FROM iam.app_user WHERE email IN ('driver5@demo.invalid','driver6@demo.invalid');
UPDATE ops.crew c SET default_vehicle_id = v.id FROM iam.app_user u, fleet.vehicle v WHERE u.id = c.user_id AND v.code = CASE u.email WHEN 'driver1@demo.invalid' THEN 'DEMO-01' WHEN 'driver2@demo.invalid' THEN 'DEMO-02'
  WHEN 'driver3@demo.invalid' THEN 'DEMO-04' WHEN 'driver4@demo.invalid' THEN 'DEMO-05' ELSE substr(u.employee_no, 8) END;
COMMIT;
