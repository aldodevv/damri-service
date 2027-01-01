import {
  offerWaitlist,
  cleanup,
  demoMessenger,
  drainOutbox,
  expireBookings,
  requireAudits,
  sealAudit,
  syncExpiryReminders,
} from './jobs.js'
import { auditTrips, pickSurprise, seedDemoTracks } from './trip-audit.js'
import { rollDemoTrips, simulatePositions } from './live.js'
import { loadConfig } from './platform/config.js'
import { Crypto } from './platform/crypto.js'
import { createDb, loadDataKeys } from './platform/db.js'
import { log } from './platform/log.js'

const config = loadConfig(),
  crypto = Crypto.fromFile(config.KEYRING_FILE),
  db = createDb(config, 5)
await loadDataKeys(db, crypto)
let running = true
const every = (name: string, seconds: number, f: () => Promise<unknown>) =>
  (async () => {
    while (running) {
      try {
        await f()
      } catch (e) {
        log.error('tugas gagal', {
          name,
          code: (e as { code?: string }).code,
          error: e instanceof Error ? e.name : 'unknown',
        })
      }
      await new Promise((r) => setTimeout(r, seconds * 1000).unref())
    }
  })()
const jobs = [
  every('expire', 10, () => expireBookings(db)),
  every('waitlist', 5, () => offerWaitlist(db)),
  every('audits', 60, () => requireAudits(db)),
  every('reminders', 300, () => syncExpiryReminders(db)),
  every('surprise', 3600, () => pickSurprise(db)),
  every('trip audits', 20, async () => {
    if (config.APP_ENV === 'local') await seedDemoTracks(db)
    await auditTrips(db)
  }),
  every('outbox', 2, () => drainOutbox(db, crypto, demoMessenger)),
  every('seal', 60, () => sealAudit(db, crypto)),
  ...(config.APP_ENV === 'local'
    ? [
        every('positions', 2, () => simulatePositions(db)),
        every('demo trips', 20, () => rollDemoTrips(db)),
      ]
    : []),
  every('cleanup', 600, () => cleanup(db)),
]
const keep = setInterval(() => undefined, 60_000)
for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.once(s, () => {
    running = false
    clearInterval(keep)
    void Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 3000))]).then(() =>
      db.destroy(),
    )
  })
log.info('worker siap')
