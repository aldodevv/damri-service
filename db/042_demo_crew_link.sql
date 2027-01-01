-- DML demo tahap 4: laporan, pesan, dan biaya REKAAN. Jangan dijalankan di produksi.
BEGIN;
SELECT maint.require_audits();
-- Tiga bus demo di jalan: bus mogok yang punya bus pengganti, jalan tertutup, dan driver bertanya.
CREATE TEMP TABLE z ON COMMIT DROP AS SELECT row_number() OVER (ORDER BY (SELECT count(*) FROM fleet.vehicle v WHERE v.type_id = t.vehicle_type_id AND v.id <> t.vehicle_id AND fleet.block_reason(v.id, t.arrive_at::date) IS NULL AND NOT EXISTS (SELECT 1 FROM fleet.vehicle_assignment a WHERE a.vehicle_id = v.id AND a.during && tstzrange(now(), t.arrive_at + interval '1 hour'))) DESC, t.code) AS n, t.id AS trip, t.vehicle_id AS bus, w.user_id AS who, COALESCE(p.lat, s.lat) AS lat, COALESCE(p.lng, s.lng) AS lng
  FROM ops.trip t JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active AND x.duty = 'DRIVER' JOIN ops.crew w ON w.id = x.crew_id JOIN ops.trip_stop y ON y.trip_id = t.id AND y.seq = 2 JOIN network.stop s ON s.id = y.stop_id LEFT JOIN ops.position_latest p ON p.vehicle_id = t.vehicle_id
  WHERE t.status = 'DEPARTED' AND t.is_demo AND t.arrive_at > now() + interval '2 hours';
INSERT INTO ops.incident (trip_id, vehicle_id, reported_by, kind, severity, description, lat, lng, at) SELECT trip, bus, who, v.k, v.s, v.d, lat, lng, now() - make_interval(mins => v.m)
  FROM z JOIN (VALUES (2,'ROAD_CLOSED','HIGH','Jalan ditutup karena pohon tumbang',6),(1,'BREAKDOWN','HIGH','Mesin panas, bus berhenti di bahu jalan',11)) v(i, k, s, d, m) ON v.i = z.n;
INSERT INTO ops.crew_message (trip_id, vehicle_id, driver_id, direction, body, sent_by, sent_at) SELECT trip, bus, who, 'FROM_DRIVER', 'Penumpang minta berhenti di tempat istirahat, boleh?', who, now() - interval '4 minutes' FROM z WHERE n = 3;
-- Nomor HP rekaan, supaya tombol telepon terlihat di layar.
UPDATE iam.app_user u SET phone = '+62800000' || lpad((2000 + n.k)::text, 5, '0') FROM (SELECT w.user_id, row_number() OVER (ORDER BY w.user_id) AS k FROM ops.crew w) n WHERE n.user_id = u.id AND u.phone IS NULL AND u.email LIKE '%.invalid' AND u.id IN (SELECT who FROM z WHERE z.n <= 3);
COMMIT;
