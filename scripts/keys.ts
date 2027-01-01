import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { generateKeyring } from '../src/platform/crypto.js'

const file = process.env.KEYRING_FILE || '.keys/keyring.json'
if (existsSync(file)) {
  console.error(
    `${file} sudah ada. Tidak ditimpa: data lama tidak akan bisa dibuka tanpa kunci ini.`,
  )
  process.exit(1)
}
mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
writeFileSync(file, JSON.stringify(generateKeyring(), null, 1), { mode: 0o600, flag: 'wx' })
console.log(`Kunci dibuat di ${file}. Simpan cadangannya di tempat aman dan jangan di-commit.`)
