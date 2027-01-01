import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { call, key, logs, q, S, staffOf } from './harness.js'

const V = '/staff/v1/vehicles',
  NIL = '00000000-0000-4000-8000-000000000000',
  day = (n: number) =>
    new Date(Date.now() + 7 * 3600_000 + n * 86400_000).toISOString().slice(0, 10)
const bus = async (code: string) =>
  (await q('SELECT id FROM fleet.vehicle WHERE code = $1', [code]))[0].id as string
const act = (who: any, id: string, action: object, reason = 'Uji tindakan', k = key()) =>
  call(S, 'POST', `${V}/${id}/actions`, { token: who.token, key: k, body: { action, reason } })
const look = (who: any, id: string, action: object) =>
  call(S, 'POST', `${V}/${id}/actions/preview`, { token: who.token, body: { action } })
const opt = async (who: any, id: string) =>
  (await call(S, 'GET', `${V}/${id}/actions`, { token: who.token })).data
const det = async (who: any, id: string) => {
  const r = await call(S, 'GET', `${V}/${id}`, { token: who.token })
  assert.equal(r.rc, '0000', r.raw + logs.slice(-2))
  return r.data
}
const who = async (...n: string[]) => Promise.all(n.map((x) => staffOf(x))) as Promise<any[]>

test('kartu armada: status, jumlah, dan saringan cocok', async () => {
  const [a] = await who('admin'),
    d = (await call(S, 'GET', `${V}?size=100`, { token: a.token })).data
  assert.equal(
    d.states.reduce((n: number, s: any) => n + s.count, 0),
    d.count,
  )
  for (const s of d.states) {
    const l = (await call(S, 'GET', `${V}?status=${s.code}&size=100`, { token: a.token })).data
    assert.equal(l.page.total, s.count, s.code)
    assert.ok(l.items.every((v: any) => v.state === s.code))
  }
  const get = (c: string) => d.items.find((v: any) => v.code === c) ?? null
  const [svc] = (await call(S, 'GET', `${V}?q=CAD-01`, { token: a.token })).data.items
  assert.equal(svc.stateLabel, 'Servis')
  assert.match(svc.problem, /Sedang servis/)
  assert.equal(svc.ready, false)
  const run = (await call(S, 'GET', `${V}?status=RUNNING`, { token: a.token })).data.items[0]
  assert.ok(run.driver && run.place)
  assert.equal(get('tidak-ada'), null)
})

test('servis: dampak tidak menyimpan, perjalanan masuk daftar, selesai mencatat servis dan biaya', async () => {
  const [a, aud, jkt, drv] = await who('admin', 'auditor', 'admin_jkt', 'driver1'),
    id = await bus('CAD-02')
  assert.equal((await act(a, id, { kind: 'RESUME', laborCost: 0 })).rc, '0000')
  const o = await opt(a, id)
  assert.equal(o.can.service, true)
  assert.equal(o.can.resume, false)
  const x = { kind: 'SERVICE', planId: o.plans[0].id, workOrderId: null, until: day(2) },
    p = await look(a, id, x)
  assert.equal(p.rc, '0000', p.raw)
  assert.equal(p.data.stateAfter, 'Servis')
  assert.equal((await opt(a, id)).pause, null, 'melihat dampak tidak menyimpan')
  assert.equal((await act(aud, id, x)).rc, '2005')
  assert.equal((await act(drv, id, x)).rc, '2005')
  assert.equal(
    (
      await call(S, 'POST', `${V}/${id}/actions`, {
        key: key(),
        body: { action: x, reason: 'Tanpa masuk' },
      })
    ).rc,
    '2001',
  )
  assert.equal((await act(a, id, { ...x, until: day(-1) })).rc, '1001')
  assert.equal((await act(a, id, { ...x, planId: NIL })).rc, '1002')
  const k = key(),
    s = await act(a, id, x, 'Servis berkala', k)
  assert.deepEqual(s.data, p.data, s.raw)
  assert.deepEqual(
    (await act(a, id, x, 'Servis berkala', k)).data,
    s.data,
    'ketuk dua kali tetap satu',
  )
  assert.equal((await act(a, id, { kind: 'PARK', until: null })).rc !== '0000', true)
  const r = await act(a, id, { kind: 'RESUME', laborCost: 750000 })
  assert.equal(r.data.stateAfter, 'Siap', r.raw)
  const d = await det(a, id)
  assert.equal(d.costs.workshop, 750000)
  assert.equal(d.serviceHistory[0].lastDoneOn, day(0))
  assert.ok(
    d.timeline.some((t: any) => t.title === 'Selesai servis') &&
      d.timeline.some((t: any) => /^Masuk bengkel/.test(t.title)),
  )
  const [far] = await q(
    `SELECT v.id FROM fleet.vehicle v JOIN iam.branch b ON b.id = v.branch_id WHERE b.code <> 'JKT' LIMIT 1`,
  )
  assert.equal((await act(jkt, far.id, { kind: 'PARK', until: null })).rc, '1002')
  assert.equal((await call(S, 'GET', `${V}/${far.id}/actions`, { token: jkt.token })).rc, '1002')
})

