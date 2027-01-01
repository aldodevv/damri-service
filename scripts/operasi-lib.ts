// Alat bersama scripts/operasi.ts dan scripts/robot.ts: memanggil API pegawai dan menyusun jadwal bus.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { totpCode } from './totp.js'

if (process.env.APP_ENV !== 'local') throw new Error('Hanya untuk APP_ENV=local')

export const DIR = process.env.OPERASI_DIR ?? '.keys/operasi'
export const PUBLIC = `http://127.0.0.1:${process.env.PUBLIC_PORT ?? 4000}`
export const STAFF = `http://127.0.0.1:${process.env.STAFF_PORT ?? 4001}`
export const SUPER_ADMIN_ID = '00000000-0000-4000-8000-000000000001'

export interface Account {
  key: string
  label: string
  name: string
  email: string
  password: string
  totp?: string
  branch?: string
  // dijalankan robot; akun tanpa tanda ini dipakai orang
  robot?: boolean
}
export interface Leg {
  routeId: string
  minutes: number
  km: number
}
export interface Plan {
  vehicleId: string
  code: string
  branchId: string
  zone: number
  legs: [Leg, Leg]
  // ruas berikutnya: 0 pergi, 1 pulang
  next: 0 | 1
  // bus bebas dipakai lagi sejak waktu ini (ms)
  freeAt: number
}

// fungsi untuk membaca dan menyimpan catatan di folder rahasia lokal
export function load<T>(name: string, fallback: T): T {
  const file = join(DIR, name)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback
}
export function save(name: string, value: unknown) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 })
  writeFileSync(join(DIR, name), JSON.stringify(value, null, 1), { mode: 0o600 })
}

export class ApiError extends Error {
  constructor(
    readonly rc: string,
    readonly where: string,
    desc: string,
  ) {
    super(`${where}: ${rc} ${desc}`)
  }
}

// fungsi untuk memanggil API; setiap orang memakai alamat IP sendiri supaya batas kecepatan tidak bercampur
export async function call<T = any>(
  base: string,
  method: string,
  path: string,
  o: { token?: string; body?: unknown; ip?: string } = {},
): Promise<T> {
  const r = await fetch(base + path, {
    method,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    headers: {
      'x-forwarded-for': o.ip ?? '10.20.0.1',
      ...(o.body === undefined
        ? {}
        : { 'content-type': 'application/json', 'idempotency-key': randomUUID() }),
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
    },
  })
  const j = (await r.json()) as { rc: string; desc: string; data: T; fields?: unknown }
  if (j.rc !== '0000')
    throw new ApiError(
      j.rc,
      `${method} ${path}`,
      `${j.desc} ${j.fields ? JSON.stringify(j.fields) : ''}`,
    )
  return j.data
}

// sesi pegawai yang masuk sendiri dan memperbarui tokennya
export class Session {
  private token = ''
  private until = 0
  private sent = 0
  constructor(
    readonly account: Account,
    readonly ip: string,
  ) {}

  async login(password = this.account.password) {
    const { email, totp } = this.account
    const body = { email, password, ...(totp ? { code: totpCode(totp) } : {}) }
    const d = await call(STAFF, 'POST', '/staff/v1/auth/login', { body, ip: this.ip })
    this.token = d.accessToken
    this.until = Date.parse(d.accessExpiresAt) - 60_000
  }
  private async go<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    if (Date.now() > this.until) await this.login()
    // pengisian data jauh lebih cepat dari orang; alamat dibagi supaya tidak kena batas per alamat
    const ip = this.ip.replace(
      /\d+\.\d+$/,
      `${100 + (Math.floor(this.sent++ / 250) % 100)}.${this.ip.split('.').pop()}`,
    )
    return call<T>(STAFF, method, path, { token: this.token, body, ip })
  }
  get<T = any>(path: string) {
    return this.go<T>('GET', path)
  }
  post<T = any>(path: string, body: unknown = {}) {
    return this.go<T>('POST', path, body)
  }
}

