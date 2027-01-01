import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { drainOutbox } from '../src/jobs.js'
import { simulatePositions } from '../src/live.js'
import { call, crypto, customer, db, key, P, q, S, session, staffOf } from './harness.js'

const O = '/staff/v1/ops',
  F = '/staff/v1/field',
  E = '/staff/v1/admin/expenses'
type Who = { id: string; token: string }
const get = (w: Who, u: string) => call(S, 'GET', u, { token: w.token }),
  post = (w: Who, u: string, body: object = {}, k = false) =>
    call(S, 'POST', u, { token: w.token, body, ...(k ? { key: key() } : {}) })
const change = (w: Who, trip: string, c: object) =>
    post(w, `${O}/trips/${trip}/changes`, { change: c, reason: 'Bus mogok di jalan' }, true),
  look = (w: Who, trip: string, c: object) =>
    post(w, `${O}/trips/${trip}/changes/preview`, { change: c })
const queue = async (w: Who) => (await get(w, `${O}/queue`)).data
// Bus demo di jalan yang masih lama tibanya, beserta drivernya. Tiap uji memakai bus lain.
let used: string[] = []
async function running(branch = 'JKT', extra = '') {
  const [t] = await q(
    `SELECT t.id, t.code, t.vehicle_id AS bus, t.route_id AS route, v.code AS "busCode", x.crew_id AS crew, w.user_id AS "user" FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id JOIN fleet.vehicle v ON v.id = t.vehicle_id JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active AND x.duty = 'DRIVER' JOIN ops.crew w ON w.id = x.crew_id
    WHERE t.status = 'DEPARTED' AND t.depart_at < now() AND t.arrive_at > now() + interval '90 minutes' AND b.code = $1 AND NOT t.id = ANY ($2::uuid[]) AND NOT EXISTS (SELECT 1 FROM ops.incident i WHERE i.trip_id = t.id) ${extra} ORDER BY t.code LIMIT 1`,
    [branch, used],
  )
  assert.ok(t, 'ada bus di jalan')
  used = [...used, t.id]
  return { ...t, driver: { id: t.user, token: await session(t.user, 'STAFF') } as Who }
}
const photo = async (w: Who) => {
  const clientUuid = randomUUID(),
    jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from(randomUUID().repeat(5)),
      Buffer.from([0xff, 0xd9]),
    ])
  const r = await post(w, `${F}/uploads`, { clientUuid, jpegBase64: jpeg.toString('base64') })
  assert.equal(r.status, 201, r.raw)
  return { key: r.data.photoKey as string, jpeg }
}

