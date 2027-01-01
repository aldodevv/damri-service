import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { drainOutbox } from '../src/jobs.js'
import { simulatePositions } from '../src/live.js'
import { call, crypto, customer, db, hook, key, order, P, q, S, staffOf, trip } from './harness.js'

const U = '/staff/v1/ops',
  idOf = async (code: string, n = 0) => trip(code, n)
const change = (who: any, id: string, c: object, reason = 'Uji perubahan') =>
  call(S, 'POST', `${U}/trips/${id}/changes`, {
    token: who.token,
    key: key(),
    body: { change: c, reason },
  })
const preview = (who: any, id: string, c: object) =>
  call(S, 'POST', `${U}/trips/${id}/changes/preview`, { token: who.token, body: { change: c } })
async function buy(id: string, seats: string[]) {
  const c = await customer(),
    b = await call(P, 'POST', '/customer/v1/bookings', {
      token: c.token,
      key: key(),
      body: await order(id, seats),
    })
  assert.equal(b.status, 201, b.raw)
  await call(P, 'POST', `/customer/v1/bookings/${b.data.id}/payments`, {
    token: c.token,
    key: key(),
    body: { method: 'QRIS' },
  })
  const [ref] = await q('SELECT provider_ref, amount FROM sales.payment WHERE booking_id = $1', [
    b.data.id,
  ])
  await hook({
    eventId: randomUUID(),
    reference: ref.provider_ref,
    status: 'PAID',
    amount: Number(ref.amount),
  })
  return {
    c,
    id: b.data.id as string,
    view: async () =>
      (await call(P, 'GET', `/customer/v1/bookings/${b.data.id}`, { token: c.token })).data,
    news: async () =>
      (await call(P, 'GET', '/customer/v1/me/notifications', { token: c.token })).raw as string,
  }
}

test('papan: kelompok lengkap, alasan jelas, cabang dan izin dijaga', async () => {
  const [all, jkt, driver] = (await Promise.all([
    staffOf('admin'),
    staffOf('admin_jkt'),
    staffOf('driver1'),
  ])) as any[]
  await simulatePositions(db)
  const b = await call(S, 'GET', `${U}/trip-board`, { token: all.token })
  assert.equal(b.rc, '0000', b.raw)
  assert.deepEqual(
    b.data.columns.map((x: any) => x.code),
    ['ACTION', 'SOON', 'ROAD', 'DONE'],
  )
  for (const k of b.data.columns) {
    assert.ok(k.items.length <= 6)
    assert.equal(k.count, k.items.length + k.more)
    for (const t of k.items) assert.equal(t.problems.length > 0, k.code === 'ACTION', t.code)
  }
  const road = (
    await call(S, 'GET', `${U}/trip-board?group=ROAD`, { token: all.token })
  ).data.columns.find((x: any) => x.code === 'ROAD')
  assert.ok(road.items.length > 6)
  for (const t of road.items) {
    assert.equal(t.stops.filter((s: any) => s.state === 'NEXT').length <= 1, true)
    assert.equal(t.stops[0].state, 'PASSED')
    assert.equal(t.can.seats, false)
    assert.ok(t.seatsFilled <= t.seatsTotal)
  }
  const j = (await call(S, 'GET', `${U}/trip-board`, { token: jkt.token })).data
  assert.ok(j.columns.flatMap((x: any) => x.items).every((t: any) => t.branch.includes('Jakarta')))
  assert.ok(
    b.data.convoys.some(
      (g: any) => g.code === 'RMB-DEMO01' && g.buses === 2 && g.passengers === 40 && !g.ready,
    ),
  )
  assert.equal((await call(S, 'GET', `${U}/trip-board`, { token: driver.token })).rc, '2005')
  const [far] = await q(
    `SELECT t.id FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id WHERE b.code <> 'JKT' LIMIT 1`,
  )
  assert.equal((await call(S, 'GET', `${U}/trips/${far.id}`, { token: jkt.token })).rc, '1002')
  assert.equal((await change(jkt, far.id, { kind: 'DELAY', minutes: 10 })).rc, '1002')
})

