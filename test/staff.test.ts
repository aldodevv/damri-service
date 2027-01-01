import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { drainOutbox } from '../src/jobs.js'
import { encodePath, rollDemoTrips, simulatePositions } from '../src/live.js'
import {
  call,
  crypto,
  customer,
  db,
  forceRole,
  hook,
  key,
  order,
  P,
  q,
  S,
  staffOf,
  trip,
} from './harness.js'

const freeSeats = async (id: string) =>
  (await call(P, 'GET', `/public/v1/trips/${id}/seats?fromSeq=1&toSeq=2`)).data.cells
    .filter((x: any) => x.selectable)
    .map((x: any) => x.no as string)
const GET = [
  'ops/trips?from=2027-01-01',
  'ops/attention',
  'ops/safety-warnings',
  'ops/live',
  'ops/network',
  'admin/dashboard',
  'admin/audit-logs',
  'vehicles',
  'findings',
  'price-rules',
  'promos',
  'promos/options',
  'field/checklists',
  'counter/desk',
  'counter/sessions',
  'admin/refunds',
  'admin/users',
  'admin/export-logs',
  'admin/settings',
  'admin/branches',
  'drivers',
  'ops/trip-options',
  'auditors',
  'ops/queue',
  'admin/expenses',
  'field/inbox',
  'field/expenses',
]

test('matriks izin: tiap peran hanya membuka yang menjadi haknya', async () => {
  const need: Record<string, string[]> = {
    'ops/trips?from=2027-01-01': ['trip.read'],
    'ops/attention': ['trip.read'],
    'ops/safety-warnings': ['map.read'],
    'ops/live': ['map.read'],
    'ops/network': ['map.read'],
    'admin/dashboard': ['report.read'],
    'admin/audit-logs': ['audit.read'],
    vehicles: ['fleet.read'],
    findings: ['inspection.read'],
    'price-rules': ['price.draft', 'price.approve'],
    promos: ['promo.write', 'promo.approve'],
    'promos/options': ['promo.write'],
    'field/checklists': ['inspection.submit'],
    'counter/desk': ['ticket.sell'],
    'counter/sessions': ['ticket.sell', 'cash.approve'],
    'admin/refunds': ['refund.request', 'refund.approve'],
    'admin/users': ['user.manage'],
    'admin/export-logs': ['audit.read'],
    'admin/settings': ['setting.write'],
    'admin/branches': ['setting.write'],
    drivers: ['driver.read'],
    'ops/trip-options': ['trip.assign'],
    auditors: ['inspection.read'],
    'ops/queue': ['incident.manage'],
    'admin/expenses': ['expense.check', 'expense.approve'],
    'field/inbox': ['trip.operate'],
    'field/expenses': ['expense.claim'],
    'ops/trip-audits': ['tripaudit.read'],
  }
  const c = await customer()
  for (const p of GET) {
    assert.equal((await call(S, 'GET', `/staff/v1/${p}`)).rc, '2001', p)
    assert.equal((await call(S, 'GET', `/staff/v1/${p}`, { token: c.token })).rc, '2001', p)
  }
  let checked = 0
  for (const r of await q('SELECT code FROM iam.role WHERE NOT retired ORDER BY code')) {
    const name = r.code.toLowerCase(),
      who = await staffOf(name === 'driver' ? 'driver1' : name)
    const perms = new Set(
      (await call(S, 'GET', '/staff/v1/me', { token: who.token })).data.permissions.map(
        (p: any) => p.code,
      ),
    )
    for (const p of GET) {
      const ok = need[p]!.some((x) => perms.has(x))
      assert.equal(
        (await call(S, 'GET', `/staff/v1/${p}`, { token: who.token })).rc,
        ok ? '0000' : '2005',
        `${name} -> ${p}`,
      )
      checked++
    }
  }
  assert.equal(checked, 4 * GET.length)
})