test('bus berjadwal: kunci menampilkan perjalanan terdampak; pensiun dan pindah cabang ditolak', async () => {
  const [a, boss, aud] = await who('admin', 'super_admin', 'auditor')
  const [t] = await q(
    `SELECT t.vehicle_id AS id, count(*)::int AS n FROM ops.trip t JOIN fleet.vehicle v ON v.id = t.vehicle_id WHERE t.status = 'SCHEDULED' AND fleet.block_reason(v.id, (t.arrive_at AT TIME ZONE 'Asia/Jakarta')::date) IS NULL AND NOT EXISTS (SELECT 1 FROM ops.trip x WHERE x.vehicle_id = v.id AND x.status IN ('BOARDING','DEPARTED')) GROUP BY 1 ORDER BY 2 DESC LIMIT 1`,
  )
  const p = await look(aud, t.id, { kind: 'LOCK' })
  assert.equal(p.rc, '0000', p.raw)
  assert.equal(p.data.tripCount, t.n)
  assert.match(p.data.warnings[0], /bus pengganti/)
  assert.equal(p.data.stateAfter, 'Terkunci')
  const o = await opt(boss, t.id)
  assert.equal(o.can.retire, true)
  assert.equal((await opt(a, t.id)).can.retire, false)
  for (const x of [{ kind: 'RETIRE' }, { kind: 'MOVE', branchId: o.branches[0].id }]) {
    const r = await look(boss, t.id, x)
    assert.equal(r.data.blocked, 'Bus masih punya tugas', r.raw)
    assert.ok(r.data.trips.length)
    assert.equal((await act(boss, t.id, x)).rc, '5016')
  }
  assert.equal((await act(a, t.id, { kind: 'RETIRE' })).rc, '2005')
  const [run] = await q(`SELECT vehicle_id AS id FROM ops.trip WHERE status = 'DEPARTED' LIMIT 1`)
  assert.equal(
    (await look(a, run.id, { kind: 'PARK', until: null })).data.blocked,
    'Bus masih punya tugas',
  )
})

test('pensiun dan aktif lagi hanya Super Admin; bus pensiun keluar dari armada', async () => {
  const [a, boss] = await who('admin', 'super_admin'),
    id = await bus('CAD-02')
  assert.equal((await act(boss, id, { kind: 'RETIRE' }, 'Umur habis')).rc, '0000')
  assert.equal((await call(S, 'GET', `${V}/${id}`, { token: a.token })).rc, '1002')
  const l = (await call(S, 'GET', `${V}/retired`, { token: a.token })).data
  assert.equal(l.canRestore, false)
  assert.equal(l.items.find((v: any) => v.id === id).reason, 'Umur habis')
  assert.equal((await act(boss, id, { kind: 'PARK', until: null })).rc, '1007')
  assert.equal((await act(a, id, { kind: 'RESTORE' })).rc, '2005')
  assert.equal((await act(boss, id, { kind: 'RESTORE' })).data.stateAfter, 'Siap')
})

