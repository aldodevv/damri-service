import {
  argon2,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { z } from 'zod'

/*
 * Kriptografi memakai OpenSSL bawaan Node, tanpa paket pihak ketiga.
 *  - Pembungkus kunci : ML-KEM-1024 (FIPS 203) + X25519, digabung HKDF-SHA-384. Aman selama SALAH SATU masih aman.
 *  - Tanda tangan     : ML-DSA-65 (FIPS 204)
 *  - Isi data         : AES-256-GCM, kunci berbeda untuk tiap nilai
 *  - Kata sandi       : Argon2id + pepper
 */
const Keyring = z.object({
  version: z.literal(1),
  kekId: z.string(),
  mlkem: z.string(),
  x25519: z.string(),
  signId: z.string(),
  mldsa: z.string(),
  mac: z.string().length(88),
})
export function generateKeyring() {
  const pem = (k: KeyObject) => k.export({ type: 'pkcs8', format: 'pem' }) as string
  const id = () => randomBytes(6).toString('hex')
  return {
    version: 1 as const,
    kekId: id(),
    mlkem: pem(generateKeyPairSync('ml-kem-1024').privateKey),
    x25519: pem(generateKeyPairSync('x25519').privateKey),
    signId: id(),
    mldsa: pem(generateKeyPairSync('ml-dsa-65').privateKey),
    mac: randomBytes(64).toString('base64'),
  }
}

export interface WrappedKey {
  id: string
  kek_id: string
  kem_ct: Buffer
  eph_pub: Buffer
  wrapped: Buffer
}
type MacPurpose = 'pepper' | 'otp' | 'phone' | 'idempotency' | 'ticket-qr' | 'rate'
const TAG = 16
export const sha384 = (v: string | Buffer) => createHash('sha384').update(v).digest('hex')
export const newToken = () => randomBytes(32).toString('base64url')
export const safeEqual = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b)

function seal(key: Buffer, aad: string, plain: Buffer) {
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG }).setAAD(
    Buffer.from(aad),
  )
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()])
}
function open(key: Buffer, aad: string, box: Buffer) {
  if (box.length < 12 + TAG) throw new Error('data terenkripsi rusak')
  const d = createDecipheriv('aes-256-gcm', key, box.subarray(0, 12), { authTagLength: TAG })
    .setAAD(Buffer.from(aad))
    .setAuthTag(box.subarray(-TAG))
  return Buffer.concat([d.update(box.subarray(12, -TAG)), d.final()])
}

export class Crypto {
  private readonly kem: KeyObject
  private readonly x: KeyObject
  private readonly dsa: KeyObject
  private readonly dsaPub: KeyObject
  private readonly mac: Buffer
  private readonly deks = new Map<string, Buffer>()
  private activeDek?: string
  readonly kekId: string
  readonly signId: string

  constructor(raw: unknown) {
    const k = Keyring.parse(raw)
    this.kem = createPrivateKey(k.mlkem)
    this.x = createPrivateKey(k.x25519)
    this.dsa = createPrivateKey(k.mldsa)
    this.dsaPub = createPublicKey(this.dsa)
    this.mac = Buffer.from(k.mac, 'base64')
    this.kekId = k.kekId
    this.signId = k.signId
    if (
      this.kem.asymmetricKeyType !== 'ml-kem-1024' ||
      this.dsa.asymmetricKeyType !== 'ml-dsa-65' ||
      this.mac.length !== 64
    )
      throw new Error('keyring tidak sesuai')
  }
  static fromFile(path: string) {
    return new Crypto(JSON.parse(readFileSync(path, 'utf8')))
  }
  static fromConfig(c: { KEYRING_FILE?: string | undefined; KEYRING_JSON?: string | undefined }) {
    return c.KEYRING_JSON
      ? new Crypto(JSON.parse(Buffer.from(c.KEYRING_JSON, 'base64').toString('utf8')))
      : Crypto.fromFile(c.KEYRING_FILE!)
  }