test('ubah rute: dampak sama dengan hasil simpan, driver konfirmasi lagi, penumpang dikabari', async () => {
  const [admin, auditor] = (await Promise.all([staffOf('admin'), staffOf('auditor')])) as any[],
    id = await idOf('DEMO-02'),
    p = await buy(id, ['3'])
  await q(`UPDATE ops.trip_crew SET confirmed_at = now() WHERE trip_id = $1`, [id])
  const d = (await call(S, 'GET', `${U}/trips/${id}`, { token: admin.token })).data,
    w = d.detours[0]
  assert.ok(w.extraMinutes > 0 && !w.current)
  const c = { kind: 'ROUTE', variantId: w.id },
    a = await preview(admin, id, c)
  assert.equal(a.rc, '0000', a.raw)
  assert.equal(a.data.laterMinutes, w.extraMinutes)
  assert.equal(a.data.blocked, null)
  assert.ok(a.data.passengers >= 1)
  assert.ok(a.data.notified >= 1)
  assert.equal(
    (await call(S, 'GET', `${U}/trips/${id}`, { token: admin.token })).data.trip.detour,
    null,
    'melihat dampak tidak menyimpan',
  )
  assert.equal(
    (
      await q(
        `SELECT count(*)::int AS n FROM ops.trip_event WHERE trip_id = $1 AND kind = 'ROUTE_CHANGED'`,
        [id],
      )
    )[0].n,
    0,
  )
  assert.equal((await change(auditor, id, c)).rc, '2005')
  const s = await change(admin, id, c, 'Banjir di jalan utama')
  assert.equal(s.rc, '0000', s.raw)
  assert.deepEqual(s.data, a.data)
  const after = (await call(S, 'GET', `${U}/trips/${id}`, { token: admin.token })).data
  assert.equal(after.trip.detour, 'Jalan alternatif')
  assert.equal(after.detours[0].current, true)
  assert.equal(after.events[0].reason, 'Banjir di jalan utama')
  assert.equal(
    (
      await q(
        'SELECT count(*)::int AS n FROM ops.trip_crew WHERE trip_id = $1 AND confirmed_at IS NOT NULL',
        [id],
      )
    )[0].n,
    0,
  )
  assert.equal(
    Date.parse(after.trip.arriveAt) - Date.parse(d.trip.arriveAt),
    w.extraMinutes * 60_000,
  )
  await drainOutbox(db, crypto, { sendOtp: async () => {} }, 500)
  assert.match(await p.news(), /Jalur bus diubah/)
  assert.equal((await change(admin, id, c)).rc, '1007', 'tidak ada yang berubah')
  assert.equal((await change(admin, id, { kind: 'ROUTE', variantId: randomUUID() })).rc, '1002')
  assert.equal(
    (await change(admin, id, { kind: 'ROUTE', variantId: null })).data.laterMinutes,
    -w.extraMinutes,
  )
})

test('halte: yang dilewati hilang dari penjualan, yang dipakai penumpang ditolak', async () => {
  const admin = (await staffOf('admin')) as any,
    id = await idOf('DEMO-05', 1),
    n = await idOf('DEMO-01')
  const find = async () =>
    (await call(P, 'GET', `/public/v1/trips/${id}/seats?fromSeq=1&toSeq=2`)).rc
  assert.equal(await find(), '0000')
  const s = await change(admin, id, { kind: 'STOPS', skip: [2] }, 'Terminal ditutup')
  assert.equal(s.rc, '0000', s.raw)
  assert.deepEqual(
    s.data.stops.map((x: any) => x.skipped),
    [true],
  )
  assert.equal(await find(), '1002')
  assert.equal((await call(P, 'GET', `/public/v1/trips/${id}/seats?fromSeq=1&toSeq=3`)).rc, '0000')
  assert.equal((await change(admin, id, { kind: 'STOPS', skip: [] })).rc, '0000')
  assert.equal(await find(), '0000')
  const used = await preview(admin, n, { kind: 'STOPS', skip: [2] })
  assert.equal(used.rc, '0000', used.raw)
  assert.equal(used.data.blocked, 'Ada penumpang di halte itu')
  assert.match(used.data.notes[0], /\d+ penumpang/)
  assert.equal((await change(admin, n, { kind: 'STOPS', skip: [2] })).rc, '5012')
  for (const skip of [[1], [3], [99]])
    assert.notEqual((await change(admin, id, { kind: 'STOPS', skip })).rc, '0000', String(skip))
})