test('kursi rusak, driver tetap, dokumen, dan jadwal servis', async () => {
  const [a] = await who('admin'),
    id = await bus('CAD-02'),
    no = (await opt(a, id)).seats.filter((s: any) => s.no).map((s: any) => s.no)
  assert.equal(
    (await act(a, id, { kind: 'SEATS', closed: [no[0], no[1]] }, 'Jok sobek')).rc,
    '0000',
  )
  assert.equal((await opt(a, id)).seats.filter((s: any) => s.closed).length, 2)
  assert.equal((await act(a, id, { kind: 'SEATS', closed: ['ZZ'] })).rc !== '0000', true)
  assert.equal((await act(a, id, { kind: 'SEATS', closed: [] })).rc, '0000')
  const [sold] = await q(
    `SELECT t.vehicle_id AS id, k.seat_no AS no FROM ops.trip t JOIN sales.ticket k ON k.trip_id = t.id WHERE t.status = 'SCHEDULED' AND t.vehicle_id IS NOT NULL AND k.status = 'ISSUED' AND k.seat_no IS NOT NULL LIMIT 1`,
  )
  const c = await look(a, sold.id, { kind: 'SEATS', closed: [sold.no] })
  assert.equal(c.data.blocked, 'Kursi masih dipakai penumpang', c.raw)
  assert.ok(c.data.trips.length)
  assert.equal((await act(a, sold.id, { kind: 'SEATS', closed: [sold.no] })).rc, '5013')
  const d = (await opt(a, id)).drivers[0]
  if (d) {
    assert.equal((await act(a, id, { kind: 'DRIVER', driverId: d.id })).rc, '0000')
    assert.equal((await det(a, id)).vehicle.driver, d.name)
    await act(a, id, { kind: 'DRIVER', driverId: null })
  }
  assert.equal(
    (
      await act(a, id, {
        kind: 'DOCUMENT',
        document: 'STNK',
        number: 'UJI-1',
        issuedOn: day(0),
        expiresOn: day(-3),
      })
    ).rc,
    '1001',
  )
  assert.equal(
    (
      await act(a, id, {
        kind: 'DOCUMENT',
        document: 'STNK',
        number: 'UJI-1',
        issuedOn: day(0),
        expiresOn: day(365),
      })
    ).rc,
    '0000',
  )
  assert.ok(
    (await det(a, id)).documents.some((x: any) => x.label === 'STNK' && x.expiresOn === day(365)),
  )
  const s = { kind: 'SCHEDULE', planId: null, from: day(20), to: day(21) }
  assert.equal((await act(a, id, s, 'Ganti kaca')).rc, '0000')
  assert.equal((await act(a, id, s, 'Ganti kaca')).rc, '5002', 'jadwal bentrok')
  const [w] = (await opt(a, id)).scheduled
  assert.deepEqual([w.from, w.to], [day(20), day(21)])
  assert.equal((await act(a, id, { kind: 'UNSCHEDULE', workOrderId: w.id })).rc, '0000')
  assert.equal((await opt(a, id)).scheduled.length, 0)
})

