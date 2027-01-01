import { readFileSync } from 'node:fs'
import { z } from 'zod'

const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true')
const list = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  )
const opt = z
  .string()
  .optional()
  .transform((v) => v || undefined)

const Env = z.object({
  APP_ENV: z.enum(['local', 'demo', 'staging', 'production']),
  PUBLIC_PORT: z.coerce.number().int().default(4000),
  STAFF_PORT: z.coerce.number().int().default(4001),
  STAFF_HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().min(1),
  DATABASE_CA_FILE: opt,
  DATABASE_POOL: z.coerce.number().int().min(1).max(50).optional(),
  KEYRING_FILE: opt,
  KEYRING_JSON: opt, // isi keyring dalam base64, untuk server tanpa berkas
  TLS_CERT_FILE: opt,
  TLS_KEY_FILE: opt,
  TLS_PQC: z.enum(['prefer', 'require']).default('prefer'),
  TLS_AT_PROXY: flag,
  TRUST_PROXY: list,
  CORS_ORIGINS: list,
  PAYMENT_WEBHOOK_SECRET: z.string().min(32),
  DEV_NO_MFA: flag,
  DEMO_NO_OTP: flag,
})
export type Config = z.infer<typeof Env>
// Data rekaan: posisi bus dan pembayaran disimulasikan. `demo` = versi yang dipasang di internet.
export const isDemo = (c: Pick<Config, 'APP_ENV'>) => c.APP_ENV === 'local' || c.APP_ENV === 'demo'

// Menolak menyala bila pengaturan tidak aman. Lebih baik mati daripada berjalan terbuka.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = Env.safeParse(env)
  if (!r.success)
    throw new Error(`Konfigurasi salah: ${r.error.issues.map((i) => i.path.join('.')).join(', ')}`)
  const c = r.data
  if (!c.KEYRING_FILE && !c.KEYRING_JSON)
    throw new Error('Konfigurasi salah: KEYRING_FILE atau KEYRING_JSON')
  if (!isDemo(c) && c.DEV_NO_MFA)
    throw new Error('DEV_NO_MFA hanya boleh aktif di APP_ENV=local atau demo')
  if (!isDemo(c) && c.DEMO_NO_OTP)
    throw new Error('DEMO_NO_OTP hanya boleh aktif di APP_ENV=local atau demo')
  if (c.APP_ENV !== 'local') {
    const bad: string[] = []
    // demo memakai sertifikat publik penyedia database, tetap diperiksa (lihat db.ts)
    if (!c.DATABASE_CA_FILE && c.APP_ENV !== 'demo') bad.push('DATABASE_CA_FILE')
    if (!c.TLS_AT_PROXY && !(c.TLS_CERT_FILE && c.TLS_KEY_FILE))
      bad.push('TLS_CERT_FILE/TLS_KEY_FILE')
    if (c.CORS_ORIGINS.some((o) => !o.startsWith('https://'))) bad.push('CORS_ORIGINS harus https')
    if (bad.length) throw new Error(`Wajib di ${c.APP_ENV}: ${bad.join(', ')}`)
  }
  // Konektor pembayaran asli belum ada; jangan sampai demo dipakai menerima uang sungguhan.
  if (c.APP_ENV === 'production')
    throw new Error('Produksi terkunci: konektor pembayaran dan pengirim OTP asli belum dipasang')
  return c
}

// TLS 1.3 saja, cipher 256 bit saja, pertukaran kunci hibrida ML-KEM (RFC 10024) diutamakan.
export function tlsOptions(
  c: Pick<Config, 'TLS_PQC'>,
  cert: Buffer | string,
  key: Buffer | string,
) {
  const pqc = 'X25519MLKEM768:SecP256r1MLKEM768:SecP384r1MLKEM1024'
  return {
    cert,
    key,
    minVersion: 'TLSv1.3' as const,
    maxVersion: 'TLSv1.3' as const,
    honorCipherOrder: true,
    ciphers: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256',
    ecdhCurve: c.TLS_PQC === 'require' ? pqc : `${pqc}:X25519:P-256`,
  }
}
export const tlsFromFiles = (c: Config) =>
  c.TLS_CERT_FILE && c.TLS_KEY_FILE
    ? tlsOptions(c, readFileSync(c.TLS_CERT_FILE), readFileSync(c.TLS_KEY_FILE))
    : undefined
