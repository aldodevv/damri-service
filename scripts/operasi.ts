// Mengisi database kosong dengan armada, akun, dan jadwal kerja. Semuanya lewat API, kecuali akun pertama dan data jaringan rute.
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { DemoPayment } from '../src/connectors/payment.js'
import { loadConfig } from '../src/platform/config.js'
import { Crypto, newTotpSecret } from '../src/platform/crypto.js'
import { createDb, loadDataKeys, one, sql } from '../src/platform/db.js'
import {
  type Account,
  assign,
  call,
  each,
  localTime,
  type Plan,
  PUBLIC,
  save,
  schedule,
  Session,
  SUPER_ADMIN_ID,
} from './operasi-lib.js'

const config = loadConfig()
const crypto = Crypto.fromFile(config.KEYRING_FILE)
const db = createDb(config, 2)
await loadDataKeys(db, crypto)
const owner = new pg.Client({ connectionString: process.env.MIGRATE_DATABASE_URL })
await owner.connect()
const rows = async (text: string, v: unknown[] = []) => (await owner.query(text, v)).rows
const step = (text: string) => console.log(`- ${text}`)

const password =
  process.env.OPERASI_PASSWORD?.trim() || `Lintas-${randomBytes(6).toString('base64url')}`
const day = (n: number) => localTime(Date.now() + n * 86_400_000, 7).slice(0, 10)
const between = (a: number, b: number) => randomInt(a, b + 1)
const pick = <T>(list: readonly T[]) => list[randomInt(list.length)]!

// bus per cabang dan kode wilayah pelat nomornya
const FLEET: Record<string, [number, string]> = {
  JKT: [13, 'B'],
  BDG: [4, 'D'],
  LPG: [5, 'BE'],
  SBY: [4, 'L'],
  PLB: [3, 'BG'],
  PNK: [3, 'KB'],
  MTR: [3, 'DR'],
  MKS: [2, 'DD'],
  PWT: [2, 'R'],
  YGY: [2, 'AB'],
  MDN: [1, 'BK'],
  PDG: [1, 'BA'],
  BJM: [1, 'DA'],
}
const MODEL: Record<string, [string, string, string]> = {
  BUS_BUSINESS: ['Hino', 'RK8', 'Laksana'],
  BUS_EXECUTIVE: ['Mercedes-Benz', 'OH 1626', 'Adiputro'],
  BUS_ROYAL: ['Scania', 'K360', 'Adiputro'],
  MEDIUM_LONG: ['Isuzu', 'NQR 81', 'Laksana'],
  HIACE: ['Toyota', 'HiAce Premio', 'Toyota'],
  SPRINTER: ['Mercedes-Benz', 'Sprinter 315', 'Mercedes-Benz'],
}
const PARTS = [
  ['TIRE', 'Depan kiri', 'Ban radial', 'Bridgestone', '295/80R22.5', 90_000, 1825],
  ['TIRE', 'Depan kanan', 'Ban radial', 'Bridgestone', '295/80R22.5', 90_000, 1825],
  ['TIRE', 'Belakang kiri', 'Ban radial', 'Gajah Tunggal', '295/80R22.5', 90_000, 1825],
  ['TIRE', 'Belakang kanan', 'Ban radial', 'Gajah Tunggal', '295/80R22.5', 90_000, 1825],
  ['BRAKE', 'Depan', 'Kampas rem', 'Nisshinbo', 'Set depan', 60_000, 540],
  ['BRAKE', 'Belakang', 'Kampas rem', 'Nisshinbo', 'Set belakang', 60_000, 540],
  ['ENGINE', 'Ruang mesin', 'Oli mesin', 'Pertamina', 'SAE 15W-40', 20_000, 180],
  ['ELECTRICAL', 'Bagasi samping', 'Aki', 'GS Astra', '12V 150Ah', 150_000, 730],
  ['SAFETY', 'Kabin', 'Alat pemadam api', 'Yamato', '3 kg', 1_000_000, 365],
] as const
const FIRST = [
  'Agus',
  'Bambang',
  'Cahyo',
  'Dedi',
  'Eko',
  'Fajar',
  'Gunawan',
  'Hendra',
  'Irwan',
  'Joko',
  'Kusnadi',
  'Lukman',
  'Mulyono',
  'Nanang',
  'Oman',
  'Parman',
  'Rahmat',
  'Slamet',
  'Tono',
  'Wahyu',
]
const LAST = [
  'Santoso',
  'Prasetyo',
  'Hidayat',
  'Setiawan',
  'Nugroho',
  'Saputra',
  'Kurniawan',
  'Wibowo',
  'Siregar',
  'Firmansyah',
]