test('admin cabang hanya melihat cabangnya; angka ringkasan cocok dengan daftar', async () => {
  const [all, jkt] = await Promise.all([staffOf('super_admin'), staffOf('admin_jkt')])
  const va = (await call(S, 'GET', '/staff/v1/vehicles', { token: all.token })).data
  for (let i = 2; i <= va.page.pages; i++)
    va.items.push(
      ...(await call(S, 'GET', `/staff/v1/vehicles?page=${i}`, { token: all.token })).data.items,
    )
  const vj = (await call(S, 'GET', '/staff/v1/vehicles', { token: jkt.token })).data
  assert.ok(va.items.some((v: any) => v.branch.includes('Lampung')))
  assert.ok(vj.items.every((v: any) => v.branch.includes('Jakarta')))
  assert.equal(va.count, va.items.length)
  assert.equal(va.readyCount + va.blockedCount, va.count)
  for (const v of va.items)
    assert.ok(
      Math.abs(v.riskReasons.reduce((s: number, r: any) => s + r.points, 0) - v.riskScore) <= 3,
      `skor ${v.code} dijelaskan`,
    )
  const far = va.items.find((v: any) => v.code.startsWith('DEMO-') && v.branch.includes('Lampung'))
  assert.equal(
    (await call(S, 'GET', `/staff/v1/vehicles/${far.id}`, { token: jkt.token })).rc,
    '1002',
  )
  assert.equal(far.ready, false)
  assert.ok(
    (
      await call(S, 'GET', `/staff/v1/vehicles/${far.id}`, { token: all.token })
    ).data.documents.some((d: any) => d.status === 'EXPIRED'),
  )
  const d = (await call(S, 'GET', '/staff/v1/admin/dashboard', { token: all.token })).data
  assert.equal(d.fleet.total, va.count)
  assert.equal(d.fleet.ready, va.readyCount)
  assert.equal(d.scopeLabel, 'Semua cabang')
  assert.equal(d.simulated, true)
  assert.equal(
    d.revenue.total,
    d.revenue.days.reduce((s: number, x: any) => s + x.amount, 0),
  )
  assert.equal(d.revenue.days.length, 7)
  assert.ok(d.revenue.total > 0)
  assert.match(
    (await call(S, 'GET', '/staff/v1/admin/dashboard', { token: jkt.token })).data.scopeLabel,
    /Jakarta/,
  )
})

test('harga: simulasi tidak menyimpan apa pun, pembuat tidak bisa menyetujui, harga baru muncul di pencarian', async () => {
  const [maker, head] = await Promise.all([staffOf('admin'), staffOf('super_admin')]),
    id = await trip('DEMO-01', 2)
  const [t] = await q('SELECT service_date::text AS d FROM ops.trip WHERE id = $1', [id])
  const [seat] = await freeSeats(id)
  const price = async () =>
    (
      await call(P, 'POST', `/public/v1/trips/${id}/quote`, {
        body: { fromSeq: 1, toSeq: 2, passengers: [{ seatNo: seat, addons: [] }] },
      })
    ).data.total as number
  const rule = {
    name: 'Uji harga khusus',
    publicLabel: 'Tarif khusus',
    kind: 'AMOUNT',
    value: 7000,
    service: 'INTERCITY',
    classCode: 'BUSINESS',
    validFrom: t.d,
    validTo: t.d,
  }
  const n = async () =>
    (
      await q('SELECT (SELECT count(*) FROM ops.trip) + (SELECT count(*) FROM pricing.rule) AS n')
    )[0].n
  const count = await n(),
    old = await price()
  const sim = await call(S, 'POST', '/staff/v1/price-rules/simulate', {
    token: maker.token,
    body: { rule },
  })
  assert.equal(sim.rc, '0000')
  assert.ok(sim.data.changedCount > 0)
  assert.ok(sim.data.items.every((x: any) => x.after - x.before === x.change))
  assert.equal(sim.data.maxChange, 7000)
  assert.equal(await n(), count, 'simulasi dibatalkan')
  assert.equal(await price(), old)
  for (const bad of [
    { value: 0 },
    { kind: 'PERCENT', value: 101 },
    { validTo: '2020-01-01' },
    { value: 1.5 },
    { status: 'APPROVED' },
  ])
    assert.equal(
      (
        await call(S, 'POST', '/staff/v1/price-rules', {
          token: maker.token,
          key: key(),
          body: { ...rule, ...bad },
        })
      ).rc,
      '1001',
      JSON.stringify(bad),
    )
  const k = key(),
    a = await call(S, 'POST', '/staff/v1/price-rules', { token: maker.token, key: k, body: rule }),
    b = await call(S, 'POST', '/staff/v1/price-rules', { token: maker.token, key: k, body: rule })
  assert.equal(a.status, 201)
  assert.equal(a.data.id, b.data.id, 'dua kali kirim, satu draf')
  const u = `/staff/v1/price-rules/${a.data.id}`
  assert.equal(
    (await call(S, 'POST', `${u}/decision`, { token: head.token, body: { approve: true } })).rc,
    '1007',
    'draf belum diajukan',
  )
  assert.equal(
    (await call(S, 'POST', `${u}/submit`, { token: maker.token, body: {} })).data.status,
    'PENDING',
  )
  assert.equal(
    (await call(S, 'POST', `${u}/decision`, { token: maker.token, body: { approve: true } })).rc,
    '2005',
  )
  assert.equal(await price(), old, 'belum berlaku sebelum disetujui')
  assert.equal(
    (await call(S, 'POST', `${u}/decision`, { token: head.token, body: { approve: true } })).data
      .status,
    'APPROVED',
  )
  assert.notEqual(await price(), old)
  assert.equal(
    (await call(S, 'POST', `${u}/decision`, { token: head.token, body: { approve: false } })).rc,
    '1007',
  )
  // Super Admin boleh mengajukan sekaligus mengesahkan
  const own = await call(S, 'POST', '/staff/v1/price-rules', {
      token: head.token,
      key: key(),
      body: { ...rule, name: 'Uji sendiri', validFrom: '2031-01-01', validTo: '2031-01-02' },
    }),
    o = `/staff/v1/price-rules/${own.data.id}`
  assert.equal(
    (await call(S, 'POST', `${o}/submit`, { token: head.token, body: {} })).data.actions.canDecide,
    true,
  )
  assert.equal(
    (await call(S, 'POST', `${o}/decision`, { token: head.token, body: { approve: true } })).data
      .status,
    'APPROVED',
  )
})

