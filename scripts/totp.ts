// Kode 6 angka untuk akun lokal (RFC 6238).
import { createHmac } from 'node:crypto'

const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

// fungsi untuk menghitung kode dari kunci Base32
export function totpCode(secret: string, step = Math.floor(Date.now() / 30_000)) {
  const bits = [...secret].map((c) => ABC.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = createHmac('sha1', key).update(msg).digest()
  const at = h[19]! & 15
  return String((h.readUInt32BE(at) & 0x7fffffff) % 1e6).padStart(6, '0')
}
