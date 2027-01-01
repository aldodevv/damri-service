// Operasi harian dari ujung ke ujung: kelola data, rebutan kursi, daftar tunggu, pengaduan, sewa, saran, dan WebSocket.
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { expireBookings, offerWaitlist } from '../src/jobs.js'
import { call, customer, db, hook, key, order, P, pax, q, S, staffOf } from './harness.js'

const C = '/customer/v1'
const N = '/staff/v1/network'
const get = (path: string, token: string) =>
  call(path.startsWith('/staff') ? S : P, 'GET', path, { token })
const post = (path: string, token: string, body: unknown = {}) =>
  call(path.startsWith('/staff') ? S : P, 'POST', path, { token, body, key: key() })
const put = (path: string, token: string, body: unknown) =>
  call(path.startsWith('/staff') ? S : P, 'PUT', path, { token, body })
const tag = () => String(randomInt(1e5, 1e6))
const localAt = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000 + 7 * 3_600_000).toISOString().slice(0, 16)

// fungsi untuk membuat rute, tarif, bus, dan perjalanan siap jual lewat API
async function newTrip() {
  const boss = await staffOf('super_admin')
  const id = tag()
  const branch = (await q(`SELECT id FROM iam.branch WHERE code = 'JKT'`))[0].id
  const type = (await q(`SELECT id FROM fleet.vehicle_type WHERE code = 'BUS_BUSINESS'`))[0].id
  const stop = async (n: number) => {
    const body = {
      code: `UJI-${id}-${n}`,
      name: `Halte Uji ${id} ${n}`,
      kind: 'POOL',
      city: `Kota ${id} ${n}`,
      timezone: 'Asia/Jakarta',
      lat: -6.2 - n / 10,
      lng: 106.8,
    }
    return post(`${N}/stops`, boss.token, body)
  }
  const [a, b] = [await stop(1), await stop(2)]
  assert.equal(a.status, 201, a.raw)
  const routeBody = {
    code: `RT-${id}`,
    name: `Uji ${id}`,
    service: 'INTERCITY',
    branchId: branch,
    distanceKm: 100,
    seatSelection: true,
    stops: [
      { stopId: a.data.id, offsetMin: 0, pickup: true, dropoff: false },
      { stopId: b.data.id, offsetMin: 120, pickup: false, dropoff: true },
    ],
  }
  const route = await post(`${N}/routes`, boss.token, routeBody)
  assert.equal(route.status, 201, route.raw)
  const routeId = route.data.route.id as string
  const today = localAt(0).slice(0, 10)
  const fareBody = {
    classCode: 'BUSINESS',
    fromStopId: a.data.id,
    toStopId: b.data.id,
    amount: 100_000,
    floor: 50_000,
    ceiling: 200_000,
    validFrom: today,
    validTo: null,
  }
  const draft = await post(`${N}/routes/${routeId}/fares`, boss.token, fareBody)
  assert.equal(draft.data.fares[0].status, 'PENDING', draft.raw)
  const fareId = draft.data.fares[0].id as string
  const fare = await post(`${N}/fares/${fareId}/decision`, boss.token, { approve: true })
  assert.equal(fare.data.fares[0].status, 'APPROVED', fare.raw)
  const docs = ['STNK', 'BLUE', 'KPS'].map((kind) => ({
    kind,
    number: `${kind}-${id}`,
    issuedOn: '2026-06-01',
    expiresOn: '2029-06-01',
  }))
  const busBody = {
    code: `UJI-${id}`,
    plateNo: `B ${id.slice(0, 4)} UJ${String.fromCharCode(65 + (Number(id) % 26))}`,
    typeId: type,
    branchId: branch,
    yearMade: 2024,
    odometerKm: 1000,
    documents: docs,
  }
  const bus = await post('/staff/v1/fleet/vehicles', boss.token, busBody)
  assert.equal(bus.status, 201, bus.raw)
  assert.equal(bus.data.readyReason, null)
  const made = await post('/staff/v1/ops/trips', boss.token, {
    routeId,
    departLocal: localAt(600),
    vehicleId: bus.data.id,
  })
  assert.equal(made.status, 201, made.raw)
  assert.equal(made.data.sellable, true)
  return {
    boss,
    tripId: made.data.id as string,
    routeId,
    routeBody,
    fareId,
    fareBody,
    bus: bus.data,
    busBody,
    from: `S:UJI-${id}-1`,
    to: `S:UJI-${id}-2`,
  }
}
const seats = async (tripId: string) =>
  (await call(P, 'GET', `/public/v1/trips/${tripId}/seats?fromSeq=1&toSeq=2`)).data
