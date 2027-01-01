import { attempt, jobs, type Job } from './background.js'
import { loadConfig } from './platform/config.js'
import { Crypto } from './platform/crypto.js'
import { createDb, loadDataKeys } from './platform/db.js'
import { log } from './platform/log.js'

const config = loadConfig(),
  crypto = Crypto.fromConfig(config),
  db = createDb(config, 5)
await loadDataKeys(db, crypto)
let running = true
const loop = async (j: Job) => {
  while (running) {
    await attempt(j)
    await new Promise((r) => setTimeout(r, j.seconds * 1000).unref())
  }
}
const loops = jobs(config, db, crypto).map(loop)
const keep = setInterval(() => undefined, 60_000)
for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.once(s, () => {
    running = false
    clearInterval(keep)
    void Promise.race([Promise.all(loops), new Promise((r) => setTimeout(r, 3000))]).then(() =>
      db.destroy(),
    )
  })
log.info('worker siap')