test('rem bermasalah -> bus terkunci -> bus pengganti -> penumpang dikabari -> temuan disahkan orang lain', async () => {
  const [driver, ctl, chief, boss, other] = (await Promise.all(
    ['driver1', 'admin', 'auditor', 'super_admin', 'driver2'].map(staffOf),
  )) as any[]
  const tripId = await trip('DEMO-01', 0),
    c = await customer(),
    mine = (await freeSeats(tripId)).slice(0, 2).sort(),
    o = await order(tripId, mine)
  const b = await call(P, 'POST', '/customer/v1/bookings', { token: c.token, key: key(), body: o })
  assert.equal(b.status, 201, b.raw)
  const pay = await call(P, 'POST', `/customer/v1/bookings/${b.data.id}/payments`, {
    token: c.token,
    key: key(),
    body: { method: 'QRIS' },
  })
  assert.ok(pay.data, pay.raw)
  const [ref] = await q('SELECT provider_ref, amount FROM sales.payment WHERE booking_id = $1', [
    b.data.id,
  ])
  await hook({
    eventId: randomUUID(),
    reference: ref.provider_ref,
    status: 'PAID',
    amount: Number(ref.amount),
  })
  const [veh] = await q(`SELECT id FROM fleet.vehicle WHERE code = 'DEMO-01'`)
  const cl = (
    await call(S, 'GET', '/staff/v1/field/checklists', { token: driver.token })
  ).data.find((x: any) => x.code === 'PRE_TRIP')
  const jpeg = Buffer.concat([
      Buffer.from('ffd8ffe000104a464946', 'hex'),
      randomBytes(90_000),
      Buffer.from('ffd9', 'hex'),
    ]),
    up = { clientUuid: randomUUID(), jpegBase64: jpeg.toString('base64') }
  assert.equal(
    (await call(S, 'POST', '/staff/v1/field/uploads', { token: ctl.token, body: up })).rc,
    '2005',
    'pusat kendali tidak mengunggah foto pemeriksaan',
  )
  assert.equal(
    (
      await call(S, 'POST', '/staff/v1/field/uploads', {
        token: driver.token,
        body: { ...up, jpegBase64: Buffer.from('<script>'.repeat(20)).toString('base64') },
      })
    ).rc,
    '1001',
    'bukan JPEG',
  )
  const photo = await call(S, 'POST', '/staff/v1/field/uploads', { token: driver.token, body: up })
  assert.equal(photo.status, 201, photo.raw)
  assert.deepEqual(
    (await call(S, 'POST', '/staff/v1/field/uploads', { token: driver.token, body: up })).data,
    photo.data,
    'unggah ulang aman',
  )
  assert.equal(
    (await call(S, 'POST', '/staff/v1/field/uploads', { token: other.token, body: up })).rc,
    '1006',
    'foto orang lain tidak bisa diambil alih',
  )
  assert.ok(
    !(
      await q('SELECT body_enc FROM maint.inspection_photo WHERE id = $1', [up.clientUuid])
    )[0].body_enc.includes(jpeg.subarray(0, 24)),
    'foto tersimpan terenkripsi',
  )
  const answers = cl.items.map((i: any) => ({
    itemId: i.id,
    answer: i.seq === 1 ? 'NOT_OK' : 'OK',
    ...(i.seq === 1 ? { note: 'Rem terasa dalam', photoKey: photo.data.photoKey } : {}),
  }))
  const body = {
    clientUuid: randomUUID(),
    checklistId: cl.id,
    vehicleId: veh.id,
    odometerKm: 310500,
    startedAt: new Date().toISOString(),
    answers,
  }
  assert.equal(
    (
      await call(S, 'POST', '/staff/v1/field/inspections', {
        token: driver.token,
        body: { ...body, answers: answers.slice(1) },
      })
    ).rc,
    '5007',
  )
  assert.equal(
    (
      await call(S, 'POST', '/staff/v1/field/inspections', {
        token: driver.token,
        body: { ...body, answers: answers.map(({ photoKey: _, ...a }: any) => a) },
      })
    ).rc,
    '5007',
    'bermasalah wajib berfoto',
  )
  assert.equal(
    (await call(S, 'POST', '/staff/v1/field/inspections', { token: ctl.token, body })).rc,
    '2005',
  )
  assert.equal(
    (
      await call(S, 'POST', '/staff/v1/field/inspections', {
        token: driver.token,
        body: {
          ...body,
          answers: answers.map((a: any) =>
            a.photoKey ? { ...a, photoKey: `${randomUUID()}.jpg` } : a,
          ),
        },
      })
    ).rc,
    '5007',
    'foto karangan ditolak',
  )
  const r = await call(S, 'POST', '/staff/v1/field/inspections', { token: driver.token, body }),
    again = await call(S, 'POST', '/staff/v1/field/inspections', { token: driver.token, body })
  assert.equal(r.data.result, 'CRITICAL', r.raw)
  assert.equal(r.data.vehicleHeld, true)
  assert.equal(again.data.id, r.data.id, 'kirim ulang dari HP tidak menggandakan')
  assert.equal(
    (await call(S, 'POST', '/staff/v1/field/inspections', { token: other.token, body })).rc,
    '1006',
  )
  const [found] = await q('SELECT id FROM maint.finding WHERE inspection_id = $1', [r.data.id]),
    pic = await fetch(`${S}/staff/v1/findings/${found.id}/photo`, {
      headers: { authorization: `Bearer ${chief.token}` },
    })
  assert.equal(pic.headers.get('content-type'), 'image/jpeg')
  assert.ok(Buffer.from(await pic.arrayBuffer()).equals(jpeg), 'foto utuh sampai ke pengesah')
  assert.equal(
    (
      await call(S, 'GET', `/staff/v1/findings/${found.id}/photo`, {
        token: (await staffOf('driver3')).token,
      })
    ).rc,
    '2005',
  )

  const at = (await call(S, 'GET', '/staff/v1/ops/attention', { token: ctl.token })).data,
    hit = at.items.find((x: any) => x.id === tripId)
  assert.ok(hit, 'perjalanan muncul di Perlu tindakan')
  assert.equal(hit.canReplace, true)
  assert.ok(hit.passengers >= 2)
  assert.equal(
    (await call(S, 'GET', '/staff/v1/ops/attention', { token: chief.token })).data.items.find(
      (x: any) => x.id === tripId,
    ).canReplace,
    false,
  )
  const rep = (
    await call(S, 'GET', `/staff/v1/ops/trips/${tripId}/replacement-vehicles`, { token: ctl.token })
  ).data
  assert.equal(rep.passengers, hit.passengers)
  assert.ok(rep.count > 0)
  assert.ok(
    !rep.items.some((v: any) => ['DEMO-01', 'DEMO-03'].includes(v.code)),
    'bus terkunci tidak ditawarkan',
  )
  assert.ok(rep.items[0].recommended)
  assert.equal(rep.items[0].classChange, 'SAME')
  const swap = (who: { token: string }, vehicleId: string) =>
      call(S, 'POST', `/staff/v1/ops/trips/${tripId}/changes`, {
        token: who.token,
        key: key(),
        body: { change: { kind: 'VEHICLE', vehicleId }, reason: 'Rem bermasalah' },
      }),
    [bad] = await q(`SELECT id FROM fleet.vehicle WHERE code = 'DEMO-03'`),
    [royal] = await q(`SELECT id FROM fleet.vehicle WHERE code = 'DEMO-06'`)
  assert.equal((await swap(chief, rep.items[0].id)).rc, '2005')
  assert.equal((await swap(ctl, bad.id)).rc, '5001')
  assert.notEqual((await swap(ctl, royal.id)).status, 200, 'denah tidak cocok')
  const ok = await swap(ctl, rep.items[0].id)
  assert.equal(ok.rc, '0000', ok.raw)
  assert.ok(ok.data.notified >= 1)
  assert.deepEqual(
    (await q(`SELECT seat_no FROM sales.ticket WHERE booking_id = $1 ORDER BY 1`, [b.data.id])).map(
      (x) => x.seat_no,
    ),
    mine,
    'kursi tetap',
  )
  for (let i = 0; i < 20; i++) await drainOutbox(db, crypto, { sendOtp: async () => {} })
  const news = (await call(P, 'GET', '/customer/v1/me/notifications', { token: c.token })).data
    .items
  assert.equal(news.filter((x: any) => x.title === 'Bus Anda diganti').length, 1)
  assert.equal(
    (await call(P, 'GET', '/customer/v1/me/notifications', { token: (await customer()).token }))
      .data.items.length,
    0,
    'penumpang lain tidak melihatnya',
  )

  const det = async (t: string) =>
    (await call(S, 'GET', `/staff/v1/vehicles/${veh.id}`, { token: t })).data
  const d = await det(chief.token),
    f = d.findings.find((x: any) => x.severity === 'CRITICAL')
  assert.equal(d.hold.canRelease, false)
  assert.equal(
    (
      await call(S, 'POST', `/staff/v1/vehicle-holds/${d.hold.id}/release`, {
        token: chief.token,
        body: { note: 'Sudah aman' },
      })
    ).rc,
    '5010',
  )
  assert.equal(
    (
      await call(S, 'POST', `/staff/v1/findings/${f.id}/verify`, {
        token: chief.token,
        body: { approve: true },
      })
    ).rc,
    '1007',
    'belum diperbaiki',
  )
  assert.equal(
    (await call(S, 'POST', `/staff/v1/findings/${f.id}/fix`, { token: chief.token, body: {} })).rc,
    '2005',
    'auditor tidak memperbaiki',
  )
  assert.equal(
    (await call(S, 'POST', `/staff/v1/findings/${f.id}/fix`, { token: ctl.token, body: {} })).rc,
    '0000',
  )
  for (const t of [ctl.token, boss.token]) {
    assert.equal(
      (
        await call(S, 'POST', `/staff/v1/findings/${f.id}/verify`, {
          token: t,
          body: { approve: true },
        })
      ).rc,
      '2005',
      'hanya auditor',
    )
    assert.equal(
      (
        await call(S, 'POST', `/staff/v1/vehicle-holds/${d.hold.id}/release`, {
          token: t,
          body: { note: 'Sudah aman' },
        })
      ).rc,
      '2005',
    )
  }
  await forceRole(ctl.id, 'AUDITOR')
  assert.equal(
    (
      await call(S, 'POST', `/staff/v1/findings/${f.id}/verify`, {
        token: ctl.token,
        body: { approve: true },
      })
    ).rc,
    '5009',
    'yang memperbaiki tidak mengesahkan',
  )
  await q(`DELETE FROM iam.user_role WHERE user_id = $1 AND role_code = 'AUDITOR'`, [ctl.id])
  assert.equal(
    (
      await call(S, 'POST', `/staff/v1/findings/${f.id}/verify`, {
        token: chief.token,
        body: { approve: true },
      })
    ).rc,
    '0000',
  )
  assert.equal(
    (
      await call(S, 'POST', `/staff/v1/vehicle-holds/${d.hold.id}/release`, {
        token: chief.token,
        body: { note: 'Kampas rem diganti' },
      })
    ).rc,
    '0000',
  )
  assert.equal((await det(chief.token)).vehicle.ready, true)
})