// ----- akun pertama dan jaringan rute -----
const sqlFile = (name: string) =>
  readFileSync(join(process.cwd(), 'db/operasi', `${name}.sql`), 'utf8')
step('Memasang cabang, halte, rute, dan tarif')
await owner.query('BEGIN')
await owner.query(sqlFile('jaringan'))
await owner.query('SELECT network.apply_counter_city()')
await owner.query(
  `INSERT INTO iam.app_user (id, kind, full_name, email, employee_no, branch_id, password_hash, mfa_enabled)
   SELECT $1, 'STAFF', 'Ratna Wijayanti', 'super.admin@damri.test', 'DMR-0001', id, $2, true FROM iam.branch WHERE code = 'JKT'`,
  [SUPER_ADMIN_ID, await crypto.hashPassword(password)],
)
await owner.query(`INSERT INTO iam.user_role (user_id, role_code) VALUES ($1, 'SUPER_ADMIN')`, [
  SUPER_ADMIN_ID,
])
await owner.query(sqlFile('tarif'))
await owner.query('COMMIT')
await owner.query('ANALYZE')
const secret = newTotpSecret()
await sql`INSERT INTO iam.mfa (user_id, secret_enc, enabled_at) VALUES (${SUPER_ADMIN_ID}, ${crypto.encrypt(`iam.mfa:${SUPER_ADMIN_ID}`, secret)}, now())`.execute(
  db,
)

const accounts: Account[] = [
  {
    key: 'super_admin',
    label: 'Super Admin',
    name: 'Ratna Wijayanti',
    email: 'super.admin@damri.test',
    password,
    totp: secret,
  },
]
const boss = new Session(accounts[0]!, '10.20.0.1')
const branches: { id: string; code: string; zone: number }[] = await rows(
  `SELECT id, code, extract(hour FROM now() AT TIME ZONE timezone - now() AT TIME ZONE 'UTC')::int AS zone FROM iam.branch`,
)
const branch = (code: string) => branches.find((b) => b.code === code)!

// fungsi untuk mengganti kata sandi sementara pada masuk pertama
async function firstLogin(account: Account, temporary: string, ip: string) {
  const s = new Session(account, ip)
  await s.login(temporary)
  await s.post('/staff/v1/auth/password', { current: temporary, next: account.password })
  accounts.push(account)
}

// ----- pegawai kantor -----
step('Membuat akun Admin dan Auditor')
const office = [
  ['admin', 'Admin, semua cabang', 'Dimas Pratama', 'admin@damri.test', 'ADMIN', null],
  [
    'admin_jkt',
    'Admin, cabang Jakarta',
    'Sinta Lestari',
    'admin.jakarta@damri.test',
    'ADMIN',
    'JKT',
  ],
  ['auditor', 'Auditor', 'Yusuf Maulana', 'auditor@damri.test', 'AUDITOR', null],
] as const
for (const [i, [key, label, name, email, role, at]] of office.entries()) {
  const body = {
    name,
    email,
    employeeNo: `DMR-${String(i + 2).padStart(4, '0')}`,
    branchId: branch(at ?? 'JKT').id,
    roles: [{ code: role, branchId: at ? branch(at).id : null }],
  }
  const made = await boss.post('/staff/v1/admin/users', body)
  await firstLogin({ key, label, name, email, password }, made.temporaryPassword, `10.20.1.${i}`)
}

