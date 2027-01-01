import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { decodePath, encodePath } from '../src/live.js'
import { inspect, sampleTrack, type Rules, type Scene } from '../src/track.js'
import { auditTrips, seedDemoTracks } from '../src/trip-audit.js'
import { call, db, key, q, S, session, staffOf } from './harness.js'

type Who = { id: string; token: string }
const A = '/staff/v1/ops/trip-audits',
  F = '/staff/v1/field'
const get = (w: Who, u: string) => call(S, 'GET', u, { token: w.token }),
  post = (w: Who, u: string, body: object = {}) => call(S, 'POST', u, { token: w.token, body })
const jpeg = () =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(randomUUID().repeat(5)),
    Buffer.from([0xff, 0xd9]),
  ])
const photo = async (w: Who) => {
  const body = jpeg(),
    r = await post(w, `${F}/uploads`, {
      clientUuid: randomUUID(),
      jpegBase64: body.toString('base64'),
    })
  assert.equal(r.status, 201, r.raw)
  return { key: r.data.photoKey as string, body }
}
let ready: Promise<unknown> | undefined
const seeded = () =>
  (ready ??= (async () => {
    await seedDemoTracks(db)
    while (await auditTrips(db));
  })())
const scene = async (name: string) => {
  await seeded()
  const [t] = await q(
    'SELECT d.trip_id AS id, t.vehicle_id AS bus, c.user_id AS "user", r.branch_id AS branch FROM ops.demo_track d JOIN ops.trip t ON t.id = d.trip_id JOIN network.route r ON r.id = t.route_id JOIN ops.trip_crew x ON x.trip_id = t.id JOIN ops.crew c ON c.id = x.crew_id WHERE d.scene = $1 ORDER BY t.code LIMIT 1',
    [name],
  )
  return { ...t, driver: { id: t.user, token: await session(t.user, 'STAFF') } as Who }
}

// Jalur lurus 100 km ke timur, halte di 0, 40, dan 100 km, dua jam.
const RULES: Rules = {
  kmPct: 10,
  kmMin: 5,
  idleKm: 20,
  radius: 300,
  offMinutes: 3,
  stopRadius: 500,
  stopMinutes: 10,
  maxSpeed: 100,
  speedMinutes: 1,
  gapMinutes: 10,
  minCoverage: 70,
}
const LNG = (km: number) => 107 + km / (Math.cos((6 * Math.PI) / 180) * 111.32),
  pts = Array.from({ length: 101 }, (_, i): [number, number] => [-6, LNG(i)])
const line = decodePath(
    encodePath(pts),
    String.fromCharCode(63) +
      pts
        .slice(1)
        .map(() => 'oC')
        .join(''),
    [0, 40, 100],
  ),
  stops = [0, 40, 100].map((k, i) => ({
    name: `Halte ${i + 1}`,
    lat: -6,
    lng: LNG(k),
    skipped: false,
  })),
  OFF = [0, 48, 120]
const look = (s: Scene, x: Partial<Parameters<typeof inspect>[0]> = {}) =>
  inspect({
    path: line,
    stops,
    fixes: sampleTrack(line, OFF, 0, 7200, s),
    start: 0,
    end: 7200,
    partial: false,
    km: { start: 1000, end: 1101, previous: 995 },
    rules: RULES,
    ...x,
  })