test('pesan dua arah: terkirim, diterima, dijawab, dan muncul di antrean bila didiamkan', async () => {
  const [admin, auditor] = await Promise.all([staffOf('admin'), staffOf('auditor')]),
    t = await running(),
    other = await running(),
    M = `${O}/crew-messages`,
    to = { kind: 'VEHICLE', vehicleId: t.bus }
  assert.equal(
    (await post(auditor, M, { target: to, body: 'Halo', mustConfirm: false }, true)).rc,
    '2005',
  )
  assert.equal(
    (await post(admin, M, { target: to, body: 'Halo', mustConfirm: false })).rc,
    '1005',
    'kunci wajib',
  )
  const k = key(),
    send = () =>
      call(S, 'POST', M, {
        token: admin.token,
        key: k,
        body: { target: to, body: 'Istirahat di KM 57', mustConfirm: true },
      })
  assert.equal((await send()).data.sent, 1)
  await send()
  const thread = async () => (await get(admin, `${O}/vehicles/${t.bus}/crew`)).data
  let h = await thread()
  assert.equal(
    h.messages.filter((m: any) => m.body === 'Istirahat di KM 57').length,
    1,
    'dua klik, satu pesan',
  )
  assert.equal(h.messages.at(-1).stateLabel, 'Belum diterima HP driver')
  const box = (await get(t.driver, `${F}/inbox`)).data,
    m = box.messages.find((x: any) => x.body === 'Istirahat di KM 57')
  assert.equal(m.needsReply, true)
  assert.equal((await thread()).messages.at(-1).stateLabel, 'Diterima, belum dijawab')
  assert.equal(
    (await get(other.driver, `${F}/inbox`)).data.messages.some((x: any) => x.id === m.id),
    false,
  )
  assert.equal(
    (await post(other.driver, `${F}/messages/${m.id}/confirm`)).rc,
    '1002',
    'pesan driver lain',
  )
  assert.equal(
    (await queue(admin)).items.some((x: any) => x.messageId === m.id),
    false,
    'belum dua menit',
  )
  await q(`ALTER TABLE ops.crew_message DISABLE TRIGGER b_guard`)
  await q(`UPDATE ops.crew_message SET sent_at = now() - interval '3 minutes' WHERE id = $1`, [
    m.id,
  ])
  await q(`ALTER TABLE ops.crew_message ENABLE TRIGGER b_guard`)
  assert.equal(
    (await queue(admin)).items.find((x: any) => x.messageId === m.id).kind,
    'UNCONFIRMED',
  )
  assert.equal((await post(t.driver, `${F}/messages/${m.id}/confirm`)).rc, '0000')
  assert.equal(
    (await queue(admin)).items.some((x: any) => x.messageId === m.id),
    false,
  )
  assert.equal((await thread()).messages.at(-1).stateLabel, 'Dijawab Siap')
  const clientUuid = randomUUID(),
    say = (w: Who) => post(w, `${F}/messages`, { clientUuid, body: 'Minta ditelepon kantor' }),
    a = await say(t.driver),
    b = await say(t.driver)
  assert.equal(a.data.id, b.data.id)
  assert.equal((await say(other.driver)).rc, '1006')
  assert.equal(
    (await queue(admin)).items.find((x: any) => x.messageId === a.data.id).kind,
    'MESSAGE',
  )
  await post(admin, M, { target: to, body: 'Segera kami telepon', mustConfirm: false }, true)
  assert.equal(
    (await queue(admin)).items.some((x: any) => x.messageId === a.data.id),
    false,
    'dibalas berarti ditangani',
  )
  assert.equal((await get(auditor, `${O}/vehicles/${t.bus}/crew`)).rc, '2005')
})

test('pesan ke satu rute atau cabang: hanya driver yang bertugas, cabang lain ditolak', async () => {
  const [admin, jkt] = await Promise.all([staffOf('admin'), staffOf('admin_jkt')]),
    M = `${O}/crew-messages`,
    [b] = await q(
      `SELECT b.id FROM iam.branch b WHERE b.code <> 'JKT' AND EXISTS (SELECT 1 FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE r.branch_id = b.id AND t.status = 'DEPARTED') LIMIT 1`,
    ),
    [n] = await q(
      `SELECT count(*)::int AS n FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active AND x.duty = 'DRIVER' WHERE r.branch_id = $1 AND t.status IN ('BOARDING','DEPARTED')`,
      [b.id],
    )
  const body = {
    target: { kind: 'BRANCH', branchId: b.id },
    body: 'Hujan deras, kurangi kecepatan',
    mustConfirm: false,
  }
  assert.equal((await post(jkt, M, body, true)).rc, '1002')
  assert.equal((await post(admin, M, body, true)).data.sent, n.n)
  const [far] = await q(
    `SELECT t.vehicle_id AS v FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle v ON v.id = t.vehicle_id WHERE r.branch_id = $1 AND v.branch_id = $1 AND t.status = 'DEPARTED' LIMIT 1`,
    [b.id],
  )
  assert.equal((await get(jkt, `${O}/vehicles/${far.v}/crew`)).rc, '1002')
  assert.equal(
    (await post(jkt, M, { ...body, target: { kind: 'VEHICLE', vehicleId: far.v } }, true)).rc,
    '1002',
  )
  assert.equal(
    (await post(admin, M, { ...body, target: { kind: 'ROUTE', route: 'TIDAK-ADA' } }, true)).rc,
    '5020',
  )
  assert.ok((await queue(jkt)).items.length)
  const all = await queue(admin)
  assert.ok(all.count >= all.items.length)
})