test('kursi: ditutup hanya bila kosong; penumpang pindah kursi mendapat QR baru dan tidak dihitung dua kali', async () => {
  const [admin, driver] = (await Promise.all([staffOf('admin'), staffOf('driver1')])) as any[],
    id = await idOf('DEMO-01', 1),
    p = await buy(id, ['7']),
    old = (await p.view()).tickets[0]
  const code = (await p.view()).code,
    tx = async () =>
      (await q('SELECT tickets, net FROM sales.v_transaction WHERE code = $1', [code]))[0],
    was = await tx()
  const block = { kind: 'SEATS', closed: ['7', '8'], count: 0 },
    a = await preview(admin, id, block)
  assert.equal(a.data.blocked, 'Kursi masih dipakai penumpang')
  assert.match(a.data.notes[0], /Kursi 7 terisi/)
  assert.equal((await change(admin, id, block)).rc, '5013')
  const move = (b: object, who = admin) =>
    call(S, 'POST', `${U}/trips/${id}/seat-moves`, {
      token: who.token,
      key: key(),
      body: { fromSeat: '7', toSeat: '12', reason: 'Kursi rusak', ...b },
    })
  assert.equal((await move({}, driver)).rc, '2005')
  assert.equal((await move({ fromSeat: '30' })).rc, '3002')
  assert.equal((await move({ toSeat: '99' })).rc, '3002')
  const m = await move({})
  assert.equal(m.rc, '0000', m.raw)
  assert.deepEqual(m.data, { moved: 1, notified: 1 })
  const v = await p.view()
  assert.equal(v.passengerCount, 1)
  assert.equal(v.tickets[0].seatNo, '12')
  assert.equal(v.tickets[0].price, old.price)
  assert.notEqual(v.tickets[0].id, old.id)
  assert.equal(v.tickets[0].nikMasked, old.nikMasked)
  assert.deepEqual(await tx(), was)
  assert.match(await p.news(), /Kursi 7 menjadi 12/)
  const free = (await call(S, 'GET', `${U}/trips/${id}`, { token: admin.token })).data.trip
      .seatsLeft,
    s = await change(admin, id, block)
  assert.equal(s.rc, '0000', s.raw)
  assert.equal(s.data.seatsBefore - s.data.seatsAfter, 2)
  assert.equal(s.data.seatsAfter, free - 2)
  assert.equal(
    (
      await call(P, 'POST', '/customer/v1/bookings', {
        token: p.c.token,
        key: key(),
        body: {
          ...(await order(id, ['9'])),
          passengers: [{ name: 'Uji', title: 'ADULT_MALE', seatNo: '8', addons: [] }],
        },
      })
    ).rc,
    '3002',
    'kursi ditutup tidak bisa dibeli',
  )
  const cgk = await idOf('CGK-', 3),
    z = await change(admin, cgk, { kind: 'SEATS', closed: [], count: 4 })
  assert.equal(z.rc, '0000', z.raw)
  assert.equal(z.data.seatsBefore - z.data.seatsAfter, 4)
  assert.equal((await change(admin, cgk, { kind: 'SEATS', closed: [], count: 50 })).rc, '5013')
})

test('harga perjalanan: hanya perjalanan itu, berhenti di batas tarif, tiket terjual tetap', async () => {
  const [admin, auditor] = (await Promise.all([staffOf('admin'), staffOf('auditor')])) as any[],
    id = await idOf('DEMO-04', 1),
    next = await idOf('DEMO-04', 3),
    p = await buy(id, ['2']),
    paid = (await p.view()).total
  const price = async (t: string) =>
      (
        await call(P, 'POST', `/public/v1/trips/${t}/quote`, {
          body: { fromSeq: 1, toSeq: 2, passengers: [{ addons: [] }] },
        })
      ).data.total as number,
    old = await price(id),
    other = await price(next)
  const a = await preview(admin, id, { kind: 'PRICE', mode: 'AMOUNT', value: 10_000 })
  assert.equal(a.rc, '0000', a.raw)
  assert.equal(await price(id), old)
  assert.ok(a.data.notes.some((x: string) => /harga lama/.test(x)))
  const s = await change(
    admin,
    id,
    { kind: 'PRICE', mode: 'AMOUNT', value: 10_000 },
    'Konser di Palembang',
  )
  assert.equal(s.rc, '0000', s.raw)
  assert.equal(await price(id), old + 10_000)
  assert.ok(s.data.prices.some((x: any) => x.before === old && x.after === old + 10_000))
  assert.equal(await price(next), other)
  assert.equal((await p.view()).total, paid)
  const top = await change(admin, id, { kind: 'PRICE', mode: 'PERCENT', value: 300 }),
    f = (await call(S, 'GET', `${U}/trips/${id}`, { token: admin.token })).data.fares
  assert.ok(top.data.prices.every((x: any) => x.capped))
  assert.ok(f.every((x: any) => x.now === x.ceiling))
  assert.equal((await change(admin, id, { kind: 'PRICE', mode: 'PERCENT', value: 301 })).rc, '1001')
  assert.equal((await change(admin, id, { kind: 'PRICE', mode: 'PERCENT', value: 0 })).rc, '1001')
  assert.equal((await change(auditor, id, { kind: 'PRICE', mode: 'NONE', value: 0 })).rc, '2005')
  assert.equal((await change(admin, id, { kind: 'PRICE', mode: 'NONE', value: 0 })).rc, '0000')
  assert.equal(await price(id), old)
})

