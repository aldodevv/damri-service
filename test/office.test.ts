import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { call, customer, hook, key, order, P, pax, q, S, staffOf, trip } from './harness.js'

const A = '/staff/v1/admin',
  K = '/staff/v1/counter',
  post = (path: string, token: string, body: unknown = {}, k?: string) =>
    call(S, 'POST', path, { token, body, ...(k ? { key: k } : {}) }),
  get = (path: string, token: string) => call(S, 'GET', path, { token })
const branch = async (code: string) =>
  (await q('SELECT id FROM iam.branch WHERE code = $1', [code]))[0].id as string
const free = async (id: string, token: string) => {
  const r = await get(`${K}/trips/${id}/seats?fromSeq=1&toSeq=2`, token)
  assert.equal(r.rc, '0000', r.raw)
  return r.data.cells.filter((x: any) => x.selectable).map((x: any) => x.no as string) as string[]
}
async function bought(nth: number, seats = 1) {
  const c = await customer(),
    id = await trip('DEMO-01', nth),
    map = (await call(P, 'GET', `/public/v1/trips/${id}/seats?fromSeq=1&toSeq=2`)).data.cells
      .filter((x: any) => x.selectable)
      .map((x: any) => x.no)
  const b = await call(P, 'POST', '/customer/v1/bookings', {
    token: c.token,
    key: key(),
    body: await order(id, map.slice(-seats)),
  })
  assert.equal(b.status, 201, b.raw)
  await call(P, 'POST', `/customer/v1/bookings/${b.data.id}/payments`, {
    token: c.token,
    key: key(),
    body: { method: 'QRIS' },
  })
  const [y] = await q('SELECT provider_ref, amount FROM sales.payment WHERE booking_id = $1', [
    b.data.id,
  ])
  await hook({
    eventId: randomUUID(),
    reference: y.provider_ref,
    status: 'PAID',
    amount: Number(y.amount),
  })
  return { c, trip: id, booking: b.data, ticket: b.data.tickets[0] }
}

