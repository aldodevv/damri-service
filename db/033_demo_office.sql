-- DML demo: loket milik cabang dan satu kas kemarin yang menunggu persetujuan. Rekaan, jangan dijalankan di produksi.
BEGIN;
UPDATE network.counter SET branch_id = (SELECT id FROM iam.branch WHERE code = 'JKT') WHERE city ILIKE '%jakarta%' OR name ILIKE '%gambir%';
UPDATE network.counter SET branch_id = (SELECT id FROM iam.branch WHERE code = 'LPG') WHERE branch_id IS NULL AND (city ILIKE '%lampung%' OR city ILIKE '%metro%');
INSERT INTO sales.cash_session (counter_id, cashier_id, opened_at, opening_cash)
SELECT (SELECT id FROM network.counter WHERE branch_id = u.branch_id ORDER BY name LIMIT 1), u.id, now() - interval '20 hours', 500000 FROM iam.app_user u WHERE u.email = 'cashier@demo.invalid';
UPDATE sales.cash_session SET closed_at = now(), counted_cash = 495000, note = 'Kurang Rp5.000, uang kembalian salah hitung (contoh)' WHERE closed_at IS NULL;
COMMIT;
