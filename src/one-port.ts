// Satu port untuk penumpang dan pegawai, khusus APP_ENV=demo di Vercel. Izin tiap rute tetap sama; hanya pintunya yang digabung.
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { jobs, kicker } from './background.js'
import type { Deps } from './platform/app.js'
import { publicApp, staffApp } from './surfaces.js'

const isStaff = (r: IncomingMessage) => /^\/staff\//.test(r.url ?? '')

// fungsi untuk menahan proses tetap hidup sampai pekerjaan selesai, walau jawaban sudah terkirim
function keepAlive(work: Promise<unknown>) {
  const ctx = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as
    { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined } | undefined
  ctx?.get?.()?.waitUntil?.(work)
}

export async function onePort(
  d: Deps,
): Promise<{ server: Server; apps: NestFastifyApplication[] }> {
  if (d.config.APP_ENV !== 'demo') throw new Error('Satu port hanya untuk APP_ENV=demo')
  const pub = await publicApp(d)
  const staff = await staffApp(d)
  // tanpa listen, Fastify harus disiapkan sendiri
  for (const a of [pub, staff]) await a.getHttpAdapter().getInstance().ready()
  const doors = { pub: pub.getHttpServer() as Server, staff: staff.getHttpServer() as Server }
  const kick = kicker(jobs(d.config, d.db, d.crypto))
  let sockets = 0
  const server = createServer((req, res) => {
    keepAlive(kick())
    ;(isStaff(req) ? doors.staff : doors.pub).emit('request', req, res)
  })
  server.on('upgrade', (req, socket, head) => {
    sockets++
    socket.once('close', () => sockets--)
    ;(isStaff(req) ? doors.staff : doors.pub).emit('upgrade', req, socket, head)
  })
  // Selama ada layar yang tersambung, bus terus bergerak.
  setInterval(() => void (sockets > 0 && kick()), 2_000).unref()
  return { server, apps: [pub, staff] }
}