// ----- armada -----
const types: { id: string; code: string; class_code: string; capacity: number }[] = await rows(
  'SELECT id, code, class_code, capacity FROM fleet.vehicle_type',
)
// rute yang punya arah pulang di cabang yang sama dan tarif pada kelas yang sama
const pairs: {
  branch: string
  service: string
  name: string
  class: string
  out: string
  back: string
  m1: number
  m2: number
  km1: number
  km2: number
}[] = await rows(
  `WITH e AS (
     SELECT r.id, r.code, r.name, r.service, r.branch_id, COALESCE(r.distance_km, 50) AS km, max(s.offset_min) AS m,
       (array_agg(s.stop_id ORDER BY s.seq))[1] AS a, (array_agg(s.stop_id ORDER BY s.seq DESC))[1] AS z
     FROM network.route r JOIN network.route_stop s ON s.route_id = r.id GROUP BY r.id)
   SELECT b.code AS branch, x.service, x.name, k.class_code AS class, x.id AS out, y.id AS back, x.m AS m1, y.m AS m2, x.km AS km1, y.km AS km2
   FROM e x JOIN e y ON x.a = y.z AND x.z = y.a AND x.branch_id = y.branch_id AND x.code < y.code JOIN iam.branch b ON b.id = x.branch_id
   CROSS JOIN LATERAL (SELECT class_code FROM pricing.fare f WHERE f.route_id = x.id AND EXISTS (SELECT 1 FROM pricing.fare g WHERE g.route_id = y.id AND g.class_code = f.class_code) LIMIT 1) k
   WHERE x.m <= 620 ORDER BY b.code, x.service, x.m`,
)
const plans: Plan[] = []
let number = 0
const addVehicle = async (code: string, at: string, typeCode: string) => {
  const type = types.find((t) => t.code === typeCode)!
  const [chassisBrand, chassisModel, bodyBuilder] = MODEL[typeCode]!
  const odometerKm = between(18_000, 240_000)
  const n = ++number
  const documents = (['STNK', 'BLUE', 'KPS', 'INSURANCE'] as const).map((kind) => ({
    kind,
    number: `${kind}-${n}-${between(10_000, 99_999)}`,
    issuedOn: day(-between(30, 140)),
    expiresOn: day(between(60, 360)),
  }))
  const body = {
    code,
    plateNo: `${FLEET[at]![1]} ${7000 + n} D${String.fromCharCode(65 + (n % 26))}`,
    typeId: type.id,
    branchId: branch(at).id,
    yearMade: between(2019, 2026),
    odometerKm,
    fuelType: 'DIESEL',
    chassisNo: `MH${randomBytes(7).toString('hex').toUpperCase()}`,
    engineNo: `EN${randomBytes(4).toString('hex').toUpperCase()}`,
    chassisBrand,
    chassisModel,
    bodyBuilder,
    documents,
  }
  const v = await boss.post('/staff/v1/fleet/vehicles', body)
  const items = PARTS.map(
    ([category, position, name, brand, specSize, maxLifeKm, maxLifeDays], i) => ({
      category,
      position: position.toUpperCase().replaceAll(' ', '_'),
      name,
      brand,
      specSize,
      partNumber: `${category.slice(0, 3)}-${n}${i}`,
      installedOn: day(-between(10, Math.floor(maxLifeDays / 2))),
      installedKm: odometerKm - Math.min(odometerKm, between(500, Math.floor(maxLifeKm / 2))),
      maxLifeKm,
      maxLifeDays,
    }),
  )
  await boss.post(`/staff/v1/fleet/vehicles/${v.id}/components`, { items })
  return v.id as string
}
step('Mendaftarkan bus, dokumen, dan komponennya')
const wanted = Object.entries(FLEET).flatMap(([at, [count]]) => {
  const mine = pairs.filter((p) => p.branch === at)
  const every = Math.max(1, mine.length / count)
  return Array.from({ length: Math.min(count, mine.length) }, (_, i) => ({
    at,
    nth: i + 1,
    pair: mine[Math.floor(i * every)]!,
  }))
})
await each(wanted, 4, async ({ at, nth, pair }, i) => {
  const code = `${at}-${String(nth).padStart(2, '0')}`
  const choices = types.filter((t) => t.class_code === pair.class)
  const vehicleId = await addVehicle(code, at, choices[nth % choices.length]!.code)
  plans.push({
    vehicleId,
    code,
    branchId: branch(at).id,
    zone: branch(at).zone,
    legs: [
      { routeId: pair.out, minutes: pair.m1, km: pair.km1 },
      { routeId: pair.back, minutes: pair.m2, km: pair.km2 },
    ],
    next: 0,
    // sebagian berangkat segera supaya peta langsung hidup, sisanya menyusul
    freeAt: Date.now() + (i < 20 ? 4 + i : 30 + (i - 20) * 9) * 60_000,
  })
})

