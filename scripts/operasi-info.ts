// Menulis alamat dan akun backend yang sedang menyala untuk run.sh dan alat uji.
import { writeFileSync } from 'node:fs'
import { type Account, load, PUBLIC, STAFF } from './operasi-lib.js'

const { accounts, passengers } = load<{
  accounts: Account[]
  passengers: { phone: string; name: string }[]
}>('akun.json', { accounts: [], passengers: [] })
const info = {
  publicUrl: PUBLIC,
  staffUrl: STAFF,
  databaseUrl: process.env.DATABASE_URL,
  ownerUrl: process.env.MIGRATE_DATABASE_URL,
  keyring: process.env.KEYRING_FILE,
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET,
  logDir: process.env.OPERASI_DIR,
  staff: Object.fromEntries(accounts.filter((a) => !a.robot).map((a) => [a.key, a])),
  passengers,
}
writeFileSync(process.argv[2]!, JSON.stringify(info), { mode: 0o600 })