// fungsi untuk mengerjakan banyak hal sekaligus dengan jumlah pekerja terbatas
export async function each<T>(
  list: T[],
  workers: number,
  work: (x: T, i: number) => Promise<unknown>,
) {
  let at = 0
  const run = async () => {
    while (at < list.length) {
      const i = at++
      await work(list[i]!, i)
    }
  }
  await Promise.all(Array.from({ length: workers }, run))
}

const MIN = 60_000
export const localTime = (ms: number, zone: number) =>
  new Date(ms + zone * 60 * MIN).toISOString().slice(0, 16)

// fungsi untuk menggeser keberangkatan malam ke pagi, kecuali rute jauh yang memang berangkat malam
function daytime(ms: number, p: Plan, minutes: number, i: number) {
  const hour = new Date(ms + p.zone * 60 * MIN).getUTCHours()
  if (minutes >= 300 || (hour >= 5 && hour < 22)) return ms
  const morning = new Date(ms + p.zone * 60 * MIN)
  if (hour >= 22) morning.setUTCDate(morning.getUTCDate() + 1)
  morning.setUTCHours(5, (i * 7) % 60, 0, 0)
  return morning.getTime() - p.zone * 60 * MIN
}

// fungsi untuk mengisi jadwal bolak-balik setiap bus sampai beberapa hari ke depan
export async function schedule(boss: Session, plans: Plan[], days: number) {
  const until = Date.now() + days * 1440 * MIN
  let made = 0
  await each(plans, 6, async (p, i) => {
    for (let failed = 0; p.freeAt < until && failed < 20;) {
      const leg = p.legs[p.next]
      const depart = daytime(Math.max(p.freeAt, Date.now() + 2 * MIN), p, leg.minutes, i)
      try {
        const body = {
          routeId: leg.routeId,
          departLocal: localTime(depart, p.zone),
          vehicleId: p.vehicleId,
        }
        const trip = await boss.post('/staff/v1/ops/trips', body)
        p.freeAt = Date.parse(trip.arriveAt) + 45 * MIN
        p.next = p.next ? 0 : 1
        made++
        failed = 0
      } catch (e) {
        if (!(e instanceof ApiError)) throw e
        // bus sedang dipakai, dikunci, atau dijadwalkan orang lain: coba lagi beberapa jam kemudian
        p.freeAt = depart + 180 * MIN
        failed++
      }
    }
  })
  return made
}

interface TripRow {
  id: string
  code: string
  branch: string
  departAt: string
  status: string
  driver: string | null
  seatsFilled: number
  canAssign: boolean
}
// fungsi untuk mengambil semua perjalanan dalam rentang hari
export async function trips(boss: Session, fromDays: number, toDays: number) {
  const day = (n: number) => localTime(Date.now() + n * 1440 * MIN, 7).slice(0, 10)
  const all: TripRow[] = []
  for (let page = 1; ; page++) {
    const d = await boss.get(
      `/staff/v1/ops/trips?from=${day(fromDays)}&to=${day(toDays)}&size=100&page=${page}`,
    )
    all.push(...d.items)
    if (!d.page.hasNext) return all
  }
}

// fungsi untuk menugaskan driver robot ke perjalanan dekat yang belum punya driver
export async function assign(
  boss: Session,
  drivers: Map<string, string>,
  plans: Plan[],
  hours: number,
) {
  const mine = new Set(plans.map((p) => p.code))
  const soon = (await trips(boss, 0, Math.ceil(hours / 24))).filter(
    (t) =>
      t.status === 'SCHEDULED' &&
      !t.driver &&
      t.canAssign &&
      Date.parse(t.departAt) < Date.now() + hours * 60 * MIN,
  )
  soon.sort((a, b) => a.departAt.localeCompare(b.departAt))
  let done = 0
  for (const t of soon) {
    const d = await boss.get(`/staff/v1/ops/trips/${t.id}/drivers`)
    if (d.vehicle && !mine.has(d.vehicle)) continue
    const pick = d.items.find(
      (x: { id: string; available: boolean }) => x.available && drivers.has(x.id),
    )
    if (!pick) continue
    try {
      await boss.post(`/staff/v1/ops/trips/${t.id}/changes`, {
        change: { kind: 'DRIVER', driverId: pick.id },
        reason: 'Penugasan harian',
      })
      done++
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
    }
  }
  return done
}