test('loket: buka kas, jual tunai, tiket langsung terbit, tutup dan sahkan', async () => {
  const [k1, fin, aud] = (await Promise.all(
      ['admin_jkt', 'super_admin', 'auditor'].map(staffOf),
    )) as any[],
    id = await trip('DEMO-01', 4)
  const desk = (await get(`${K}/desk`, k1.token)).data
  assert.equal(desk.session, null)
  assert.ok(desk.counters.length > 0)
  assert.ok(desk.places.length >= 2)
  const d = (await q(`SELECT service_date::text AS d FROM ops.trip WHERE id = $1`, [id]))[0].d
  const list = (await get(`${K}/trips?from=S:GBR&to=S:TJK&date=${d}`, k1.token)).data
  assert.ok(list.items.some((t: any) => t.id === id))
  const seats = await free(id, k1.token),
    pick = seats.slice(0, 2),
    quote = (
      await post(`${K}/trips/${id}/quote`, k1.token, {
        fromSeq: 1,
        toSeq: 2,
        passengers: pick.map((seatNo) => ({ seatNo, addons: [] })),
      })
    ).data
  const body = {
    tripId: id,
    fromSeq: 1,
    toSeq: 2,
    expectedTotal: quote.total,
    contact: { name: 'Uji Loket', phone: '081200000001' },
    passengers: pick.map((s) => pax(s)),
    cashReceived: quote.total + 50_000,
  }
  assert.equal((await post(`${K}/bookings`, k1.token, body, key())).rc, '4005', 'kas belum dibuka')
  const o = await post(`${K}/sessions`, k1.token, {
    counterId: desk.counters[0].id,
    openingCash: 200_000,
  })
  assert.equal(o.status, 201, o.raw)
  assert.equal(o.data.expectedCash, null)
  assert.equal(
    (await post(`${K}/sessions`, k1.token, { counterId: desk.counters[0].id, openingCash: 1 })).rc,
    '4006',
  )
  assert.equal(
    (await post(`${K}/bookings`, k1.token, { ...body, cashReceived: quote.total - 1 }, key())).rc,
    '4007',
  )
  assert.equal(
    (
      await post(
        `${K}/bookings`,
        k1.token,
        { ...body, expectedTotal: 1000, cashReceived: 1000 },
        key(),
      )
    ).rc,
    '3008',
    'harga dari pengirim tidak dipercaya',
  )
  assert.equal(
    (await post(`${K}/bookings`, k1.token, { ...body, promoCode: 'DEMOHEMAT' }, key())).rc,
    '1001',
  )
  assert.equal((await post(`${K}/bookings`, k1.token, body)).status, 400, 'tanpa kunci idempoten')
  assert.equal((await free(id, k1.token)).length, seats.length)
  assert.equal((await post(`${K}/bookings`, aud.token, body, key())).rc, '2005')
  const once = key(),
    sold = await Promise.all([1, 2, 3].map(() => post(`${K}/bookings`, k1.token, body, once)))
  assert.deepEqual(new Set(sold.map((r) => r.data?.id)).size, 1, 'tiga klik, satu penjualan')
  const s = sold[0]!.data
  assert.equal(s.change, 50_000)
  assert.equal(s.total, quote.total)
  assert.equal(s.tickets.length, 2)
  assert.ok(
    s.tickets.every((t: any) => t.status === 'ISSUED' && /^D1\.[\w-]+\.[\w-]{43}$/.test(t.qr)),
  )
  assert.equal(
    (await post(`${K}/bookings`, k1.token, body, key())).rc,
    '3001',
    'kursi sama tidak terjual dua kali',
  )
  assert.equal((await get(`${K}/bookings/${s.id}`, k1.token)).data.code, s.code)
  assert.equal(
    (await call(P, 'GET', `/customer/v1/bookings/${s.id}`, { token: (await customer()).token })).rc,
    '1002',
  )
  const live = (await get(`${K}/sessions`, k1.token)).data.items.find(
    (x: any) => x.id === o.data.id,
  )
  assert.equal(live.ticketCount, 2)
  assert.equal(live.expectedCash, null, 'kasir menghitung tanpa contekan')
  const real = 200_000 + quote.total,
    u = `${K}/sessions/${o.data.id}`
  assert.equal((await post(`${u}/approve`, fin.token)).rc, '1007', 'belum ditutup')
  assert.equal((await post(`${u}/close`, k1.token, { countedCash: real - 1000 })).rc, '4008')
  assert.equal(
    (
      await post(`${u}/close`, k1.token, {
        countedCash: real - 1000,
        note: 'Kurang seribu',
        expectedCash: real - 1000,
      })
    ).rc,
    '1001',
  )
  const z = await post(`${u}/close`, k1.token, { countedCash: real - 1000, note: 'Kurang seribu' })
  assert.equal(z.data.expectedCash, real, z.raw)
  assert.equal(z.data.difference, -1000)
  assert.equal(
    (
      await post(
        `${K}/bookings`,
        k1.token,
        { ...body, passengers: [pax(seats[3])], expectedTotal: quote.total / 2 },
        key(),
      )
    ).rc,
    '4005',
  )
  assert.equal((await post(`${u}/approve`, k1.token)).rc, '2005')
  assert.equal((await post(`${u}/approve`, fin.token)).data.status, 'APPROVED')
  assert.equal((await post(`${u}/approve`, fin.token)).rc, '1007')
  const own = await post(`${K}/sessions`, fin.token, {
      counterId: desk.counters[0].id,
      openingCash: 5000,
    }),
    w = `${K}/sessions/${own.data.id}`
  await post(`${w}/close`, fin.token, { countedCash: 5000 })
  assert.equal(
    (await post(`${w}/approve`, fin.token)).data.status,
    'APPROVED',
    'super admin mengesahkan kasnya sendiri',
  )
})