test('tunda: jam tiba mundur, ada peringatan bentrok, terlalu lama ditolak, ketuk dua kali satu perubahan', async () => {
  const admin = (await staffOf('admin')) as any,
    id = await idOf('CGK-'),
    k = key(),
    body = { change: { kind: 'DELAY', minutes: 25 }, reason: 'Bus dibersihkan' }
  const send = () =>
      call(S, 'POST', `${U}/trips/${id}/changes`, { token: admin.token, key: k, body }),
    [a, b] = [await send(), await send()]
  assert.equal(a.data.laterMinutes, 25)
  assert.deepEqual(b.data, a.data)
  assert.equal(
    (
      await q(
        `SELECT count(*)::int AS n FROM ops.trip_event WHERE trip_id = $1 AND kind = 'DELAYED'`,
        [id],
      )
    )[0].n,
    1,
  )
  const long = await preview(admin, id, { kind: 'DELAY', minutes: 400 })
  assert.ok(
    long.data.warnings.some((x: string) => /perjalanan berikutnya/.test(x)),
    long.raw,
  )
  assert.equal((await change(admin, id, { kind: 'DELAY', minutes: 721 })).rc, '5015')
  assert.equal(
    (await change(admin, id, { kind: 'DELAY', minutes: 5, status: 'CANCELLED' })).rc,
    '1001',
  )
})

test('bus di jalan: hanya bagian yang belum dilewati, dan posisinya tidak melompat', async () => {
  const admin = (await staffOf('admin')) as any
  const [t] = await q(
    `SELECT t.id, t.vehicle_id FROM ops.trip t JOIN network.route_variant v ON v.route_id = t.route_id WHERE t.status = 'DEPARTED' AND cardinality(v.extra_min) >= 4 AND ops.next_seq(t.id) BETWEEN 2 AND cardinality(v.extra_min) - 1 AND v.extra_min[cardinality(v.extra_min)] > v.extra_min[ops.next_seq(t.id)] AND ops.next_seq(t.id) < cardinality(v.extra_min) ORDER BY t.id LIMIT 1`,
  )
  assert.ok(t)
  await simulatePositions(db)
  const pos = async () =>
      (
        await q('SELECT lat, lng FROM ops.position_latest WHERE vehicle_id = $1', [t.vehicle_id])
      )[0],
    a = await pos()
  const d = (await call(S, 'GET', `${U}/trips/${t.id}`, { token: admin.token })).data,
    w = d.detours[0],
    next = d.trip.stops.find((s: any) => s.state === 'NEXT')
  assert.equal(w.startsAt, next.name)
  const s = await change(admin, t.id, { kind: 'ROUTE', variantId: w.id })
  assert.equal(s.rc, '0000', s.raw)
  assert.ok(s.data.laterMinutes >= w.extraMinutes)
  assert.equal(s.data.driverMustConfirm, true, 'driver di jalan menjawab Siap')
  await simulatePositions(db)
  const b = await pos()
  assert.ok(Math.hypot(a.lat - b.lat, a.lng - b.lng) < 0.03, `bergeser ${JSON.stringify([a, b])}`)
  const live = (
    await call(S, 'GET', `/staff/v1/ops/live/vehicles/${t.vehicle_id}`, { token: admin.token })
  ).data
  assert.ok(live.journey.path.length > 100)
  assert.equal(
    (await change(admin, t.id, { kind: 'SEATS', closed: [], count: 1 })).rc,
    d.seatSelection ? '1007' : '3005',
    'kursi tidak bisa diatur di jalan',
  )
  assert.equal((await change(admin, t.id, { kind: 'PRICE', mode: 'PERCENT', value: 5 })).rc, '3005')
})