test('SOS dan jalan tertutup: paling atas, bus lain yang akan lewat ditemukan, bantuan sampai ke driver', async () => {
  await simulatePositions(db)
  const [admin, auditor] = await Promise.all([staffOf('admin'), staffOf('auditor')]),
    t = await running(),
    pic = await photo(t.driver),
    I = `${F}/incidents`,
    base = { tripId: t.id, severity: 'LOW', at: new Date().toISOString() }
  const sos = await post(t.driver, I, {
    ...base,
    clientUuid: randomUUID(),
    kind: 'SOS',
    description: 'SOS',
  })
  assert.equal(sos.status, 201, sos.raw)
  assert.match(sos.data.message, /112/)
  const top = await queue(admin)
  assert.equal(top.items[0].kind, 'SOS')
  assert.equal(top.items[0].incidentId, sos.data.id)
  assert.ok(top.urgentCount >= 1)
  const u = `${O}/incidents/${sos.data.id}`,
    d = (await get(admin, u)).data
  assert.equal(d.severityLabel, 'Darurat', 'SOS selalu darurat')
  assert.ok(d.place.near)
  assert.equal(d.place.simulated, true)
  assert.equal((await get(auditor, u)).rc, '2005')
  assert.equal((await post(admin, `${u}/handle`, { action: 'TAKE' })).data.status, 'HANDLING')
  assert.equal((await post(admin, `${u}/handle`, { action: 'TAKE' })).rc, '1007')
  assert.equal(
    (
      await post(admin, `${u}/handle`, {
        action: 'HELP',
        name: 'Montir pool Rawamangun',
        etaMinutes: 25,
      })
    ).data.help.name,
    'Montir pool Rawamangun',
  )
  assert.ok(
    (await get(t.driver, `${F}/inbox`)).data.messages.some(
      (m: any) => /Montir pool Rawamangun/.test(m.body) && m.needsReply,
    ),
  )
  assert.equal(
    (await post(admin, `${u}/handle`, { action: 'RESOLVE', resolution: 'ok' })).rc,
    '1001',
  )
  assert.equal(
    (
      await post(admin, `${u}/handle`, {
        action: 'RESOLVE',
        resolution: 'Penumpang aman, bus lanjut',
      })
    ).data.status,
    'RESOLVED',
  )
  assert.equal(
    (await post(admin, `${u}/handle`, { action: 'HELP', name: 'Montir', etaMinutes: 5 })).rc,
    '1007',
  )

  const road = await post(t.driver, I, {
    ...base,
    clientUuid: randomUUID(),
    kind: 'ROAD_CLOSED',
    description: 'Pohon tumbang',
    photoKey: pic.key,
  })
  assert.equal(road.status, 201, road.raw)
  // Titik dipindah ke halte akhir rute itu: semua bus lain di rute yang sama masih akan melewatinya.
  await q(`ALTER TABLE ops.incident DISABLE TRIGGER b_guard`)
  await q(
    `UPDATE ops.incident i SET lat = s.lat, lng = s.lng FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE i.id = $1 AND x.trip_id = $2 AND x.seq = (SELECT max(seq) FROM ops.trip_stop WHERE trip_id = $2)`,
    [road.data.id, t.id],
  )
  await q(`ALTER TABLE ops.incident ENABLE TRIGGER b_guard`)
  const r = (await get(admin, `${O}/incidents/${road.data.id}`)).data,
    same = (
      await q(`SELECT id FROM ops.trip WHERE route_id = $1 AND id <> $2 AND status = 'DEPARTED'`, [
        t.route,
        t.id,
      ])
    ).map((x) => x.id),
    hit = r.closure.affected.map((x: any) => x.tripId)
  assert.ok(!hit.includes(t.id))
  for (const id of same) assert.ok(hit.includes(id), 'bus serute ikut terdampak')
  assert.ok(r.closure.affected.every((x: any) => x.kmAhead >= 0))
  const img = await fetch(`${S}${O}/incidents/${road.data.id}/photo`, {
    headers: { authorization: `Bearer ${admin.token}` },
  })
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(pic.jpeg))
  assert.equal((await get(auditor, `${O}/incidents/${road.data.id}/photo`)).rc, '2005')
  const thief = await running()
  assert.equal(
    (
      await post(thief.driver, I, {
        ...base,
        tripId: thief.id,
        clientUuid: randomUUID(),
        kind: 'ROAD_CLOSED',
        description: 'Foto orang lain',
        photoKey: pic.key,
      })
    ).rc,
    '5007',
    'foto milik orang lain',
  )
  assert.equal(
    (
      await post(thief.driver, I, {
        ...base,
        clientUuid: randomUUID(),
        kind: 'SOS',
        description: 'SOS',
      })
    ).rc,
    '1002',
    'bukan perjalanannya',
  )
})