test('refund: jumlah dari database, disetujui orang lain, kursi dilepas, rekening terenkripsi', async () => {
  const [cs, fin, cashier, clean] = (await Promise.all(
      ['admin', 'super_admin', 'admin_jkt', 'driver3'].map(staffOf),
    )) as any[],
    b = await bought(4),
    t = b.ticket.id
  const found = await post(`${A}/tickets/search`, cs.token, { q: b.booking.code })
  assert.equal(found.data.count, 1)
  assert.doesNotMatch(found.raw, /\+62800\d{7}|081200000000/)
  assert.equal((await post(`${A}/tickets/search`, clean.token, { q: b.booking.code })).rc, '2005')
  assert.equal((await post(`${A}/tickets/search`, cs.token, { q: '%%%%' })).data.count, 0)
  const info = (await get(`${A}/tickets/${t}`, cs.token)).data
  assert.equal(info.canRequest, true)
  assert.ok(info.quote.amount > 0)
  assert.equal(info.quote.price - info.quote.deduction - info.quote.fee, info.quote.amount)
  const acc = '900123456789',
    body = {
      ticketId: t,
      expectedAmount: info.quote.amount,
      reason: 'Penumpang sakit',
      bankCode: 'BCA',
      accountNumber: acc,
    }
  assert.equal(
    (
      await post(
        `${A}/refunds`,
        cs.token,
        { ...body, expectedAmount: info.quote.amount + 1 },
        key(),
      )
    ).rc,
    '3008',
  )
  assert.equal((await post(`${A}/refunds`, cs.token, { ...body, amount: 1e9 }, key())).rc, '1001')
  assert.equal((await post(`${A}/refunds`, clean.token, body, key())).rc, '2005')
  const r = await post(`${A}/refunds`, cs.token, body, key())
  assert.equal(r.status, 201, r.raw)
  assert.equal(r.data.amount, info.quote.amount)
  assert.equal(r.data.accountMasked, '****6789')
  assert.doesNotMatch(r.raw, new RegExp(acc))
  assert.equal((await post(`${A}/refunds`, cs.token, body, key())).rc, '4004')
  const [row] = await q('SELECT account_enc FROM sales.refund WHERE id = $1', [r.data.id])
  assert.ok(!row.account_enc.includes(Buffer.from(acc)))
  assert.equal(
    (
      await q(
        `SELECT count(*)::int AS n FROM audit.log WHERE entity = 'sales.refund' AND after::text LIKE '%' || $1 || '%'`,
        [acc],
      )
    )[0].n,
    0,
  )
  const u = `${A}/refunds/${r.data.id}`
  assert.equal((await post(`${u}/decision`, cs.token, { approve: true })).rc, '2005')
  assert.equal(
    (await post(`${u}/account`, fin.token)).rc,
    '1007',
    'rekening tertutup sebelum disetujui',
  )
  assert.equal((await post(`${u}/paid`, fin.token, { transferRef: 'TRF-0001' })).rc, '1007')
  const seat = b.ticket.seatNo
  assert.ok(!(await free(b.trip, cashier.token)).includes(seat))
  const two = await Promise.all(
    [1, 2].map(() => post(`${u}/decision`, fin.token, { approve: true })),
  )
  assert.deepEqual(two.map((x) => x.rc).sort(), ['0000', '1007'], 'dua klik, satu keputusan')
  assert.ok((await free(b.trip, cashier.token)).includes(seat), 'kursi bisa dijual lagi')
  assert.equal(
    (await call(P, 'GET', `/customer/v1/tickets/${t}`, { token: b.c.token })).data.qr,
    null,
    'QR lama mati',
  )
  assert.ok(
    (await call(P, 'GET', '/customer/v1/me/notifications', { token: b.c.token })).data.items.some(
      (x: any) => x.title === 'Refund disetujui',
    ),
  )
  const full = await post(`${u}/account`, fin.token)
  assert.equal(full.data.accountNumber, acc)
  assert.equal(
    (
      await q(
        'SELECT count(*)::int AS n FROM sales.refund_account_view WHERE refund_id = $1 AND viewer_id = $2',
        [r.data.id, fin.id],
      )
    )[0].n,
    1,
  )
  assert.equal((await post(`${u}/account`, cs.token)).rc, '2005')
  assert.equal(
    (await post(`${u}/paid`, fin.token, { transferRef: 'TRF-0001' })).data.status,
    'PAID',
  )
  assert.equal((await post(`${u}/paid`, fin.token, { transferRef: 'TRF-0002' })).rc, '1007')
  const c = await bought(4),
    i2 = (await get(`${A}/tickets/${c.ticket.id}`, cs.token)).data,
    r2 = await post(
      `${A}/refunds`,
      cs.token,
      { ...body, ticketId: c.ticket.id, expectedAmount: i2.quote.amount },
      key(),
    )
  assert.equal(
    (await post(`${A}/refunds/${r2.data.id}/decision`, fin.token, { approve: false })).rc,
    '1001',
    'penolakan wajib beralasan',
  )
  assert.equal(
    (
      await post(`${A}/refunds/${r2.data.id}/decision`, fin.token, {
        approve: false,
        note: 'Data tidak cocok',
      })
    ).data.status,
    'REJECTED',
  )
  assert.equal(
    (await call(P, 'GET', `/customer/v1/tickets/${c.ticket.id}`, { token: c.c.token })).data.status,
    'ISSUED',
    'tiket tetap berlaku',
  )
  const e = await bought(4),
    i3 = (await get(`${A}/tickets/${e.ticket.id}`, fin.token)).data,
    r3 = await post(
      `${A}/refunds`,
      fin.token,
      { ...body, ticketId: e.ticket.id, expectedAmount: i3.quote.amount },
      key(),
    )
  assert.equal(r3.data.actions.canDecide, true, r3.raw)
  assert.equal(
    (await post(`${A}/refunds/${r3.data.id}/decision`, fin.token, { approve: true })).data.status,
    'APPROVED',
    'super admin mengesahkan pengajuannya sendiri',
  )
  assert.ok(
    (
      await q(
        `SELECT 1 FROM audit.log WHERE entity = 'sales.refund' AND entity_id = $1 AND actor_id = $2`,
        [r3.data.id, fin.id],
      )
    ).length >= 2,
    'keduanya tercatat',
  )
})