test('jejak: perjalanan wajar tidak ditandai, tiap penyimpangan ditandai dengan jenisnya', () => {
  const ok = look('CLEAR')
  assert.deepEqual(ok.findings, [])
  assert.ok(Math.abs(ok.gpsKm! - 100) < 1)
  assert.equal(ok.driverKm, 101)
  assert.equal(ok.coverage, 100)
  assert.ok(Math.abs(ok.plannedKm! - 100) < 1)
  const kinds = (s: Scene, x = {}) => look(s, x).findings.map((f) => f.kind)
  const off = look('DETOUR').findings
  assert.deepEqual(
    off.map((f) => f.kind),
    ['OFF_ROUTE'],
  )
  assert.ok(off[0]!.value > 10 && off[0]!.until! - off[0]!.at! > 600)
  assert.deepEqual(kinds('SPEED'), ['OVERSPEED'])
  assert.equal(look('SPEED').maxSpeed, 112)
  assert.deepEqual(kinds('LONG_STOP'), ['LONG_STOP'])
  assert.ok(Math.abs(look('LONG_STOP').findings[0]!.value - 25) <= 1.5)
  assert.deepEqual(kinds('GAP'), ['SIGNAL_GAP'])
  assert.ok(Math.abs(look('GAP').gpsKm! - 100) < 1, 'jarak saat sinyal hilang diambil dari jalur')
  assert.ok(look('GAP').coverage < 90)
  assert.deepEqual(kinds('SKIP_STOP').sort(), ['MISSED_STOP', 'OFF_ROUTE'])
  assert.deepEqual(
    kinds('SKIP_STOP', { stops: stops.map((s, i) => ({ ...s, skipped: i === 1 })) }),
    ['OFF_ROUTE'],
    'halte yang dilewati atas izin kantor',
  )
})
test('jejak: selisih KM, KM di luar tugas, foto kurang, dan tanpa posisi', () => {
  const km = (start: number | null, end: number | null, previous: number | null) =>
    look('CLEAR', { km: { start, end, previous } }).findings.map((f) => [
      f.kind,
      Math.round(f.value),
    ])
  assert.deepEqual(km(1000, 1127, null), [['KM_GAP', 27]])
  assert.deepEqual(km(1000, 1109, null), [], 'di bawah 10 persen')
  assert.deepEqual(km(1000, 1080, null), [['KM_GAP', -20]])
  assert.deepEqual(km(1060, 1160, 1000), [['KM_IDLE', 60]])
  assert.deepEqual(km(990, 1090, 1000), [['KM_IDLE', -10]])
  assert.deepEqual(km(1000, null, null), [['KM_MISSING', 1]])
  assert.equal(
    look('CLEAR', { km: { start: null, end: null, previous: null } }).findings[0]!.place,
    'KM awal dan akhir',
  )
  const blind = look('CLEAR', { fixes: [] })
  assert.equal(blind.coverage, 0)
  assert.equal(blind.gpsKm, null)
  assert.deepEqual(
    blind.findings.map((f) => f.kind),
    ['SIGNAL_GAP'],
    'tanpa posisi, halte dan KM tidak dituduhkan',
  )
  const half = sampleTrack(line, OFF, 0, 7200, 'CLEAR').filter((f) => f.at < 2400)
  assert.deepEqual(
    look('CLEAR', { fixes: half, km: { start: 1000, end: 1200, previous: null } }).findings.map(
      (f) => f.kind,
    ),
    ['SIGNAL_GAP'],
    'cakupan rendah tidak dipakai membandingkan KM',
  )
})