const close = async (x: Awaited<ReturnType<typeof newTrip>>, count: number) => {
  const all = (await seats(x.tripId)).cells
    .filter((s: any) => s.kind === 'SEAT')
    .map((s: any) => s.no as string)
  await q(
    `INSERT INTO ops.trip_seat_block (trip_id, seat_no, reason, by_user) SELECT $1, unnest($2::text[]), 'Tidak dijual', $3`,
    [x.tripId, all.slice(-count), x.boss.id],
  )
  return all.slice(0, all.length - count)
}

interface Live {
  next(topic: string, ok?: (d: any) => boolean): Promise<any>
  sub(...topics: string[]): void
  closed: Promise<number>
  ws: WebSocket
}
// fungsi untuk membuka WebSocket uji dan menunggu pesan tertentu
function open(
  base: string,
  path: string,
  headers: Record<string, string> = {},
  protocols: string[] = [],
): Promise<Live> {
  const ws = new WebSocket(base.replace('http', 'ws') + path, protocols, { headers })
  const inbox: { topic: string; data: any }[] = []
  let wake = () => undefined as void
  ws.on('message', (m) => {
    inbox.push(JSON.parse(String(m)))
    wake()
  })
  const closed = new Promise<number>((ok) => ws.on('close', ok))
  const next: Live['next'] = async (topic, ok = () => true) => {
    const until = Date.now() + 8_000
    for (;;) {
      const i = inbox.findIndex((m) => m.topic === topic && ok(m.data))
      if (i >= 0) return inbox.splice(i, 1)[0]!.data
      if (Date.now() > until) throw new Error(`tidak ada pesan ${topic}`)
      await Promise.race([
        new Promise<void>((r) => (wake = r)),
        new Promise((r) => setTimeout(r, 200)),
      ])
    }
  }
  return new Promise((ok, no) => {
    ws.on('unexpected-response', (_, r) => no(new Error(String(r.statusCode))))
    ws.on('error', no)
    ws.on('open', () =>
      ok({ next, closed, ws, sub: (...topics) => ws.send(JSON.stringify({ sub: topics })) }),
    )
  })
}

