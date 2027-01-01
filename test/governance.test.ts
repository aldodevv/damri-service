import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { test } from 'node:test'
import { safeText, toCsv, toXlsx } from '../src/platform/sheet.js'
import { call, customer, hook, key, order, P, q, S, staffOf, trip } from './harness.js'

const A = '/staff/v1/admin',
  post = (path: string, token: string | undefined, body: object = {}, k?: string) =>
    call(S, 'POST', path, { token, body, ...(k ? { key: k } : {}) }),
  get = (path: string, token: string) => call(S, 'GET', path, { token })
const pub = (path: string, body: object, k?: string) =>
  call(P, 'POST', `/public/v1/${path}`, { body, ...(k ? { key: k } : {}) })
const team = async (...n: string[]) => (await Promise.all(n.map(staffOf))) as any[]
const raw = async (path: string, token: string) => {
  const r = await fetch(`${S}${path}`, { headers: { authorization: `Bearer ${token}` } })
  return {
    status: r.status,
    type: r.headers.get('content-type') ?? '',
    name: r.headers.get('content-disposition') ?? '',
    body: Buffer.from(await r.arrayBuffer()),
  }
}
// Baca ZIP lewat direktori pusatnya, seperti yang dilakukan Excel.
const unzip = (b: Buffer) => {
  const out: Record<string, string> = {},
    n = b.readUInt16LE(b.length - 12)
  let p = b.readUInt32LE(b.length - 6)
  for (let i = 0; i < n; i++) {
    const size = b.readUInt32LE(p + 20),
      len = b.readUInt16LE(p + 28),
      at = b.readUInt32LE(p + 42),
      name = b.toString('utf8', p + 46, p + 46 + len),
      start = at + 30 + b.readUInt16LE(at + 26)
    out[name] = inflateRawSync(b.subarray(start, start + size)).toString('utf8')
    p += 46 + len
  }
  return out
}

test('pengaturan: hanya Super Admin, langsung berlaku, alasan dan nilai lama tersimpan', async () => {
  const [sup, adm] = await team('super_admin', 'admin'),
    K = 'baggage.free_kg',
    val = async () => (await q('SELECT value FROM core.setting WHERE key = $1', [K]))[0].value,
    old = await val()
  const put = (value: unknown, key = K, token = sup.token, reason = 'Uji perubahan bagasi') =>
      call(S, 'PUT', `${A}/settings/${key}`, { token, body: { value, reason } }),
    v = (n: number) => (typeof old === 'number' ? n : String(n))
  assert.equal((await put('banyak')).rc, '1001')
  assert.equal((await put(5, 'tidak.ada')).rc, '1002')
  assert.equal((await put(v(1), K, adm.token)).rc, '2005')
  assert.equal((await put(v(1), K, sup.token, '')).rc, '1001', 'alasan wajib')
  assert.deepEqual(await val(), old)
  const r = await put(v(25))
  assert.equal(r.data.valueText, '25', r.raw)
  assert.equal(r.data.reason, 'Uji perubahan bagasi')
  assert.equal(Number(await val()), 25)
  const [x] = await q(
    `SELECT old_value, requested_by, approved_by FROM core.setting_change_request WHERE key = $1 AND status = 'APPROVED' ORDER BY decided_at DESC LIMIT 1`,
    [K],
  )
  assert.deepEqual(x.old_value, old)
  assert.equal(x.requested_by, sup.id)
  assert.equal(x.approved_by, sup.id)
  assert.equal((await put(v(30))).rc, '0000', 'bisa diubah lagi')
})