  // ----- kunci data -----
  private kek(kemSecret: Buffer, xSecret: Buffer, kemCt: Buffer, ephPub: Buffer, id: string) {
    const xPub = createPublicKey(this.x).export({ type: 'spki', format: 'der' })
    const bind = createHash('sha384').update(kemCt).update(ephPub).update(xPub).digest() // ikat ke seluruh pertukaran
    return Buffer.from(
      hkdfSync(
        'sha384',
        Buffer.concat([kemSecret, xSecret]),
        bind,
        `damri/kek/v1/${this.kekId}/${id}`,
        32,
      ),
    )
  }
  createDataKey(): WrappedKey {
    const id = randomUUID(),
      dek = randomBytes(32),
      k = encapsulate(createPublicKey(this.kem)),
      eph = generateKeyPairSync('x25519')
    const eph_pub = eph.publicKey.export({ type: 'spki', format: 'der' })
    const kek = this.kek(
      k.sharedKey,
      diffieHellman({ privateKey: eph.privateKey, publicKey: createPublicKey(this.x) }),
      k.ciphertext,
      eph_pub,
      id,
    )
    return { id, kek_id: this.kekId, kem_ct: k.ciphertext, eph_pub, wrapped: seal(kek, id, dek) }
  }
  loadDataKey(w: WrappedKey, active: boolean) {
    if (w.kek_id !== this.kekId) throw new Error('kunci data dibungkus keyring lain')
    const eph = createPublicKey({ key: w.eph_pub, format: 'der', type: 'spki' })
    const kek = this.kek(
      decapsulate(this.kem, w.kem_ct),
      diffieHellman({ privateKey: this.x, publicKey: eph }),
      w.kem_ct,
      w.eph_pub,
      w.id,
    )
    this.deks.set(w.id, open(kek, w.id, w.wrapped))
    if (active) this.activeDek = w.id
  }

  // ----- isi data. `where` (tabel.kolom:id) ikut dikunci, jadi nilai tidak bisa dipindah ke baris lain -----
  encrypt(where: string, plain: string): Buffer {
    const id = this.activeDek
    if (!id) throw new Error('kunci data belum dimuat')
    const salt = randomBytes(16),
      head = Buffer.concat([Buffer.from([1]), Buffer.from(id.replaceAll('-', ''), 'hex'), salt])
    return Buffer.concat([head, seal(this.valueKey(id, salt, where), where, Buffer.from(plain))])
  }
  decrypt(where: string, box: Buffer): string {
    if (box[0] !== 1) throw new Error('versi enkripsi tidak dikenal')
    const id = box
      .subarray(1, 17)
      .toString('hex')
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
    return open(this.valueKey(id, box.subarray(17, 33), where), where, box.subarray(33)).toString()
  }
  private valueKey(id: string, salt: Buffer, where: string) {
    const dek = this.deks.get(id)
    if (!dek) throw new Error('kunci data tidak ada')
    return Buffer.from(hkdfSync('sha384', dek, salt, `damri/value/v1/${where}`, 32))
  }

  // ----- MAC: kunci turunan terpisah per keperluan -----
  hmac(purpose: MacPurpose, v: string): Buffer {
    return createHmac(
      'sha384',
      Buffer.from(hkdfSync('sha384', this.mac, '', `damri/mac/v1/${purpose}`, 48)),
    )
      .update(v)
      .digest()
  }

  // ----- kata sandi -----
  private derive(password: string, nonce: Buffer) {
    return promisify(argon2)('argon2id', {
      message: this.hmac('pepper', password),
      nonce,
      parallelism: 1,
      tagLength: 32,
      memory: 65536,
      passes: 3,
    }) as Promise<Buffer>
  }
  async hashPassword(p: string) {
    const n = randomBytes(16)
    return `a2id$v1$${n.toString('base64url')}$${(await this.derive(p, n)).toString('base64url')}`
  }
  // Tetap menghitung walau akun tidak ada, supaya lama jawaban tidak membocorkan akun.
  async verifyPassword(p: string, stored: string | null) {
    const m = /^a2id\$v1\$([\w-]+)\$([\w-]+)$/.exec(stored ?? '')
    const got = await this.derive(p, m ? Buffer.from(m[1]!, 'base64url') : Buffer.alloc(16))
    return !!m && safeEqual(got, Buffer.from(m[2]!, 'base64url'))
  }

  // ----- tanda tangan pascakuantum -----
  sign(context: string, body: string): Buffer {
    return sign(null, Buffer.from(`${context}\n${body}`), this.dsa)
  }
  verify(context: string, body: string, sig: Buffer) {
    return verify(null, Buffer.from(`${context}\n${body}`), this.dsaPub, sig)
  }
  signPublicKey() {
    return this.dsaPub.export({ type: 'spki', format: 'der' }).toString('base64')
  }
}

// ----- TOTP (RFC 6238), cocok dengan aplikasi autentikator umum -----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export const newTotpSecret = () => Array.from(randomBytes(32), (b) => B32[b & 31]).join('')
export function totp(secret: string, step: number) {
  let bits = ''
  for (const c of secret) bits += B32.indexOf(c).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = createHmac('sha1', key).update(msg).digest(),
    o = h[h.length - 1]! & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
export const totpStep = (now = Date.now()) => Math.floor(now / 30_000)
// Mengembalikan langkah yang cocok (selisih jam 30 detik diterima), atau null. Langkah lama ditolak: kode sekali pakai.
export function matchTotp(secret: string, code: string, lastStep: number): number | null {
  const now = totpStep()
  for (const s of [now, now - 1, now + 1])
    if (s > lastStep && safeEqual(Buffer.from(totp(secret, s)), Buffer.from(code))) return s
  return null
}
