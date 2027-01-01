// Pekerjaan berkala. worker.ts menjalankannya terus; di server tanpa proses tetap, vercel.ts memanggil `kick` saat ada pengunjung.
import {
  cleanup,
  demoMessenger,
  drainOutbox,
  expireBookings,
  offerWaitlist,
  requireAudits,
  sealAudit,
  syncExpiryReminders,
} from './jobs.js'
import { rollDemoTrips, rollHostedTrips, simulatePositions } from './live.js'
import { isDemo, type Config } from './platform/config.js'
import type { Crypto } from './platform/crypto.js'
import type { Db } from './platform/db.js'
import { log } from './platform/log.js'
import { auditTrips, pickSurprise, seedDemoTracks } from './trip-audit.js'

export interface Job {
  name: string
  seconds: number
  run: () => Promise<unknown>
}

export function jobs(config: Config, db: Db, crypto: Crypto): Job[] {
  const job = (name: string, seconds: number, run: Job['run']): Job => ({ name, seconds, run })
  return [
    job('expire', 10, () => expireBookings(db)),
    job('waitlist', 5, () => offerWaitlist(db)),
    job('audits', 60, () => requireAudits(db)),
    job('reminders', 300, () => syncExpiryReminders(db)),
    job('surprise', 3600, () => pickSurprise(db)),
    job('trip audits', 20, async () => {
      if (isDemo(config)) await seedDemoTracks(db)
      await auditTrips(db)
    }),
    job('outbox', 2, () => drainOutbox(db, crypto, demoMessenger)),
    job('seal', 60, () => sealAudit(db, crypto)),
    ...(isDemo(config)
      ? [
          job('positions', 2, () => simulatePositions(db)),
          job('demo trips', 20, () => rollDemoTrips(db)),
        ]
      : []),
    ...(config.APP_ENV === 'demo' ? [job('hosted trips', 8, () => rollHostedTrips(db))] : []),
    job('cleanup', 600, () => cleanup(db)),
  ]
}

export async function attempt(j: Job) {
  try {
    await j.run()
  } catch (e) {
    log.error('tugas gagal', {
      name: j.name,
      code: (e as { code?: string }).code,
      error: e instanceof Error ? e.name : 'unknown',
    })
  }
}

// fungsi untuk menjalankan pekerjaan yang sudah waktunya; panggilan bersamaan memakai putaran yang sama
export function kicker(list: Job[]) {
  const last = new Map<string, number>()
  let round: Promise<void> | undefined
  const work = async () => {
    for (const j of list) {
      if (Date.now() - (last.get(j.name) ?? 0) < j.seconds * 1000) continue
      last.set(j.name, Date.now())
      await attempt(j)
    }
  }
  return () => (round ??= work().finally(() => (round = undefined)))
}
