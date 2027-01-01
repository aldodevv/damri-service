import assert from 'node:assert/strict'
import { createHash, createPublicKey, randomInt, randomUUID, verify } from 'node:crypto'
import { test } from 'node:test'
import pg from 'pg'
import { drainOutbox, expireBookings, sealAudit, verifyAudit } from '../src/jobs.js'
import { newToken, totp, totpStep } from '../src/platform/crypto.js'
import {
  call,
  config,
  crypto,
  customer,
  db,
  hook,
  key,
  logs,
  order,
  P,
  pax,
  q,
  S,
  staffOf,
  trip,
} from './harness.js'

test('rute publik dan privat terpisah', async () => {
  assert.equal((await call(P, 'GET', '/public/v1/health')).status, 200)
  assert.equal(
    (await call(P, 'GET', '/staff/v1/me')).status,
    404,
    'rute pegawai tidak ada di port publik',
  )
  assert.equal((await call(S, 'GET', '/public/v1/health')).status, 404)
  assert.equal((await call(S, 'GET', '/customer/v1/me')).status, 404)
  for (const p of ['/customer/v1/me', '/customer/v1/bookings'])
    assert.equal((await call(P, 'GET', p)).rc, '2001')
  const c = await customer(),
    s = await staffOf('admin')
  assert.equal((await call(P, 'GET', '/customer/v1/me', { token: c.token })).status, 200)
  assert.equal(
    (await call(S, 'GET', '/staff/v1/me', { token: c.token })).rc,
    '2001',
    'token penumpang di port pegawai',
  )
  assert.equal(
    (await call(P, 'GET', '/customer/v1/me', { token: s.token })).rc,
    '2001',
    'token pegawai di port publik',
  )
})

test('kesalahan apa pun keluar sebagai RC singkat', async () => {
  assert.equal((await call(P, 'GET', '/tidak-ada')).rc, '1002')
  assert.equal((await call(P, 'POST', '/public/v1/auth/otp', { raw: '{rusak' })).rc, '1001')
  assert.equal(
    (
      await call(P, 'POST', '/public/v1/auth/otp', {
        raw: JSON.stringify({ phone: 'x'.repeat(70_000) }),
      })
    ).rc,
    '1003',
  )
  assert.equal(
    (
      await call(P, 'POST', '/public/v1/auth/otp', {
        raw: 'x',
        headers: { 'content-type': 'text/xml' },
      })
    ).rc,
    '1004',
  )
  const f = await call(P, 'GET', `/public/v1/trips/bukan-uuid/seats?fromSeq=1&toSeq=2`)
  assert.equal(f.rc, '1001')
  assert.ok(f.fields?.id)
  assert.equal(
    (await call(P, 'GET', `/public/v1/trips?from=C:Jakarta' OR 1=1--&to=C:Metro&date=2027-01-01`))
      .rc,
    '1001',
  )
  assert.equal(
    (await call(P, 'GET', `/public/v1/trips/${randomUUID()}/seats?fromSeq=1&toSeq=2`)).rc,
    '1002',
  )
  await q('ALTER TABLE network.stop RENAME TO stop_x') // kerusakan sungguhan di database
  try {
    const r = await call(P, 'GET', '/public/v1/search/places?q=jakarta')
    assert.equal(r.rc, '9999')
    assert.equal(r.desc, 'Terjadi gangguan, coba lagi')
  } finally {
    await q('ALTER TABLE network.stop_x RENAME TO stop')
  }
  const h = (await call(P, 'GET', '/public/v1/health')).headers
  assert.ok(
    h.get('strict-transport-security') &&
      h.get('content-security-policy') &&
      h.get('x-content-type-options'),
  )
  assert.equal(h.get('cache-control'), 'no-store')
  assert.equal(h.get('x-powered-by'), null)
  assert.equal(h.get('access-control-allow-origin'), null)
})

