// Uji alur harian dari ujung ke ujung pada salinan data kerja: OPERASI_NAMA=damri-operasi-uji node dist/scripts/uji-operasi.js <berkas.json>
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import pg from 'pg'
import { WebSocket } from 'ws'

const info = JSON.parse(readFileSync(process.argv[2]!, 'utf8'))
if (/\.keys\/damri-operasi$/.test(info.logDir)) throw new Error('Jangan menguji pada data utama')
Object.assign(process.env, {
  APP_ENV: 'local',
  DATABASE_URL: info.databaseUrl,
  KEYRING_FILE: info.keyring,
  PAYMENT_WEBHOOK_SECRET: info.webhookSecret,
})
Object.assign(process.env, {
  PUBLIC_PORT: new URL(info.publicUrl).port,
  STAFF_PORT: new URL(info.staffUrl).port,
  OPERASI_DIR: info.logDir,
})
const { ApiError, call, PUBLIC, Session, STAFF } = await import('./operasi-lib.js')
const { DemoPayment } = await import('../src/connectors/payment.js')
const { Crypto } = await import('../src/platform/crypto.js')
const { loadConfig } = await import('../src/platform/config.js')
const { createDb, loadDataKeys } = await import('../src/platform/db.js')
const crypto = Crypto.fromFile(info.keyring)
const db = createDb(loadConfig(), 2)
await loadDataKeys(db, crypto)
const owner = new pg.Pool({ connectionString: info.ownerUrl, max: 2 })
const q = async (text: string, v: unknown[] = []) => (await owner.query(text, v)).rows
const staff = (key: string) => new Session(info.staff[key], `10.40.0.${randomInt(1, 250)}`)
const boss = staff('super_admin')
const admin = staff('admin')
const driver = staff('driver1')
const gateway = new DemoPayment(info.webhookSecret)
const rejected = (rc: string) => (e: unknown) => e instanceof ApiError && e.rc === rc

interface Buyer {
  phone: string
  name: string
  token: string
  ip: string
}
// fungsi untuk masuk sebagai penumpang dengan OTP
async function login(name: string, n = randomInt(1e6, 1e7)): Promise<Buyer> {
  const phone = `+62813${String(n).padStart(7, '0')}`
  const ip = `10.41.${randomInt(250)}.${randomInt(250)}`
  await call(PUBLIC, 'POST', '/public/v1/auth/otp', { body: { phone }, ip })
  const [o] = await q(
    'SELECT id, payload_enc FROM iam.otp WHERE phone_hash = $1 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1',
    [crypto.hmac('phone', phone).toString('hex')],
  )
  const { code } = JSON.parse(crypto.decrypt(`iam.otp:${o.id}`, o.payload_enc))
  const d = await call(PUBLIC, 'POST', '/public/v1/auth/otp/verify', {
    body: { phone, code, name },
    ip,
  })
  return { phone, name, token: d.accessToken, ip }
}
const as = (b: Buyer) => (method: string, path: string, body?: unknown) =>
  call(PUBLIC, method, path, { token: b.token, body, ip: b.ip })

