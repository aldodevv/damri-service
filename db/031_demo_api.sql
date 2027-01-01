-- DML demo tambahan. Rekaan, jangan dijalankan di produksi.
BEGIN;
UPDATE pricing.addon SET max_per_ticket = CASE code WHEN 'MEAL_STD' THEN 2 WHEN 'BAG_KG' THEN 20 ELSE 1 END;
INSERT INTO pricing.addon_stock (trip_id, addon_id, qty) SELECT t.id, a.id, 30 FROM ops.trip t, pricing.addon a WHERE a.code = 'MEAL_STD' AND t.code LIKE 'DEMO-%';
INSERT INTO pricing.promo (code, title, kind, value, max_discount, min_spend, quota, per_user, valid, active)
 VALUES ('DEMOHEMAT', 'Hemat 10% (demo)', 'PERCENT', 10, 50000, 200000, 100, 1, '[2026-01-01,2028-01-01)', true);
COMMIT;
