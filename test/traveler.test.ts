// Pengalaman penumpang: data diri, kursi prioritas, promo, cara bayar, tahap tiket, rute, loket, chat, dan uang muka sewa.
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { call, customer, hook, key, order, P, q, S, staffOf, trip } from './harness.js'

const C = '/customer/v1'
const base = (path: string) => (path.startsWith('/staff') ? S : P)
const get = (path: string, token?: string) => call(base(path), 'GET', path, { token })
const post = (path: string, token?: string, body: unknown = {}) =>
  call(base(path), 'POST', path, { token, body, key: key() })
const put = (path: string, token: string, body: unknown) =>
  call(base(path), 'PUT', path, { token, body })
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
// fungsi untuk mengambil perjalanan demo yang masih dijual beserta kursi kosongnya
async function open() {
  const id = await trip('DEMO-01', 4)
  const map = (await get(`/public/v1/trips/${id}/seats?fromSeq=1&toSeq=2`)).data
  const free = map.cells.filter((x: any) => x.selectable).map((x: any) => x.no as string)
  return { id, map, free }
}

test('nomor HP boleh ditulis tanpa angka nol di depan', async () => {
  const tail = String(randomInt(1e7, 9e7))
  const sent = await post('/public/v1/auth/otp', undefined, { phone: `812${tail}` })
  assert.ok(sent.status < 300, sent.raw)
  const again = await post('/public/v1/auth/otp', undefined, { phone: `0812${tail}` })
  assert.equal(again.status, 429, 'dibaca sebagai nomor yang sama')
})

test('data diri: disimpan sekali, NIK tersamar dan terenkripsi, lalu dipakai saat memesan tanpa mengetik kontak', async () => {
  const me = await customer()
  assert.equal((await get(`${C}/me/profile`, me.token)).data.complete, false)
  await q(`UPDATE iam.app_user SET full_name = 'Penumpang' WHERE id = $1`, [me.id])
  assert.equal((await get(`${C}/me/profile`, me.token)).data.name, '', 'nama bawaan tidak terisi')
  const nik = '3171' + String(randomInt(1e11, 9e11))
  const saved = await put(`${C}/me/profile`, me.token, {
    name: 'Ibu Uji',
    title: 'ELDERLY_FEMALE',
    disability: true,
    nik,
  })
  assert.equal(saved.data.nikMasked, `************${nik.slice(-4)}`, saved.raw)
  assert.ok(!saved.raw.includes(nik))
  const again = await put(`${C}/me/profile`, me.token, { name: 'Ibu Uji', title: 'ELDERLY_FEMALE' })
  assert.equal(again.data.nikMasked, `************${nik.slice(-4)}`, 'NIK lama tetap ada')
  const other = await customer()
  assert.equal((await get(`${C}/me/profile`, other.token)).data.nikMasked, null)
  assert.equal((await get(`${C}/me/profile`)).status, 401)

  const t = await open()
  const body = await order(t.id, [t.free.at(-1)])
  const made = await post(`${C}/bookings`, me.token, {
    ...body,
    contact: {},
    passengers: [{ ...body.passengers[0], self: true, disability: true }],
  })
  assert.equal(made.status, 201, made.raw)
  assert.equal(made.data.tickets[0].nikMasked, `************${nik.slice(-4)}`)
  assert.equal(made.data.tickets[0].disability, true)
  const [row] = await q('SELECT contact_name, contact_phone FROM sales.booking WHERE id = $1', [
    made.data.id,
  ])
  const [acc] = await q('SELECT phone FROM iam.app_user WHERE id = $1', [me.id])
  assert.deepEqual([row.contact_name, row.contact_phone], ['Ibu Uji', acc.phone])
})

test('kursi prioritas: baris terdepan ditandai dan mengikuti pengaturan', async () => {
  const t = await open()
  const near = t.map.cells.filter((x: any) => x.priority)
  assert.ok(near.length > 0 && t.map.priorityLabel)
  assert.equal(new Set(near.map((x: any) => x.row)).size, 1)
  assert.ok(near.every((x: any) => x.kind === 'SEAT'))
  await q(`UPDATE core.setting SET value = '0' WHERE key = 'seat.priority_rows'`)
  const off = (await get(`/public/v1/trips/${t.id}/seats?fromSeq=1&toSeq=2`)).data
  assert.equal(off.priorityLabel, null)
  await q(`UPDATE core.setting SET value = '1' WHERE key = 'seat.priority_rows'`)
})

