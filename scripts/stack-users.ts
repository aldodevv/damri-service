// Membuat akun uji dengan kata sandi dan rahasia TOTP acak, hanya untuk scripts/stack.sh.
import { writeFileSync } from 'node:fs'
import { loadConfig } from '../src/platform/config.js'
import { Crypto, newToken, newTotpSecret } from '../src/platform/crypto.js'
import { createDb, loadDataKeys, rows, sql } from '../src/platform/db.js'

const c = loadConfig()
if (c.APP_ENV !== 'local') throw new Error('hanya lokal')
const crypto = Crypto.fromFile(c.KEYRING_FILE),
  db = createDb(c, 2)
await loadDataKeys(db, crypto)
const password = process.env.DEMO_PASSWORD?.trim() || newToken(),
  hash = await crypto.hashPassword(password),
  staff: Record<string, { email: string; password: string; totp: string }> = {}
// Akun tambahan supaya berkas uji bisa berjalan bersamaan tanpa berebut kode sekali pakai.
for (const [name, role] of [
  ['super2', 'SUPER_ADMIN'],
  ['super3', 'SUPER_ADMIN'],
  ['admin2', 'ADMIN'],
  ['auditor2', 'AUDITOR'],
])
  await sql`WITH u AS (INSERT INTO iam.app_user (kind, full_name, email, employee_no, branch_id) SELECT 'STAFF', 'Uji ' || ${name}, ${name + '@demo.invalid'}, ${'UJI-' + name}, id FROM iam.branch WHERE code = 'JKT' RETURNING id) INSERT INTO iam.user_role (user_id, role_code) SELECT id, ${role} FROM u`.execute(
    db,
  )
for (const u of await rows(
  db,
  sql<{
    id: string
    email: string
  }>`SELECT id, email FROM iam.app_user WHERE kind = 'STAFF' AND status = 'ACTIVE' AND employee_no NOT LIKE 'DEMO-P-%'`,
)) {
  const totp = newTotpSecret()
  await sql`UPDATE iam.app_user SET password_hash = ${hash}, mfa_enabled = true WHERE id = ${u.id}`.execute(
    db,
  )
  // Uji memakai super_admin untuk mencoba aktivasi pertama. Demo menyalakan MFA_READY supaya kodenya langsung ada seperti akun lain.
  if (process.env.MFA_READY === '1' || !u.email.startsWith('super_admin'))
    await sql`INSERT INTO iam.mfa (user_id, secret_enc, enabled_at) VALUES (${u.id}, ${crypto.encrypt(`iam.mfa:${u.id}`, totp)}, now())`.execute(
      db,
    )
  staff[u.email.split('@')[0]!] = { email: u.email, password, totp }
}
writeFileSync(
  process.argv[2]!,
  JSON.stringify({
    publicUrl: `http://127.0.0.1:${c.PUBLIC_PORT}`,
    staffUrl: `http://127.0.0.1:${c.STAFF_PORT}`,
    databaseUrl: process.env.DATABASE_URL,
    ownerUrl: process.env.MIGRATE_DATABASE_URL,
    keyring: c.KEYRING_FILE,
    webhookSecret: c.PAYMENT_WEBHOOK_SECRET,
    logDir: process.env.STACK_LOG,
    staff,
  }),
  { mode: 0o600 },
)
await db.destroy()