test('paspor armada, media audit Before/After, dan peringatan kelaikan operasional', async () => {
  const [ctl, chief, mech, cashier] = (await Promise.all(
    ['admin', 'auditor', 'admin_jkt', 'driver3'].map(staffOf),
  )) as any[]
  assert.equal(
    (await call(S, 'GET', '/staff/v1/ops/safety-warnings', { token: cashier.token })).rc,
    '2005',
  )
  const warn = await call(S, 'GET', '/staff/v1/ops/safety-warnings', { token: ctl.token })
  assert.equal(warn.rc, '0000', warn.raw)
  assert.ok(warn.data.count >= 3, 'minimal 3 bus beroperasi di bawah ambang kelaikan')
  assert.ok(warn.data.fleetAvgHealth >= 1 && warn.data.fleetAvgHealth <= 100)
  const target = warn.data.items[0]
  assert.ok(target.tripId && target.routeName && target.healthScore < warn.data.minHealthScore)

  const det = (await call(S, 'GET', `/staff/v1/vehicles/${target.vehicleId}`, { token: ctl.token }))
    .data
  assert.ok(det.specs.chassisBrand && det.specs.bodyBuilder, 'spesifikasi sasis/karoseri terisi')
  assert.ok(
    det.components.some((c: any) => c.category === 'TIRE'),
    'komponen ban per posisi tersedia',
  )
  assert.ok(det.partSpecs.length >= 8, 'katalog spesifikasi part terkecil tersedia')
  assert.ok(det.serviceHistory.length >= 1, 'riwayat servis berkala tersedia')
  assert.ok(
    det.findings.some((f: any) => f.recommendedAction && f.media.length >= 1),
    'temuan memuat rencana perbaikan & media audit',
  )
  assert.ok(
    det.inspections.every((i: any) => Array.isArray(i.answers)),
    'detail jawaban checklist tersedia',
  )

  const [demo07] = await q(`SELECT id FROM fleet.vehicle WHERE code = 'DEMO-07'`)
  const d07 = (await call(S, 'GET', `/staff/v1/vehicles/${demo07.id}`, { token: chief.token })).data
  const f0 = d07.findings.find((f: any) => f.subsystem === 'Kaca & Wiper')
  assert.ok(f0, 'temuan demo DEMO-07 ada')
  assert.ok(
    f0.media.some((m: any) => m.stage === 'BEFORE') &&
      f0.media.some((m: any) => m.stage === 'AFTER'),
    'bukti Before & After ada',
  )

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR4nGNg+M/AQDgAAJ8EAZsW9b0AAAAASUVORK5CYII=',
    'base64',
  )
  const bad = await call(S, 'POST', `/staff/v1/findings/${f0.id}/media`, {
    token: mech.token,
    body: {
      stage: 'AFTER',
      mediaType: 'IMAGE',
      contentType: 'image/png',
      caption: 'Uji palsu',
      dataBase64: Buffer.from('not-a-real-png-file-12345').toString('base64'),
    },
  })
  assert.equal(bad.rc, '1001', 'berkas palsu ditolak')
  assert.equal(
    (
      await call(S, 'POST', `/staff/v1/findings/${f0.id}/media`, {
        token: cashier.token,
        body: {
          stage: 'AFTER',
          mediaType: 'IMAGE',
          contentType: 'image/png',
          caption: 'Uji tanpa izin',
          dataBase64: png.toString('base64'),
        },
      })
    ).rc,
    '1002',
    'driver cabang lain ditolak unggah media',
  )
  const up = await call(S, 'POST', `/staff/v1/findings/${f0.id}/media`, {
    token: mech.token,
    body: {
      stage: 'AFTER',
      mediaType: 'IMAGE',
      contentType: 'image/png',
      caption: 'Foto verifikasi tambahan',
      dataBase64: png.toString('base64'),
    },
  })
  assert.equal(up.status, 201, up.raw)
  const rawMedia = await fetch(`${S}/staff/v1/findings/${f0.id}/media/${up.data.id}`, {
    headers: { authorization: `Bearer ${chief.token}` },
  })
  assert.equal(rawMedia.status, 200)
  assert.equal(rawMedia.headers.get('content-type'), 'image/png')
  assert.ok(
    Buffer.from(await rawMedia.arrayBuffer()).equals(png),
    'media terenkripsi didekripsi utuh',
  )
})

