// Pintu untuk Vercel: satu fungsi melayani semua alamat, termasuk WebSocket. Isinya hasil kompilasi di dist/.
import { createServer } from 'node:http'

let ready
// fungsi untuk menyalakan backend sekali; bila gagal, permintaan berikutnya mencoba lagi
const backend = () =>
  (ready ??= import('../dist/src/platform/esm-bridge.js')
    .then((m) => m.bridgeEsm())
    .then(() => import('../dist/src/start.js'))
    .then((m) => m.startDemo())
    .catch((e) => {
      ready = undefined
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
    JSON.stringify({ rc: '9001', desc: 'Sistem sibuk, coba lagi', data: null, requestId: null }),
  )
})
server.on('upgrade', async (req, socket, head) => {
  const app = await backend()
  if (app) app.emit('upgrade', req, socket, head)
  else socket.destroy()
})
export default server