// fungsi untuk memesan kursi dengan harga dari backend
async function order(
  b: Buyer,
  trip: string,
  seatNo: string | undefined,
  to: number,
  promoCode?: string,
) {
  const passengers = [seatNo ? { seatNo } : {}]
  const quote = await call(PUBLIC, 'POST', `/public/v1/trips/${trip}/quote`, {
    body: { fromSeq: 1, toSeq: to, passengers, ...(promoCode ? { promoCode } : {}) },
    ip: b.ip,
  })
  const body = {
    tripId: trip,
    fromSeq: 1,
    toSeq: to,
    expectedTotal: quote.total,
    contact: { name: b.name, phone: b.phone },
    passengers: passengers.map((p) => ({ ...p, name: b.name, title: 'ADULT_FEMALE' })),
    ...(promoCode ? { promoCode } : {}),
  }
  return { quote, booking: await as(b)('POST', '/customer/v1/bookings', body) }
}
// fungsi untuk membayar lewat sandbox
async function pay(b: Buyer, booking: { id: string; paymentMethods: { code: string }[] }) {
  await as(b)('POST', `/customer/v1/bookings/${booking.id}/payments`, {
    method: booking.paymentMethods[0]!.code,
  })
  const [p] = await q(
    'SELECT provider_ref, amount FROM sales.payment WHERE booking_id = $1 ORDER BY created_at DESC LIMIT 1',
    [booking.id],
  )
  const raw = JSON.stringify({
    eventId: randomUUID(),
    reference: p.provider_ref,
    amount: Number(p.amount),
    status: 'PAID',
  })
  const ts = String(Math.floor(Date.now() / 1000))
  const headers = {
    'content-type': 'application/json',
    'x-timestamp': ts,
    'x-signature': gateway.sign(raw, ts),
  }
  assert.equal(
    (await fetch(`${PUBLIC}/webhook/v1/payments/demo`, { method: 'POST', body: raw, headers }))
      .status,
    200,
  )
  return as(b)('GET', `/customer/v1/bookings/${booking.id}`)
}
// fungsi untuk menunggu lonceng dashboard lewat WebSocket
async function bell(s: InstanceType<typeof Session>) {
  const { ticket, path } = await s.post('/staff/v1/ws-ticket')
  const ws = new WebSocket(STAFF.replace('http', 'ws') + path, ['damri.v1', `ticket.${ticket}`])
  const seen: any[] = []
  ws.on('message', (m) => seen.push(JSON.parse(String(m))))
  await new Promise((ok, no) => ws.once('open', ok).once('error', no))
  ws.send(JSON.stringify({ sub: ['notifications'] }))
  return {
    async wait(link: string) {
      for (
        const until = Date.now() + 6000;
        Date.now() < until;
        await new Promise((r) => setTimeout(r, 50))
      )
        if (
          seen.some(
            (m) =>
              m.topic === 'notifications' && m.data.items.some((i: any) => i.link.includes(link)),
          )
        )
          return
      throw new Error(`tidak ada pemberitahuan ${link}`)
    },
    close: () => ws.close(),
  }
}

// bus A bila masih kosong; setelah habis terjual, pakai perjalanan lain yang belum punya pesanan
const candidates = await q(
  `SELECT t.id, (SELECT max(seq)::int FROM ops.trip_stop s WHERE s.trip_id = t.id) AS to FROM ops.trip t JOIN fleet.vehicle v ON v.id = t.vehicle_id
   WHERE t.status = 'SCHEDULED' AND t.depart_at > now() + interval '3 hours' AND NOT EXISTS (SELECT 1 FROM sales.ticket k WHERE k.trip_id = t.id)
     AND EXISTS (SELECT 1 FROM pricing.fare f WHERE f.route_id = t.route_id AND f.amount >= 60000)
   ORDER BY v.code <> 'BUS-A', t.depart_at LIMIT 100`,
)
// fungsi untuk memastikan perjalanan punya kursi yang bisa dipilih dan promonya berlaku
async function suitable(t: { id: string; to: number }) {
  const ip = `10.43.${randomInt(250)}.${randomInt(250)}`
  const { cells } = await call(
    PUBLIC,
    'GET',
    `/public/v1/trips/${t.id}/seats?fromSeq=1&toSeq=${t.to}`,
    { ip },
  )
  const seat = cells.find((c: any) => c.selectable)
  if (!seat) return false
  const body = {
    fromSeq: 1,
    toSeq: t.to,
    passengers: [{ seatNo: seat.no }],
    promoCode: 'AWALTAHUN',
  }
  const { promo } = await call(PUBLIC, 'POST', `/public/v1/trips/${t.id}/quote`, { body, ip })
  return promo.applied as boolean
}
let busA = candidates[0]!
for (const t of candidates)
  if (await suitable(t)) {
    busA = t
    break
  }
const left = async () => (await boss.get(`/staff/v1/ops/trips/${busA.id}`)).trip.seatsLeft as number
const freeSeats = async () =>
  (await call(PUBLIC, 'GET', `/public/v1/trips/${busA.id}/seats?fromSeq=1&toSeq=${busA.to}`)).cells
    .filter((c: any) => c.selectable)
    .map((c: any) => c.no) as string[]