test('posisi simulasi berlabel; jejak audit tidak memuat isi data', async () => {
  await simulatePositions(db)
  const ctl = await staffOf('admin'),
    live = (await call(S, 'GET', '/staff/v1/ops/live', { token: ctl.token })).data
  assert.equal(live.simulated, true)
  assert.ok(live.items.length > 0)
  assert.ok(live.items.every((v: any) => v.source === 'SIMULATED' && v.sourceLabel === 'Simulasi'))
  assert.equal(live.count, live.items.length)
  assert.ok(live.items.filter((v: any) => v.trip).length > 300, 'setiap koridor punya bus')
  await q(`UPDATE ops.position_latest SET source = 'GPS', lat = 1 WHERE vehicle_id = $1`, [
    live.items[0].vehicleId,
  ])
  await simulatePositions(db)
  assert.equal(
    (
      await q(`SELECT lat FROM ops.position_latest WHERE vehicle_id = $1`, [
        live.items[0].vehicleId,
      ])
    )[0].lat,
    1,
    'posisi GPS tidak ditimpa',
  )
  const aud = await staffOf('super_admin'),
    l = await call(S, 'GET', '/staff/v1/admin/audit-logs', { token: aud.token })
  assert.ok(l.data.items.length > 0)
  assert.doesNotMatch(l.raw, /\+628|\+62000|"before"|"after"/)
  const next = await call(S, 'GET', `/staff/v1/admin/audit-logs?before=${l.data.items.at(-1).id}`, {
    token: aud.token,
  })
  assert.ok(next.data.items.every((x: any) => x.id < l.data.items.at(-1).id))
  assert.equal(
    (await call(S, 'GET', `/staff/v1/admin/audit-logs?entity=x' OR 1=1`, { token: aud.token })).rc,
    '1001',
  )
})