test('audit perjalanan demo: tiap adegan ditandai, yang wajar tidak', async () => {
  await seeded()
  const auditor = await staffOf('auditor'),
    d = (await get(auditor, `${A}?size=100`)).data,
    by = async (s: string) =>
      (await q('SELECT trip_id FROM ops.demo_track WHERE scene = $1', [s])).map((x) =>
        d.items.find((i: any) => i.tripId === x.trip_id),
      )
  for (const [s, k] of [
    ['DETOUR', 'OFF_ROUTE'],
    ['KM_HIGH', 'KM_GAP'],
    ['SPEED', 'OVERSPEED'],
    ['LONG_STOP', 'LONG_STOP'],
    ['SKIP_STOP', 'MISSED_STOP'],
    ['KM_MISSING', 'KM_MISSING'],
    ['GAP', 'SIGNAL_GAP'],
  ] as const) {
    const [i] = await by(s)
    assert.equal(i.status, 'REVIEW', s)
    assert.ok(
      i.marks.some((m: any) => m.kind === k),
      `${s}: ${JSON.stringify(i.marks)}`,
    )
  }
  for (const i of await by('CLEAR')) if (i.status === 'CLEAR') assert.deepEqual(i.marks, [])
  const clear = await by('CLEAR'),
    bad = clear.filter((i) => i.status !== 'CLEAR')
  assert.deepEqual(
    bad.map((i) => [i.code, i.marks]),
    [],
  )
  assert.equal((await get(auditor, `${A}?kind=OVERSPEED`)).data.items.length, 1)
  assert.equal((await get(auditor, `${A}?status=CLEAR&size=10`)).data.items.length, 10)
  const ok = await scene('DETOUR_OK'),
    x = (await get(auditor, `${A}/${ok.id}`)).data
  assert.ok(
    x.context.some((c: any) => c.title.startsWith('Laporan driver: ')),
    'jalan tertutup tampil sebagai penjelasan',
  )
  assert.ok(x.track && x.planned && x.readings.start && x.simulated)
  const [n] = await q('SELECT count(*)::int AS n FROM ops.trip_audit')
  assert.equal(await auditTrips(db), 0, 'tidak dihitung dua kali')
  assert.equal((await q('SELECT count(*)::int AS n FROM ops.trip_audit'))[0].n, n.n)
})

test('auditor bertanya, driver menjawab, lalu auditor memutuskan; yang tidak berhak ditolak', async () => {
  const [auditor, admin, jkt] = await Promise.all([
      staffOf('auditor'),
      staffOf('admin'),
      staffOf('admin_jkt'),
    ]),
    t = await scene('DETOUR'),
    other = await scene('SPEED'),
    D = `${A}/${t.id}/decision`
  assert.equal((await get(t.driver, A)).rc, '2005')
  assert.equal((await get(admin, `${A}/${t.id}`)).data.can.decide, false)
  assert.equal((await post(admin, D, { action: 'ACCEPT', note: 'Boleh saja' })).rc, '2005')
  assert.equal((await call(S, 'GET', A)).status, 401)
  const [far] = await q(
    `SELECT a.trip_id AS id FROM ops.trip_audit a JOIN ops.trip t ON t.id = a.trip_id JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id WHERE b.code <> 'JKT' LIMIT 1`,
  )
  assert.equal((await get(jkt, `${A}/${far.id}`)).rc, '1002', 'cabang lain')
  assert.equal(
    (await post(t.driver, `${F}/trips/${t.id}/explanation`, { text: 'Belum ditanya' })).rc,
    '5008',
  )
  assert.equal((await post(auditor, D, { action: 'ACCEPT', note: 'x' })).rc, '1001')
  const asked = await post(auditor, D, { action: 'ASK', question: 'Mengapa keluar jalur?' })
  assert.equal(asked.data.status, 'ASKED')
  assert.equal((await post(auditor, D, { action: 'ASK', question: 'Sekali lagi' })).rc, '1007')
  const task = (await get(t.driver, `${F}/today`)).data.items.find((i: any) => i.tripId === t.id)
  assert.equal(task.actions.explain, true)
  assert.match(task.notice, /Mengapa keluar jalur/)
  assert.ok(
    (await get(t.driver, `${F}/inbox`)).data.messages.some((m: any) =>
      m.body.includes('Mengapa keluar jalur?'),
    ),
  )
  assert.equal(
    (await post(other.driver, `${F}/trips/${t.id}/explanation`, { text: 'Bukan saya' })).rc,
    '1002',
  )
  const say = () => post(t.driver, `${F}/trips/${t.id}/explanation`, { text: 'Jalan utama banjir' })
  assert.equal((await say()).rc, '0000')
  assert.equal((await say()).rc, '0000', 'kirim ulang aman')
  assert.equal(
    (await post(t.driver, `${F}/trips/${t.id}/explanation`, { text: 'Ganti cerita' })).rc,
    '5008',
  )
  assert.equal((await get(auditor, `${A}/${t.id}`)).data.statusLabel, 'Sudah dijelaskan')
  const done = await post(auditor, D, { action: 'ACCEPT', note: 'Banjir terkonfirmasi' })
  assert.equal(done.data.status, 'ACCEPTED')
  assert.equal(done.data.can.decide, false)
  assert.equal(
    (await post(auditor, D, { action: 'VIOLATION', note: 'Berubah pikiran' })).rc,
    '1007',
  )
  assert.ok(
    (await q(`SELECT 1 FROM audit.log WHERE entity = 'ops.trip_audit' AND entity_id = $1`, [t.id]))
      .length >= 3,
  )
})