test('di tengah jalan: ganti bus, ganti driver, lalu batal; dampak sama dengan hasil dan semua dikabari', async () => {
  const [admin, auditor] = await Promise.all([staffOf('admin'), staffOf('auditor')]),
    t = await running(
      'JKT',
      `AND EXISTS (SELECT 1 FROM sales.ticket k WHERE k.trip_id = t.id AND k.status = 'BOARDED' AND k.price > 0 AND k.to_seq = (SELECT max(seq) FROM network.route_stop WHERE route_id = t.route_id))`,
    )
  const list = (await get(admin, `${O}/trips/${t.id}/replacement-vehicles`)).data
  assert.ok(list.count > 0, 'ada bus pengganti untuk bus di jalan')
  const bus = list.items[0],
    c = { kind: 'VEHICLE', vehicleId: bus.id, meetingPoint: 'Tempat istirahat KM 57', minutes: 60 }
  assert.equal((await look(auditor, t.id, c)).rc, '2005')
  const p = (await look(admin, t.id, c)).data
  assert.equal(p.blocked, null)
  assert.ok(p.warnings.some((w: string) => /pindah bus di jalan/.test(w)))
  assert.equal(
    (await q('SELECT vehicle_id FROM ops.trip WHERE id = $1', [t.id]))[0].vehicle_id,
    t.bus,
    'melihat dampak tidak menyimpan',
  )
  assert.equal(
    (
      await q(
        `SELECT count(*)::int AS n FROM ops.crew_message WHERE trip_id = $1 AND kind = 'VEHICLE'`,
        [t.id],
      )
    )[0].n,
    0,
  )
  const done = await change(admin, t.id, c)
  assert.deepEqual(done.data, p, done.raw)
  const task = (await get(t.driver, `${F}/today`)).data.items.find((x: any) => x.tripId === t.id)
  assert.equal(task.actions.inspect, true, 'bus pengganti harus diperiksa')
  assert.equal(task.actions.confirm, true)
  const note = (await get(t.driver, `${F}/inbox`)).data.messages.find((m: any) => m.needsReply)
  assert.match(note.body, /KM 57/)
  await post(t.driver, `${F}/messages/${note.id}/confirm`)
  assert.equal(
    (await get(t.driver, `${F}/today`)).data.items.find((x: any) => x.tripId === t.id).actions
      .confirm,
    false,
    'Siap ikut mengonfirmasi tugas',
  )
  assert.equal(
    (
      await q(
        `SELECT count(*)::int AS n FROM fleet.vehicle_assignment WHERE vehicle_id = $1 AND trip_id = $2`,
        [t.bus, t.id],
      )
    )[0].n,
    0,
    'bus lama lepas',
  )
  assert.ok(
    (
      await q(
        `SELECT lower(during) >= now() - interval '1 minute' AS ok FROM fleet.vehicle_assignment WHERE trip_id = $1`,
        [t.id],
      )
    )[0].ok,
    'bus baru dipakai mulai sekarang',
  )

  const pick = (await get(admin, `${O}/trips/${t.id}/drivers`)).data.items.find(
    (x: any) => x.available,
  )
  assert.ok(pick)
  assert.equal((await change(admin, t.id, { kind: 'DRIVER', driverId: pick.id })).rc, '0000')
  const crew = await q(
    'SELECT crew_id, active, until IS NOT NULL AS ended FROM ops.trip_crew WHERE trip_id = $1 ORDER BY active',
    [t.id],
  )
  assert.deepEqual(
    crew.map((x) => [x.active, x.ended]),
    [
      [false, true],
      [true, false],
    ],
    'jam driver lama tetap tercatat',
  )
  assert.equal(
    (await change(admin, t.id, { kind: 'DRIVER', driverId: t.crew })).rc,
    '1002',
    'yang sudah turun tidak ditawarkan lagi',
  )
  assert.equal(
    (
      await post(t.driver, `${F}/trips/${t.id}/events`, {
        clientUuid: randomUUID(),
        kind: 'REST_START',
        at: new Date().toISOString(),
      })
    ).rc,
    '1002',
    'driver lama tidak lagi memegang bus',
  )

  const [k] = await q(
      `SELECT k.id, k.booking_id FROM sales.ticket k WHERE k.trip_id = $1 AND k.status = 'BOARDED' AND k.price > 0 ORDER BY k.to_seq DESC LIMIT 1`,
      [t.id],
    ),
    who = await customer()
  await q('UPDATE sales.booking SET customer_id = $1 WHERE id = $2', [who.id, k.booking_id])
  assert.equal((await q('SELECT eligible FROM sales.refund_quote($1)', [k.id]))[0].eligible, false)
  const stop = (await look(admin, t.id, { kind: 'CANCEL' })).data
  assert.ok(stop.notes.some((n: string) => /berhak dana kembali/.test(n)))
  const end = await change(admin, t.id, { kind: 'CANCEL' })
  assert.deepEqual(end.data, stop, end.raw)
  assert.equal((await change(admin, t.id, { kind: 'CANCEL' })).rc, '1007')
  assert.equal((await q('SELECT eligible FROM sales.refund_quote($1)', [k.id]))[0].eligible, true)
  for (let i = 0; i < 20; i++) await drainOutbox(db, crypto, { sendOtp: async () => {} })
  assert.match(
    (await call(P, 'GET', '/customer/v1/me/notifications', { token: who.token })).raw,
    /Perjalanan dibatalkan/,
  )
})

