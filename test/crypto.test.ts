import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { connect } from 'node:tls'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { inspectRoutes } from '../src/platform/app.js'
import { loadConfig, tlsOptions } from '../src/platform/config.js'
import { Crypto, generateKeyring, matchTotp, totp, totpStep } from '../src/platform/crypto.js'
import { RC } from '../src/platform/rc.js'
import { CONTROLLERS } from '../src/surfaces.js'

test('kunci data dibungkus ML-KEM-1024 + X25519 dan hanya terbuka dengan keyring yang benar', () => {
  const ring = generateKeyring(),
    a = new Crypto(ring),
    w = a.createDataKey()
  assert.equal(w.kem_ct.length, 1568)
  a.loadDataKey(w, true)
  const box = a.encrypt('sales.ticket.nik:1', '3201010101010001')
  const again = new Crypto(ring)
  again.loadDataKey(w, true)
  assert.equal(again.decrypt('sales.ticket.nik:1', box), '3201010101010001')
  assert.throws(() => again.decrypt('sales.ticket.nik:2', box), 'dipindah ke baris lain')
  const bad = Buffer.from(box)
  bad[bad.length - 1]! ^= 1
  assert.throws(() => again.decrypt('sales.ticket.nik:1', bad), 'diubah satu bit')
  assert.notDeepEqual(a.encrypt('x', 'sama'), a.encrypt('x', 'sama'))
  assert.throws(
    () => new Crypto({ ...ring, mlkem: generateKeyring().mlkem }).loadDataKey(w, true),
    'ML-KEM salah saja',
  )
  assert.throws(
    () => new Crypto({ ...ring, x25519: generateKeyring().x25519 }).loadDataKey(w, true),
    'X25519 salah saja',
  )
})
test('tanda tangan ML-DSA-65 menolak isi, konteks, dan kunci lain', () => {
  const a = new Crypto(generateKeyring()),
    s = a.sign('ctx', 'isi')
  assert.equal(s.length, 3309)
  assert.ok(a.verify('ctx', 'isi', s))
  assert.ok(!a.verify('ctx', 'isi.', s))
  assert.ok(!a.verify('lain', 'isi', s))
  assert.ok(!new Crypto(generateKeyring()).verify('ctx', 'isi', s))
})
test('Argon2id dan TOTP', async () => {
  const a = new Crypto(generateKeyring()),
    h = await a.hashPassword('contoh-uji')
  assert.ok(await a.verifyPassword('contoh-uji', h))
  assert.ok(!(await a.verifyPassword('contoh-uj1', h)))
  assert.ok(!(await a.verifyPassword('x', null)))
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082') // vektor uji RFC 6238
  const n = totpStep(),
    sec = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  assert.equal(matchTotp(sec, totp(sec, n), 0), n)
  assert.equal(matchTotp(sec, totp(sec, n), n + 1), null)
})

const shake = (port: number, o: object) =>
  new Promise<{ proto: string | null; cipher: string } | null>((ok) => {
    const s = connect(
      { port, host: 'localhost', ca: readFileSync(`${process.env.TEST_TMP}/cert.pem`), ...o },
      () => {
        ok({ proto: s.getProtocol(), cipher: s.getCipher().name })
        s.destroy()
      },
    )
    s.on('error', () => ok(null))
  })
for (const mode of ['prefer', 'require'] as const)
  test(`TLS mode ${mode}`, async () => {
    const srv = createServer(
      tlsOptions(
        { TLS_PQC: mode },
        readFileSync(`${process.env.TEST_TMP}/cert.pem`),
        readFileSync(`${process.env.TEST_TMP}/key.pem`),
      ),
      (_, r) => r.end(),
    )
    await new Promise<void>((r) => srv.listen(0, r))
    const port = (srv.address() as AddressInfo).port
    assert.deepEqual(await shake(port, { ecdhCurve: 'X25519MLKEM768' }), {
      proto: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
    })
    assert.equal(
      (await shake(port, { ecdhCurve: 'X25519' })) !== null,
      mode === 'prefer',
      'klien lama',
    )
    assert.equal(await shake(port, { maxVersion: 'TLSv1.2' }), null, 'TLS 1.2 ditolak')
    srv.close()
  })
test('server menolak menyala dengan pengaturan tidak aman', () => {
  const e = {
    APP_ENV: 'staging',
    DATABASE_URL: 'x',
    KEYRING_FILE: 'x',
    PAYMENT_WEBHOOK_SECRET: 'x'.repeat(32),
  }
  assert.throws(() => loadConfig(e), /DATABASE_CA_FILE.*TLS_CERT/)
  assert.throws(() => loadConfig({ ...e, PAYMENT_WEBHOOK_SECRET: 'pendek' }))
  assert.throws(
    () => loadConfig({ ...e, APP_ENV: 'production', DATABASE_CA_FILE: 'x', TLS_AT_PROXY: 'true' }),
    /terkunci/,
  )
})
test('rute salah permukaan ditolak saat menyala; RC unik dan desc singkat', () => {
  assert.throws(() => inspectRoutes('PUBLIC', CONTROLLERS.STAFF), /Rute tidak aman/)
  assert.throws(() => inspectRoutes('STAFF', CONTROLLERS.PUBLIC), /Rute tidak aman/)
  const all = Object.values(RC)
  assert.equal(new Set(all.map((r) => r[0])).size, all.length)
  assert.ok(all.every((r) => r[2].length <= 40))
})