test('jadwal, kursi, dan harga: semua angka dari backend dan saling cocok', async () => {
  const [d] = await q(`SELECT service_date::text AS d, id FROM ops.trip WHERE id = $1`, [
    await trip('DEMO-01'),
  ])
  const r = await call(
      P,
      'GET',
      `/public/v1/trips?from=S:GBR&to=C:Bandar%20Lampung&date=${d.d}&passengers=2`,
    ),
    t = r.data.items.find((x: any) => x.id === d.id)
  assert.equal(t.seatsTotal, 40)
  assert.equal(t.seatsLeft, 19)
  assert.equal(t.maxPassengers, 4)
  assert.equal(t.availabilityLabel, 'Tersedia')
  assert.equal(r.data.count, r.data.items.length)
  const m = await call(P, 'GET', `/public/v1/trips/${d.id}/seats?fromSeq=1&toSeq=2`)
  assert.equal(m.data.summary.free, t.seatsLeft)
  assert.equal(m.data.cells.filter((x: any) => x.selectable).length, t.seatsLeft)
  assert.doesNotMatch(m.raw, /Demo Penumpang/)
  const meta = await call(P, 'GET', '/public/v1/meta'),
    bag = meta.data.addons.find((a: any) => a.code === 'BAG_KG')
  const ask = (passengers: unknown[], promoCode?: string) =>
    call(P, 'POST', `/public/v1/trips/${d.id}/quote`, {
      body: { fromSeq: 1, toSeq: 2, passengers, ...(promoCode ? { promoCode } : {}) },
    })
  const two = await ask(
    [
      { seatNo: '2', addons: [{ code: 'BAG_KG', qty: 5 }] },
      { seatNo: '5', addons: [{ code: 'MEAL_STD', qty: 1 }] },
    ],
    'demohemat',
  )
  assert.equal(two.data.fareTotal, t.price * 2)
  assert.equal(two.data.addonTotal, 5 * 3500 + 35000)
  assert.equal(
    two.data.total,
    two.data.lines.reduce((s: number, l: any) => s + l.amount, 0),
  )
  assert.equal(two.data.promo.applied, true)
  assert.equal(
    (await ask([{ addons: [{ code: 'BAG_KG', qty: bag.maxPerPassenger + 1 }] }])).rc,
    '3011',
  )
  assert.equal((await ask([{ addons: [{ code: 'TIDAK_ADA', qty: 1 }] }])).rc, '3010')
  assert.equal((await ask([{ addons: [{ code: 'BAG_KG', qty: -1 }] }])).rc, '1001')
  assert.equal((await ask(Array(5).fill({ addons: [] }))).rc, '3009')
  assert.equal(
    (
      await ask([
        { seatNo: '2', addons: [] },
        { seatNo: '2', addons: [] },
      ])
    ).rc,
    '3003',
  )
  assert.equal((await ask([{ seatNo: '1', addons: [] }])).rc, '3001')
  assert.equal((await ask([{ seatNo: '99', addons: [] }])).rc, '3002')
})

