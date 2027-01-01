import { existsSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { PMTiles, type RangeResponse, type Source } from 'pmtiles'

// Peta jalan Indonesia. Cara membuatnya: tools/peta/README.md.
// Berkas lengkap (2 GB) dipakai bila ada; selain itu peta ringkas di folder peta/: seluruh Indonesia, lalu lebih rinci di sepanjang rute.
const FULL =
  process.env.MAP_FILE ?? join(import.meta.dirname, '../../../../data/peta/indonesia.pmtiles')
const SMALL = [
  { file: join(process.cwd(), 'peta/indonesia.pmtiles'), from: 0, to: 11 },
  { file: join(process.cwd(), 'peta/koridor.pmtiles'), from: 12, to: 13 },
]
class Disk implements Source {
  private handle?: Promise<FileHandle>
  constructor(private readonly file: string) {}
  getKey() {
    return this.file
  }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    this.handle ??= open(this.file, 'r').catch((e) => {
      this.handle = undefined
      throw e
    })
    const b = new Uint8Array(length),
      { bytesRead } = await (await this.handle).read(b, 0, length, offset)
    return { data: b.buffer.slice(0, bytesRead) }
  }
}
const archives = new Map<string, PMTiles>()
const pick = (z: number) =>
  process.env.MAP_FILE || existsSync(FULL)
    ? FULL
    : SMALL.find((s) => z >= s.from && z <= s.to)?.file
// undefined bila berkas peta belum dipasang atau kotaknya kosong; aplikasi tetap menggambar rute di latar polos.
export async function tile(z: number, x: number, y: number): Promise<Buffer | undefined> {
  const file = pick(z)
  if (!file) return undefined
  try {
    const a = archives.get(file) ?? new PMTiles(new Disk(file))
    archives.set(file, a)
    const t = await a.getZxy(z, x, y)
    return t && Buffer.from(t.data)
  } catch (e) {
    archives.delete(file)
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}