test('tugas: driver menolak dengan alasan, mencatat halte dan istirahat', async () => {
  const [admin, d] = await Promise.all([staffOf('admin'), staffOf('driver2')]),
    [t] = await q(
      `SELECT t.id FROM ops.trip t JOIN ops.trip_crew x ON x.trip_id = t.id AND x.active JOIN ops.crew w ON w.id = x.crew_id WHERE w.user_id = $1 AND t.status = 'SCHEDULED' ORDER BY t.depart_at DESC LIMIT 1`,
      [d.id],
    ),
    u = `${F}/trips/${t.id}/decline`
  assert.equal((await post(await staffOf('driver3'), u, { reason: 'Sakit demam' })).rc, '1002')
  assert.equal((await post(d, u, {})).rc, '1001')
  assert.equal((await post(d, u, { reason: 'Sakit demam' })).rc, '0000')
  assert.equal((await post(d, u, { reason: 'Sakit demam' })).rc, '1002')
  const hit = (await queue(admin)).items.find((x: any) => x.tripId === t.id && x.kind === 'MESSAGE')
  assert.match(hit.title, /Menolak tugas.*Sakit demam/)
  assert.equal((await get(admin, `${O}/trips/${t.id}`)).data.trip.driver, null)
  assert.equal((await post(admin, `${O}/crew-messages/${hit.messageId}/handled`)).rc, '0000')
  const again = (await get(admin, `${O}/trips/${t.id}/drivers`)).data.items.find(
    (x: any) => x.name === 'Demo Driver Dua',
  )
  if (again?.available)
    assert.equal(
      (await change(admin, t.id, { kind: 'DRIVER', driverId: again.id })).rc,
      '0000',
      'boleh ditugaskan lagi sebelum berangkat',
    )
  const r = await running(
      'JKT',
      'AND (SELECT count(*) FROM network.route_stop WHERE route_id = t.route_id) > 2',
    ),
    task = async () =>
      (await get(r.driver, `${F}/today`)).data.items.find((x: any) => x.tripId === r.id),
    ev = (b: object) =>
      post(r.driver, `${F}/trips/${r.id}/events`, {
        clientUuid: randomUUID(),
        at: new Date().toISOString(),
        ...b,
      }),
    a = await task()
  assert.ok(a.nextStop)
  assert.equal((await ev({ kind: 'STOP_ARRIVED' })).rc, '1001')
  assert.equal((await ev({ kind: 'STOP_ARRIVED', stopSeq: a.nextStop.seq })).rc, '0000')
  assert.notDeepEqual((await task()).nextStop, a.nextStop)
  assert.equal(a.actions.rest, 'REST_START')
  await ev({ kind: 'REST_START' })
  assert.equal((await task()).actions.rest, 'REST_END')
})