test('kelola data: halte, rute, tarif, dan bus dari nol sampai bisa dijual; penolakan dijaga', async () => {
  const x = await newTrip()
  const [auditor, driver, branchAdmin] = [
    await staffOf('auditor'),
    await staffOf('driver1'),
    await staffOf('admin_jkt'),
  ]
  for (const who of [auditor, driver]) {
    assert.equal((await post(`${N}/routes`, who.token, x.routeBody)).rc, '2005')
    assert.equal((await post('/staff/v1/fleet/vehicles', who.token, x.busBody)).rc, '2005')
  }
  const other = (await q(`SELECT id FROM iam.branch WHERE code = 'SBY'`))[0].id
  assert.equal(
    (
      await post(`${N}/routes`, branchAdmin.token, {
        ...x.routeBody,
        code: 'LAIN-1',
        branchId: other,
      })
    ).rc,
    '1001',
    'cabang lain',
  )
  assert.equal(
    (await post('/staff/v1/fleet/vehicles', x.boss.token, x.busBody)).rc,
    '5024',
    'kode bus kembar',
  )
  const noDocs = await post('/staff/v1/fleet/vehicles', x.boss.token, {
    ...x.busBody,
    code: `ND-${tag()}`,
    plateNo: 'B 1 NDX',
    documents: [],
  })
  assert.match(noDocs.data.readyReason, /Dokumen/)
  const late = await post('/staff/v1/ops/trips', x.boss.token, {
    routeId: x.routeId,
    departLocal: localAt(900),
    vehicleId: noDocs.data.id,
  })
  assert.equal(late.rc, '5001', 'bus tanpa dokumen tidak bisa dijadwalkan')

  // sudah punya perjalanan: nama boleh berubah, urutan halte tidak
  const renamed = await put(`${N}/routes/${x.routeId}`, x.boss.token, {
    ...x.routeBody,
    name: 'Nama Baru',
  })
  assert.equal(renamed.data.route.name, 'Nama Baru', renamed.raw)
  const moved = x.routeBody.stops.map((s) => ({ ...s, offsetMin: s.offsetMin * 2 }))
  assert.equal(
    (await put(`${N}/routes/${x.routeId}`, x.boss.token, { ...x.routeBody, stops: moved })).rc,
    '5008',
  )
  assert.equal(
    (await put(`${N}/routes/${x.routeId}`, x.boss.token, { ...x.routeBody, active: false })).rc,
    '1001',
    'masih ada jadwal',
  )
  const admin = await staffOf('admin')
  const again = await post(`${N}/routes/${x.routeId}/fares`, admin.token, x.fareBody)
  const pending = again.data.fares.find((f: any) => f.status === 'PENDING')
  assert.equal(pending.canDecide, false)
  assert.equal(
    (await post(`${N}/fares/${pending.id}/decision`, admin.token, { approve: true })).rc,
    '2005',
    'Admin tidak mengesahkan',
  )
  assert.equal(
    (await post(`${N}/fares/${pending.id}/decision`, x.boss.token, { approve: true })).rc,
    '5025',
    'tarif bertumpuk',
  )
  const { documents: _, ...plain } = x.busBody
  const edited = await put(`/staff/v1/fleet/vehicles/${x.bus.id}`, x.boss.token, {
    ...plain,
    bodyBuilder: 'Laksana',
  })
  assert.equal(edited.data.bodyBuilder, 'Laksana', edited.raw)
  const part = {
    category: 'TIRE',
    position: 'DEPAN_KIRI',
    name: 'Ban depan kiri',
    brand: 'Uji',
    partNumber: 'P-1',
    specSize: '295/80R22.5',
    installedOn: '2026-12-01',
    installedKm: 900,
    measured: 12,
    unit: 'mm',
    minSafe: 3,
  }
  assert.equal(
    (await post(`/staff/v1/fleet/vehicles/${x.bus.id}/components`, x.boss.token, { items: [part] }))
      .data.total,
    1,
  )
  assert.equal(
    (await post(`/staff/v1/fleet/vehicles/${x.bus.id}/components`, x.boss.token, { items: [part] }))
      .rc,
    '5024',
  )
})

test('33 kursi diperebutkan 60 pembeli: tepat 33 pesanan, sisa kursi di semua layar sama', async () => {
  const x = await newTrip()
  const sold = await close(x, 7)
  assert.equal(sold.length, 33)
  const buyers = await Promise.all(Array.from({ length: 60 }, () => customer()))
  const base = await order(x.tripId, [sold[0]])
  const results = await Promise.all(
    buyers.map((b, i) =>
      call(P, 'POST', `${C}/bookings`, {
        token: b.token,
        key: key(),
        body: { ...base, passengers: [pax(sold[i % 33])] },
      }),
    ),
  )
  const won = results.filter((r) => r.status === 201)
  assert.equal(won.length, 33)
  assert.ok(
    results.filter((r) => r.status !== 201).every((r) => r.rc === '3001'),
    'yang kalah mendapat "Kursi baru saja diambil"',
  )
  const map = await seats(x.tripId)
  assert.equal(map.summary.free, 0)
  const [{ n }] = await q(
    `SELECT count(DISTINCT seat_no)::int AS n FROM sales.ticket WHERE trip_id = $1 AND status = 'HELD'`,
    [x.tripId],
  )
  assert.equal(n, 33)
  const [board] = await q('SELECT free, total FROM ops.seat_count($1, 1, 2)', [x.tripId])
  assert.deepEqual([board.free, map.summary.closed], [0, 7])
})

