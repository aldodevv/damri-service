import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { decodePath, simulatePositions } from '../src/live.js'
import { call, customer, db, P, q, S, staffOf } from './harness.js'

const B = '/public/v1/map/buses'
test('peta umum: hanya bus reguler di jalan, tanpa identitas bus, dan bisa dimatikan', async () => {
  await simulatePositions(db)
  const r = await call(P, 'GET', B),
    d = r.data
  assert.equal(d.enabled, true)
  assert.ok(d.count > 0)
  assert.equal(d.count, d.items.length)
  assert.equal(d.simulated, true)
  assert.equal(
    d.services.reduce((n: number, s: any) => n + s.count, 0),
    d.count,
  )
  const plates = await q('SELECT plate_no, code FROM fleet.vehicle')
  for (const v of plates) {
    assert.ok(!r.raw.includes(`"${v.code}"`))
    assert.ok(!r.raw.includes(v.plate_no))
  }
  const going = await q(`SELECT id FROM ops.trip WHERE status = 'DEPARTED' AND group_id IS NULL`)
  for (const x of d.items) assert.ok(going.some((g) => g.id === x.id))

  const one = (await call(P, 'GET', `${B}/${d.items[0].id}`)).data
  assert.equal(one.doneKm + one.leftKm, one.km)
  assert.ok(one.progressPct >= 0 && one.progressPct <= 99)
  assert.equal(one.position.simulated, true)
  assert.equal(one.stops.filter((s: any) => s.state === 'NEXT').length, 1)
  assert.equal(one.stops.find((s: any) => s.state === 'NEXT').name, one.nextStop.name)
  assert.equal(one.stops[0].state, 'PASSED')
  // Jalur yang dikirim memang melewati bus.
  const line = decodePath(one.path, '?'.repeat(one.path.length), []),
    near = Math.min(
      ...line.lat.slice(1).map((_, i) => {
        const kx = Math.cos((one.position.lat * Math.PI) / 180) * 111_320,
          ax = (line.lng[i]! - one.position.lng) * kx,
          ay = (line.lat[i]! - one.position.lat) * 110_574,
          dx = (line.lng[i + 1]! - line.lng[i]!) * kx,
          dy = (line.lat[i + 1]! - line.lat[i]!) * 110_574,
          l = dx * dx + dy * dy,
          f = l ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l)) : 0
        return Math.hypot(ax + f * dx, ay + f * dy)
      }),
    )
  assert.ok(near < 200, `bus ${Math.round(near)} m dari jalur`)
  if (one.search) {
    const s = one.search,
      t = await call(
        P,
        'GET',
        `/public/v1/trips?from=${encodeURIComponent(s.fromId)}&to=${encodeURIComponent(s.toId)}&date=${s.date}&passengers=1`,
      )
    assert.ok(t.data.items.length > 0, 'tombol cari jadwal tidak boleh berakhir kosong')
  }

  const [w] = await q(`SELECT id FROM ops.trip WHERE status = 'SCHEDULED' LIMIT 1`)
  assert.equal((await call(P, 'GET', `${B}/${w.id}`)).rc, '1002')
  await q(
    `UPDATE network.route SET active = false WHERE id = (SELECT route_id FROM ops.trip WHERE id = $1)`,
    [d.items[0].id],
  )
  assert.equal((await call(P, 'GET', `${B}/${d.items[0].id}`)).rc, '1002')
  await q(
    `UPDATE network.route SET active = true WHERE id = (SELECT route_id FROM ops.trip WHERE id = $1)`,
    [d.items[0].id],
  )
  // Dimatikan lewat halaman Pengaturan: hanya Super Admin, dan hanya menerima ya atau tidak.
  const [boss, admin] = await Promise.all([staffOf('super_admin'), staffOf('admin')]),
    set = (value: unknown, token = boss.token) =>
      call(S, 'PUT', '/staff/v1/admin/settings/map.public_live', {
        token,
        body: { value, reason: 'Uji peta umum' },
      })
  assert.equal((await set(false, admin.token)).rc, '2005')
  assert.equal((await set('false')).rc, '1001')
  assert.equal((await set(0)).rc, '1001')
  const saved = await set(false)
  assert.equal(saved.rc, '0000')
  assert.equal(saved.data.valueText, 'Tidak')
  assert.equal(saved.data.value, false)
  const off = (await call(P, 'GET', B)).data
  assert.equal(off.enabled, false)
  assert.equal(off.count, 0)
  assert.equal((await call(P, 'GET', `${B}/${d.items[0].id}`)).rc, '1002')
  assert.equal((await set(true)).data.valueText, 'Ya')
})

test('petak peta: publik di port penumpang, wajib izin driver di port pegawai, nomor aneh ditolak', async () => {
  for (const bad of ['16/0/0', '3/8/0', '3/0/8', '3/-1/0', '3/a/0', '3/1.5/0'])
    assert.equal((await call(P, 'GET', `/public/v1/map/tiles/${bad}`)).rc, '1001', bad)
  assert.equal((await call(P, 'GET', '/public/v1/map/tiles/9/0/0')).rc, '1002')
  const u = '/staff/v1/field/map/tiles/9/408/264',
    [driver, auditor, c] = await Promise.all([staffOf('driver1'), staffOf('auditor'), customer()])
  assert.equal((await call(S, 'GET', u)).rc, '2001')
  assert.equal((await call(S, 'GET', u, { token: c.token })).rc, '2001')
  assert.equal((await call(S, 'GET', u, { token: auditor.token })).rc, '2005')
  if (!existsSync(process.env.MAP_FILE ?? '../../data/peta/indonesia.pmtiles')) return
  const r = await fetch(`${P}/public/v1/map/tiles/9/408/264`)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('cache-control')!, /max-age/)
  assert.ok((await r.arrayBuffer()).byteLength > 500)
  assert.equal(
    (await fetch(`${S}${u}`, { headers: { authorization: `Bearer ${driver.token}` } })).status,
    200,
  )
})

test('peta tugas: driver hanya melihat perjalanannya sendiri', async () => {
  const [driver, other, admin] = await Promise.all([
      staffOf('driver1'),
      staffOf('auditor'),
      staffOf('admin'),
    ]),
    sql = (own: string) =>
      `SELECT t.id FROM ops.trip t WHERE t.status <> 'CANCELLED' AND ${own} EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = t.id AND x.active AND w.user_id = $1) ORDER BY t.depart_at DESC LIMIT 1`
  const [mine] = await q(sql(''), [driver.id]),
    [not] = await q(sql('NOT'), [driver.id])
  assert.ok(mine && not)
  const u = (id: string) => `/staff/v1/field/trips/${id}/map`,
    d = (await call(S, 'GET', u(mine.id), { token: driver.token })).data
  assert.ok(d.stops.length > 1)
  assert.equal(d.doneKm + d.leftKm, d.km)
  assert.equal((await call(S, 'GET', u(not.id), { token: driver.token })).rc, '1002')
  assert.equal((await call(S, 'GET', u(mine.id))).rc, '2001')
  assert.equal((await call(S, 'GET', u(mine.id), { token: other.token })).rc, '2005')
  assert.ok(
    ['1002', '2005'].includes((await call(S, 'GET', u(mine.id), { token: admin.token })).rc),
  )
})