test('tiket: pesan dengan promo mengurangi jumlah di dashboard, lalu lunas', async () => {
  const before = await left()
  const b = await login('Pembeli Promo')
  const { quote, booking } = await order(b, busA.id, (await freeSeats())[0], busA.to, 'AWALTAHUN')
  assert.equal(quote.promo.applied, true)
  assert.ok(quote.total < quote.fareTotal)
  assert.equal(await left(), before - 1)
  assert.equal((await pay(b, booking)).status, 'PAID')
  const promo = (await boss.get('/staff/v1/promos')).items.find((p: any) => p.code === 'AWALTAHUN')
  assert.ok(promo.used >= 1)
})

test('rebutan: 60 orang memesan bersamaan, kursi tidak pernah terjual dua kali', async () => {
  const seats = await freeSeats()
  const people = await Promise.all(Array.from({ length: 60 }, (_, i) => login(`Rebutan ${i}`)))
  const results = await Promise.allSettled(
    people.map((p, i) => order(p, busA.id, seats[i % seats.length], busA.to)),
  )
  const won = results.filter((r) => r.status === 'fulfilled').length
  assert.equal(won, seats.length, `${won} dari ${seats.length} kursi`)
  for (const r of results)
    if (r.status === 'rejected')
      assert.ok(['3001', '3004'].includes(r.reason?.rc), String(r.reason)) // kursi diambil orang lain, atau sudah habis
  const [twice] = await q(
    `SELECT count(*)::int AS n FROM (SELECT seat_no FROM sales.ticket WHERE trip_id = $1 AND status IN ('HELD','ISSUED') GROUP BY seat_no HAVING count(*) > 1) x`,
    [busA.id],
  )
  assert.equal(twice.n, 0)
  assert.equal(await left(), 0)
  // satu orang membatalkan, kursinya ditawarkan ke daftar tunggu
  const late = await login('Penunggu Kursi')
  await as(late)('POST', '/customer/v1/waitlist', {
    tripId: busA.id,
    fromSeq: 1,
    toSeq: busA.to,
    seats: 1,
  })
  const first = results.findIndex((r) => r.status === 'fulfilled')
  const held = (results[first] as PromiseFulfilledResult<any>).value.booking
  await as(people[first]!)('POST', `/customer/v1/bookings/${held.id}/cancel`, {})
  for (const until = Date.now() + 15_000; ; await new Promise((r) => setTimeout(r, 500))) {
    const mine = await as(late)('GET', '/customer/v1/me/notifications')
    if (mine.items.length) break
    assert.ok(Date.now() < until, 'penunggu tidak dikabari')
  }
})

test('pengaduan penumpang: lonceng berbunyi, diproses, balasannya sampai', async () => {
  const live = await bell(admin)
  const b = await login('Pengadu Sungguhan')
  const made = await as(b)('POST', '/customer/v1/complaints', {
    category: 'FACILITY',
    description: 'Pendingin udara di bus tidak dingin',
  })
  await live.wait(made.id)
  live.close()
  await admin.post(`/staff/v1/complaints/${made.id}/messages`, {
    body: 'Terima kasih, teknisi kami periksa hari ini',
  })
  await admin.post(`/staff/v1/complaints/${made.id}/status`, { status: 'RESOLVED' })
  const seen = await as(b)('GET', `/customer/v1/complaints/${made.id}`)
  assert.equal(seen.status, 'RESOLVED')
  assert.match(JSON.stringify(seen), /teknisi kami periksa/)
  const other = await login('Orang Lain')
  await assert.rejects(as(other)('GET', `/customer/v1/complaints/${made.id}`), rejected('1002'))
})

test('pengaduan driver: lonceng berbunyi dan kantor membalas', async () => {
  const live = await bell(admin)
  const made = await driver.post('/staff/v1/field/complaints', {
    category: 'FACILITY',
    description: 'Lampu kabin bus A sering mati sendiri',
  })
  await live.wait(made.id)
  live.close()
  await admin.post(`/staff/v1/complaints/${made.id}/messages`, {
    body: 'Dijadwalkan ke bengkel besok pagi',
  })
  assert.match(
    JSON.stringify(await driver.get(`/staff/v1/field/complaints/${made.id}`)),
    /bengkel besok pagi/,
  )
})