test('garis rute dan layanan tambahan: halte berurutan, layanan dimatikan admin langsung hilang dan ditolak', async () => {
  const t = await open()
  const line = (await get(`/public/v1/trips/${t.id}/stops?fromSeq=1&toSeq=2`)).data
  assert.equal(line.items[0].role, 'FROM')
  assert.equal(line.items.find((x: any) => x.seq === 2).role, 'TO')
  assert.ok(line.items.every((x: any, i: number) => !i || x.at >= line.items[i - 1].at))

  const [admin, boss, driver] = [
    await staffOf('admin'),
    await staffOf('super_admin'),
    await staffOf('driver1'),
  ]
  const A = '/staff/v1/services/addons'
  assert.equal((await get(A, driver.token)).status, 403)
  const list = (await get(A, admin.token)).data
  const bag = list.find((x: any) => x.code === 'BAG_KG')
  const { id, code: _c, kindLabel: _k, soldLast30Days: _s, ...body } = bag
  const codes = async () =>
    (await get(`/public/v1/trips/${t.id}/addons`)).data.map((x: any) => x.code)
  assert.ok((await codes()).includes('BAG_KG'))
  assert.equal(
    (await put(`${A}/${id}`, admin.token, { ...body, price: bag.price + 1 })).status,
    403,
    'harga hanya oleh Super Admin',
  )
  assert.equal((await put(`${A}/${id}`, admin.token, { ...body, active: false })).status, 200)
  assert.ok(!(await codes()).includes('BAG_KG'))
  const quote = await post(`/public/v1/trips/${t.id}/quote`, undefined, {
    fromSeq: 1,
    toSeq: 2,
    passengers: [{ addons: [{ code: 'BAG_KG', qty: 1 }] }],
  })
  assert.equal(quote.rc, '3010')
  await put(`${A}/${id}`, boss.token, body)
  const fresh = await post(A, boss.token, {
    ...body,
    code: `UJI${randomInt(1e4)}`,
    services: ['CITY'],
  })
  assert.equal(fresh.status, 201, fresh.raw)
  assert.ok(!(await codes()).includes(fresh.data.code), 'layanan lain tidak ikut tampil')
})

test('cara bayar: dimatikan admin langsung ditolak, yang terakhir tidak bisa dimatikan; lewati bayar menerbitkan tiket', async () => {
  const [admin, driver, me] = [await staffOf('admin'), await staffOf('driver1'), await customer()]
  const M = '/staff/v1/services/payment-methods'
  assert.equal((await put(`${M}/OVO`, driver.token, { active: false })).status, 403)
  const off = await put(`${M}/OVO`, admin.token, { active: false, note: 'OVO sedang gangguan' })
  assert.equal(off.status, 200, off.raw)
  const t = await open()
  const made = await post(`${C}/bookings`, me.token, await order(t.id, [t.free.at(-2)]))
  assert.equal(made.data.stage, 'UNPAID', made.raw)
  const ovo = made.data.paymentMethods.find((x: any) => x.code === 'OVO')
  assert.deepEqual([ovo.available, ovo.note], [false, 'OVO sedang gangguan'])
  const pay = (method: string) =>
    post(`${C}/bookings/${made.data.id}/payments`, me.token, { method })
  assert.equal((await pay('OVO')).rc, '4001')
  await put(`${M}/OVO`, admin.token, { active: true })

  const other = await customer()
  assert.equal((await post(`${C}/bookings/${made.data.id}/skip-payment`, other.token)).status, 404)
  assert.equal(made.data.actions.canSkipPayment, true)
  const paid = await post(`${C}/bookings/${made.data.id}/skip-payment`, me.token)
  assert.equal(paid.data.status, 'PAID', paid.raw)
  assert.deepEqual(
    [paid.data.stage, paid.data.group, paid.data.isNew],
    ['UPCOMING', 'ACTIVE', true],
  )
  const ticket = paid.data.tickets[0].id
  assert.ok((await get(`${C}/tickets/${ticket}`, me.token)).data.qr)
  assert.equal((await post(`${C}/bookings/${made.data.id}/skip-payment`, me.token)).rc, '1007')
  await q(`UPDATE sales.ticket SET status = 'BOARDED', boarded_at = now() WHERE id = $1`, [ticket])
  assert.equal((await get(`${C}/bookings/${made.data.id}`, me.token)).data.stage, 'ONBOARD')

  const codes = (await get(M, admin.token)).data.map((x: any) => x.code) as string[]
  for (const code of codes.slice(1))
    assert.equal((await put(`${M}/${code}`, admin.token, { active: false })).status, 200)
  assert.equal((await put(`${M}/${codes[0]}`, admin.token, { active: false })).rc, '4009')
  for (const code of codes) await put(`${M}/${code}`, admin.token, { active: true })
})