// ----- driver -----
step('Mendaftarkan driver')
const robots: Record<string, string> = {}
const crew = [
  ...['driver1', 'driver2', 'driver3'].map((key) => ({ key, at: 'JKT', robot: false })),
  ...Object.entries(FLEET).flatMap(([at, [count]]) =>
    Array.from({ length: Math.ceil(count * 1.25) }, (_, i) => ({
      key: `driver_${at.toLowerCase()}_${i + 1}`,
      at,
      robot: true,
    })),
  ),
].slice(0, 60)
const driverId: Record<string, string> = {}
await each(crew, 4, async ({ key, at, robot }, i) => {
  const name = `${FIRST[i % FIRST.length]} ${LAST[(i * 3 + Math.floor(i / FIRST.length)) % LAST.length]}`
  const email = `${key.replaceAll('_', '.')}@damri.test`
  const body = {
    name,
    email,
    employeeNo: `DMR-D${String(i + 1).padStart(3, '0')}`,
    branchId: branch(at).id,
    licenceClass: 'B2 Umum',
    licenceExpiresOn: day(between(200, 1500)),
  }
  const made = await boss.post('/staff/v1/drivers', body)
  driverId[key] = made.driver.id
  if (robot) robots[made.driver.id] = key
  await firstLogin(
    { key, label: `Driver ${at}`, name, email, password, branch: at, robot },
    made.temporaryPassword,
    `10.20.2.${i}`,
  )
})

// ----- jadwal -----
step('Menyusun jadwal 6 hari')
const count = await schedule(boss, plans, 6)
await assign(boss, new Map(Object.entries(robots)), plans, 20)

// bus A: 33 kursi dijual malam ini, sisanya ditutup
const showcase = pairs.find(
  (p) => p.branch === 'JKT' && p.service === 'INTERCITY' && p.class === 'BUSINESS',
)!
const tonight = Date.parse(`${day(0)}T20:00:00+07:00`)
const departA = tonight > Date.now() + 90 * 60_000 ? tonight : tonight + 86_400_000
const busA = await addVehicle('BUS-A', 'JKT', 'BUS_BUSINESS')
const tripA = await boss.post('/staff/v1/ops/trips', {
  routeId: showcase.out,
  departLocal: localTime(departA, 7),
  vehicleId: busA,
  driverId: driverId.driver1,
})
const seatPath = `/public/v1/trips/${tripA.id}/seats?fromSeq=1&toSeq=2`
const seats: string[] = (await call(PUBLIC, 'GET', seatPath)).cells
  .filter((c: { kind: string }) => c.kind === 'SEAT')
  .map((c: { no: string }) => c.no)
await boss.post(`/staff/v1/ops/trips/${tripA.id}/changes`, {
  change: { kind: 'SEATS', closed: seats.slice(33), count: 0 },
  reason: 'Hanya 33 kursi yang dijual',
})
// bus B: berangkat 45 menit lagi untuk dicoba sendiri dari HP driver
const busB = await addVehicle('BUS-B', 'JKT', 'BUS_BUSINESS')
await boss.post('/staff/v1/ops/trips', {
  routeId: showcase.out,
  departLocal: localTime(Date.now() + 45 * 60_000, 7),
  vehicleId: busB,
  driverId: driverId.driver2,
})

// ----- promo -----
step('Membuat promo')
const promos = [
  {
    code: 'AWALTAHUN',
    title: 'Awal tahun hemat 20%',
    description: 'Mulai 2027 dengan perjalanan yang lebih ringan.',
    badge: 'Terbatas',
    service: 'INTERCITY',
    mode: 'PERCENT',
    value: 20,
    maxDiscount: 60_000,
    minSpend: 50_000,
    quota: 500,
    perUser: 2,
    sortOrder: 10,
  },
  {
    code: 'BANDARA10',
    title: 'Ke bandara potong Rp10.000',
    description: 'Berlaku untuk semua angkutan bandara.',
    badge: 'Bandara',
    service: 'AIRPORT',
    mode: 'AMOUNT',
    value: 10_000,
    quota: 1000,
    perUser: 4,
    sortOrder: 20,
  },
  {
    code: 'JALANBARENG',
    title: 'Jalan bareng lebih hemat',
    description: 'Belanja minimal Rp400.000, potongan langsung 12%.',
    badge: 'Keluarga',
    mode: 'PERCENT',
    value: 12,
    maxDiscount: 90_000,
    minSpend: 400_000,
    quota: 300,
    perUser: 1,
    sortOrder: 30,
  },
]
for (const p of promos) {
  const made = await boss.post('/staff/v1/promos', {
    ...p,
    terms: ['Selama kuota masih ada', 'Tidak bisa digabung dengan promo lain'],
    validFrom: day(0),
    validTo: day(45),
    published: true,
  })
  await boss.post(`/staff/v1/promos/${made.id}/submit`)
  await boss.post(`/staff/v1/promos/${made.id}/decision`, { approve: true })
}