test('bayar tepat saat waktunya habis: kursi tidak pernah dimiliki dua orang', async () => {
  const x = await newTrip()
  const [a, b] = [await customer(), await customer()]
  const seat = (await seats(x.tripId)).cells.find((s: any) => s.selectable).no
  const body = await order(x.tripId, [seat])
  const first = await call(P, 'POST', `${C}/bookings`, { token: a.token, key: key(), body })
  assert.equal(first.status, 201, first.raw)
  const pay = await post(`${C}/bookings/${first.data.id}/payments`, a.token, { method: 'QRIS' })
  assert.ok(pay.data, pay.raw)
  const [p] = await q('SELECT provider_ref, amount FROM sales.payment WHERE booking_id = $1', [
    first.data.id,
  ])
  await q(`UPDATE sales.booking SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    first.data.id,
  ])
  const [, , second] = await Promise.all([
    expireBookings(db),
    hook({ eventId: key(), reference: p.provider_ref, amount: Number(p.amount), status: 'PAID' }),
    call(P, 'POST', `${C}/bookings`, { token: b.token, key: key(), body }),
  ])
  const owners = await q(
    `SELECT booking_id FROM sales.ticket WHERE trip_id = $1 AND seat_no = $2 AND status IN ('HELD','ISSUED')`,
    [x.tripId, seat],
  )
  assert.ok(owners.length <= 1)
  assert.ok(second.status === 201 || second.rc === '3001')
})

test('daftar tunggu: bergiliran, tidak menahan kursi, dan selesai saat memesan', async () => {
  const x = await newTrip()
  const open = await close(x, 38)
  const [holder, first, second] = [await customer(), await customer(), await customer()]
  const wait = { tripId: x.tripId, fromSeq: 1, toSeq: 2, seats: 1 }
  assert.equal((await post(`${C}/waitlist`, first.token, wait)).rc, '3017', 'kursi masih ada')
  const held = await call(P, 'POST', `${C}/bookings`, {
    token: holder.token,
    key: key(),
    body: await order(x.tripId, open),
  })
  assert.equal(held.status, 201, held.raw)
  const mine = await post(`${C}/waitlist`, first.token, wait)
  assert.equal(mine.data.position, 1, mine.raw)
  assert.equal((await post(`${C}/waitlist`, first.token, wait)).rc, '3018')
  assert.equal((await post(`${C}/waitlist`, second.token, { ...wait, seats: 2 })).data.position, 2)
  assert.equal(await offerWaitlist(db), 0)
  await post(`${C}/bookings/${held.data.id}/cancel`, holder.token)
  assert.equal(
    await offerWaitlist(db),
    1,
    'dua kursi kosong: satu untuk giliran pertama, sisanya kurang untuk yang kedua',
  )
  const notice = (await get(`${C}/me/notifications`, first.token)).data
  assert.equal(notice.unread, 1)
  assert.equal(notice.items[0].link, `/waitlist/${mine.data.id}`)
  assert.equal((await get(`${C}/waitlist`, second.token)).data[0].status, 'WAITING')
  const bought = await call(P, 'POST', `${C}/bookings`, {
    token: first.token,
    key: key(),
    body: await order(x.tripId, [open[0]]),
  })
  assert.equal(bought.status, 201, bought.raw)
  assert.equal((await get(`${C}/waitlist`, first.token)).data[0].status, 'BOOKED')
  assert.equal(
    (await post(`${C}/waitlist/${mine.data.id}/cancel`, second.token)).rc,
    '1002',
    'milik orang lain',
  )
  const queued = (await get(`${C}/waitlist`, second.token)).data[0]
  assert.equal(
    (await post(`${C}/waitlist/${queued.id}/cancel`, second.token)).data.status,
    'CANCELLED',
  )
  assert.equal(
    (await post(`${C}/waitlist`, second.token, { ...wait, seats: 2 })).status,
    201,
    'boleh mendaftar lagi setelah batal',
  )
})

test('penumpang tersimpan: NIK terenkripsi, tersamar, hanya milik sendiri, dan dipakai saat memesan', async () => {
  const [me, other] = [await customer(), await customer()]
  const nik = '9'.repeat(12) + tag().slice(0, 4)
  const saved = await post(`${C}/me/passengers`, me.token, {
    name: 'Ibu Uji',
    title: 'ELDERLY_FEMALE',
    relation: 'Ibu',
    nik,
  })
  assert.equal(saved.data.nikMasked, `************${nik.slice(-4)}`, saved.raw)
  assert.ok(!saved.raw.includes(nik))
  const [row] = await q('SELECT nik_enc FROM iam.saved_passenger WHERE id = $1', [saved.data.id])
  assert.ok(!row.nik_enc.toString('latin1').includes(nik))
  assert.equal(
    (
      await put(`${C}/me/passengers/${saved.data.id}`, other.token, {
        name: 'X Y',
        title: 'ADULT_MALE',
      })
    ).rc,
    '1002',
  )
  const x = await newTrip()
  const seat = (await seats(x.tripId)).cells.find((s: any) => s.selectable).no
  const body = await order(x.tripId, [seat])
  const withSaved = { ...body, passengers: [{ ...pax(seat), savedId: saved.data.id }] }
  assert.equal(
    (await call(P, 'POST', `${C}/bookings`, { token: other.token, key: key(), body: withSaved }))
      .rc,
    '1001',
  )
  const ok = await call(P, 'POST', `${C}/bookings`, {
    token: me.token,
    key: key(),
    body: withSaved,
  })
  assert.equal(ok.data.tickets[0].nikMasked, `************${nik.slice(-4)}`, ok.raw)
  assert.equal(
    (await call(P, 'DELETE', `${C}/me/passengers/${saved.data.id}`, { token: me.token })).status,
    200,
  )
  assert.equal((await get(`${C}/me/passengers`, me.token)).data.items.length, 0)
})

test('pengaduan penumpang dan driver: admin diberi tahu, memproses, dan balasannya kembali', async () => {
  const [me, other, driver, admin, sby] = [
    await customer(),
    await customer(),
    await staffOf('driver1'),
    await staffOf('admin'),
    await staffOf('admin_jkt'),
  ]
  await post('/staff/v1/notifications/read', admin.token)
  const made = await post(`${C}/complaints`, me.token, {
    category: 'FACILITY',
    description: 'AC bus tidak dingin sejak berangkat',
  })
  assert.equal(made.status, 201, made.raw)
  const inbox = (await get('/staff/v1/notifications', admin.token)).data
  assert.equal(inbox.unread, 1)
  assert.equal(inbox.items[0].link, `/pengaduan/${made.data.id}`)
  assert.ok(
    !(await get('/staff/v1/notifications', driver.token)).data.items.some(
      (n: any) => n.kind === 'COMPLAINT',
    ),
    'driver tidak melihat pengaduan orang lain',
  )
  assert.ok((await get('/staff/v1/notifications', sby.token)).status === 200)
  const found = (
    await call(S, 'POST', '/staff/v1/complaints/search', {
      token: admin.token,
      body: { q: made.data.code },
    })
  ).data.items[0]
  assert.equal(found.source, 'APP')
  await post(`/staff/v1/complaints/${made.data.id}/messages`, admin.token, {
    body: 'Teknisi kami periksa hari ini',
  })
  const back = (await get(`${C}/complaints/${made.data.id}`, me.token)).data
  assert.equal(back.status, 'IN_PROGRESS')
  assert.equal(back.messages.at(-1).mine, false)
  assert.equal(
    (await get(`${C}/me/notifications`, me.token)).data.items[0].link,
    `/complaints/${made.data.id}`,
  )
  assert.equal((await get(`${C}/complaints/${made.data.id}`, other.token)).rc, '1002')
  await post(`${C}/complaints/${made.data.id}/messages`, me.token, {
    body: 'Terima kasih, ditunggu',
  })
  assert.equal(
    (await get('/staff/v1/notifications', admin.token)).data.items[0].title,
    'Balasan pelapor',
  )

  const field = await post('/staff/v1/field/complaints', driver.token, {
    category: 'OTHER',
    description: 'Kursi sopir perlu diganti segera',
  })
  assert.equal(field.status, 201, field.raw)
  assert.equal(
    (await get('/staff/v1/notifications', admin.token)).data.items[0].title,
    'Pengaduan baru dari driver',
  )
  await post(`/staff/v1/complaints/${field.data.id}/messages`, admin.token, {
    body: 'Dijadwalkan besok di pool',
  })
  assert.equal((await get('/staff/v1/notifications', driver.token)).data.items[0].kind, 'PERSONAL')
  assert.equal(
    (await get(`/staff/v1/field/complaints/${field.data.id}`, driver.token)).data.messages.length,
    1,
  )
})

test('sewa bus dari akun: admin menawar, pelanggan menerima', async () => {
  const [me, boss] = [await customer(), await staffOf('super_admin')]
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
  const body = {
    contactName: 'Panitia Uji',
    email: 'uji@demo.invalid',
    purpose: 'Wisata kantor',
    pickup: 'Gambir',
    destination: 'Bandung',
    pickupAt: day(5),
    returnAt: day(6),
    passengers: 80,
  }
  const made = await post(`${C}/charter/requests`, me.token, body)
  assert.equal(made.status, 201, made.raw)
  assert.equal(
    (await post(`${C}/charter/requests/${made.data.id}/accept`, me.token)).rc,
    '1007',
    'belum ada penawaran',
  )
  const quoted = await post(`/staff/v1/charter/requests/${made.data.id}/quotes`, boss.token, {
    lines: [{ label: 'Bus besar 2 hari', qty: 2, unitPrice: 5_000_000 }],
    deposit: 3_000_000,
    validUntil: day(3).slice(0, 10),
  })
  assert.equal(quoted.status, 201, quoted.raw)
  assert.equal(
    (await get(`${C}/charter/requests/${made.data.id}`, me.token)).data.quote,
    null,
    'belum disahkan',
  )
  await post(`/staff/v1/charter/quotes/${quoted.data.quotes[0].id}/decision`, boss.token, {
    approve: true,
  })
  const seen = (await get(`${C}/charter/requests/${made.data.id}`, me.token)).data
  assert.equal(seen.quote.total, 10_000_000)
  assert.equal(seen.canAccept, true)
  const taken = await post(`${C}/charter/requests/${made.data.id}/accept`, me.token)
  assert.equal(taken.data.status, 'ACCEPTED', taken.raw)
  assert.equal((await post(`${C}/charter/requests/${made.data.id}/accept`, me.token)).rc, '1007')
})

test('saran perjalanan: hanya dicatat bila setuju, mengenali kebiasaan tanggal, dan terhapus saat dimatikan', async () => {
  const x = await newTrip()
  const me = await customer()
  const search = (date: string) =>
    post(`${C}/insights/searches`, me.token, { from: x.from, to: x.to, date })
  const count = async () =>
    (await q('SELECT count(*)::int AS n FROM insight.event WHERE user_id = $1', [me.id]))[0].n
  await search('2027-02-01')
  assert.equal(await count(), 0, 'belum ditanya = tidak dicatat')
  await put(`${C}/me/preferences`, me.token, { personalize: true })
  for (const d of ['2027-02-01', '2027-03-01', '2027-03-01']) await search(d)
  assert.equal(await count(), 2, 'pencarian kembar tidak dihitung dua kali')
  const { items } = (await get(`${C}/recommendations`, me.token)).data
  const habit = items.find((i: any) => i.kind === 'HABIT')
  assert.equal(habit.fromId, x.from)
  assert.match(habit.reason, /tanggal 1$/)
  assert.match(habit.date, /-01$/)
  assert.ok(items.some((i: any) => i.kind === 'EXPLORE'))
  await put(`${C}/me/preferences`, me.token, { personalize: false })
  assert.equal(await count(), 0)
  assert.ok(
    (await get(`${C}/recommendations`, me.token)).data.items.every(
      (i: any) => i.kind === 'EXPLORE',
    ),
  )
})

test('WebSocket: izin sama dengan API, tiket sekali pakai, kursi dan pemberitahuan langsung terkirim', async () => {
  const x = await newTrip()
  const [me, admin, driver] = [await customer(), await staffOf('admin'), await staffOf('driver3')]
  await assert.rejects(open(S, '/staff/v1/ws'), /401/)
  await assert.rejects(open(P, '/public/v1/ws', { origin: 'https://jahat.invalid' }), /403/)
  await assert.rejects(
    open(P, '/public/v1/ws', { authorization: `Bearer ${'x'.repeat(43)}` }),
    /401/,
  )

  const guest = await open(P, '/public/v1/ws')
  const topic = `seats:${x.tripId}:1:2`
  guest.sub(topic, 'notifications', 'ngawur')
  assert.equal(await guest.next('denied', (d) => d === 'notifications'), 'notifications')
  await guest.next('denied', (d) => d === 'ngawur')
  const before = await guest.next(topic)
  const seat = before.cells.find((s: any) => s.selectable).no
  const t0 = Date.now()
  await call(P, 'POST', `${C}/bookings`, {
    token: me.token,
    key: key(),
    body: await order(x.tripId, [seat]),
  })
  await guest.next(topic, (d) => d.summary.free === before.summary.free - 1)
  assert.ok(
    Date.now() - t0 < 2_500,
    'kursi terambil terlihat segera, bukan menunggu giliran 15 detik',
  )

  const { ticket } = (await post('/staff/v1/ws-ticket', admin.token)).data
  const desk = await open(S, '/staff/v1/ws', {}, ['damri.v1', `ticket.${ticket}`])
  await assert.rejects(
    open(S, '/staff/v1/ws', {}, ['damri.v1', `ticket.${ticket}`]),
    /401/,
    'tiket hanya sekali',
  )
  desk.sub('notifications', 'fleet', 'positions')
  const unread = (await desk.next('notifications')).unread
  assert.ok((await desk.next('fleet')).items.length > 0)
  assert.ok((await desk.next('positions')).positions.length > 0)
  await post(`${C}/complaints`, me.token, {
    category: 'DELAY',
    description: 'Bus terlambat satu jam lebih',
  })
  await desk.next('notifications', (d) => d.unread === unread + 1)

  const crew = await open(S, '/staff/v1/ws', { authorization: `Bearer ${driver.token}` })
  crew.sub('fleet')
  await crew.next('denied')
  await q('UPDATE iam.session SET revoked_at = now() WHERE user_id = $1', [admin.id])
  assert.equal(await desk.closed, 4401, 'sesi dicabut langsung terputus')
  guest.ws.close()
  crew.ws.close()
})

test('ramai: 50 permintaan OTP bersamaan semuanya dilayani, tidak saling menunggu koneksi', async () => {
  const base = randomInt(1e6, 9e6)
  const ask = (i: number) =>
    call(P, 'POST', '/public/v1/auth/otp', { body: { phone: `+62815${base + i}` } })
  const t0 = Date.now()
  const all = await Promise.all(Array.from({ length: 50 }, (_, i) => ask(i)))
  assert.deepEqual([...new Set(all.map((r) => r.rc))], ['0000'])
  assert.ok(Date.now() - t0 < 4000, `${Date.now() - t0} ms`)
})

test('pencarian pintar: jumlah rute, halte terdekat, salah ketik, dan jalan keluar saat jadwal kosong', async () => {
  const x = await newTrip()
  const id = x.from.slice(6, -2)
  const find = async (query: Record<string, string>) => {
    const r = await call(P, 'GET', `/public/v1/search/places?${new URLSearchParams(query)}`)
    assert.equal(r.rc, '0000', r.raw)
    return r.data as { items: any[]; message: string | null }
  }
  await q(
    `INSERT INTO network.place (name, kind, weight, near_city, lat, lng) VALUES ($1, 'TOWN', 7, 'Uji', -6.4, 106.8), ($2, 'TOWN', 7, 'Uji', 7.5, 141)`,
    [`Kampung ${id}`, `Jauh ${id}`],
  )
  await new Promise((r) => setTimeout(r, 5_200)) // jaringan disimpan 5 detik

  const end = (await find({ q: `halte uji ${id} 2` })).items[0]
  assert.equal(end.id, x.to)
  assert.deepEqual([end.kind, end.routeCount, end.routeLabel], ['STOP', 1, '1 rute bus'])
  // halte tujuan tidak menaikkan penumpang, jadi diarahkan ke halte naik terdekat
  const start = (await find({ q: `halte uji ${id} 2`, side: 'from' })).items.find(
    (i) => i.name === `Halte Uji ${id} 2`,
  )
  assert.equal(start.kind, 'NEAR')
  assert.match(start.note, /^Naik di Halte Uji /)
  const linked = (await find({ q: '', other: x.from })).items
  assert.deepEqual(
    linked.map((i) => i.id),
    [x.to],
  )
  const near = (await find({ q: `kampung ${id}`, other: x.from })).items[0]
  assert.equal(near.kind, 'NEAR')
  assert.equal(near.id, x.to)
  assert.match(near.note, /^Turun di Halte Uji .* kurang dari 1 km$/)
  const far = (await find({ q: `jauh ${id}` })).items[0]
  assert.deepEqual([far.kind, far.id], ['NONE', null])
  const typo = await find({ q: `kampugn ${id}` })
  assert.equal(typo.message, 'Mungkin maksud Anda')
  assert.equal(typo.items[0].name, `Kampung ${id}`)
  for (const odd of ['%_', "';--", '\\', '((('])
    assert.ok(Array.isArray((await find({ q: odd })).items))
  assert.equal((await call(P, 'GET', '/public/v1/search/places?q=ban&other=<b>')).status, 400)

  const tripDay = localAt(600).slice(0, 10)
  const before = new Date(Date.parse(tripDay) - 2 * 86_400_000).toISOString().slice(0, 10)
  const path = (from: string, to: string, date: string) =>
    `/public/v1/trips?${new URLSearchParams({ from, to, date, passengers: '1' })}`
  const empty = await call(P, 'GET', path(x.from, x.to, before))
  assert.equal(empty.data.count, 0, empty.raw)
  assert.equal(empty.data.hints[0].fromId, x.from)
  assert.equal(empty.data.hints[0].sameDay, false)
  const real = await call(P, 'GET', path(x.from, x.to, empty.data.hints[0].date))
  assert.ok(real.data.count > 0, 'tanggal yang disarankan benar-benar punya bus')
  assert.deepEqual(real.data.hints, [])
  assert.deepEqual((await call(P, 'GET', path('S:TIDAKADA', x.to, before))).data.hints, [])
})