test('rombongan: semua bus atau tidak sama sekali, tidak dijual umum, daftar penumpang per bus', async () => {
  const [admin, jkt, driver] = (await Promise.all([
    staffOf('admin'),
    staffOf('admin_jkt'),
    staffOf('driver1'),
  ])) as any[]
  const [r] = await q(`SELECT id FROM network.route WHERE code = 'GBR-MET'`),
    when = new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10) + 'T08:00'
  const o = (
      await call(S, 'GET', `${U}/trip-options?routeId=${r.id}&departLocal=${when}`, {
        token: admin.token,
      })
    ).data.plan,
    bus = o.vehicles.slice(0, 2).map((v: any) => v.id),
    dr = o.drivers
      .filter((x: any) => x.available)
      .slice(0, 2)
      .map((x: any) => x.id)
  const make = (body: object, who = admin) =>
    call(S, 'POST', `${U}/trip-groups`, {
      token: who.token,
      key: key(),
      body: {
        name: 'Uji Wisata',
        routeId: r.id,
        departLocal: when,
        buses: bus.map((vehicleId: string, i: number) => ({ vehicleId, driverId: dr[i] })),
        ...body,
      },
    })
  const n = async () => (await q('SELECT count(*)::int AS n FROM ops.trip'))[0].n,
    start = await n()
  assert.equal((await make({}, driver)).rc, '2005')
  assert.notEqual(
    (await make({ buses: [{ vehicleId: bus[0] }, { vehicleId: bus[0] }] })).rc,
    '0000',
  )
  assert.notEqual(
    (
      await make({
        buses: [
          { vehicleId: bus[0], driverId: dr[0] },
          { vehicleId: bus[1], driverId: dr[0] },
        ],
      })
    ).rc,
    '0000',
  )
  assert.equal(
    (await make({ charterCode: 'SWA-DEMO000002' })).rc,
    '1001',
    'penawaran belum disahkan',
  )
  assert.equal((await make({ buses: [{ vehicleId: bus[0] }] })).rc, '1001')
  assert.equal(await n(), start, 'gagal satu, gagal semua')
  const g = await make({})
  assert.equal(g.status, 201, g.raw)
  assert.equal(await n(), start + 2)
  assert.notEqual((await make({})).rc, '0000', 'bus sudah terpakai')
  const v = (await call(S, 'GET', `${U}/trip-groups/${g.data.id}`, { token: admin.token })).data
  assert.equal(v.buses.length, 2)
  assert.equal(v.seats, g.data.seats)
  assert.ok(v.buses.every((b: any) => b.driver && !b.can.price))
  const t = v.buses[0]
  assert.equal(
    (await call(P, 'GET', `/public/v1/trips/${t.id}/seats?fromSeq=1&toSeq=2`)).rc,
    '1002',
    'tidak dijual umum',
  )
  assert.equal((await change(admin, t.id, { kind: 'PRICE', mode: 'PERCENT', value: 5 })).rc, '1007')
  const guests = (names: string[]) =>
    call(S, 'POST', `${U}/trips/${t.id}/guests`, { token: admin.token, body: { names } })
  assert.equal((await guests(['Tamu Satu', 'Tamu Dua'])).data.count, 2)
  assert.notEqual((await guests(Array(90).fill('Tamu Uji'))).rc, '0000')
  assert.equal((await guests(['<b>x</b>'])).rc, '1001')
  const m = (await call(S, 'GET', `${U}/trips/${t.id}/manifest`, { token: admin.token })).data
  assert.deepEqual(
    m.guests.map((x: any) => x.name),
    ['Tamu Satu', 'Tamu Dua'],
  )
  assert.equal(m.count, 2)
  assert.equal(
    (
      await call(S, 'POST', `${U}/trip-groups/${g.data.id}/cancel`, {
        token: driver.token,
        body: { reason: 'Uji batal' },
      })
    ).rc,
    '2005',
  )
  assert.equal(
    (
      await call(S, 'POST', `${U}/trip-groups/${g.data.id}/cancel`, {
        token: jkt.token,
        body: { reason: 'Uji batal' },
      })
    ).data.cancelled,
    2,
  )
  assert.equal((await make({})).status, 201, 'bus dan driver kembali kosong')
})