test('biaya driver: nota wajib, Admin memeriksa, Super Admin mengesahkan dan membayar', async () => {
  const [admin, boss, auditor] = await Promise.all([
      staffOf('admin'),
      staffOf('super_admin'),
      staffOf('auditor'),
    ]),
    t = await running(),
    pic = await photo(t.driver),
    body = {
      clientUuid: randomUUID(),
      tripId: t.id,
      kind: 'TIRE',
      amount: 75_000,
      note: 'Tambal ban belakang',
      photoKey: pic.key,
    },
    claim = (w: Who, x: object = {}) => post(w, `${F}/expenses`, { ...body, ...x })
  assert.equal((await claim(admin)).rc, '2005')
  assert.equal((await claim(t.driver, { photoKey: `${randomUUID()}.jpg` })).rc, '5007')
  assert.equal((await claim(t.driver, { amount: 5_000_000 })).rc, '5018')
  const other = await running()
  assert.equal((await claim(t.driver, { tripId: other.id })).rc, '1002', 'bukan perjalanannya')
  const a = await claim(t.driver)
  assert.equal(a.status, 201, a.raw)
  assert.equal((await claim(t.driver)).data.id, a.data.id, 'kirim ulang tidak menggandakan')
  assert.equal(
    (await claim(t.driver, { clientUuid: randomUUID() })).rc,
    '5019',
    'satu nota satu pengajuan',
  )
  const u = `${E}/${a.data.id}`,
    go = (w: Who, b: object) => post(w, `${u}/decision`, b)
  assert.equal((await get(auditor, u)).rc, '2005')
  assert.deepEqual((await get(admin, u)).data.can, {
    check: true,
    approve: false,
    reject: true,
    pay: false,
  })
  const img = await fetch(`${S}${u}/photo`, { headers: { authorization: `Bearer ${admin.token}` } })
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(pic.jpeg))
  assert.equal((await go(boss, { action: 'APPROVE' })).rc, '1007', 'belum diperiksa')
  assert.equal((await go(admin, { action: 'CHECK' })).data.status, 'CHECKED')
  assert.equal((await go(admin, { action: 'APPROVE' })).rc, '2005')
  assert.equal((await go(admin, { action: 'PAY', transferRef: 'TRF-123456' })).rc, '2005')
  assert.equal((await go(boss, { action: 'APPROVE' })).data.status, 'APPROVED')
  assert.equal((await go(boss, { action: 'PAY', transferRef: 'x' })).rc, '1001')
  assert.equal((await go(boss, { action: 'PAY', transferRef: 'TRF-123456' })).data.status, 'PAID')
  assert.equal((await go(boss, { action: 'PAY', transferRef: 'TRF-123456' })).rc, '1007')
  const no = await claim(t.driver, {
    clientUuid: randomUUID(),
    photoKey: (await photo(t.driver)).key,
  })
  assert.equal(
    (await post(admin, `${E}/${no.data.id}/decision`, { action: 'REJECT' })).rc,
    '1001',
    'alasan wajib',
  )
  await post(admin, `${E}/${no.data.id}/decision`, { action: 'REJECT', note: 'Nota tidak terbaca' })
  const mine = (await get(t.driver, `${F}/expenses`)).data
  assert.ok(mine.items.some((x: any) => x.decisionNote === 'Nota tidak terbaca'))
  assert.ok(mine.trips.some((x: any) => x.id === t.id))
  assert.equal((await get(other.driver, `${F}/expenses`)).data.items.length, 0)
  const l = (await get(admin, `${E}?status=PAID`)).data
  assert.ok(l.items.every((x: any) => x.status === 'PAID'))
  assert.equal(l.counts.find((x: any) => x.code === 'PAID').count, l.page.total)
})
