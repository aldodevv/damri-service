// Pintu untuk Vercel: satu fungsi melayani semua alamat, termasuk WebSocket. Isinya hasil kompilasi di dist/.
import { createServer } from 'node:http'

let ready, why
// fungsi untuk menyalakan backend sekali; bila gagal, permintaan berikutnya mencoba lagi
const backend = () =>
  (ready ??= import('../dist/src/platform/esm-bridge.js')
    .then((m) => m.bridgeEsm())
    .then(() => import('../dist/src/start.js'))
    .then((m) => m.startDemo())
    .catch((e) => {
      ready = undefined
      // SEMENTARA: hanya jenis kesalahan dan nama paket/variabel, tanpa nilai
      why = { name: e?.name, code: e?.code, node: process.version, at: /^(Konfigurasi salah|Cannot find)/.test(e?.message) ? e.message.slice(0, 160) : undefined, where: e?.stack?.split('\n').slice(1, 4).map((l) => l.replace(/^.*\//, '')) }
      // alasannya hanya masuk log server
      console.error(
        JSON.stringify({ level: 'error', msg: 'tidak bisa menyala', error: e?.message }),
      )
    }))

const server = createServer(async (req, res) => {
  const app = await backend()
  if (app) return void app.emit('request', req, res)
  res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
  res.end(
    JSON.stringify({ rc: '9001', desc: 'Sistem sibuk, coba lagi', data: null, requestId: null, why }),
  )
})
server.on('upgrade', async (req, socket, head) => {
  const app = await backend()
  if (app) app.emit('upgrade', req, socket, head)
  else socket.destroy()
})
export default server
