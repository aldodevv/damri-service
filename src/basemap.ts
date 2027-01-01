import { open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { PMTiles, type RangeResponse, type Source } from 'pmtiles'

// Peta jalan Indonesia, satu berkas di server sendiri. Cara membuatnya: tools/peta/README.md.
const FILE =
  process.env.MAP_FILE ?? join(import.meta.dirname, '../../../../data/peta/indonesia.pmtiles')
class Disk implements Source {
  private handle?: Promise<FileHandle>
  getKey() {
    return FILE
  }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    this.handle ??= open(FILE, 'r').catch((e) => {
      this.handle = undefined
      throw e
    })
    const b = new Uint8Array(length),
      { bytesRead } = await (await this.handle).read(b, 0, length, offset)
    return { data: b.buffer.slice(0, bytesRead) }
  }
}
let archive: PMTiles | undefined
// undefined bila berkas peta belum dipasang atau kotaknya kosong; aplikasi tetap menggambar rute di latar polos.
export async function tile(z: number, x: number, y: number): Promise<Buffer | undefined> {
  try {
    const t = await (archive ??= new PMTiles(new Disk())).getZxy(z, x, y)
    return t && Buffer.from(t.data)
  } catch (e) {
    archive = undefined
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}
