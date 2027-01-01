// Pengganti driver sungguhan: konfirmasi, periksa bus, berangkat, dan tiba lewat API yang sama dengan aplikasi HP driver.
// Akun tanpa tanda robot dan perjalanan buatan kantor untuk driver lain tidak disentuh.
import { randomUUID } from 'node:crypto'
import {
  type Account,
  ApiError,
  assign,
  each,
  load,
  type Plan,
  save,
  schedule,
  Session,
  trips,
} from './operasi-lib.js'

const { accounts, robots } = load<{ accounts: Account[]; robots: Record<string, string> }>(
  'akun.json',
  { accounts: [], robots: {} },
)
const plans = load<Plan[]>('jadwal.json', [])
const boss = new Session(
  accounts.find((a) => a.key === 'super_admin')!,
  '10.30.0.1',
)
const drivers = accounts.filter((a) => a.robot).map((a, i) => new Session(a, `10.30.1.${i}`))
const MIN = 60_000
// gambar JPEG kosong 1x1 sebagai pengganti foto odometer
const BLANK =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z'

interface Task {
  kind: string
  at: string
  tripId: string | null
  vehicleId: string | null
  actions: {
    confirm: boolean
    inspect: boolean
    nextStatus: 'BOARDING' | 'DEPARTED' | 'ARRIVED' | null
    odometer: 'START' | 'END' | null
  }
}
interface Message {
  id: string
  needsReply: boolean
}
interface Trip {
  arriveAt: string
  delayMinutes: number
  vehicleId: string | null
  status: string
}
const info = new Map<string, { trip: Trip; at: number }>()
const startKm = new Map<string, number>()
let checklist: { id: string; items: { id: string }[] } | undefined

// fungsi untuk membaca rincian perjalanan, disimpan satu menit
async function tripOf(id: string) {
  const known = info.get(id)
  if (known && Date.now() - known.at < MIN) return known.trip
  const { trip } = await boss.get<{ trip: Trip }>(`/staff/v1/ops/trips/${id}`)
  info.set(id, { trip, at: Date.now() })
  return trip
}
const odometer = async (vehicleId: string) =>
  (await boss.get(`/staff/v1/fleet/vehicles/${vehicleId}`)).odometerKm as number

// fungsi untuk mengirim foto dan angka odometer
async function sendKm(d: Session, tripId: string, phase: 'START' | 'END', km: number) {
  const { photoKey } = await d.post('/staff/v1/field/uploads', {
    clientUuid: randomUUID(),
    jpegBase64: BLANK,
  })
  await d.post(`/staff/v1/field/trips/${tripId}/odometer`, {
    clientUuid: randomUUID(),
    phase,
    km,
    photoKey,
  })
}

// fungsi untuk mengerjakan tugas satu driver sesuai tombol yang tersedia di aplikasinya
async function work(d: Session) {
  const inbox = await d.get<{ messages: Message[] }>('/staff/v1/field/inbox')
  for (const m of inbox.messages)
    if (m.needsReply) await d.post(`/staff/v1/field/messages/${m.id}/confirm`)
  const { items } = await d.get<{ items: Task[] }>('/staff/v1/field/today')
  for (const t of items) {
    if (t.kind !== 'TRIP' || !t.tripId) continue
    const path = `/staff/v1/field/trips/${t.tripId}`
    const wait = Date.parse(t.at) - Date.now()
    const a = t.actions
    if (a.odometer === 'END') {
      const trip = await tripOf(t.tripId)
      const plan = plans.find((p) => p.vehicleId === trip.vehicleId)
      const from = startKm.get(t.tripId) ?? (trip.vehicleId ? await odometer(trip.vehicleId) : 0)
      await sendKm(
        d,
        t.tripId,
        'END',
        from + (plan ? Math.round((plan.legs[0].km + plan.legs[1].km) / 2) : 1),
      )
      continue
    }
    if (a.confirm && wait < 12 * 60 * MIN) await d.post(`${path}/confirm`)
    if (wait > 30 * MIN || !t.vehicleId) continue
    if (a.inspect) {
      checklist ??= (
        await d.get<{ id: string; code: string; items: { id: string }[] }[]>(
          '/staff/v1/field/checklists',
        )
      ).find((c) => c.code === 'PRE_TRIP')
      await d.post('/staff/v1/field/inspections', {
        clientUuid: randomUUID(),
        checklistId: checklist!.id,
        vehicleId: t.vehicleId,
        tripId: t.tripId,
        odometerKm: await odometer(t.vehicleId),
        startedAt: new Date().toISOString(),
        answers: checklist!.items.map((i) => ({ itemId: i.id, answer: 'OK' })),
      })
    }
    if (a.odometer === 'START') {
      const km = await odometer(t.vehicleId)
      await sendKm(d, t.tripId, 'START', km)
      startKm.set(t.tripId, km)
    }
    const trip = await tripOf(t.tripId)
    const late = trip.delayMinutes * MIN
    const due = {
      BOARDING: wait + late < 20 * MIN,
      DEPARTED: wait + late <= 0,
      ARRIVED: Date.parse(trip.arriveAt) + late <= Date.now(),
    }
    if (a.nextStatus && due[a.nextStatus]) await d.post(`${path}/status`, { status: a.nextStatus })
  }
}

// fungsi untuk menutup perjalanan yang terlewat selama sistem dimatikan
async function catchUp() {
  const mine = new Set(plans.map((p) => p.code))
  for (const t of (await trips(boss, -7, 0)) as unknown as {
    id: string
    status: string
    departAt: string
    vehicle: string | null
  }[]) {
    if (
      !t.vehicle ||
      !mine.has(t.vehicle) ||
      !['SCHEDULED', 'BOARDING', 'DEPARTED'].includes(t.status)
    )
      continue
    const trip = await tripOf(t.id)
    try {
      if (t.status === 'DEPARTED' && Date.parse(trip.arriveAt) < Date.now()) {
        await boss.post(`/staff/v1/field/trips/${t.id}/status`, { status: 'ARRIVED' })
      } else if (t.status !== 'DEPARTED' && Date.parse(t.departAt) < Date.now() - 60 * MIN) {
        await boss.post(`/staff/v1/ops/trips/${t.id}/changes`, {
          change: { kind: 'CANCEL' },
          reason: 'Tidak berjalan selama sistem dimatikan',
        })
      }
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
    }
  }
}

let planned = 0
let running = true
for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => (running = false))
await catchUp()
console.log(`robot siap: ${drivers.length} driver, ${plans.length} bus`)
while (running) {
  await each(drivers, 6, (d) =>
    work(d).catch((e: Error) => console.log(d.account.key, e.message.slice(0, 200))),
  )
  if (Date.now() - planned > 20 * MIN) {
    planned = Date.now()
    try {
      await schedule(boss, plans, 6)
      save('jadwal.json', plans)
      await assign(boss, new Map(Object.entries(robots)), plans, 20)
    } catch (e) {
      console.log('jadwal', (e as Error).message.slice(0, 200))
    }
  }
  for (let i = 0; i < 15 && running; i++) await new Promise((r) => setTimeout(r, 1000))
}