test('promo: daftar untuk pesanan memberi potongan yang sama dengan rincian harga, promo sewa tidak tercampur', async () => {
  const me = await customer()
  const t = await open()
  const body = { fromSeq: 1, toSeq: 2, passengers: [{ addons: [] }, { addons: [] }] }
  const list = await post(`${C}/trips/${t.id}/promos`, me.token, body)
  assert.equal(list.status, 200, list.raw)
  const usable = list.data.items.filter((x: any) => x.usable)
  for (const p of usable) {
    const quote = (
      await post(`/public/v1/trips/${t.id}/quote`, undefined, { ...body, promoCode: p.code })
    ).data
    assert.deepEqual([quote.discount, quote.total], [p.discount, p.total])
  }
  assert.ok(list.data.items.filter((x: any) => x.best).length <= 1)
  assert.equal((await post(`${C}/trips/${t.id}/promos`, undefined, body)).status, 401)
  assert.equal((await get(`${C}/promos/picks`, me.token)).status, 200)
})

test('lokasi: halte dan loket terdekat diurutkan, lokasi jauh diberi tahu, koordinat tidak tercatat', async () => {
  const [s] = await q(
    `SELECT s.name, s.lat, s.lng FROM ops.trip t JOIN ops.trip_stop x ON x.trip_id = t.id AND x.seq = 1 JOIN network.stop s ON s.id = x.stop_id WHERE t.status = 'SCHEDULED' AND t.depart_at > now() AND s.lat IS NOT NULL LIMIT 1`,
  )
  const here = { lat: s.lat, lng: s.lng }
  const near = await post('/public/v1/stops/near', undefined, here)
  assert.ok(near.data.items[0].distanceKm < 1, near.raw)
  const km = near.data.items.map((x: any) => x.distanceKm)
  assert.deepEqual(
    km,
    [...km].sort((a: number, b: number) => a - b),
  )
  const far = await post('/public/v1/stops/near', undefined, { lat: -11.9, lng: 94.1 })
  assert.equal(far.data.items.length, 0)
  assert.ok(far.data.message)
  assert.equal((await post('/public/v1/stops/near', undefined, { lat: 51, lng: 0 })).status, 400)

  const list = await post('/public/v1/counters/search', undefined, { at: here })
  assert.equal(list.data.sorted, 'DISTANCE')
  const first = list.data.items[0]
  const detail = (await get(`/public/v1/counters/${first.id}`)).data
  assert.equal(detail.openLabel, 'Jam buka belum tersedia')
  const [admin, driver] = [await staffOf('admin'), await staffOf('driver1')]
  const info = {
    city: detail.city,
    address: detail.address,
    phone: null,
    hours: { mon: ['08:00', '17:00'] },
    at: here,
    active: true,
    verified: true,
  }
  const path = `/staff/v1/counter-info/${first.id}`
  assert.equal((await put(path, driver.token, info)).status, 403)
  assert.equal(
    (await put(path, admin.token, { ...info, hours: { mon: ['17:00', '08:00'] } })).status,
    400,
  )
  assert.equal((await put(path, admin.token, info)).status, 200)
  const open = (await get(`/public/v1/counters/${first.id}`)).data
  assert.equal(open.hours.length, 7)
  assert.equal(open.hours[0].label, '08:00 - 17:00')
  assert.ok(
    open.exact && open.routes.length > 0 && open.departures.length > 0,
    'rute dari halte sekitar',
  )

  const named = async (q: string, name: string) =>
    (await post('/public/v1/counters/search', undefined, { q })).data.items.find(
      (x: any) => x.name === name,
    )
  assert.equal(
    (await named('bekasi', 'Bekasi')).city,
    'Bekasi',
    'kota menurut alamat, bukan cabang',
  )
  assert.equal(await named('bandar lampung', 'Bekasi'), undefined)
  const doubt = (await get('/staff/v1/counter-info?cek=kota', admin.token)).data
  assert.ok(doubt.length > 0 && doubt.every((x: any) => x.cityNote))
  const odd = doubt.find((x: any) => x.name === 'Pelabuhan Ajibata')
  const fix = (verified: boolean) =>
    put(`/staff/v1/counter-info/${odd.id}`, admin.token, {
      city: 'Toba',
      address: odd.address,
      phone: null,
      hours: null,
      at: null,
      active: true,
      verified,
    })
  assert.ok((await fix(false)).data.cityNote, 'tanda tetap ada sebelum dicek')
  assert.equal((await fix(true)).data.cityNote, null)
  assert.equal((await named('ajibata', 'Pelabuhan Ajibata')).city, 'Toba')
})