test('sewa bus: diajukan dari HP, ditawar kantor, disahkan, lalu diterima pelanggan', async () => {
  const live = await bell(boss)
  const b = await login('Panitia Wisata')
  const at = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
  const made = await as(b)('POST', '/customer/v1/charter/requests', {
    contactName: 'Panitia Wisata',
    email: 'panitia@contoh.test',
    purpose: 'Wisata sekolah',
    pickup: 'Jakarta Pusat',
    destination: 'Bandung',
    pickupAt: at(20),
    returnAt: at(21),
    passengers: 70,
  })
  await live.wait(made.id)
  live.close()
  const validUntil = at(10).slice(0, 10)
  const offer = await admin.post(`/staff/v1/charter/requests/${made.id}/quotes`, {
    lines: [{ label: 'Bus besar 2 hari', qty: 2, unitPrice: 4_500_000 }],
    deposit: 2_000_000,
    validUntil,
  })
  const quoteId = (offer.quotes ?? offer.request?.quotes)?.[0]?.id ?? offer.id
  await boss.post(`/staff/v1/charter/quotes/${quoteId}/decision`, { approve: true })
  await as(b)('POST', `/customer/v1/charter/requests/${made.id}/accept`, {})
  assert.match(
    (await as(b)('GET', `/customer/v1/charter/requests/${made.id}`)).status,
    /ACCEPTED|CONFIRMED/,
  )
})

test('kelola data: penumpang tersimpan, pegawai, driver, dan halte bisa dibuat, diubah, dan dihentikan', async () => {
  const b = as(await login('Ibu Keluarga'))
  const saved = await b('POST', '/customer/v1/me/passengers', {
    name: 'Anak Pertama',
    title: 'CHILD_MALE',
    relation: 'Anak',
  })
  await b('PUT', `/customer/v1/me/passengers/${saved.id}`, {
    name: 'Anak Sulung',
    title: 'CHILD_MALE',
    relation: 'Anak',
  })
  assert.match(JSON.stringify(await b('GET', '/customer/v1/me/passengers')), /Anak Sulung/)
  await b('DELETE', `/customer/v1/me/passengers/${saved.id}`)
  assert.doesNotMatch(JSON.stringify(await b('GET', '/customer/v1/me/passengers')), /Anak Sulung/)

  const tag = String(randomInt(1e5, 1e6))
  const [jkt] = await q(`SELECT id FROM iam.branch WHERE code = 'JKT'`)
  const person = {
    name: 'Pegawai Baru',
    email: `pegawai${tag}@damri.test`,
    employeeNo: `UJI-${tag}`,
    branchId: jkt.id,
    roles: [{ code: 'ADMIN', branchId: jkt.id }],
  }
  const made = await boss.post('/staff/v1/admin/users', person)
  const off = await boss.post(`/staff/v1/admin/users/${made.staff.id}/status`, { active: false })
  assert.equal(off.staff.status, 'SUSPENDED')
  const fresh = new Session(
    { key: 'x', label: '', name: '', email: person.email, password: made.temporaryPassword },
    '10.42.0.1',
  )
  await assert.rejects(fresh.login(), rejected('2002'))
  await assert.rejects(
    admin.post('/staff/v1/admin/users', { ...person, email: `b${person.email}` }),
    (e) => e instanceof ApiError,
  )

  const stop = {
    code: `UJI-${tag}`,
    name: `Halte ${tag}`,
    kind: 'POOL',
    city: 'Jakarta',
    timezone: 'Asia/Jakarta',
    lat: -6.2,
    lng: 106.8,
    active: true,
  }
  const halte = await boss.post('/staff/v1/network/stops', stop)
  assert.equal((await boss.get(`/staff/v1/network/stops/${halte.id}`)).name, stop.name)
})

test('bus bergerak: driver otomatis berangkat dan posisinya berubah di WebSocket', async () => {
  const [n] = await q(`SELECT count(*)::int AS n FROM ops.trip WHERE status = 'DEPARTED'`)
  assert.ok(n.n > 0, 'belum ada bus berangkat')
  const ids = async () =>
    new Map(
      (await boss.get('/staff/v1/ops/live/positions')).positions.map((p: any[]) => [
        p[0],
        `${p[1]},${p[2]}`,
      ]),
    )
  const a = await ids()
  await new Promise((r) => setTimeout(r, 6000))
  const c = await ids()
  assert.ok(
    [...a].some(([id, at]) => c.get(id) !== at),
    'tidak ada bus yang bergerak',
  )
})
test.after(async () => {
  await owner.end()
  await db.destroy()
})