test('pengguna: kata sandi sementara, wajib ganti, peran bentrok ditolak, akun nonaktif langsung keluar', async () => {
  const [adm, cs, fin] = (await Promise.all(
      ['super_admin', 'admin', 'auditor'].map(staffOf),
    )) as any[],
    [jkt, lpg] = await Promise.all([branch('JKT'), branch('LPG')]),
    tag = randomUUID().slice(0, 8),
    email = `uji-${tag}@demo.invalid`
  const body = {
    name: 'Uji Kasir Lampung',
    email,
    employeeNo: `UJI-${tag}`,
    branchId: lpg,
    roles: [{ code: 'ADMIN', branchId: lpg }],
  }
  assert.equal((await post(`${A}/users`, cs.token, body, key())).rc, '2005')
  for (const x of [
    ['ADMIN', 'AUDITOR'],
    ['ADMIN', 'SUPER_ADMIN'],
    ['AUDITOR', 'SUPER_ADMIN'],
  ])
    assert.equal(
      (
        await post(
          `${A}/users`,
          adm.token,
          { ...body, roles: x.map((code) => ({ code, branchId: null })) },
          key(),
        )
      ).rc,
      '2012',
      x.join(),
    )
  for (const roles of [
    [{ code: 'FINANCE', branchId: null }],
    [{ code: 'SUPER_ADMIN', branchId: lpg }],
    [{ code: 'DRIVER', branchId: lpg }],
  ])
    assert.equal(
      (await post(`${A}/users`, adm.token, { ...body, roles }, key())).rc,
      '1001',
      roles[0]!.code,
    )
  assert.equal(
    (
      await post(
        `${A}/users`,
        adm.token,
        { ...body, roles: [{ code: 'DEWA', branchId: null }] },
        key(),
      )
    ).rc,
    '1001',
  )
  const k = key(),
    n = await post(`${A}/users`, adm.token, body, k)
  assert.equal(n.status, 201, n.raw)
  const tmp = n.data.temporaryPassword as string,
    id = n.data.staff.id as string
  assert.equal((await post(`${A}/users`, adm.token, body, k)).data.temporaryPassword, tmp)
  assert.equal((await post(`${A}/users`, adm.token, body, key())).rc, '2010')
  assert.doesNotMatch(
    JSON.stringify(
      await q('SELECT * FROM iam.app_user u, core.idempotency_key i WHERE u.id = $1', [id]),
    ) + JSON.stringify(await q('SELECT * FROM audit.log WHERE entity_id = $1', [id])),
    new RegExp(tmp),
    'kata sandi tidak tersimpan',
  )
  const login = (password: string) =>
      call(S, 'POST', '/staff/v1/auth/login', { body: { email, password } }),
    a = await login(tmp)
  assert.equal(a.rc, '0000', a.raw)
  const tk = a.data.accessToken as string
  assert.equal((await get('/staff/v1/me', tk)).rc, '2009')
  assert.equal((await get(`${K}/desk`, tk)).rc, '2009')
  const pw = `Kereta-${randomUUID()}`,
    ch = (current: string, next: string) => post('/staff/v1/auth/password', tk, { current, next })
  assert.equal((await ch('salah-sekali', pw)).rc, '2002')
  assert.equal((await ch(tmp, tmp)).rc, '2013')
  assert.equal((await ch(tmp, 'damri-damri-damri')).rc, '2013')
  assert.equal((await ch(tmp, 'pendek')).rc, '1001')
  assert.equal((await ch(tmp, pw)).rc, '0000')
  assert.equal((await login(tmp)).rc, '2002')
  assert.equal((await get(`${K}/desk`, tk)).rc, '2004', 'admin wajib verifikasi dua langkah')
  await q('UPDATE iam.session SET mfa_ok = true WHERE user_id = $1', [id])
  const desk = await get(`${K}/desk`, tk)
  assert.ok(desk.data.places.length)
  assert.equal((await get('/staff/v1/me', tk)).data.branch.name.includes('Lampung'), true)
  const j = await trip('DEMO-01', 4)
  assert.equal(
    (await get(`${K}/trips/${j}/seats?fromSeq=1&toSeq=2`, tk)).rc,
    '1002',
    'perjalanan cabang lain tidak ada',
  )
  const [jc] = await q('SELECT id FROM network.counter WHERE branch_id = $1 LIMIT 1', [jkt])
  assert.equal(
    (await post(`${K}/sessions`, tk, { counterId: jc.id, openingCash: 0 })).rc,
    '1002',
    'loket cabang lain ditolak',
  )
  const b = await bought(4)
  assert.equal((await post(`${A}/tickets/search`, tk, { q: b.booking.code })).data.count, 0)
  assert.equal((await get(`${A}/tickets/${b.ticket.id}`, tk)).rc, '1002')
  assert.equal(
    (
      await post(
        `${A}/refunds`,
        tk,
        {
          ticketId: b.ticket.id,
          expectedAmount: 1,
          reason: 'coba-coba',
          bankCode: 'BCA',
          accountNumber: '12345678',
        },
        key(),
      )
    ).rc,
    '1002',
  )
  assert.equal(
    (
      await call(S, 'PUT', `${A}/users/${id}/roles`, {
        token: adm.token,
        body: { roles: [{ code: 'AUDITOR', branchId: lpg }] },
      })
    ).rc,
    '0000',
  )
  assert.equal((await get(`${K}/desk`, tk)).rc, '2005', 'perubahan peran langsung berlaku')
  for (const [m, p, x] of [
    ['PUT', 'roles', { roles: [{ code: 'ADMIN', branchId: null }] }],
    ['POST', 'status', { active: false }],
    ['POST', 'password-reset', {}],
    ['POST', 'mfa-reset', {}],
  ] as const)
    assert.equal(
      (await call(S, m, `${A}/users/${adm.id}/${p}`, { token: adm.token, body: x })).rc,
      '2011',
      p,
    )
  const off = await post(`${A}/users/${id}/status`, adm.token, { active: false })
  assert.equal(off.data.staff.status, 'SUSPENDED')
  assert.equal((await get('/staff/v1/me', tk)).rc, '2001')
  assert.equal((await login(pw)).rc, '2002')
  await post(`${A}/users/${id}/status`, adm.token, { active: true })
  const rs = await post(`${A}/users/${id}/password-reset`, adm.token)
  assert.equal((await login(pw)).rc, '2002')
  await q(
    `UPDATE iam.app_user SET password_expires_at = now() - interval '1 minute' WHERE id = $1`,
    [id],
  )
  assert.equal(
    (await login(rs.data.temporaryPassword)).rc,
    '2002',
    'kata sandi sementara kedaluwarsa',
  )
  assert.equal((await call(P, 'GET', '/customer/v1/me', { token: fin.token })).rc, '2001')
  assert.doesNotMatch((await get(`${A}/users`, adm.token)).raw, /password_hash|a2id/)
  await post(`${A}/users/${id}/status`, adm.token, { active: false })
})
test('dua admin tidak bisa saling menonaktifkan bersamaan sampai habis', async () => {
  const adm = await staffOf('super_admin'),
    tag = randomUUID().slice(0, 8),
    n = await post(
      `${A}/users`,
      adm.token,
      {
        name: 'Admin Kedua',
        email: `adm-${tag}@demo.invalid`,
        employeeNo: `ADM-${tag}`,
        branchId: await branch('JKT'),
        roles: [{ code: 'SUPER_ADMIN', branchId: null }],
      },
      key(),
    )
  await q('UPDATE iam.app_user SET must_change_password = false WHERE id = $1', [n.data.staff.id])
  const two = await staffOf(`adm-${tag}`)
  await Promise.all([
    post(`${A}/users/${two.id}/status`, adm.token, { active: false }),
    post(`${A}/users/${adm.id}/status`, two.token, { active: false }),
  ])
  assert.ok(
    (
      await q(
        `SELECT count(*)::int AS n FROM iam.app_user u JOIN iam.user_role r ON r.user_id = u.id WHERE r.role_code = 'SUPER_ADMIN' AND u.status = 'ACTIVE'`,
      )
    )[0].n >= 1,
  )
  await q(`UPDATE iam.app_user SET status = 'ACTIVE' WHERE id = $1`, [adm.id])
  await q(`UPDATE iam.app_user SET status = 'SUSPENDED' WHERE id = $1`, [two.id])
})