test('temuan auditor: kritis mengunci bus, ganti komponen menutup temuan, auditor mengesahkan dan membuka', async () => {
  const [a, aud, boss] = await who('admin', 'auditor', 'super_admin'),
    id = await bus('CAD-02'),
    body = {
      category: 'BRAKE',
      severity: 'CRITICAL',
      description: 'Kampas rem belakang habis',
      recommendedAction: 'Ganti satu set',
    }
  const add = (w: any) =>
    call(S, 'POST', `${V}/${id}/findings`, { token: w.token, key: key(), body })
  for (const w of [a, boss]) assert.equal((await add(w)).rc, '2005', 'hanya auditor')
  const f = await add(aud)
  assert.equal(f.status, 201, f.raw)
  assert.equal(f.data.vehicleHeld, true)
  let d = await det(a, id)
  const g = (x: any) => x.groups.find((y: any) => y.code === 'BRAKE')
  assert.equal(d.vehicle.state, 'LOCKED')
  assert.equal(g(d).score, 60)
  assert.equal(g(d).state, 'BAD')
  assert.equal(d.findings[0].group, 'BRAKE')
  assert.equal(d.findings[0].reportedBy, 'Demo Auditor')
  const free = () =>
    call(S, 'POST', `/staff/v1/vehicle-holds/${d.hold.id}/release`, {
      token: aud.token,
      body: { note: 'Sudah aman' },
    })
  assert.equal((await free()).rc, '5010')
  const comp = d.components.find((x: any) => x.position === 'REM_BELAKANG'),
    x = {
      kind: 'COMPONENT',
      componentId: comp.id,
      brand: 'Merek Uji',
      partNumber: 'PN-UJI',
      measured: 1,
      cost: 1250000,
      findingIds: [f.data.id],
    }
  assert.equal((await act(a, id, x)).rc, '5017')
  const tire = d.components.find((y: any) => y.group === 'TIRE')
  assert.notEqual(
    (await act(a, id, { ...x, measured: 20, componentId: tire.id })).rc,
    '0000',
    'temuan rem tidak bisa ditutup dengan ganti ban',
  )
  const r = await act(a, id, { ...x, measured: 20 }, 'Kampas rem diganti')
  assert.equal(r.rc, '0000', r.raw)
  assert.match(r.data.notes[0], /pengesahan Auditor/)
  d = await det(aud, id)
  assert.equal(g(d).cost, 1250000)
  assert.equal(d.vehicle.state, 'LOCKED', 'tetap terkunci sampai disahkan')
  assert.ok(d.timeline.some((t: any) => t.kind === 'PART'))
  assert.equal(
    (
      await call(S, 'POST', `/staff/v1/findings/${f.data.id}/verify`, {
        token: aud.token,
        body: { approve: true },
      })
    ).rc,
    '0000',
  )
  assert.equal((await free()).rc, '0000')
  d = await det(a, id)
  assert.equal(d.vehicle.state, 'READY')
  assert.equal(g(d).score, 100)
  assert.equal((await act(a, id, { ...x, componentId: randomUUID(), measured: 20 })).rc, '1002')
})

test('minta audit muncul di tugas auditor; foto bus dijaga cabang dan isinya diperiksa', async () => {
  const [a, aud, drv, jkt] = await who('admin', 'auditor', 'driver1', 'admin_jkt'),
    id = await bus('CAD-02'),
    x = { kind: 'AUDIT', dueOn: day(3) }
  assert.equal((await act(a, id, x, 'Suara kasar di roda')).rc, '0000')
  assert.notEqual(
    (await act(a, id, x, 'Suara kasar di roda')).rc,
    '0000',
    'satu permintaan terbuka',
  )
  const task = (
    await call(S, 'GET', '/staff/v1/field/today', { token: aud.token })
  ).data.items.find((i: any) => i.vehicleId === id)
  assert.match(task.notice, /Suara kasar di roda/)
  assert.equal(task.urgent, true)
  assert.match(
    (await call(S, 'GET', '/staff/v1/auditors', { token: a.token })).data.vehicles.find(
      (v: any) => v.id === id,
    ).reason,
    /^Diminta:/,
  )
  const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGP4z8BAOAAA1gQBqH4hR6kAAAAASUVORK5CYII=',
    up = (w: any, i: string, b: object) =>
      call(S, 'POST', `${V}/${i}/photo`, { token: w.token, body: b })
  assert.equal((await up(aud, id, { contentType: 'image/png', dataBase64: png })).rc, '2005')
  assert.equal(
    (await up(a, id, { contentType: 'image/jpeg', dataBase64: png })).rc,
    '1001',
    'isi tidak cocok jenisnya',
  )
  assert.equal(
    (
      await up(a, id, {
        contentType: 'image/png',
        dataBase64: Buffer.from('<svg onload=alert(1)></svg>').toString('base64'),
      })
    ).rc,
    '1001',
  )
  assert.equal((await up(a, id, { contentType: 'image/png', dataBase64: png })).status, 201)
  assert.equal((await det(a, id)).vehicle.hasPhoto, true)
  const img = await fetch(`${S}${V}/${id}/photo`, {
    headers: { authorization: `Bearer ${a.token}` },
  })
  assert.equal(img.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await img.arrayBuffer()).toString('base64'), png)
  assert.equal((await call(S, 'GET', `${V}/${id}/photo`, { token: drv.token })).rc, '2005')
  const [far] = await q(
    `SELECT v.id FROM fleet.vehicle v JOIN iam.branch b ON b.id = v.branch_id WHERE b.code <> 'JKT' LIMIT 1`,
  )
  assert.equal((await up(jkt, far.id, { contentType: 'image/png', dataBase64: png })).rc, '1002')
  assert.equal((await call(S, 'GET', `${V}/${far.id}/photo`, { token: jkt.token })).rc, '1002')
  assert.equal(
    (
      await q(
        `SELECT count(*)::int AS n FROM fleet.vehicle_photo WHERE position('PNG'::bytea IN body_enc) > 0`,
      )
    )[0].n,
    0,
    'foto tersimpan terenkripsi',
  )
})