test('masuk penumpang: OTP sekali pakai, terenkripsi, dibatasi', async () => {
  const phone = '0812' + randomInt(1e7, 1e8)
  let code = ''
  const sent = await call(P, 'POST', '/public/v1/auth/otp', { body: { phone } })
  assert.equal(sent.status, 200)
  assert.equal(sent.data.demoCode, null, 'kode tidak pernah ikut jawaban di luar mode demo')
  await drainOutbox(db, crypto, {
    sendOtp: async (_, c) => {
      code = c
    },
  })
  assert.match(code, /^\d{6}$/)
  const [row] = await q(
    `SELECT payload_enc, code_mac, phone_hash FROM iam.otp ORDER BY created_at DESC LIMIT 1`,
  )
  assert.ok(!row.payload_enc.toString('latin1').includes(code))
  const wrong = String((Number(code) + 1) % 1e6).padStart(6, '0')
  assert.equal(
    (await call(P, 'POST', '/public/v1/auth/otp/verify', { body: { phone, code: wrong } })).rc,
    '2006',
  )
  const ok = await call(P, 'POST', '/public/v1/auth/otp/verify', {
    body: { phone, code, name: 'Ibu Uji' },
  })
  assert.equal(ok.status, 200)
  assert.equal(
    (await call(P, 'POST', '/public/v1/auth/otp/verify', { body: { phone, code } })).rc,
    '2006',
    'dipakai dua kali',
  )
  const me = await call(P, 'GET', '/customer/v1/me', { token: ok.data.accessToken })
  assert.equal(me.data.name, 'Ibu Uji')
  assert.ok(!me.raw.includes(phone.slice(1)))
  const r1 = await call(P, 'POST', '/public/v1/auth/refresh', {
    body: { refreshToken: ok.data.refreshToken },
  })
  assert.equal(r1.status, 200)
  assert.equal(
    (await call(P, 'GET', '/customer/v1/me', { token: ok.data.accessToken })).rc,
    '2001',
    'access token lama mati',
  )
  assert.equal(
    (
      await call(P, 'POST', '/public/v1/auth/refresh', {
        body: { refreshToken: ok.data.refreshToken },
      })
    ).rc,
    '2001',
  )
  assert.equal(
    (await call(P, 'GET', '/customer/v1/me', { token: r1.data.accessToken })).rc,
    '2001',
    'refresh lama dipakai lagi = semua sesi mati',
  )
  const ask = () => call(P, 'POST', '/public/v1/auth/otp', { body: { phone } }),
    first = await ask()
  assert.equal(first.data.resendInSeconds, 180)
  const both = await Promise.all([ask(), ask()])
  assert.ok(both.every((r) => r.rc === '2017'))
  assert.ok(Number(both[0]!.headers.get('retry-after')) > 170, 'sisa jeda dikirim server')
  const later = () =>
    q(`UPDATE iam.otp SET created_at = created_at - interval '181 seconds' WHERE used_at IS NULL`)
  await later()
  assert.equal((await ask()).status, 200)
  await later()
  await ask()
  assert.equal((await ask()).rc, '2008', 'batas kasar per nomor tetap ada')
  await drainOutbox(db, crypto, {
    sendOtp: async (_, c) => {
      code = c
    },
  })
  for (let i = 0; i < 5; i++)
    await call(P, 'POST', '/public/v1/auth/otp/verify', {
      body: { phone, code: String((Number(code) + 1 + i) % 1e6).padStart(6, '0') },
    })
  assert.equal(
    (await call(P, 'POST', '/public/v1/auth/otp/verify', { body: { phone, code } })).rc,
    '2006',
    'kode benar pun mati setelah 5 kali salah',
  )
})

test('masuk pegawai: kata sandi, MFA wajib, kode tidak bisa dipakai ulang', async () => {
  const email = 'super_admin@demo.invalid',
    password = newToken()
  await q('UPDATE iam.app_user SET password_hash = $1 WHERE email = $2', [
    await crypto.hashPassword(password),
    email,
  ])
  const login = (body: object) =>
    call(S, 'POST', '/staff/v1/auth/login', { body: { email, password, ...body } })
  const bad = await login({ password: 'salah' }),
    none = await login({ email: 'tidak-ada@demo.invalid' })
  assert.equal(bad.rc, '2002')
  assert.equal(none.rc, bad.rc)
  assert.equal(none.desc, bad.desc)
  const first = await login({})
  assert.equal(first.data.mfaSetupRequired, true)
  const token = first.data.accessToken as string
  assert.equal((await call(S, 'GET', '/staff/v1/me', { token })).rc, '2004')
  assert.equal(
    (
      await call(S, 'POST', '/staff/v1/auth/refresh', {
        body: {
          refreshToken: (
            await call(S, 'POST', '/staff/v1/auth/login', { body: { email, password } })
          ).data.refreshToken,
        },
      })
    ).data.mfaSetupRequired,
    true,
  )
  await q('DELETE FROM core.rate_limit')
  const { secret } = (await call(S, 'POST', '/staff/v1/auth/mfa/setup', { token, body: {} })).data,
    code = totp(secret, totpStep())
  assert.equal(
    (await call(S, 'POST', '/staff/v1/auth/mfa/verify', { token, body: { code } })).status,
    200,
  )
  assert.equal((await call(S, 'GET', '/staff/v1/me', { token })).status, 200)
  assert.equal((await login({})).rc, '2003')
  await login({ password: 'salah' })
  await login({ password: 'salah' })
  assert.equal((await login({ code })).rc, '2002', 'kode yang sama')
  assert.equal((await login({ code: totp(secret, totpStep() + 1) })).data.mfaSetupRequired, false)
  assert.equal(
    (await login({ code: totp(secret, totpStep() + 1) })).rc,
    '2008',
    'percobaan ke-6 dibatasi',
  )
})