test('KM yang salah dikoreksi auditor; bus memakai angka yang benar', async () => {
  const auditor = await staffOf('auditor'),
    t = await scene('KM_HIGH'),
    D = `${A}/${t.id}/decision`,
    x = (await get(auditor, `${A}/${t.id}`)).data,
    right = x.readings.start.km + Math.round(x.gpsKm)
  assert.equal(x.can.setKm, true)
  await q(`UPDATE fleet.vehicle SET odometer_km = $2 WHERE id = $1`, [t.bus, x.readings.start.km])
  const r = await post(auditor, D, {
    action: 'VIOLATION',
    note: 'KM dilebihkan',
    confirmedKm: right,
  })
  assert.equal(r.data.confirmedKm, right, r.raw)
  assert.equal(
    (await q('SELECT odometer_km AS km FROM fleet.vehicle WHERE id = $1', [t.bus]))[0].km >= right,
    true,
  )
})

test('driver memotret KM: foto wajib, milik sendiri, sekali per tahap, dan masuk audit', async () => {
  const [t] = await q(
    `SELECT t.id, t.vehicle_id AS bus, w.user_id AS "user", v.odometer_km AS km FROM ops.trip t JOIN fleet.vehicle v ON v.id = t.vehicle_id JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active AND x.duty = 'DRIVER' JOIN ops.crew w ON w.id = x.crew_id WHERE t.status = 'DEPARTED' AND t.is_demo AND NOT EXISTS (SELECT 1 FROM ops.odometer_reading o WHERE o.vehicle_id = v.id) AND NOT EXISTS (SELECT 1 FROM ops.incident i WHERE i.trip_id = t.id) AND t.depart_at < now() - interval '40 minutes' ORDER BY t.code DESC LIMIT 1`,
  )
  const me: Who = { id: t.user, token: await session(t.user, 'STAFF') },
    other = (await scene('GAP')).driver,
    U = `${F}/trips/${t.id}/odometer`,
    act = async () =>
      (await get(me, `${F}/today`)).data.items.find((i: any) => i.tripId === t.id)?.actions.odometer
  assert.equal(await act(), 'START')
  const p = await photo(me),
    body = { clientUuid: randomUUID(), phase: 'START', km: t.km, photoKey: p.key }
  assert.equal((await post(me, U, { ...body, photoKey: `${randomUUID()}.jpg` })).rc, '5007')
  assert.equal((await post(other, U, body)).rc, '1002')
  assert.equal((await post(me, U, { ...body, phase: 'END' })).rc, '1007', 'belum tiba')
  const a = await post(me, U, body),
    b = await post(me, U, body)
  assert.equal(a.status, 201, a.raw)
  assert.equal(a.data.id, b.data.id)
  assert.equal(
    (await post(me, U, { ...body, clientUuid: randomUUID(), photoKey: (await photo(me)).key })).rc,
    '5008',
  )
  assert.equal(await act(), null)
  assert.equal((await post(me, `${F}/trips/${t.id}/status`, { status: 'ARRIVED' })).rc, '0000')
  assert.equal(await act(), 'END')
  assert.equal(
    (
      await post(me, U, {
        clientUuid: randomUUID(),
        phase: 'END',
        km: t.km - 5,
        photoKey: (await photo(me)).key,
      })
    ).rc,
    '5023',
  )
  assert.equal(
    (
      await post(me, U, {
        clientUuid: randomUUID(),
        phase: 'END',
        km: t.km + 3000,
        photoKey: (await photo(me)).key,
      })
    ).status,
    201,
  )
  await seedDemoTracks(db)
  assert.equal(await auditTrips(db, t.id), 1)
  const auditor = await staffOf('auditor'),
    d = (await get(auditor, `${A}/${t.id}`)).data
  assert.ok(d.marks.some((m: any) => m.kind === 'KM_GAP'))
  const r = await fetch(`${S}/staff/v1/ops/odometer-readings/${d.readings.start.id}/photo`, {
    headers: { authorization: `Bearer ${auditor.token}` },
  })
  assert.equal(r.status, 200)
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), p.body)
  assert.equal(
    (await get(me, `/staff/v1/ops/odometer-readings/${d.readings.start.id}/photo`)).rc,
    '2005',
  )
})