test('B-10 pengingat dokumen: tanpa duplikasi, tertutup saat diperpanjang, terisolasi per cabang', async () => {
  const [a, jkt] = await who('admin', 'admin_jkt')
  const [far] = await q(
    `SELECT v.id, v.code FROM fleet.vehicle v JOIN iam.branch b ON b.id = v.branch_id WHERE b.code <> 'JKT' AND v.status = 'ACTIVE' ORDER BY v.code LIMIT 1`,
  )
  await q(`DELETE FROM fleet.vehicle_document WHERE vehicle_id = $1 AND kind = 'INSURANCE'`, [
    far.id,
  ])
  await q(
    `INSERT INTO fleet.vehicle_document (vehicle_id, kind, number, issued_on, expires_on) VALUES ($1, 'INSURANCE', 'REM-API-1', current_date - 5, current_date + 7)`,
    [far.id],
  )
  await q(`SELECT maint.sync_expiry_reminders()`)
  const c1 = (
    await q(
      `SELECT count(*)::int AS n FROM maint.expiry_reminder WHERE vehicle_id = $1 AND doc_kind = 'INSURANCE' AND resolved_at IS NULL`,
      [far.id],
    )
  )[0].n
  await q(`SELECT maint.sync_expiry_reminders()`)
  const c2 = (
    await q(
      `SELECT count(*)::int AS n FROM maint.expiry_reminder WHERE vehicle_id = $1 AND doc_kind = 'INSURANCE' AND resolved_at IS NULL`,
      [far.id],
    )
  )[0].n
  assert.equal(c1, 1)
  assert.equal(c2, 1, 'sinkron berulang tidak menggandakan pengingat')
  const allList = (await call(S, 'GET', V, { token: a.token })).data.docReminders
  assert.ok(
    allList.some(
      (r: any) => r.vehicleId === far.id && r.docKind === 'INSURANCE' && r.tierDays === 7,
    ),
  )
  const jktList = (await call(S, 'GET', V, { token: jkt.token })).data.docReminders
  assert.ok(
    !jktList.some((r: any) => r.vehicleId === far.id),
    'cabang lain tidak melihat pengingat cabang ini',
  )
  const renew = await act(
    a,
    far.id,
    {
      kind: 'DOCUMENT',
      document: 'INSURANCE',
      number: 'REM-API-2',
      issuedOn: day(0),
      expiresOn: day(365),
    },
    'Perpanjang asuransi',
  )
  assert.equal(renew.rc, '0000', renew.raw)
  const afterList = (await call(S, 'GET', V, { token: a.token })).data.docReminders
  assert.ok(
    !afterList.some((r: any) => r.vehicleId === far.id && r.docKind === 'INSURANCE'),
    'dokumen yang diperpanjang langsung menutup pengingat',
  )
})