test('konten publik: loket, promo, dan rute', async () => {
  const c = (await call(P, 'GET', '/public/v1/counters')).data
  assert.equal(c.count, 153)
  assert.equal(c.items.length, 153)
  await q(`UPDATE pricing.promo SET quota = used + 10 WHERE code = 'DEMOHEMAT'`)
  const p = (await call(P, 'GET', '/public/v1/promos')).data
  assert.ok(p.every((x: any) => !('used' in x) && !('quota' in x)))
  assert.ok(p.some((x: any) => x.simulated))
  const r = (await call(P, 'GET', '/public/v1/routes')).data
  assert.ok(r.length > 0)
  for (const x of r.slice(0, 3)) {
    const t = await call(
      P,
      'GET',
      `/public/v1/trips?from=${x.fromId}&to=${x.toId}&date=${x.nextDate}`,
    )
    assert.ok(t.data.count > 0, `${x.fromName}-${x.toName}`)
  }
})

// Pembaca polyline terpisah, supaya penulisnya di src/live.ts benar-benar teruji.
const decodePath = (t: string) => {
  const out: [number, number][] = [],
    v = [0, 0]
  let k = 0,
    n = 0,
    sh = 0
  for (const ch of t) {
    const b = ch.charCodeAt(0) - 63
    n |= (b & 31) << sh
    if (b >= 32) {
      sh += 5
      continue
    }
    v[k]! += n & 1 ? ~(n >> 1) : n >> 1
    if (k) out.push([v[0]! / 1e5, v[1]! / 1e5])
    k = 1 - k
    n = sh = 0
  }
  return out
}
test('peta: bus berada di jalur jalannya, bergerak, dan rinciannya lengkap', async () => {
  const pts: [number, number][] = [
    [-6.2, 106.8],
    [-6.21, 106.81],
    [-6.3, 106.7],
  ]
  assert.deepEqual(decodePath(encodePath(pts)), pts, 'jalur bolak-balik sama')
  await simulatePositions(db)
  const ctl = await staffOf('admin'),
    at = async () =>
      new Map(
        (await call(S, 'GET', '/staff/v1/ops/live', { token: ctl.token })).data.items.map(
          (v: any) => [v.vehicleId, v],
        ),
      ) as Map<string, any>
  const one = await at(),
    net = (await call(S, 'GET', '/staff/v1/ops/network', { token: ctl.token })).data
  assert.equal(net.count, 160)
  assert.equal(net.lines.length, 160)
  assert.match(net.credit, /OpenStreetMap/)
  assert.ok(net.lines.every((l: any) => l.stops.length >= 2 && /^#[0-9a-f]{6}$/.test(l.color)))
  const v = [...one.values()].find((x) => x.vehicleCode === 'BUS-J01A')!,
    L = `/staff/v1/ops/live/vehicles/${v.vehicleId}`,
    d = (await call(S, 'GET', L, { token: ctl.token })).data,
    j = d.journey,
    path = decodePath(j.path)
  // Jarak titik ke ruas terdekat, dalam meter. Jalur di layar disederhanakan 40 m.
  const off = Math.min(
    ...path.slice(1).map((b, i) => {
      const a = path[i]!,
        k = Math.cos((d.lat * Math.PI) / 180) * 111320,
        ax = a[1] * k,
        ay = a[0] * 110574,
        dx = b[1] * k - ax,
        dy = b[0] * 110574 - ay,
        px = d.lng * k - ax,
        py = d.lat * 110574 - ay,
        t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy || 1)))
      return Math.hypot(px - dx * t, py - dy * t)
    }),
  )
  assert.ok(off < 80, `${off} m dari jalan`)
  assert.equal(j.stops[0].state, 'PASSED')
  assert.equal(j.stops.filter((x: any) => x.state === 'NEXT').length, 1)
  assert.ok(j.crew.length && j.checkedAt && j.leftKm >= 0 && j.doneKm + j.leftKm <= j.km + 1)
  assert.ok(j.stops.every((x: any, i: number) => !i || x.planAt > j.stops[i - 1].planAt))
  await new Promise((r) => setTimeout(r, 2500))
  await simulatePositions(db)
  const two = await at(),
    moved = [...one].filter(
      ([id, a]) =>
        a.trip && two.get(id) && (a.lat !== two.get(id).lat || a.lng !== two.get(id).lng),
    ).length
  assert.ok(moved > 200, `${moved} bus bergerak`)
  assert.equal(
    (
      await call(S, 'GET', '/staff/v1/ops/live/vehicles/00000000-0000-4000-8000-000000000000', {
        token: ctl.token,
      })
    ).rc,
    '1002',
  )
  assert.equal((await call(S, 'GET', L)).rc, '2001')
  assert.equal((await call(S, 'GET', L, { token: (await staffOf('driver3')).token })).rc, '2005')
  const head = await staffOf('admin_jkt'),
    out =
      [...one.values()].find((x) => x.vehicleCode === 'BUS-S01A') ??
      [...one.values()].find((x) => /Surabaya/.test(x.branch))!
  assert.equal(
    (await call(S, 'GET', `/staff/v1/ops/live/vehicles/${out.vehicleId}`, { token: head.token }))
      .rc,
    '1002',
    'bus cabang lain tidak terlihat',
  )
  assert.ok(
    (await call(S, 'GET', '/staff/v1/ops/network', { token: head.token })).data.count < 160,
    'rute dibatasi cabang',
  )
})
test('peta: setiap bus berada di garis rutenya di semua peta, dan koridor bersama mengikuti jalan yang sama', async () => {
  await simulatePositions(db)
  const ctl = await staffOf('admin'),
    net = (await call(S, 'GET', '/staff/v1/ops/network', { token: ctl.token })).data,
    live = (await call(S, 'GET', '/staff/v1/ops/live', { token: ctl.token })).data.items
  const far = (lat: number, lng: number, path: [number, number][]) => {
    const k = Math.cos((lat * Math.PI) / 180) * 111320
    let m = Infinity
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!,
        b = path[i]!,
        ax = (a[1] - lng) * k,
        ay = (a[0] - lat) * 110574,
        dx = (b[1] - a[1]) * k,
        dy = (b[0] - a[0]) * 110574,
        t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)))
      m = Math.min(m, Math.hypot(ax + dx * t, ay + dy * t))
    }
    return m
  }
  const lines = new Map<string, any>(net.lines.map((l: any) => [l.code, l])),
    shared = new Map<number, [number, number][]>(
      net.corridors.map((c: any) => [c.id, decodePath(c.path)]),
    )
  let seen = 0
  for (const v of live) {
    const l = v.trip && lines.get(v.trip.lineCode)
    if (!l || v.source !== 'SIMULATED') continue
    const road = Math.min(
      far(v.lat, v.lng, decodePath(l.path)),
      l.back ? far(v.lat, v.lng, decodePath(l.back)) : Infinity,
    )
    assert.ok(road < 80, `${v.vehicleCode} ${Math.round(road)} m dari garis ${l.code}`)
    const rail = Math.min(
      ...l.corridors.flat().map((id: number) => far(v.lat, v.lng, shared.get(Math.abs(id))!)),
    )
    assert.ok(rail < 450, `${v.vehicleCode} ${Math.round(rail)} m dari koridor ${l.code}`)
    seen++
  }
  assert.ok(seen > 200, `${seen} bus diperiksa`)
  assert.ok(
    net.lines.every(
      (l: any) => l.roads.length && l.check.found <= l.check.listed && l.corridors[0].length,
    ),
  )
  assert.ok(net.lines.filter((l: any) => l.check.source === 'LIST').length > 100)
  const head = (
      await call(S, 'GET', '/staff/v1/ops/network', { token: (await staffOf('admin_jkt')).token })
    ).data,
    own = new Set(head.lines.flatMap((l: any) => l.corridors.flat().map(Math.abs)))
  assert.ok(
    head.corridors.length < net.corridors.length && head.corridors.every((c: any) => own.has(c.id)),
    'koridor cabang lain tidak ikut terkirim',
  )
})
test('demo: bus yang tiba berangkat lagi ke arah sebaliknya', async () => {
  const [t] = await q(
    `SELECT t.id, t.vehicle_id, r.code FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle v ON v.id = t.vehicle_id WHERE v.code = 'BUS-B05A' AND t.status = 'DEPARTED'`,
  )
  await q(
    `UPDATE ops.trip SET depart_at = now() - interval '9 hours', arrive_at = now() - interval '2 hours' WHERE id = $1`,
    [t.id],
  )
  await rollDemoTrips(db)
  assert.equal((await q(`SELECT status FROM ops.trip WHERE id = $1`, [t.id]))[0].status, 'ARRIVED')
  const [n] = await q(
    `SELECT r.code FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.vehicle_id = $1 AND t.status = 'DEPARTED'`,
    [t.vehicle_id],
  )
  assert.notEqual(n.code, t.code)
})