// ----- penumpang dan pesanan pertama -----
step('Membuat akun penumpang dan pesanan pertama')
const gateway = new DemoPayment(config.PAYMENT_WEBHOOK_SECRET)
const people = [
  ['+6281200000001', 'Budi Hartono'],
  ['+6281200000002', 'Sari Anggraini'],
  ['+6281200000003', 'Tuti Handayani'],
  ['+6281200000004', 'Rizki Ramadhan'],
  ['+6281200000005', 'Maya Puspita'],
  ['+6281200000006', 'Hasan Basri'],
] as const
// kode OTP diambil dari database karena SMS belum tersambung
async function otp(phone: string) {
  const hash = crypto.hmac('phone', phone).toString('hex')
  const o = (await one(
    db,
    sql<{
      id: string
      payload_enc: Buffer
    }>`SELECT id, payload_enc FROM iam.otp WHERE phone_hash = ${hash} AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`,
  ))!
  return (JSON.parse(crypto.decrypt(`iam.otp:${o.id}`, o.payload_enc)) as { code: string }).code
}
const open: { id: string; to: number }[] = await rows(
  `SELECT t.id, (SELECT max(seq) FROM ops.trip_stop s WHERE s.trip_id = t.id) AS to FROM ops.trip t
   WHERE t.status = 'SCHEDULED' AND t.vehicle_id <> ALL ($1::uuid[]) AND t.depart_at > now() + interval '3 hours' ORDER BY random() LIMIT 60`,
  [[busA, busB]],
)
let sold = 0
await each([...people], 3, async ([phone, name], i) => {
  const ip = `10.20.3.${i}`
  await call(PUBLIC, 'POST', '/public/v1/auth/otp', { body: { phone }, ip })
  const { accessToken: token } = await call(PUBLIC, 'POST', '/public/v1/auth/otp/verify', {
    body: { phone, code: await otp(phone), name },
    ip,
  })
  for (const trip of open.slice(i * 10, i * 10 + 10)) {
    try {
      const map = await call(
        PUBLIC,
        'GET',
        `/public/v1/trips/${trip.id}/seats?fromSeq=1&toSeq=${trip.to}`,
        { ip },
      )
      if (!map.trip.canBook) continue
      const free = map.cells
        .filter((c: { selectable: boolean }) => c.selectable)
        .map((c: { no: string }) => c.no)
      const chosen: string[] = map.trip.seatSelection ? free.slice(0, between(1, 3)) : []
      const seatsOf = chosen.length ? chosen.map((seatNo) => ({ seatNo })) : [{}]
      const base = { fromSeq: 1, toSeq: trip.to }
      const quote = await call(PUBLIC, 'POST', `/public/v1/trips/${trip.id}/quote`, {
        body: { ...base, passengers: seatsOf },
        ip,
      })
      const passengers = seatsOf.map((s, n) => ({
        ...s,
        name: n ? `${pick(FIRST)} ${name.split(' ')[1]}` : name,
        title: n ? 'ADULT_MALE' : i % 2 ? 'ADULT_FEMALE' : 'ADULT_MALE',
      }))
      const body = {
        tripId: trip.id,
        ...base,
        expectedTotal: quote.total,
        contact: { name, phone },
        passengers,
      }
      const order = await call(PUBLIC, 'POST', '/customer/v1/bookings', { token, body, ip })
      await call(PUBLIC, 'POST', `/customer/v1/bookings/${order.id}/payments`, {
        token,
        body: { method: order.paymentMethods[0].code },
        ip,
      })
      const [pay] = await rows(
        'SELECT provider_ref, amount FROM sales.payment WHERE booking_id = $1',
        [order.id],
      )
      const raw = JSON.stringify({
        eventId: randomUUID(),
        reference: pay.provider_ref,
        amount: Number(pay.amount),
        status: 'PAID',
      })
      const ts = String(Math.floor(Date.now() / 1000))
      const headers = {
        'content-type': 'application/json',
        'x-timestamp': ts,
        'x-signature': gateway.sign(raw, ts),
      }
      const paid = await fetch(`${PUBLIC}/webhook/v1/payments/demo`, {
        method: 'POST',
        body: raw,
        headers,
      })
      if (!paid.ok) throw new Error(`pembayaran ${paid.status}`)
      sold++
    } catch (e) {
      console.log(`  pesanan dilewati: ${(e as Error).message.slice(0, 160)}`)
    }
  }
})

save('akun.json', {
  accounts,
  robots,
  passengers: people.map(([phone, name]) => ({ phone, name })),
})
save('jadwal.json', plans)
console.log(
  `Selesai: ${number} bus, ${crew.length} driver, ${count + 2} perjalanan, ${sold} pesanan lunas.`,
)
await owner.end()
await db.destroy()
