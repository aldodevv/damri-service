import { verifyAudit } from '../src/jobs.js'
import { loadConfig } from '../src/platform/config.js'
import { Crypto } from '../src/platform/crypto.js'
import { createDb } from '../src/platform/db.js'

const c = loadConfig(),
  db = createDb(c, 1),
  r = await verifyAudit(db, Crypto.fromFile(c.KEYRING_FILE))
console.log(
  r.ok
    ? `UTUH: ${r.rows} baris audit cocok dengan segelnya`
    : `RUSAK: segel ${r.brokenSeal} tidak cocok`,
)
await db.destroy()
process.exit(r.ok ? 0 : 1)