test('driver: tambah akun, cabang dibatasi, ditugaskan ke bus dan rute, lalu mengonfirmasi', async () => {
  const [adm, jkt, aud, d1] = await team('admin', 'admin_jkt', 'auditor', 'driver1'),
    D = '/staff/v1/drivers',
    tag = randomUUID().slice(0, 8),
    br = async (x: string) =>
      (await q('SELECT id FROM iam.branch WHERE code = $1', [x]))[0].id as string,
    [j, l] = await Promise.all([br('JKT'), br('LPG')]),
    day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10)
  const put = (path: string, token: string, body: object) => call(S, 'PUT', path, { token, body })
  const all = (await get(`${D}?size=100`, adm.token)).data,
    mine = (await get(`${D}?size=100`, jkt.token)).data
  assert.equal(
    all.counts.reduce((a: number, x: any) => a + x.count, 0),
    all.count,
  )
  assert.ok(all.count > mine.count && mine.items.every((x: any) => /Jakarta/.test(x.branch.name)))
  const six = (await get(`${D}?q=Enam`, jkt.token)).data.items[0]
  assert.equal(six.state, 'LICENCE')
  assert.equal(six.licenceState, 'EXPIRED')
  const body = {
    name: 'Uji Driver Baru',
    email: `drv-${tag}@demo.invalid`,
    employeeNo: `DRV-${tag}`,
    branchId: j,
    licenceClass: 'B2 Umum',
    licenceExpiresOn: day(200),
  }
  for (const t of [aud.token, d1.token]) assert.equal((await post(D, t, body, key())).rc, '2005')
  assert.equal(
    (await post(D, jkt.token, { ...body, branchId: l }, key())).rc,
    '1001',
    'cabang lain',
  )
  assert.equal(
    (await post(D, jkt.token, { ...body, licenceExpiresOn: day(-1) }, key())).rc,
    '1001',
    'SIM habis',
  )
  assert.equal((await post(D, jkt.token, { ...body, roles: ['ADMIN'] }, key())).rc, '1001')
  const n = await post(D, jkt.token, body, key())
  assert.equal(n.status, 201, n.raw)
  const id = n.data.driver.id as string
  assert.equal(n.data.driver.state, 'AVAILABLE')
  assert.equal((await post(D, jkt.token, body, key())).rc, '2010')
  const [acc] = await q(
    `SELECT u.id, (SELECT array_agg(role_code) FROM iam.user_role r WHERE r.user_id = u.id) AS roles FROM iam.app_user u WHERE email = $1`,
    [body.email],
  )
  assert.deepEqual(acc.roles, ['DRIVER'], 'admin hanya bisa membuat driver')
  assert.equal(
    (
      await call(S, 'POST', '/staff/v1/auth/login', {
        body: { email: body.email, password: n.data.temporaryPassword },
      })
    ).rc,
    '0000',
  )
  const [lpg] = (await get(`${D}?branchId=${l}`, adm.token)).data.items
  assert.equal((await get(`${D}/${lpg.id}`, jkt.token)).rc, '1002')
  assert.equal(
    (
      await put(`${D}/${lpg.id}`, jkt.token, {
        branchId: j,
        licenceClass: 'B2 Umum',
        licenceExpiresOn: day(9),
        vehicleId: null,
        active: true,
      })
    ).rc,
    '1002',
  )
  // Buat perjalanan: rute + jam -> pilihan bus dan driver -> simpan
  const O = '/staff/v1/ops/trip-options',
    T = '/staff/v1/ops/trips',
    opt = (await get(O, jkt.token)).data
  assert.ok(opt.routes.length && opt.routes.every((x: any) => /Jakarta/.test(x.branch)))
  assert.equal(opt.plan, null)
  const [r] = await q(
      `SELECT r.id FROM network.route r WHERE r.code = (SELECT x.code FROM network.route x JOIN ops.trip t ON t.route_id = x.id WHERE t.code LIKE 'CGK-%' LIMIT 1)`,
    ),
    departLocal = `${day(5)}T09:30`,
    u = `${O}?routeId=${r.id}&departLocal=${departLocal}`
  assert.equal(
    (await get(`${O}?routeId=${r.id}&departLocal=2020-01-01T09:00`, jkt.token)).rc,
    '1001',
    'jam sudah lewat',
  )
  const plan = (await get(u, jkt.token)).data.plan
  assert.ok(plan.vehicles.length)
  assert.equal(plan.drivers.find((x: any) => x.id === six.id).available, false)
  assert.match(plan.drivers.find((x: any) => x.id === six.id).reason, /SIM habis/)
  assert.equal(plan.drivers.find((x: any) => x.id === id).available, true)
  const bus = plan.vehicles[0],
    make = { routeId: r.id, departLocal, vehicleId: bus.id, driverId: id }
  assert.equal((await post(T, aud.token, make, key())).rc, '2005')
  assert.equal((await post(T, jkt.token, make)).rc, '1005')
  assert.equal((await post(T, jkt.token, { ...make, driverId: six.id }, key())).rc, '5005')
  const k = key(),
    t = await post(T, jkt.token, make, k)
  assert.equal(t.status, 201, t.raw)
  assert.equal(t.data.driver, body.name)
  const unpriced = (x: any) => /Harga kelas ini belum ada/.test(x.warning ?? ''),
    firstNo = plan.vehicles.findIndex(unpriced)
  assert.equal(t.data.sellable, !unpriced(bus))
  assert.ok(
    firstNo < 0 || plan.vehicles.slice(firstNo).every(unpriced),
    'bus yang tiketnya bisa dijual ditawarkan dulu',
  )
  assert.ok(plan.vehicles.every((x: any) => !x.recommended || !x.warning))
  assert.equal(t.data.arriveAt, plan.arriveAt)
  assert.equal((await post(T, jkt.token, make, k)).data.id, t.data.id, 'dua klik, satu perjalanan')
  assert.equal(
    (await post(T, jkt.token, { ...make, driverId: undefined }, key())).rc,
    '5002',
    'bus sudah dipakai',
  )
  const again = (await get(u, jkt.token)).data.plan
  assert.ok(!again.vehicles.some((x: any) => x.id === bus.id))
  assert.match(again.drivers.find((x: any) => x.id === id).reason, /Bertugas/)
  assert.equal(
    (await post(T, jkt.token, { ...make, vehicleId: again.vehicles[0].id }, key())).rc,
    '5003',
    'driver tidak bisa di dua tempat',
  )
  const row = async () => (await get(`${T}?q=${t.data.code}`, jkt.token)).data.items[0]
  assert.equal((await row()).driver, body.name)
  assert.equal((await row()).driverConfirmed, false)
  assert.equal(
    (
      await put(`${D}/${id}`, jkt.token, {
        branchId: j,
        licenceClass: 'B2 Umum',
        licenceExpiresOn: day(200),
        vehicleId: null,
        active: false,
      })
    ).rc,
    '5011',
    'masih punya tugas',
  )
  const sup = (await team('super_admin'))[0]
  assert.equal(
    (
      await put(`${A}/users/${acc.id}/roles`, sup.token, {
        roles: [{ code: 'ADMIN', branchId: j }],
      })
    ).rc,
    '5011',
  )
  // Ganti driver, lalu driver mengonfirmasi dari HP
  const swap = (token: string, driverId: string, reason?: string) =>
      post(
        `${T}/${t.data.id}/changes`,
        token,
        { change: { kind: 'DRIVER', driverId }, ...(reason ? { reason } : {}) },
        key(),
      ),
    five = (await get(`${T}/${t.data.id}/drivers`, jkt.token)).data
  assert.equal(five.current.id, id)
  const pick = five.items.find((x: any) => x.name === 'Demo Driver Lima')
  assert.equal(pick.available, true)
  assert.equal((await swap(aud.token, pick.id, 'Sakit mendadak')).rc, '2005')
  assert.equal((await swap(jkt.token, pick.id)).rc, '1001', 'alasan wajib')
  assert.equal((await swap(jkt.token, lpg.id, 'Cabang lain')).rc, '1002')
  assert.equal((await swap(jkt.token, pick.id, 'Sakit mendadak')).rc, '0000')
  assert.equal((await row()).driver, 'Demo Driver Lima')
  assert.equal((await swap(jkt.token, pick.id, 'Dikirim lagi')).rc, '1007')
  await q(`UPDATE ops.trip SET delay_min = 1 WHERE id = $1`, [t.data.id])
  assert.equal(
    (await q('SELECT count(*)::int AS n FROM ops.trip_crew WHERE trip_id = $1', [t.data.id]))[0].n,
    1,
    'driver lama benar-benar dilepas',
  )
  const d5 = (await team('driver5'))[0]
  assert.equal((await post(`/staff/v1/field/trips/${t.data.id}/confirm`, d5.token)).rc, '0000')
  assert.equal((await row()).driverConfirmed, true)
  assert.equal(
    (
      await put(`${D}/${id}`, jkt.token, {
        branchId: j,
        licenceClass: 'B1 Umum',
        licenceExpiresOn: day(10),
        vehicleId: null,
        active: false,
      })
    ).data.state,
    'INACTIVE',
  )
  assert.equal(
    (await get(`${D}/${pick.id}`, jkt.token)).data.upcoming.some((x: any) => x.id === t.data.id),
    true,
  )
  const au = (await get('/staff/v1/auditors', jkt.token)).data
  assert.ok(au.auditors.some((x: any) => x.name === 'Demo Auditor'))
  assert.ok(au.vehicles.length && au.vehicles.every((x: any) => /Jakarta/.test(x.branch)))
  const semua = (await get('/staff/v1/auditors', adm.token)).data
  assert.ok(
    semua.lockedCount >= semua.vehicles.filter((x: any) => x.locked).length &&
      semua.vehicles.some((x: any) => x.locked),
    'jumlah bus terkunci sama dengan yang ditampilkan',
  )
})