test('kelaikan: harus diperiksa dulu, hanya auditor, dan tidak layak langsung mengunci bus', async () => {
  const [auditor, admin, boss] = await Promise.all([
      staffOf('auditor'),
      staffOf('admin'),
      staffOf('super_admin'),
    ]),
    [bus] = await q(
      `SELECT s.id, v.odometer_km AS km FROM maint.v_fleet_safety s JOIN fleet.vehicle v ON v.id = s.id WHERE s.safety_grade = 'A' AND s.blocked_by IS NULL AND maint.fitness_basis(s.id) IS NULL AND v.is_demo ORDER BY s.code DESC LIMIT 1`,
    ),
    U = `/staff/v1/vehicles/${bus.id}/fitness`
  const d = (await get(auditor, U)).data
  assert.equal(d.state, 'NONE')
  assert.deepEqual(d.options[0].blockers, ['Periksa bus dulu'])
  assert.equal((await post(auditor, U, { verdict: 'FIT', note: 'Belum diperiksa' })).rc, '5021')
  for (const w of [admin, boss])
    assert.equal((await post(w, U, { verdict: 'FIT', note: 'Bukan auditor' })).rc, '2005')
  const k = d.checklists.find((x: any) => x.items.length === 5),
    sent = await post(auditor, `${F}/inspections`, {
      clientUuid: randomUUID(),
      checklistId: k.id,
      vehicleId: bus.id,
      odometerKm: bus.km,
      startedAt: new Date().toISOString(),
      answers: k.items.map((i: any) => ({ itemId: i.id, answer: 'OK' })),
    })
  assert.equal(sent.status, 201, sent.raw)
  const ok = await post(auditor, U, { verdict: 'FIT', note: 'Semua butir lulus' })
  assert.equal(ok.data.state, 'FIT', ok.raw)
  assert.ok(ok.data.current.validUntil)
  const no = await post(auditor, U, { verdict: 'UNFIT', note: 'Rem berbunyi keras' })
  assert.equal(no.data.state, 'UNFIT')
  assert.ok(no.data.blockedBy)
  assert.equal((await post(auditor, U, { verdict: 'CONDITIONAL', note: 'Coba lolos' })).rc, '5022')
})

test('audit mendadak hanya terlihat oleh yang memeriksa', async () => {
  const [auditor, admin] = await Promise.all([staffOf('auditor'), staffOf('admin')]),
    [b] = await q(
      'SELECT vehicle_id AS id FROM maint.audit_request WHERE surprise AND inspection_id IS NULL LIMIT 1',
    ),
    look = async (w: Who) => (await get(w, `/staff/v1/vehicles/${b.id}/actions`)).data.auditRequest
  assert.equal((await look(auditor)).reason, 'Audit mendadak')
  assert.equal(await look(admin), null)
  assert.doesNotMatch((await get(admin, '/staff/v1/auditors')).raw, /mendadak/)
  assert.match((await get(auditor, '/staff/v1/auditors')).raw, /Audit mendadak/)
  const r = await call(S, 'POST', `/staff/v1/vehicles/${b.id}/actions`, {
    token: admin.token,
    key: key(),
    body: {
      action: 'AUDIT',
      dueOn: new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10),
      reason: 'Tolong diperiksa',
    },
  })
  assert.doesNotMatch(r.raw, /mendadak/)
})
