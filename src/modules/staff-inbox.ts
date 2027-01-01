// Pemberitahuan pegawai. Isinya mengikuti izin dan cabang; driver menerima kabar pribadinya di tempat yang sama.
import { Controller, Get, Inject, Post } from '@nestjs/common'
import { z } from 'zod'
import { newToken, sha384 } from '../platform/crypto.js'
import { one, rows, sql } from '../platform/db.js'
import { at, C, empty, Endpoint, obj, type Ctx, type Principal } from '../platform/endpoint.js'
import { CONFIG } from '../platform/pipeline.js'
import type { Config } from '../platform/config.js'
import { keysOf } from '../platform/table.js'

const KIND = {
  COMPLAINT: 'Pengaduan',
  CHARTER: 'Sewa bus',
  REFUND: 'Refund',
  INCIDENT: 'Laporan driver',
  EXPENSE: 'Biaya',
  CHAT: 'Chat bantuan',
  PERSONAL: 'Untuk Anda',
} as const
const Notice = obj({
  id: z.string(),
  kind: z.enum(keysOf(KIND)),
  kindLabel: z.string(),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  urgent: z.boolean(),
  at,
  read: z.boolean(),
})
const TICKET_SECONDS = 30

// fungsi untuk menyaring pemberitahuan sesuai izin di tiap cabang
function visible(user: Principal) {
  const parts = [...user.grants].map(([perm, branches]) =>
    branches === null
      ? sql`n.permission = ${perm}`
      : sql`(n.permission = ${perm} AND (n.branch_id IS NULL OR n.branch_id = ANY (${[...branches]}::uuid[])))`,
  )
  return parts.length ? sql`(${sql.join(parts, sql` OR `)})` : sql`false`
}
const recent = sql`n.at > now() - interval '30 days'`

// fungsi untuk menghitung yang belum dibaca; dipakai juga oleh WebSocket
export async function unreadStaff(c: Pick<Ctx, 'trx' | 'userId' | 'user'>) {
  const row = await one(
    c.trx,
    sql<{ unread: number }>`
      SELECT ((SELECT count(*) FROM care.staff_notification n WHERE ${recent} AND ${visible(c.user)}
          AND NOT EXISTS (SELECT 1 FROM care.staff_notification_read r WHERE r.notification_id = n.id AND r.user_id = ${c.userId}))
        + (SELECT count(*) FROM care.notification p WHERE p.user_id = ${c.userId} AND p.read_at IS NULL))::int AS unread`,
  )
  return row!
}

@Controller('staff/v1')
export class StaffInboxController {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  @Get('notifications')
  @Endpoint({
    op: 'listStaffNotifications',
    access: { self: true },
    response: obj({ unread: z.int(), items: z.array(Notice) }),
  })
  async list(@C() c: Ctx) {
    const items = await rows(
      c.trx,
      sql<Omit<z.infer<typeof Notice>, 'kindLabel'>>`
        SELECT * FROM (
          SELECT 'S' || n.id AS id, n.kind, n.title, n.body, n.link, n.urgent, n.at,
            EXISTS (SELECT 1 FROM care.staff_notification_read r WHERE r.notification_id = n.id AND r.user_id = ${c.userId}) AS read
          FROM care.staff_notification n WHERE ${recent} AND ${visible(c.user)}
          UNION ALL
          SELECT 'P' || p.id, 'PERSONAL', p.title, p.body, p.link, false, p.created_at, p.read_at IS NOT NULL
          FROM care.notification p WHERE p.user_id = ${c.userId}
        ) x ORDER BY at DESC, id DESC LIMIT 50`,
    )
    return {
      ...(await unreadStaff(c)),
      items: items.map((x) => ({ ...x, kindLabel: KIND[x.kind] })),
    }
  }

  @Post('notifications/read')
  @Endpoint({
    op: 'readStaffNotifications',
    access: { self: true },
    body: obj({
      id: z
        .string()
        .regex(/^[SP][\w-]{1,40}$/)
        .optional(),
    }),
    response: obj({ unread: z.int() }),
  })
  async read(@C() c: Ctx<{ id?: string }>) {
    const id = c.body.id ?? null
    await sql`INSERT INTO care.staff_notification_read (user_id, notification_id) SELECT ${c.userId}, n.id FROM care.staff_notification n
      WHERE ${recent} AND ${visible(c.user)} AND (${id}::text IS NULL OR 'S' || n.id = ${id}) ON CONFLICT DO NOTHING`.execute(
      c.trx,
    )
    await sql`UPDATE care.notification p SET read_at = now() WHERE p.user_id = ${c.userId} AND p.read_at IS NULL
      AND (${id}::text IS NULL OR 'P' || p.id = ${id})`.execute(c.trx)
    return unreadStaff(c)
  }

  // fungsi untuk menukar sesi dengan tiket sekali pakai; browser tidak bisa mengirim header saat membuka WebSocket
  @Post('ws-ticket')
  @Endpoint({
    op: 'createSocketTicket',
    access: { self: true },
    limit: [120, 600],
    body: empty,
    response: obj({
      ticket: z.string(),
      path: z.string(),
      port: z.int(),
      expiresInSeconds: z.int(),
    }),
  })
  async ticket(@C() c: Ctx) {
    const ticket = newToken()
    await sql`DELETE FROM iam.ws_ticket WHERE expires_at < now()`.execute(c.trx)
    await sql`INSERT INTO iam.ws_ticket (hash, session_id, expires_at) VALUES (${sha384(ticket)}, ${c.user.sessionId}, now() + make_interval(secs => ${TICKET_SECONDS}))`.execute(
      c.trx,
    )
    return {
      ticket,
      path: '/staff/v1/ws',
      port: this.config.STAFF_PORT,
      expiresInSeconds: TICKET_SECONDS,
    }
  }
}