test('izin dan cabang', async () => {
  const [d] = await q(`SELECT service_date::text AS d FROM ops.trip WHERE id = $1`, [
      await trip('DEMO-01', 1),
    ]),
    day = d.d
  const [ctl, jkt, mech] = await Promise.all([
    staffOf('admin'),
    staffOf('admin_jkt'),
    staffOf('driver2'),
  ])
  const all = await call(S, 'GET', `/staff/v1/ops/trips?from=${day}&to=${day}`, {
      token: ctl.token,
    }),
    mine = await call(S, 'GET', `/staff/v1/ops/trips?from=${day}&to=${day}`, { token: jkt.token })
  assert.ok(all.data.items.some((t: any) => t.branch.includes('Lampung')))
  assert.ok(mine.data.items.every((t: any) => t.branch.includes('Jakarta')))
  assert.equal(
    (await call(S, 'GET', `/staff/v1/ops/trips?from=${day}&to=${day}`, { token: mech.token })).rc,
    '2005',
  )
  const [far] = await q(
    `SELECT t.id FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN iam.branch b ON b.id = r.branch_id WHERE b.code = 'LPG' LIMIT 1`,
  )
  assert.equal(
    (await call(S, 'GET', `/staff/v1/field/trips/${far.id}/manifest`, { token: jkt.token })).rc,
    '1002',
    'cabang lain = tidak ada',
  )
  await q(`UPDATE iam.app_user SET status = 'SUSPENDED' WHERE id = $1`, [mech.id])
  assert.equal(
    (await call(S, 'GET', '/staff/v1/me', { token: mech.token })).rc,
    '2001',
    'akun ditangguhkan langsung keluar',
  )
  await q(`UPDATE iam.app_user SET status = 'ACTIVE' WHERE id = $1`, [mech.id])
})