test('transaksi: ringkasan cocok dengan uang di database, penyaring dan halaman benar, cabang dibatasi', async () => {
  const [fin, head, cs] = await team('super_admin', 'admin_jkt', 'admin'),
    T = `${A}/transactions/search`,
    d = (await post(T, fin.token, {})).data
  const [m] = await q(
    `SELECT (SELECT sum(amount) FROM sales.payment y JOIN sales.booking b ON b.id = y.booking_id WHERE y.status = 'PAID' AND b.status = 'PAID')::bigint AS paid, (SELECT COALESCE(sum(amount), 0) FROM sales.refund WHERE status IN ('APPROVED','PAID'))::bigint AS back`,
  )
  const s = d.summary
  assert.equal(s.gross - s.discount - s.refunded, s.net)
  assert.equal(s.net, Number(m.paid) - Number(m.back))
  for (const g of ['byStatus', 'byChannel', 'byMethod', 'byDay']) {
    assert.equal(
      d[g].reduce((a: number, x: any) => a + x.net, 0),
      s.net,
      g,
    )
    assert.equal(
      d[g].reduce((a: number, x: any) => a + x.orders, 0),
      d.page.total,
      g,
    )
  }
  assert.ok(d.byChannel.some((x: any) => x.code === 'COUNTER'))
  assert.ok(d.byStatus.some((x: any) => x.code === 'EXPIRED' && x.net === 0))
  const [one, two] = await Promise.all([1, 2].map((page) => post(T, fin.token, { size: 10, page })))
  assert.equal(one!.data.items.length, 10)
  assert.ok(two!.data.items.every((x: any) => !one!.data.items.some((y: any) => y.id === x.id)))
  const c = (await post(T, fin.token, { channel: 'COUNTER', method: 'CASH', status: 'PAID' })).data
  assert.ok(
    c.items.length && c.items.every((x: any) => x.channel === 'COUNTER' && x.status === 'PAID'),
  )
  assert.equal((await post(T, fin.token, { to: '2020-01-01' })).data.page.total, 0)
  assert.doesNotMatch(JSON.stringify(d), /Demo Loket|\+62/, 'nama dan nomor disamarkan')
  assert.equal((await post(T, cs.token, {})).rc, '2005')
  for (const x of ["'; DROP TABLE sales.booking; --", '%', '_%_'])
    assert.equal((await post(T, fin.token, { q: x })).rc, x.length < 2 ? '1001' : '0000')
  for (const x of [{ sort: 'total; --' }, { size: 5000 }, { page: 0 }, { liar: 1 }])
    assert.equal((await post(T, fin.token, x)).rc, '1001')
  const [lpg] = await q(`SELECT id FROM iam.branch WHERE code = 'LPG'`)
  assert.equal(
    (await post(T, fin.token, { branchId: lpg.id })).data.items.every((x: any) =>
      /Lampung/.test(x.branch),
    ),
    true,
  )
  assert.equal((await post(T, head.token, {})).rc, '2005', 'admin tidak melihat transaksi')
})

