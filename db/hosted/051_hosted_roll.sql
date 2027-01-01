-- Hanya untuk demo di internet (APP_ENV=demo), dipasang dengan `migrate --hosted`. Tidak pernah masuk database produksi.
-- Menggantikan robot driver: menugaskan driver, memeriksa bus, memberangkatkan, menibakan, dan menambah jadwal. Semua trigger tetap berlaku.
BEGIN;
CREATE FUNCTION ops.hosted_assign(p_trip uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE x record; r tstzrange;
BEGIN
  SELECT c.user_id INTO x FROM ops.trip_crew tc JOIN ops.crew c ON c.id = tc.crew_id WHERE tc.trip_id = p_trip AND tc.active AND tc.duty = 'DRIVER';
  IF FOUND THEN RETURN x.user_id; END IF;
  SELECT ops.use_range(depart_at, arrive_at, NULL, NULL) INTO r FROM ops.trip WHERE id = p_trip;
  -- akun yang dipakai orang (driver1, driver2, ...) tidak ikut; cabang sendiri didahulukan
  FOR x IN SELECT c.id, c.user_id FROM ops.crew c JOIN iam.app_user u ON u.id = c.user_id, ops.trip t JOIN network.route n ON n.id = t.route_id
      WHERE t.id = p_trip AND c.kind = 'DRIVER' AND c.active AND u.status = 'ACTIVE' AND u.email LIKE 'driver.%'
        AND NOT EXISTS (SELECT 1 FROM ops.trip_crew o WHERE o.crew_id = c.id AND (o.trip_id = t.id OR o.active AND o.during && r))
      ORDER BY c.branch_id = n.branch_id DESC, random() LIMIT 3 LOOP
    BEGIN
      INSERT INTO ops.trip_crew (trip_id, crew_id, duty, confirmed_at) VALUES (p_trip, x.id, 'DRIVER', now());
      RETURN x.user_id;
    EXCEPTION WHEN raise_exception OR exclusion_violation THEN NULL;
    END;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION ops.hosted_depart(p_trip uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE t ops.trip; who uuid; i uuid;
BEGIN
  SELECT * INTO t FROM ops.trip WHERE id = p_trip FOR UPDATE;
  who := ops.hosted_assign(t.id);
  UPDATE ops.trip_crew SET confirmed_at = COALESCE(confirmed_at, now()) WHERE trip_id = t.id AND active AND duty = 'DRIVER';
  IF who IS NOT NULL AND NOT EXISTS (SELECT 1 FROM maint.inspection n JOIN maint.checklist c ON c.id = n.checklist_id WHERE n.trip_id = t.id AND n.vehicle_id = t.vehicle_id AND c.kind = 'PRE_TRIP' AND n.result IS NOT NULL) THEN
    INSERT INTO maint.inspection (client_uuid, checklist_id, vehicle_id, trip_id, inspector_id, odometer_km, started_at)
      SELECT gen_random_uuid(), c.id, v.id, t.id, who, v.odometer_km, now() FROM maint.checklist c, fleet.vehicle v WHERE c.code = 'PRE_TRIP' AND v.id = t.vehicle_id RETURNING id INTO i;
    INSERT INTO maint.inspection_answer (inspection_id, item_id, answer) SELECT i, x.id, 'OK' FROM maint.checklist_item x JOIN maint.checklist c ON c.id = x.checklist_id WHERE c.code = 'PRE_TRIP';
    PERFORM maint.submit_inspection(i);
  END IF;
  -- is_demo: perjalanan ini tidak punya foto odometer, jadi tidak dinilai audit KM
  IF t.status = 'SCHEDULED' THEN UPDATE ops.trip SET status = 'BOARDING', is_demo = true WHERE id = t.id; END IF;
  IF now() >= t.depart_at + make_interval(mins => t.delay_min) THEN
    UPDATE sales.ticket SET status = 'BOARDED' WHERE trip_id = t.id AND status = 'ISSUED';
    UPDATE ops.trip SET status = 'DEPARTED', is_demo = true WHERE id = t.id;
    INSERT INTO ops.trip_event (trip_id, kind, by_user, at) VALUES (t.id, 'DEPARTED', who, t.depart_at + make_interval(mins => t.delay_min));
  END IF;
END $$;

CREATE FUNCTION ops.hosted_roll(p_max int) RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE x record; n int := 0; d timestamptz; fresh uuid;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('damri.hosted_roll')) THEN RETURN 0; END IF;
  -- tiba
  FOR x IN SELECT id, arrive_at + make_interval(mins => delay_min) AS at FROM ops.trip WHERE status = 'DEPARTED' AND now() >= arrive_at + make_interval(mins => delay_min) ORDER BY arrive_at LIMIT p_max LOOP
    UPDATE sales.ticket SET status = 'COMPLETED' WHERE trip_id = x.id AND status = 'BOARDED';
    UPDATE ops.trip SET status = 'ARRIVED', is_demo = true WHERE id = x.id;
    INSERT INTO ops.trip_event (trip_id, kind, at) VALUES (x.id, 'ARRIVED', x.at);
    n := n + 1;
  END LOOP;
  -- naik penumpang dan berangkat; tugas akun yang dipakai orang baru diambil alih setelah terlambat satu jam
  FOR x IN SELECT t.id, t.depart_at FROM ops.trip t WHERE t.vehicle_id IS NOT NULL
      AND (t.status = 'SCHEDULED' AND t.depart_at + make_interval(mins => t.delay_min) < now() + interval '20 minutes' OR t.status = 'BOARDING' AND t.depart_at + make_interval(mins => t.delay_min) <= now())
      AND (t.depart_at < now() - interval '1 hour' OR NOT EXISTS (SELECT 1 FROM ops.trip_crew tc JOIN ops.crew c ON c.id = tc.crew_id JOIN iam.app_user u ON u.id = c.user_id WHERE tc.trip_id = t.id AND tc.active AND tc.duty = 'DRIVER' AND u.email NOT LIKE 'driver.%'))
      ORDER BY t.depart_at LIMIT p_max LOOP
    BEGIN
      PERFORM ops.hosted_depart(x.id);
      n := n + 1;
    EXCEPTION WHEN raise_exception OR exclusion_violation THEN
      -- bus terkunci atau tidak ada driver: tetap di papan sebagai masalah, lalu dibatalkan setelah satu jam
      IF x.depart_at < now() - interval '1 hour' THEN UPDATE ops.trip SET status = 'CANCELLED' WHERE id = x.id; END IF;
    END;
  END LOOP;
  -- driver untuk 12 jam ke depan
  FOR x IN SELECT t.id FROM ops.trip t WHERE t.status = 'SCHEDULED' AND t.vehicle_id IS NOT NULL AND t.depart_at BETWEEN now() AND now() + interval '12 hours'
      AND NOT EXISTS (SELECT 1 FROM ops.trip_crew tc WHERE tc.trip_id = t.id AND tc.active AND tc.duty = 'DRIVER') ORDER BY t.depart_at LIMIT p_max LOOP
    PERFORM ops.hosted_assign(x.id);
  END LOOP;
  -- jadwal selalu terisi sampai enam hari: pola minggu sebelumnya diulang
  FOR x IN SELECT t.*, s.days FROM (SELECT vehicle_id, max(depart_at) AS last FROM ops.trip WHERE vehicle_id IS NOT NULL AND group_id IS NULL GROUP BY vehicle_id) v
      JOIN ops.trip t ON t.vehicle_id = v.vehicle_id AND t.group_id IS NULL AND t.depart_at > v.last - interval '7 days'
      CROSS JOIN LATERAL (SELECT 7 * GREATEST(1, ceil(extract(epoch FROM now() - t.depart_at) / 604800))::int AS days) s
      WHERE v.last < now() + interval '6 days' AND t.depart_at + make_interval(days => s.days) BETWEEN now() + interval '30 minutes' AND now() + interval '6 days 12 hours'
        AND NOT EXISTS (SELECT 1 FROM ops.trip o WHERE o.code = 'JDW-' || upper(substr(md5(t.vehicle_id::text || (t.depart_at + make_interval(days => s.days))::text), 1, 10)))
        AND NOT EXISTS (SELECT 1 FROM fleet.vehicle_assignment a WHERE a.vehicle_id = t.vehicle_id AND a.during && ops.use_range(t.depart_at + make_interval(days => s.days), t.arrive_at + make_interval(days => s.days), NULL, NULL))
      ORDER BY t.depart_at LIMIT p_max * 2 LOOP
    d := x.depart_at + make_interval(days => x.days);
    BEGIN
      INSERT INTO ops.trip (code, route_id, vehicle_type_id, vehicle_id, service_date, depart_at, arrive_at, is_demo)
        VALUES ('JDW-' || upper(substr(md5(x.vehicle_id::text || d::text), 1, 10)), x.route_id, x.vehicle_type_id, x.vehicle_id, x.service_date + x.days, d, x.arrive_at + make_interval(days => x.days), true) RETURNING id INTO fresh;
      n := n + 1;
    EXCEPTION WHEN raise_exception OR exclusion_violation THEN NULL;
    END;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION ops.hosted_assign(uuid), ops.hosted_depart(uuid), ops.hosted_roll(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.hosted_roll(int) TO damri_app;
COMMIT;