test('beli sampai tiket terbit; manifes bertanda tangan cocok dengan QR', async () => {
  const c = await customer(),
    other = await customer(),
    id = await trip('DEMO-01'),
    nik = '3201019901010001',
    body = await order(id, ['2', '5'])
  ;(body.passengers[0] as any).nik = nik
  const post = (b: unknown, k = key(), token = c.token) =>
    call(P, 'POST', '/customer/v1/bookings', { token, body: b, key: k })
  assert.equal(
    (await call(P, 'POST', '/customer/v1/bookings', { token: c.token, body })).rc,
    '1005',
  )
  assert.equal(
    (await post({ ...body, expectedTotal: 1000 })).rc,
    '3008',
    'harga dari klien tidak dipercaya',
  )
  assert.equal((await post({ ...body, status: 'PAID' })).rc, '1001', 'kolom selundupan')
  const k = key(),
    same = await Promise.all([post(body, k), post(body, k), post(body, k)]),
    b = same[0]!
  assert.deepEqual(
    same.map((r) => r.status),
    [201, 201, 201],
  )
  assert.equal(new Set(same.map((r) => r.data.id)).size, 1, 'ketuk tiga kali = satu pesanan')
  assert.equal((await post({ ...body, passengers: [body.passengers[0]] }, k)).rc, '1006')
  assert.equal(b.data.passengerCount, 2)
  assert.ok(b.data.remainingSeconds > 0 && b.data.actions.canPay)
  assert.ok(!b.raw.includes(nik))
  assert.ok(b.raw.includes('************0001'))
  const [enc] = await q(
    `SELECT nik_enc FROM sales.ticket WHERE booking_id = $1 AND nik_enc IS NOT NULL`,
    [b.data.id],
  )
  assert.ok(!enc.nik_enc.toString('latin1').includes(nik))
  const [idem] = await q(`SELECT response::text AS r FROM core.idempotency_key WHERE key = $1`, [k])
  assert.ok(!idem.r.includes('Uji Coba'), 'jawaban tersimpan terenkripsi')
  const url = `/customer/v1/bookings/${b.data.id}`
  assert.equal((await call(P, 'GET', url, { token: other.token })).rc, '1002')
  assert.equal(
    (await call(P, 'POST', `${url}/cancel`, { token: other.token, body: {}, key: key() })).rc,
    '1002',
  )
  assert.equal(
    (
      await call(P, 'POST', `${url}/payments`, {
        token: c.token,
        body: { method: 'EMAS' },
        key: key(),
      })
    ).rc,
    '4001',
  )
  const pay = await call(P, 'POST', `${url}/payments`, {
      token: c.token,
      body: { method: 'QRIS' },
      key: key(),
    }),
    ref = pay.data.payment.instruction.code
  assert.equal(pay.data.payment.amount, b.data.total)
  assert.equal(pay.data.payment.instruction.simulated, true)
  const ev = { eventId: randomUUID(), reference: ref, amount: b.data.total, status: 'PAID' }
  assert.equal((await hook(ev, { sig: '0'.repeat(128) })).rc, '2007')
  assert.equal(
    (await hook(ev, { ts: String(Math.floor(Date.now() / 1000) - 900) })).rc,
    '2007',
    'webhook lama',
  )
  await hook({ ...ev, eventId: randomUUID(), amount: 1 })
  assert.equal(
    (await call(P, 'GET', url, { token: c.token })).data.status,
    'PENDING',
    'nominal salah',
  )
  await Promise.all([hook(ev), hook(ev), hook({ ...ev, eventId: randomUUID() })])
  const paid = await call(P, 'GET', url, { token: c.token })
  assert.equal(paid.data.status, 'PAID')
  assert.equal(paid.data.actions.canPay, false)
  assert.ok(paid.data.tickets.every((t: any) => t.status === 'ISSUED'))
  const t = await call(P, 'GET', `/customer/v1/tickets/${paid.data.tickets[0].id}`, {
      token: c.token,
    }),
    [, tid, secret] = t.data.qr.split('.')
  assert.equal(
    (await call(P, 'GET', `/customer/v1/tickets/${tid}`, { token: other.token })).rc,
    '1002',
  )
  const man = (
    await call(S, 'GET', `/staff/v1/field/trips/${id}/manifest`, {
      token: (await staffOf('admin_jkt')).token,
    })
  ).data
  assert.ok(
    verify(
      null,
      Buffer.from(`damri/manifest/v1\n${man.payload}`),
      createPublicKey({ key: Buffer.from(man.publicKey, 'base64'), format: 'der', type: 'spki' }),
      Buffer.from(man.signature, 'base64'),
    ),
  )
  const list = JSON.parse(man.payload).passengers
  assert.equal(list.length, man.passengerCount)
  assert.equal(
    list.find((p: any) => p.id === tid).qrHash,
    createHash('sha384').update(secret).digest('hex'),
  )
  assert.ok(!man.payload.includes('0001"') && !man.payload.includes('phone'))
  const rf = await call(P, 'GET', `/customer/v1/tickets/${tid}/refund-quote`, { token: c.token })
  assert.equal(typeof rf.data.eligible, 'boolean')
  await drainOutbox(db, crypto, { sendOtp: async () => undefined })
  assert.equal(
    (await q('SELECT count(*)::int AS n FROM care.notification WHERE user_id = $1', [c.id]))[0].n,
    1,
  )
})