test('ekspor: CSV dan XLSX sah, rumus dilumpuhkan, tercatat, dan mengikuti izin', async () => {
  const [fin, aud, cs, head, boss] = await team(
      'super_admin',
      'super_admin',
      'driver3',
      'admin_jkt',
      'auditor',
    ),
    E = `${A}/reports/export`
  for (const v of ['=1+1', '+62', '-5', '@SUM(A1)', '\t=1', ' =1', '\u00a0=1', '＝1'])
    assert.equal(safeText(v)[0], "'", JSON.stringify(v))
  assert.equal(safeText('Jakarta'), 'Jakarta')
  const sheet = {
    title: 'Uji',
    info: [],
    head: ['a', 'b'],
    rows: [
      ['=HYPERLINK("x")', -5],
      ['<b>&"', null],
    ] as (string | number | null)[][],
  }
  assert.match(toCsv(sheet).toString(), /"'=HYPERLINK\(""x""\)",-5/)
  assert.match(
    unzip(toXlsx(sheet))['xl/worksheets/sheet1.xml']!,
    /'=HYPERLINK\(&quot;x&quot;\).*<v>-5<\/v>.*&lt;b&gt;&amp;&quot;/,
  )
  await q(`UPDATE sales.booking SET contact_name = '=cmd|calc' WHERE code = 'DMRLKT0001'`)
  const n = async () => (await q('SELECT count(*)::int AS n FROM audit.export_log'))[0].n as number,
    before = await n(),
    csv = await raw(`${E}?report=transactions&format=csv&channel=COUNTER`, fin.token)
  assert.equal(csv.status, 200)
  assert.match(csv.type, /text\/csv/)
  assert.match(csv.name, /^attachment; filename="damri-transactions-[\d-]+\.csv"$/)
  const text = csv.body.toString('utf8')
  assert.match(text, /Laporan Transaksi/)
  assert.match(text, /DATA SIMULASI/)
  assert.doesNotMatch(text, /Demo Loket|\+62\d/)
  assert.doesNotMatch(text, /(^|,)"=/m)
  const x = await raw(`${E}?report=vehicles&format=xlsx`, boss.token),
    z = unzip(x.body)
  assert.equal(x.status, 200)
  assert.match(z['xl/worksheets/sheet1.xml']!, /DEMO-01/)
  assert.ok(z['[Content_Types].xml'] && z['xl/workbook.xml'] && z['xl/styles.xml'])
  assert.equal(await n(), before + 2)
  const log = (await get(`${A}/export-logs`, aud.token)).data.items
  assert.equal(log[0].reportLabel, 'Laporan Armada')
  assert.match(log[1].filters, /channel: COUNTER/)
  for (const [t, r] of [
    [cs.token, 'complaints'],
    [boss.token, 'transactions'],
    [head.token, 'audit'],
    [boss.token, 'refunds'],
    [head.token, 'transactions'],
  ] as const) {
    const f = await raw(`${E}?report=${r}&format=csv`, t)
    assert.equal(f.status, 403, r)
    assert.equal(JSON.parse(f.body.toString()).rc, '2005')
  }
  for (const y of [
    'report=transactions&format=pdf',
    'report=rahasia&format=csv',
    'report=transactions&format=csv&q=Budi',
    'report=transactions&format=csv&size=99999',
    'report=transactions&format=csv&liar=1',
  ])
    assert.equal((await raw(`${E}?${y}`, fin.token)).status, 400, y)
  assert.equal(await n(), before + 2, 'yang gagal tidak menghasilkan berkas')
  const j = (await raw(`${E}?report=vehicles&format=csv`, head.token)).body.toString()
  assert.doesNotMatch(j, /Lampung/)
  for (const [t, r] of [
    [fin.token, 'refunds'],
    [fin.token, 'cash'],
    [head.token, 'trips'],
    [boss.token, 'findings'],
    [head.token, 'complaints'],
    [aud.token, 'audit&entity=iam.app_user'],
  ] as const)
    assert.equal((await raw(`${E}?report=${r}&format=xlsx`, t)).status, 200, r)
  const [ch] = await team('super_admin')
  assert.equal((await raw(`${E}?report=charters&format=csv&waiting=true`, ch.token)).status, 200)
})

test('peta: potret armada mengikuti izin dan cabang', async () => {
  const [ctl, cs, head] = await team('admin', 'driver3', 'admin_jkt'),
    L = '/staff/v1/ops/live'
  const all = (await get(L, ctl.token)).data
  assert.equal(
    all.counts.reduce((a: number, x: any) => a + x.count, 0),
    all.count,
  )
  assert.ok(all.items.every((s: any) => s.lat > -12 && s.lat < 7 && s.lng > 94 && s.lng < 142))
  for (const st of ['ON_TIME', 'LATE', 'BLOCKED', 'STALE', 'IDLE'])
    assert.ok(
      (await get(`${L}?status=${st}`, ctl.token)).data.items.every((x: any) => x.status === st),
    )
  assert.ok((await get(L, head.token)).data.items.every((x: any) => /Jakarta/.test(x.branch)))
  assert.equal((await get(`${L}?status=LAIN`, ctl.token)).rc, '1001')
  for (const p of ['snapshot', 'positions']) {
    assert.equal((await get(`${L}/${p}`, cs.token)).rc, '2005')
    assert.equal((await get(`${L}/${p}`, head.token)).status, 200)
  }
})

test('cek tiket: hanya dengan kode dan 4 angka HP, data disamarkan, tebakan dibatasi', async () => {
  const c = await customer(),
    id = await trip('DEMO-01', 6),
    seats = (
      await call(P, 'GET', `/public/v1/trips/${id}/seats?fromSeq=1&toSeq=2`)
    ).data.cells.filter((x: any) => x.selectable),
    o = await order(id, [seats.at(-1).no])
  const b = await call(P, 'POST', '/customer/v1/bookings', { token: c.token, key: key(), body: o })
  assert.equal(b.status, 201, b.raw)
  const [k] = await q('SELECT code, contact_phone FROM sales.booking WHERE id = $1', [b.data.id]),
    phoneLast4 = k.contact_phone.slice(-4)
  const ok = await pub('tickets/check', { code: k.code, phoneLast4 })
  assert.equal(ok.data.status, 'PENDING', ok.raw)
  assert.match(ok.data.tickets[0].passenger, /^\S\*\*\*/)
  assert.doesNotMatch(ok.raw, /D1\.|nik|\+62/i)
  const wrong = String((Number(phoneLast4) + 1) % 10000).padStart(4, '0'),
    w = await pub('tickets/check', { code: k.code, phoneLast4: wrong }),
    none = await pub('tickets/check', { code: 'ZZZZZZZZZZ', phoneLast4 })
  assert.equal(w.rc, '1002')
  assert.equal(none.rc, '1002')
  assert.equal(w.desc, none.desc)
  for (let i = 0; i < 3; i++) await pub('tickets/check', { code: k.code, phoneLast4: wrong })
  assert.equal(
    (await pub('tickets/check', { code: k.code, phoneLast4 })).rc,
    '2008',
    'kode terkunci walau nomor benar',
  )
  await q('DELETE FROM core.rate_limit')
})

test('pengaduan: buat, lacak, balas, eskalasi; catatan internal tidak bocor', async () => {
  const [cs, head, ch, fin] = await team('admin', 'admin_jkt', 'super_admin', 'auditor'),
    Z = '/staff/v1/complaints',
    phone = '081299990123',
    body = {
      category: 'DELAY',
      name: 'Sari Uji',
      phone,
      description: 'Bus terlambat dua jam tanpa kabar',
    }
  assert.equal((await pub('complaints', body)).rc, '1005', 'butuh Idempotency-Key')
  const k = key(),
    a = await pub('complaints', body, k)
  assert.equal(a.status, 201, a.raw)
  assert.equal((await pub('complaints', body, k)).data.code, a.data.code)
  assert.equal((await pub('complaints', { ...body, bookingCode: 'DMRDEMO001' }, key())).rc, '1001')
  assert.equal(
    (await pub('complaints', { ...body, description: '<script>alert(1)</script>' }, key())).rc,
    '1001',
  )
  const [x] = await q('SELECT id, contact_enc, contact_hash FROM care.complaint WHERE code = $1', [
    a.data.code,
  ])
  assert.doesNotMatch(x.contact_enc.toString('latin1') + x.contact_hash, /99990123/)
  assert.doesNotMatch(
    JSON.stringify(await q(`SELECT * FROM audit.log WHERE entity_id = $1`, [x.id])),
    /Sari|terlambat dua/,
  )
  assert.equal((await post(`${Z}/search`, fin.token, {})).rc, '2005')
  const l = (await post(`${Z}/search`, cs.token, { q: a.data.code })).data
  assert.equal(l.items[0].overdue, false)
  assert.equal((await get(`${Z}/${x.id}`, head.token)).rc, '1002', 'bukan cabangnya')
  await post(`${Z}/${x.id}/messages`, cs.token, { body: 'Pramudi sering telat', internal: true })
  assert.equal(
    (await q('SELECT first_reply_at FROM care.complaint WHERE id = $1', [x.id]))[0].first_reply_at,
    null,
    'catatan internal bukan balasan',
  )
  const r = await post(`${Z}/${x.id}/messages`, cs.token, {
    body: 'Mohon maaf atas keterlambatannya',
  })
  assert.equal(r.data.complaint.status, 'IN_PROGRESS', r.raw)
  assert.match(r.data.phoneMasked, /\*{4}123$/)
  const t = await pub('complaints/track', { code: a.data.code, phoneLast4: '0123' })
  assert.equal(t.data.messages.length, 1, t.raw)
  assert.equal(t.data.reporter, 'S*** U***')
  assert.doesNotMatch(t.raw, /sering telat|Demo/)
  assert.equal(
    (await pub('complaints/track', { code: a.data.code, phoneLast4: '0124' })).rc,
    '1002',
  )
  assert.equal(
    (await post(`${Z}/${x.id}/escalate`, cs.token, { note: 'Tolong dibantu' })).rc,
    '2005',
  )
  const e = await post(`${Z}/${x.id}/escalate`, ch.token, { note: 'Saya ambil alih' })
  assert.ok(e.data.escalation, e.raw)
  assert.equal((await post(`${Z}/${x.id}/escalate`, ch.token, { note: 'Kedua kali' })).rc, '1007')
  assert.equal((await post(`${Z}/${x.id}/status`, cs.token, { status: 'NEW' })).rc, '1007')
  assert.equal(
    (await post(`${Z}/${x.id}/status`, cs.token, { status: 'RESOLVED' })).data.actions.canReply,
    false,
  )
  const late = (await post(`${Z}/search`, cs.token, { view: 'OVERDUE' })).data
  assert.ok(late.items.length >= 1 && late.items.every((i: any) => i.overdue))
  assert.equal(late.items.length, late.overdueCount)
})

test('sewa: penawaran baru terlihat pelanggan setelah disahkan orang lain', async () => {
  const [com, ch, cs] = await team('admin', 'super_admin', 'auditor'),
    H = '/staff/v1/charter',
    day = (n: number) => new Date(Date.now() + n * 864e5).toISOString(),
    body = {
      contactName: 'Panitia Uji',
      phone: '081288887777',
      email: 'uji@demo.invalid',
      purpose: 'Wisata kantor',
      pickup: 'Jakarta',
      destination: 'Bandung',
      pickupAt: day(10),
      returnAt: day(11),
      passengers: 40,
    }
  assert.equal((await pub('charter/requests', { ...body, returnAt: day(9) }, key())).rc, '1001')
  const a = await pub('charter/requests', body, key())
  assert.equal(a.status, 201, a.raw)
  const [x] = await q('SELECT id FROM charter.request WHERE code = $1', [a.data.code]),
    track = () => pub('charter/track', { code: a.data.code, phoneLast4: '7777' })
  const quote = {
      lines: [{ label: 'Bus besar', qty: 2, unitPrice: 3_000_000 }],
      deposit: 1_000_000,
      validUntil: day(5).slice(0, 10),
    },
    Q = `${H}/requests/${x.id}/quotes`
  assert.equal((await post(Q, cs.token, quote)).rc, '2005')
  assert.equal(
    (await post(Q, com.token, { ...quote, total: 1 })).rc,
    '1001',
    'total dari luar ditolak',
  )
  assert.equal((await post(Q, com.token, { ...quote, deposit: 9_000_000 })).rc, '1001')
  const n = await post(Q, com.token, quote)
  assert.equal(n.data.quotes[0].total, 6_000_000, n.raw)
  assert.equal((await post(Q, com.token, quote)).rc, '2016')
  assert.equal((await track()).data.quote, null, 'belum disahkan, belum terlihat')
  const u = `${H}/quotes/${n.data.quotes[0].id}/decision`
  assert.equal((await post(u, com.token, { approve: true })).rc, '2005')
  assert.equal((await post(u, ch.token, { approve: true })).data.request.status, 'QUOTED')
  assert.equal((await track()).data.quote.total, 6_000_000)
  assert.equal((await post(u, ch.token, { approve: true })).rc, '1007')
})

test('petugas: tugas sesuai peran, pindai QR aman diulang, perjalanan orang lain ditolak', async () => {
  const [drv, disp, mech, d2, ctl, cs] = await team(
      'driver1',
      'admin_jkt',
      'auditor',
      'driver2',
      'admin',
      'auditor',
    ),
    F = '/staff/v1/field',
    id = await trip('DEMO-01', 2),
    today = (t: string) => get(`${F}/today`, t)
  assert.ok((await today(mech.token)).data.items.every((x: any) => x.kind !== 'TRIP'))
  const mine = (await today(drv.token)).data
  assert.ok(
    mine.items.every((x: any) => x.kind === 'TRIP'),
    JSON.stringify(mine),
  )
  const c = await customer(),
    seat = (await call(P, 'GET', `/public/v1/trips/${id}/seats?fromSeq=1&toSeq=2`)).data.cells
      .filter((x: any) => x.selectable)
      .at(-1).no,
    b = await call(P, 'POST', '/customer/v1/bookings', {
      token: c.token,
      key: key(),
      body: await order(id, [seat]),
    })
  await call(P, 'POST', `/customer/v1/bookings/${b.data.id}/payments`, {
    token: c.token,
    key: key(),
    body: { method: 'QRIS' },
  })
  const [p] = await q('SELECT provider_ref, amount FROM sales.payment WHERE booking_id = $1', [
    b.data.id,
  ])
  await hook({
    eventId: randomUUID(),
    reference: p.provider_ref,
    status: 'PAID',
    amount: Number(p.amount),
  })
  const [k] = await q('SELECT id FROM sales.ticket WHERE booking_id = $1', [b.data.id]),
    qr = (await call(P, 'GET', `/customer/v1/tickets/${k.id}`, { token: c.token })).data
      .qr as string
  const live = await call(P, 'GET', `/customer/v1/tickets/${k.id}/live`, { token: c.token })
  assert.equal(live.data.position, null, 'posisi tersembunyi sebelum berangkat')
  assert.equal(
    (await call(P, 'GET', `/customer/v1/tickets/${k.id}/live`, { token: (await customer()).token }))
      .rc,
    '1002',
  )
  const scan = (t: string, code: string, trip = id) =>
    post(`${F}/trips/${trip}/scans`, t, {
      scans: [{ clientUuid: randomUUID(), qr: code, at: new Date().toISOString() }],
    })
  assert.equal((await scan(cs.token, qr)).rc, '2005')
  assert.equal(
    (await scan(disp.token, `${qr.slice(0, -1)}${qr.endsWith('A') ? 'B' : 'A'}`)).data.items[0]
      .result,
    'INVALID',
  )
  assert.equal(
    (await scan(disp.token, qr, await trip('DEMO-01', 4))).data.items[0].result,
    'WRONG_TRIP',
  )
  const s = await scan(disp.token, qr)
  assert.equal(s.data.items[0].result, 'BOARDED', s.raw)
  assert.equal((await scan(disp.token, qr)).data.items[0].result, 'ALREADY')
  const m = await get(`/staff/v1/ops/trips/${id}/manifest`, disp.token)
  assert.ok(m.data.items.some((x: any) => x.seatNo === seat && x.statusLabel))
  assert.doesNotMatch(m.raw, /\+62|nik/i)
  assert.equal((await get(`/staff/v1/ops/trips/${id}/manifest`, cs.token)).rc, '2005')
  const [own] = await q(
    `SELECT t.id FROM ops.trip t WHERE t.status = 'SCHEDULED' AND t.depart_at > now() AND NOT EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = t.id AND w.user_id = $1) LIMIT 1`,
    [d2.id],
  )
  assert.equal(
    (await post(`${F}/trips/${own.id}/status`, d2.token, { status: 'BOARDING' })).rc,
    '1002',
  )
  assert.equal((await post(`${F}/trips/${own.id}/confirm`, d2.token)).rc, '1002')
  const clientUuid = randomUUID(),
    inc = {
      clientUuid,
      tripId: id,
      kind: 'TRAFFIC',
      severity: 'LOW',
      description: 'Macet di tol',
      at: new Date().toISOString(),
    },
    i1 = await post(`${F}/incidents`, disp.token, inc),
    i2 = await post(`${F}/incidents`, disp.token, inc)
  assert.equal(i1.data?.id, i2.data?.id, i1.raw)
  const z = await trip('DEMO-01', 5),
    [bh] = await team('auditor')
  assert.equal(
    (
      await post(
        `/staff/v1/ops/trips/${z}/changes`,
        bh.token,
        { change: { kind: 'CANCEL' }, reason: 'coba batalkan' },
        key(),
      )
    ).rc,
    '2005',
  )
  assert.equal(
    (
      await post(
        `/staff/v1/ops/trips/${z}/changes`,
        ctl.token,
        { change: { kind: 'CANCEL' }, reason: 'Jalan longsor' },
        key(),
      )
    ).rc,
    '0000',
  )
  assert.equal(
    (
      await post(
        `/staff/v1/ops/trips/${z}/changes`,
        ctl.token,
        { change: { kind: 'CANCEL' }, reason: 'Jalan longsor' },
        key(),
      )
    ).rc,
    '1007',
  )
})