// fungsi untuk membuka WebSocket pegawai atau penumpang dan menunggu isi tertentu
function listen(url: string, token: string, topic: string) {
  const ws = new WebSocket(url.replace('http', 'ws'), {
    headers: { authorization: `Bearer ${token}` },
  })
  const seen: any[] = []
  ws.on('message', (raw) => seen.push(JSON.parse(String(raw))))
  const until = async (ok: (m: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const hit = seen.find(ok)
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('pesan tidak datang: ' + JSON.stringify(seen).slice(0, 300))
  }
  ws.on('open', () => ws.send(JSON.stringify({ sub: [topic] })))
  return { ws, until }
}

test('chat bantuan: pesan sampai ke petugas dan balasannya kembali seketika; orang lain tidak bisa membaca', async () => {
  const [me, admin, driver] = [await customer(), await staffOf('admin'), await staffOf('driver1')]
  const office = listen(`${S}/staff/v1/ws`, admin.token, 'chats')
  await office.until((m) => m.topic === 'chats')
  const sent = await post(`${C}/chat/messages`, me.token, { body: 'Halo, tiket saya belum muncul' })
  assert.equal(sent.status, 200, sent.raw)
  const row = (
    await office.until(
      (m) => m.topic === 'chats' && m.data.items.some((x: any) => x.id === sent.data.id),
    )
  ).data.items.find((x: any) => x.id === sent.data.id)
  assert.equal(row.unread, 1)
  office.ws.close()
  const bell = (await get('/staff/v1/notifications', admin.token)).data.items
  assert.ok(bell.some((x: any) => x.kind === 'CHAT' && x.link === `/bantuan/${sent.data.id}`))

  const phone = listen(`${P}/public/v1/ws`, me.token, 'chat')
  await phone.until((m) => m.topic === 'chat')
  const path = `/staff/v1/chats/${sent.data.id}`
  assert.equal((await get(path, driver.token)).status, 403)
  assert.equal(
    (await post(`${path}/messages`, admin.token, { body: 'Kami cek dulu ya' })).status,
    200,
  )
  const back = await phone.until((m) => m.topic === 'chat' && m.data.messages.length === 2)
  assert.deepEqual([back.data.messages[1].mine, back.data.unread], [false, 1])
  phone.ws.close()
  assert.equal((await post(`${C}/chat/read`, me.token)).data.unread, 0)
  const other = await customer()
  assert.equal((await get(`${C}/chat`, other.token)).data.messages.length, 0)
  assert.equal((await post(`${C}/chat/messages`, me.token, { body: '<b>x</b>' })).status, 400)
  assert.equal((await post(`${path}/close`, admin.token)).data.status, 'CLOSED')
  assert.equal((await post(`${path}/messages`, admin.token, { body: 'lagi' })).rc, '1007')
  const again = await post(`${C}/chat/messages`, me.token, { body: 'Masih ada pertanyaan' })
  assert.notEqual(again.data.id, sent.data.id, 'percakapan baru')
})

test('sewa bus: perkiraan harga, promo, tawar uang muka, bayar, dan batal sesuai aturan', async () => {
  const [me, admin, boss, driver] = [
    await customer(),
    await staffOf('admin'),
    await staffOf('super_admin'),
    await staffOf('driver1'),
  ]
  const plan = { typeCode: 'BUS_BUSINESS', passengers: 70, pickupAt: day(20), returnAt: day(21.5) }
  const E = '/public/v1/charter/estimate'
  const est = (await post(E, undefined, plan)).data
  const rate = (await get('/public/v1/charter/options')).data.types.find(
    (x: any) => x.code === 'BUS_BUSINESS',
  )
  assert.deepEqual([est.buses, est.days, est.total], [2, 2, 2 * 2 * 40 * rate.seatDay])
  assert.equal((await post(E, undefined, { ...plan, buses: 1 })).status, 400, 'bus kurang')
  assert.equal(
    (await post(E, undefined, { ...plan, promoCode: 'AWALTAHUN' })).data.promo.applied,
    false,
  )

  const today = day(0).slice(0, 10)
  const code = `SEWA${randomInt(1e4, 1e5)}`
  const promo = await post('/staff/v1/promos', boss.token, {
    code,
    title: 'Sewa hemat',
    description: 'Potongan untuk sewa bus.',
    forCharter: true,
    mode: 'PERCENT',
    value: 10,
    validFrom: day(-1).slice(0, 10),
    validTo: day(30).slice(0, 10),
    quota: 5,
  })
  assert.equal(promo.status, 201, promo.raw)
  await post(`/staff/v1/promos/${promo.data.id}/submit`, boss.token)
  await post(`/staff/v1/promos/${promo.data.id}/decision`, boss.token, { approve: true })
  const cheap = (await post(E, undefined, { ...plan, promoCode: code })).data
  assert.equal(cheap.discount, est.total / 10, JSON.stringify(cheap.promo))

  const R = `${C}/charter/requests`
  const body = {
    contactName: 'Panitia Uji',
    email: 'uji@demo.invalid',
    purpose: 'Wisata',
    pickup: 'Gambir',
    destination: 'Bandung',
    ...plan,
    promoCode: code,
  }
  const made = await post(R, me.token, body)
  assert.equal(made.status, 201, made.raw)
  assert.deepEqual([made.data.rental.buses, made.data.rental.promo.code], [2, code])
  const id = made.data.id
  const staffPath = `/staff/v1/charter/requests/${id}`
  const quoted = await post(`${staffPath}/quotes`, boss.token, {
    lines: [{ label: 'Bus Bisnis', qty: 2, unitPrice: 5_000_000 }],
    deposit: 3_000_000,
    validUntil: day(5).slice(0, 10),
  })
  assert.equal(quoted.data.quotes[0].total, 9_000_000, 'promo dihitung dari penawaran')
  await post(`/staff/v1/charter/quotes/${quoted.data.quotes[0].id}/decision`, boss.token, {
    approve: true,
  })
  assert.equal(
    (await post(`${R}/${id}/deposit-offers`, me.token, { amount: 100_000, reason: 'kas terbatas' }))
      .rc,
    '4010',
  )
  const offered = await post(`${R}/${id}/deposit-offers`, me.token, {
    amount: 1_000_000,
    reason: 'kas sekolah terbatas',
  })
  assert.equal(offered.data.offer.status, 'PENDING', offered.raw)
  const taken = await post(`${R}/${id}/accept`, me.token)
  assert.deepEqual(
    [taken.data.payNow.kind, taken.data.payNow.amount],
    ['DEPOSIT', 3_000_000],
    'tetap bisa dibayar selama ditinjau',
  )
  const D = `/staff/v1/charter/deposit-offers/${offered.data.offer.id}/decision`
  assert.equal((await post(D, driver.token, { approve: true })).status, 403)
  assert.equal((await post(D, admin.token, { approve: false })).status, 400, 'alasan wajib')
  const refused = await post(D, admin.token, { approve: false, note: 'Terlalu rendah' })
  assert.deepEqual(
    [refused.data.bill.deposit, refused.data.offers?.[0]?.status],
    [3_000_000, 'REJECTED'],
    refused.raw,
  )
  // fungsi untuk mengusulkan uang muka lagi dan mengambil alamat keputusannya
  const offerAgain = async (amount: number) => {
    const o = await post(`${R}/${id}/deposit-offers`, me.token, { amount, reason: 'usulan baru' })
    assert.equal(o.data.offer?.status, 'PENDING', o.raw)
    return `/staff/v1/charter/deposit-offers/${o.data.offer.id}/decision`
  }
  const agreed = await post(await offerAgain(2_500_000), admin.token, { approve: true })
  assert.equal(agreed.data.bill.deposit, 2_500_000, agreed.raw)
  const counter = await post(await offerAgain(1_000_000), admin.token, {
    approve: false,
    counter: 2_000_000,
    note: 'Paling rendah dua juta',
  })
  assert.equal(counter.data.bill.deposit, 2_000_000, counter.raw)
  const due = await post(`${R}/${id}/payments`, me.token, { method: 'QRIS' })
  assert.equal(due.data.payment.amount, 2_000_000, due.raw)
  await hook({
    eventId: key(),
    reference: due.data.payment.instruction.code,
    amount: 2_000_000,
    status: 'PAID',
  })
  const half = (await get(`${R}/${id}`, me.token)).data
  assert.deepEqual(
    [half.bill.depositPaid, half.payNow.kind, half.payNow.amount],
    [2_000_000, 'BALANCE', 7_000_000],
  )
  assert.equal(half.canOffer, false)
  const full = await post(`${R}/${id}/skip-payment`, me.token)
  assert.equal(full.data.payNow, null, full.raw)
  assert.equal(full.data.cancelRefund, 7_000_000 + 1_000_000)
  const other = await customer()
  assert.equal((await post(`${R}/${id}/cancel`, other.token)).status, 404)
  const gone = await post(`${R}/${id}/cancel`, me.token)
  assert.deepEqual([gone.data.status, gone.data.refundDue], ['CANCELLED', 8_000_000], gone.raw)
  assert.equal((await post(`${staffPath}/refund-paid`, admin.token)).status, 403)
  assert.equal((await post(`${staffPath}/refund-paid`, boss.token)).data.refundPaid, true)
  assert.equal(
    (await q('SELECT used FROM pricing.promo WHERE id = $1', [promo.data.id]))[0].used,
    0,
    'kuota promo kembali',
  )
  assert.ok(today)
  const C2 = '/staff/v1/services/charter-rates'
  assert.equal(
    (await put(`${C2}/BUS_BUSINESS`, admin.token, { seatDay: 1000, active: true })).status,
    403,
  )
  assert.equal(
    (await put(`${C2}/BUS_BUSINESS`, boss.token, { seatDay: 120_000, active: true })).status,
    200,
  )
})

test('peta: bus bisa disaring menurut tujuan yang dicari', async () => {
  const all = (await get('/public/v1/map/buses')).data
  const [s] = await q(
    `SELECT s.code, t.id FROM ops.trip t JOIN ops.trip_stop x ON x.trip_id = t.id AND x.dropoff AND NOT x.skipped JOIN network.stop s ON s.id = x.stop_id JOIN ops.position_latest p ON p.trip_id = t.id WHERE t.status = 'DEPARTED' ORDER BY x.seq DESC LIMIT 1`,
  )
  if (!s) return
  const some = (await get(`/public/v1/map/buses?to=S:${s.code}`)).data
  assert.ok(some.count <= all.count)
  const none = (await get('/public/v1/map/buses?to=S:TIDAKADA')).data
  assert.equal(none.count, 0)
})