test('20 orang berebut satu kursi: tepat satu berhasil', async () => {
  const id = await trip('DEMO-04'),
    body = await order(id, ['3']),
    people = await Promise.all(Array.from({ length: 20 }, customer))
  const r = await Promise.all(
    people.map((p) =>
      call(P, 'POST', '/customer/v1/bookings', { token: p.token, body, key: key() }),
    ),
  )
  assert.equal(r.filter((x) => x.status === 201).length, 1)
  assert.ok(
    r.filter((x) => x.status !== 201).every((x) => x.rc === '3001'),
    r.map((x) => x.rc).join(),
  )
})
test('bus tanpa pilih kursi: 20 pembeli, 14 tempat', async () => {
  const id = await trip('CGK-'),
    body = await order(id, [undefined]),
    people = await Promise.all(Array.from({ length: 20 }, customer))
  const r = await Promise.all(
    people.map((p) =>
      call(P, 'POST', '/customer/v1/bookings', { token: p.token, body, key: key() }),
    ),
  )
  assert.equal(r.filter((x) => x.status === 201).length, 14)
  assert.ok(
    r.filter((x) => x.status !== 201).every((x) => x.rc === '3004'),
    r.map((x) => x.rc).join(),
  )
})
test('promo dan stok tambahan tidak bisa dilampaui saat bersamaan', async () => {
  const id = await trip('DEMO-05')
  await q(`UPDATE pricing.addon_stock SET qty = 3 WHERE trip_id = $1`, [id])
  await q(`UPDATE pricing.promo SET quota = used + 2`)
  const people = await Promise.all(Array.from({ length: 6 }, customer))
  const go = async (i: number, promo: boolean) => {
    const passengers = [
        { seatNo: String(i + 1), addons: promo ? [] : [{ code: 'MEAL_STD', qty: 1 }] },
      ],
      x = promo ? { promoCode: 'DEMOHEMAT' } : {}
    const quote = await call(P, 'POST', `/public/v1/trips/${id}/quote`, {
      body: { fromSeq: 1, toSeq: 2, passengers, ...x },
    })
    return {
      tripId: id,
      fromSeq: 1,
      toSeq: 2,
      expectedTotal: quote.data.total,
      contact: { name: 'Uji Coba', phone: '081200000000' },
      passengers: passengers.map((p) => pax(p.seatNo, { addons: p.addons })),
      ...x,
    }
  }
  const run = async (promo: boolean, from: number) => {
    const bodies = await Promise.all(people.map((_, i) => go(i + from, promo)))
    return Promise.all(
      people.map((p, i) =>
        call(P, 'POST', '/customer/v1/bookings', { token: p.token, body: bodies[i], key: key() }),
      ),
    )
  }
  const meals = await run(false, 4)
  assert.equal(meals.filter((r) => r.status === 201).length, 3)
  assert.ok(meals.filter((r) => r.status !== 201).every((r) => r.rc === '3011'))
  const promos = await run(true, 10)
  assert.equal(promos.filter((r) => r.status === 201).length, 2)
  assert.ok(promos.filter((r) => r.status !== 201).every((r) => r.rc === '3012'))
  const [s] = await q('SELECT sold FROM pricing.addon_stock WHERE trip_id = $1', [id])
  assert.equal(s.sold, 3)
})
test('waktu habis, bayar terlambat, dan batas pesanan tertunda', async () => {
  const c = await customer(),
    id = await trip('DEMO-04'),
    post = async (seat: string) =>
      call(P, 'POST', '/customer/v1/bookings', {
        token: c.token,
        body: await order(id, [seat]),
        key: key(),
      })
  const a = await post('7'),
    b = await post('8')
  assert.equal((await post('9')).rc, '3013')
  const pay = await call(P, 'POST', `/customer/v1/bookings/${a.data.id}/payments`, {
    token: c.token,
    body: { method: 'VA' },
    key: key(),
  })
  assert.equal(
    (
      await call(P, 'POST', `/customer/v1/bookings/${b.data.id}/cancel`, {
        token: c.token,
        body: {},
        key: key(),
      })
    ).data.status,
    'CANCELLED',
  )
  await q(`UPDATE sales.booking SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    a.data.id,
  ])
  const late = await call(P, 'GET', `/customer/v1/bookings/${a.data.id}`, { token: c.token })
  assert.equal(late.data.status, 'EXPIRED')
  assert.equal(late.data.remainingSeconds, 0)
  assert.equal(
    (
      await call(P, 'POST', `/customer/v1/bookings/${a.data.id}/payments`, {
        token: c.token,
        body: { method: 'VA' },
        key: key(),
      })
    ).rc,
    '3014',
  )
  assert.ok((await expireBookings(db)) >= 1)
  await hook({
    eventId: randomUUID(),
    reference: pay.data.payment.instruction.code,
    amount: a.data.total,
    status: 'PAID',
  })
  assert.equal(
    (await q('SELECT status FROM sales.payment WHERE booking_id = $1', [a.data.id]))[0].status,
    'PAID_LATE',
  )
  assert.equal((await post('7')).status, 201, 'kursi bisa dijual lagi')
})

test('jawaban yang tidak sesuai kontrak dibatalkan sebelum tersimpan', async () => {
  const c = await customer(),
    body = await order(await trip('DEMO-04'), ['11']),
    n = async () => (await q('SELECT count(*)::int AS n FROM sales.booking'))[0].n as number,
    was = await n()
  await q(`UPDATE pricing.addon SET name = name`)
  await q(`UPDATE fleet.service_class SET name = name`)
  const { BookingService } = await import('../src/modules/booking.js'),
    real = BookingService.prototype.view
  BookingService.prototype.view = async function (...a) {
    return { ...(await real.apply(this, a)), password_hash: 'bocor' } as never
  }
  try {
    const r = await call(P, 'POST', '/customer/v1/bookings', { token: c.token, body, key: key() })
    assert.equal(r.rc, '9999')
    assert.ok(!r.raw.includes('bocor'))
  } finally {
    BookingService.prototype.view = real
  }
  assert.equal(await n(), was)
})

test('segel audit mendeteksi perubahan oleh pemilik database', async () => {
  assert.ok((await sealAudit(db, crypto)) > 0)
  assert.equal((await verifyAudit(db, crypto)).ok, true)
  await q('UPDATE pricing.addon SET price = price')
  await q(`UPDATE core.setting SET value = '4' WHERE key = 'booking.max_passengers'`)
  await sealAudit(db, crypto)
  assert.equal((await verifyAudit(db, crypto)).ok, true)
  await q('ALTER TABLE audit.log DISABLE TRIGGER USER')
  await q(`UPDATE audit.log SET action = 'DELETE' WHERE id = (SELECT max(id) FROM audit.log)`)
  await q('ALTER TABLE audit.log ENABLE TRIGGER USER')
  const bad = await verifyAudit(db, crypto)
  assert.equal(bad.ok, false)
  assert.equal(bad.brokenSeal, 2)
})
test('log tidak memuat data pribadi atau token; akun aplikasi tidak bisa mengubah skema', async () => {
  const all = logs.join('\n')
  assert.ok(logs.length > 100)
  assert.doesNotMatch(all, /3201019901010001|Uji Coba|081200000000|Bearer|\+62/)
  const app = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await app.connect()
  for (const s of [
    'DROP TABLE sales.booking',
    'DELETE FROM sales.payment',
    "INSERT INTO audit.log (action, entity) VALUES ('x','x')",
    "UPDATE core.state_transition SET to_status = 'PAID'",
    'ALTER TABLE audit.log DISABLE TRIGGER ALL',
  ])
    await assert.rejects(app.query(s), /permission denied|must be owner/)
  await app.end()
})
test('mode demo tanpa OTP: kode ikut jawaban, tetap sekali pakai', async () => {
  const { AuthService } = await import('../src/modules/auth.js')
  const phone = '+62812' + randomInt(1e7, 1e8)
  const ask = (APP_ENV: string) =>
    db.transaction().execute((trx) =>
      new AuthService(db, crypto, { APP_ENV, DEMO_NO_OTP: true } as never).requestOtp({
        trx,
        body: { phone: APP_ENV === 'local' ? phone : phone + '1' },
      } as never),
    )
  assert.equal((await ask('staging')).demoCode, null)
  const code = (await ask('local')).demoCode
  assert.match(code ?? '', /^\d{6}$/)
  const use = () => call(P, 'POST', '/public/v1/auth/otp/verify', { body: { phone, code } })
  assert.equal((await use()).status, 200)
  assert.equal((await use()).rc, '2006')
})
test('mode demo internet: TLS dan https tetap wajib, satu port memisahkan izin', async () => {
  const { loadConfig } = await import('../src/platform/config.js')
  const { connection } = await import('../src/platform/db.js')
  const env = {
    APP_ENV: 'demo',
    DATABASE_URL: 'postgres://u:p@db.contoh.id/x?sslmode=disable',
    KEYRING_JSON: 'e30=',
    TLS_AT_PROXY: 'true',
    PAYMENT_WEBHOOK_SECRET: 'a'.repeat(32),
    DEMO_NO_OTP: 'true',
    DEV_NO_MFA: 'true',
  }
  const c = loadConfig(env)
  const link = connection(c)
  assert.doesNotMatch(link.connectionString!, /sslmode/, 'alamat tidak bisa mematikan TLS')
  assert.equal((link.ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true)
  assert.throws(() => loadConfig({ ...env, TLS_AT_PROXY: 'false' }), /TLS_CERT_FILE/)
  assert.throws(() => loadConfig({ ...env, CORS_ORIGINS: 'http://x.id' }), /CORS_ORIGINS/)
  assert.throws(() => loadConfig({ ...env, KEYRING_JSON: '' }), /KEYRING/)

  const { onePort } = await import('../src/one-port.js')
  await assert.rejects(onePort({ config, db, crypto }), /APP_ENV=demo/)
  const { server, apps } = await onePort({ config: { ...config, APP_ENV: 'demo' }, db, crypto })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    assert.equal((await call(base, 'GET', '/staff/v1/me')).rc, '2001')
    assert.equal((await call(base, 'GET', '/customer/v1/me')).rc, '2001')
    assert.equal((await call(base, 'GET', '/staff/../public/v1/tidak-ada')).status, 404)
  } finally {
    server.closeAllConnections()
    server.close()
    await Promise.all(apps.map((a) => a.close()))
  }
})
test('pekerjaan latar: panggilan bersamaan berbagi satu putaran, yang belum waktunya dilewati', async () => {
  const { kicker } = await import('../src/background.js')
  let n = 0
  const kick = kicker([
    { name: 'hitung', seconds: 60, run: async () => void n++ },
    { name: 'gagal', seconds: 60, run: () => Promise.reject(new Error('x')) },
  ])
  await Promise.all([kick(), kick(), kick()])
  await kick()
  assert.equal(n, 1)
})
test('DEMO_NO_OTP ditolak di luar lingkungan local', async () => {
  const { loadConfig } = await import('../src/platform/config.js')
  assert.throws(
    () =>
      loadConfig({
        APP_ENV: 'staging',
        DATABASE_URL: 'postgres://x',
        KEYRING_FILE: '/tmp/k.json',
        PAYMENT_WEBHOOK_SECRET: 'a'.repeat(32),
        DEMO_NO_OTP: 'true',
      }),
    /DEMO_NO_OTP hanya boleh aktif/,
  )
})
test('DEV_NO_MFA ditolak di luar lingkungan local', async () => {
  const { loadConfig } = await import('../src/platform/config.js')
  assert.throws(
    () =>
      loadConfig({
        APP_ENV: 'staging',
        DATABASE_URL: 'postgres://x',
        DATABASE_CA_FILE: '/tmp/ca.pem',
        TLS_AT_PROXY: 'true',
        KEYRING_FILE: '/tmp/k.json',
        PAYMENT_WEBHOOK_SECRET: 'a'.repeat(32),
        DEV_NO_MFA: 'true',
      }),
    /DEV_NO_MFA hanya boleh aktif/,
  )
})
