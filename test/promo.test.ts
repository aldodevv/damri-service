import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, customer, key, order, P, q, S, staffOf, trip } from './harness.js'

const day = (n: number) => new Date(Date.now() + 7 * 36e5 + n * 864e5).toISOString().slice(0, 10),
  U = '/staff/v1/promos'
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
])

test('promo: dari dashboard ke web, harga dihitung server, dan hanya memotong perjalanan yang tercakup', async () => {
  const [admin, boss, auditor, c] = await Promise.all([
      staffOf('admin'),
      staffOf('super_admin'),
      staffOf('auditor'),
      customer(),
    ]),
    id = await trip('DEMO-01', 1)
  const [t] = await q(
    `SELECT t.route_id, r.service, y.class_code, t.service_date::text AS d FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id WHERE t.id = $1`,
    [id],
  )
  const as = (u: { token: string }, m: string, path: string, body?: unknown, k?: string) =>
    call(S, m, U + path, { token: u.token, body, key: k })
  const price = {
    service: t.service,
    routeId: t.route_id,
    classCode: t.class_code,
    mode: 'PERCENT',
    value: 20,
    validFrom: day(0),
    validTo: day(20),
  }
  const ref = (await as(admin, 'POST', '/preview', price)).data
  assert.ok(ref.highestFare > 0 && ref.example)
  assert.equal(ref.promoPrice, null)
  const original = ref.highestFare,
    p1 = (await as(admin, 'POST', '/preview', { ...price, originalPrice: original })).data
  assert.equal(p1.promoPrice, original - Math.round(original * 0.2))
  assert.equal(p1.percentOff, 20)
  assert.equal(p1.problem, null)
  assert.match(
    (await as(admin, 'POST', '/preview', { ...price, originalPrice: original + 1 })).data.problem,
    /lebih tinggi/,
  )
  const exact = (
    await as(admin, 'POST', '/preview', {
      ...price,
      mode: 'PRICE',
      originalPrice: original,
      value: original - 15000,
    })
  ).data
  assert.equal(exact.promoPrice, original - 15000)

  const body = {
    ...price,
    code: 'ujiapi',
    title: 'Uji promo',
    description: 'Promo untuk uji otomatis.',
    terms: ['Syarat satu', 'Syarat dua'],
    badge: 'Uji',
    originalPrice: original,
    quota: 5,
    perUser: 1,
  }
  for (const bad of [
    { code: 'a b' },
    { validTo: '2020-01-01' },
    { value: 101 },
    { value: 0 },
    { quota: 0 },
    { travelFrom: day(1) },
    { mode: 'PRICE', value: original },
    { minSpend: original + 1 },
    { status: 'APPROVED' },
    { promoPrice: 1 },
  ])
    assert.equal(
      (await as(admin, 'POST', '', { ...body, ...bad }, key())).rc,
      '1001',
      JSON.stringify(bad),
    )
  assert.equal(
    (await as(admin, 'POST', '', { ...body, originalPrice: original + 1000 }, key())).rc,
    '3015',
    'harga coret tidak boleh dilebihkan',
  )
  assert.equal((await as(auditor, 'POST', '', body, key())).rc, '2005')
  assert.equal((await as(c, 'POST', '', body, key())).rc, '2001')
  const k = key(),
    a = await as(admin, 'POST', '', body, k),
    b = await as(admin, 'POST', '', body, k)
  assert.equal(a.data.id, b.data.id)
  const pid = a.data.id as string
  assert.equal(a.data.code, 'UJIAPI')
  assert.equal(a.data.promoPrice, p1.promoPrice)
  assert.equal(a.data.show, 'DRAFT')
  assert.equal((await as(admin, 'POST', '', body, key())).rc, '3016')
  assert.equal(
    (await as(admin, 'PUT', `/${pid}`, { ...body, title: 'Uji promo baru' })).data.title,
    'Uji promo baru',
  )
  assert.equal(
    (
      await as(admin, 'POST', `/${pid}/image`, {
        contentType: 'image/png',
        dataBase64: Buffer.from('<svg onload=alert(1)>').toString('base64'),
      })
    ).rc,
    '1001',
  )
  assert.equal(
    (
      await as(admin, 'POST', `/${pid}/image`, {
        contentType: 'image/png',
        dataBase64: PNG.toString('base64'),
      })
    ).status,
    201,
  )

  const web = async () =>
    ((await call(P, 'GET', '/public/v1/promos')).data as any[]).find((x) => x.code === 'UJIAPI')
  assert.equal(await web(), undefined, 'draf tidak tampil')
  assert.equal((await call(P, 'GET', `/public/v1/promos/${pid}/image`)).rc, '1002')
  assert.equal((await as(admin, 'POST', `/${pid}/submit`, {})).data.status, 'PENDING')
  assert.equal(
    (await as(admin, 'PUT', `/${pid}`, body)).status,
    409,
    'yang sudah diajukan terkunci',
  )
  assert.equal(
    (await as(admin, 'POST', `/${pid}/decision`, { approve: true })).rc,
    '2005',
    'Admin tidak bisa mengesahkan',
  )
  assert.equal(
    (await as(boss, 'POST', `/${pid}/decision`, { approve: false })).rc,
    '1001',
    'menolak wajib beralasan',
  )
  assert.equal(
    (await as(boss, 'POST', `/${pid}/decision`, { approve: false, note: 'Perbaiki judul' })).data
      .decisionNote,
    'Perbaiki judul',
  )
  assert.equal((await as(admin, 'PUT', `/${pid}`, body)).data.status, 'DRAFT')
  await as(admin, 'POST', `/${pid}/submit`, {})
  const ok = (await as(boss, 'POST', `/${pid}/decision`, { approve: true })).data
  assert.equal(ok.show, 'LIVE')
  assert.equal((await as(admin, 'PUT', `/${pid}`, body)).status, 409)

  const w = await web()
  assert.equal(w.originalPrice, original)
  assert.equal(w.promoPrice, p1.promoPrice)
  assert.deepEqual(w.terms, ['Syarat satu', 'Syarat dua'])
  assert.ok(w.search.fromId.startsWith('S:'))
  for (const x of ['used', 'quota', 'createdBy']) assert.ok(!(x in w))
  const img = await fetch(`${P}/public/v1/promos/${pid}/image`)
  assert.equal(img.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG)

  const free = (
    await call(P, 'GET', `/public/v1/trips/${id}/seats?fromSeq=1&toSeq=2`)
  ).data.cells.find((x: any) => x.selectable)?.no
  const quote = async (tid: string) =>
    (
      await call(P, 'POST', `/public/v1/trips/${tid}/quote`, {
        body: { fromSeq: 1, toSeq: 2, passengers: [{ addons: [] }], promoCode: 'UJIAPI' },
      })
    ).data
  const mine = await quote(id)
  assert.equal(mine.promo.applied, true)
  assert.equal(mine.discount, Math.round(mine.fareTotal * 0.2))
  const [other] = await q(
    `SELECT t.id FROM ops.trip t WHERE t.route_id <> $1 AND t.status = 'SCHEDULED' AND t.depart_at > now() + interval '1 day' AND t.group_id IS NULL AND pricing.try_total(t.id, 1, 2) IS NOT NULL LIMIT 1`,
    [t.route_id],
  )
  const no = await quote(other.id)
  assert.equal(no.promo.applied, false)
  assert.match(no.promo.message, /perjalanan ini/)
  assert.equal(no.discount, 0)
  const o = await order(id, [free], { promoCode: 'UJIAPI' }),
    sale = await call(P, 'POST', '/customer/v1/bookings', {
      token: c.token,
      key: key(),
      body: { ...o, expectedTotal: o.expectedTotal - Math.round(o.expectedTotal * 0.2) },
    })
  assert.equal(sale.status, 201, sale.desc)
  assert.equal((await as(admin, 'GET', `/${pid}`)).data.used, 1)

  assert.equal(
    (await as(admin, 'POST', `/${pid}/visibility`, { published: false })).data.show,
    'HIDDEN',
  )
  assert.equal(await web(), undefined)
  assert.equal((await quote(id)).promo.applied, true, 'kode khusus tetap berlaku')
  assert.equal(
    (await as(admin, 'POST', `/${pid}/stop`, { reason: 'Selesai uji' })).data.status,
    'RETIRED',
  )
  assert.equal((await quote(id)).promo.applied, false)
  const own = (await as(boss, 'POST', '', { ...body, code: 'UJIBOS' }, key())).data
  await as(boss, 'POST', `/${own.id}/submit`, {})
  assert.equal(
    (await as(boss, 'POST', `/${own.id}/decision`, { approve: true })).data.status,
    'APPROVED',
    'Super Admin boleh mengesahkan sendiri',
  )
  await as(boss, 'POST', `/${own.id}/stop`, { reason: 'Selesai uji' })
  assert.ok(
    (
      await q(
        `SELECT count(*)::int AS n FROM audit.log WHERE entity = 'pricing.promo' AND entity_id = $1`,
        [pid],
      )
    )[0].n >= 6,
    'semua perubahan tercatat',
  )
})
