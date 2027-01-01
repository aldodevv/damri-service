import { onePort } from './one-port.js'
import { loadConfig } from './platform/config.js'
import { Crypto } from './platform/crypto.js'
import { createDb, loadDataKeys } from './platform/db.js'

// fungsi untuk menyiapkan backend satu alamat (APP_ENV=demo) tanpa membuka port
export async function startDemo() {
  const config = loadConfig(),
    crypto = Crypto.fromConfig(config),
    db = createDb(config)
  try {
    await loadDataKeys(db, crypto)
    return (await onePort({ config, db, crypto })).server
  } catch (e) {
    await db.destroy().catch(() => undefined)
    throw e
  }
}
