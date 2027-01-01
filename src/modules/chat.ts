// Chat bantuan langsung antara penumpang dan petugas. Pesan baru dikirim seketika lewat WebSocket.
import { Controller, Get, Post } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import { at, C, empty, Endpoint, idParams, obj, uuid, type Ctx } from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import { all, equals, keysOf } from '../platform/table.js'

const STATUS = { OPEN: 'Berlangsung', CLOSED: 'Selesai' } as const
const Message = obj({
  id: z.int(),
  mine: z.boolean(),
  author: z.string(),
  body: z.string(),
  at,
})
const Body = obj({
  body: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .regex(/^[^<>\u0000-\u0009\u000b-\u001f]*$/),
})
const Mine = obj({
  id: uuid.nullable(),
  status: z.enum(keysOf(STATUS)).nullable(),
  unread: z.int(),
  handler: z.string().nullable(),
  messages: z.array(Message),
})
type AnyCtx = Ctx<any, any, any>
const first = (name: string) => name.split(' ')[0]!

// fungsi untuk membaca 200 pesan terakhir; nama petugas dipendekkan untuk penumpang
const messages = async (c: AnyCtx, chat: string, staff: boolean) =>
  (
    await rows(
      c.trx,
      sql<{ id: number; fromCustomer: boolean; author: string; body: string; at: string }>`
        SELECT * FROM (SELECT m.id::int AS id, m.author_id = x.customer_id AS "fromCustomer", u.full_name AS author, m.body, m.at
          FROM care.chat_message m JOIN care.chat x ON x.id = m.chat_id JOIN iam.app_user u ON u.id = m.author_id WHERE m.chat_id = ${chat} ORDER BY m.id DESC LIMIT 200) y ORDER BY id`,
    )
  ).map(({ fromCustomer, ...m }) => ({
    ...m,
    mine: fromCustomer !== staff,
    author: staff ? m.author : fromCustomer ? 'Anda' : `${first(m.author)}, petugas DAMRI`,
  }))

@Controller('customer/v1/chat')
export class CustomerChatController {
  @Get()
  @Endpoint({ op: 'getMyChat', access: { self: true }, response: Mine })
  async get(@C() c: AnyCtx) {
    const chat = await one(
      c.trx,
      sql<{ id: string; status: keyof typeof STATUS; unread: number; handler: string | null }>`
        SELECT x.id, x.status, x.unread_customer AS unread, u.full_name AS handler FROM care.chat x LEFT JOIN iam.app_user u ON u.id = x.handler_id
        WHERE x.customer_id = ${c.userId} ORDER BY (x.status = 'OPEN') DESC, x.last_at DESC LIMIT 1`,
    )
    if (!chat) return { id: null, status: null, unread: 0, handler: null, messages: [] }
    return {
      ...chat,
      handler: chat.handler && first(chat.handler),
      messages: await messages(c, chat.id, false),
    }
  }

  // fungsi untuk mengirim pesan; percakapan baru dibuka sendiri bila yang lama sudah selesai
  @Post('messages')
  @Endpoint({
    op: 'sendMyChat',
    access: { self: true },
    limit: [60, 600],
    body: Body,
    response: Mine,
  })
  async send(@C() c: Ctx<{ body: string }>) {
    await sql`INSERT INTO care.chat (customer_id) VALUES (${c.userId}) ON CONFLICT (customer_id) WHERE status = 'OPEN' DO NOTHING`.execute(
      c.trx,
    )
    await sql`INSERT INTO care.chat_message (chat_id, author_id, body) SELECT id, ${c.userId}, ${c.body.body} FROM care.chat WHERE customer_id = ${c.userId} AND status = 'OPEN'`.execute(
      c.trx,
    )
    return this.get(c)
  }

  @Post('read')
  @Endpoint({ op: 'readMyChat', access: { self: true }, body: empty, response: Mine })
  async read(@C() c: Ctx) {
    await sql`UPDATE care.chat SET unread_customer = 0 WHERE customer_id = ${c.userId} AND unread_customer > 0`.execute(
      c.trx,
    )
    return this.get(c)
  }
}

const Item = obj({
  id: uuid,
  customer: z.string(),
  phoneMasked: z.string().nullable(),
  status: z.enum(keysOf(STATUS)),
  statusLabel: z.string(),
  unread: z.int(),
  handler: z.string().nullable(),
  last: z.string(),
  lastAt: at,
})
const Room = Item.extend({
  messages: z.array(Message),
  bookings: z.array(obj({ code: z.string(), route: z.string(), departAt: at, status: z.string() })),
})
const Query = obj({ status: z.enum(keysOf(STATUS)).default('OPEN') })
const PERM = { perm: ['chat.reply'] }

@Controller('staff/v1/chats')
export class StaffChatController {
  private items(c: AnyCtx, where: { status?: string; id?: string }) {
    return rows(
      c.trx,
      sql<Omit<z.infer<typeof Item>, 'statusLabel'>>`
        SELECT x.id, u.full_name AS customer, left(u.phone, 5) || '****' || right(u.phone, 3) AS "phoneMasked", x.status, x.unread_staff AS unread, h.full_name AS handler,
          COALESCE((SELECT left(m.body, 90) FROM care.chat_message m WHERE m.chat_id = x.id ORDER BY m.id DESC LIMIT 1), '') AS last, x.last_at AS "lastAt"
        FROM care.chat x JOIN iam.app_user u ON u.id = x.customer_id LEFT JOIN iam.app_user h ON h.id = x.handler_id
        WHERE ${all([equals('x.status', where.status), equals('x.id', where.id)])} ORDER BY (x.unread_staff > 0) DESC, x.last_at DESC LIMIT 100`,
    )
  }
  private async room(c: AnyCtx, id: string) {
    const [item] = await this.items(c, { id })
    if (!item) throw new RcError('NOT_FOUND')
    return {
      ...item,
      statusLabel: STATUS[item.status],
      messages: await messages(c, id, true),
      bookings: await rows(
        c.trx,
        sql`SELECT DISTINCT b.code, r.name AS route, t.depart_at AS "departAt", CASE b.status WHEN 'PENDING' THEN 'Menunggu bayar' WHEN 'PAID' THEN 'Lunas' WHEN 'EXPIRED' THEN 'Kedaluwarsa' ELSE 'Batal' END AS status
          FROM care.chat x JOIN sales.booking b ON b.customer_id = x.customer_id JOIN sales.ticket k ON k.booking_id = b.id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id
          WHERE x.id = ${id} ORDER BY t.depart_at DESC LIMIT 5`,
      ),
    }
  }

  @Get()
  @Endpoint({
    op: 'listChats',
    access: PERM,
    query: Query,
    response: obj({ unread: z.int(), items: z.array(Item) }),
  })
  async list(@C() c: Ctx<unknown, z.infer<typeof Query>>) {
    const items = await this.items(c, { status: c.query.status })
    return {
      unread: items.filter((x) => x.unread > 0).length,
      items: items.map((x) => ({ ...x, statusLabel: STATUS[x.status] })),
    }
  }

  @Get(':id')
  @Endpoint({ op: 'getChat', access: PERM, params: idParams, response: Room })
  get(@C() c: Ctx) {
    return this.room(c, c.params.id)
  }

  @Post(':id/messages')
  @Endpoint({
    op: 'replyChat',
    access: PERM,
    params: idParams,
    limit: [120, 600],
    body: Body,
    response: Room,
  })
  async reply(@C() c: Ctx<{ body: string }>) {
    await this.room(c, c.params.id)
    await sql`INSERT INTO care.chat_message (chat_id, author_id, body) VALUES (${c.params.id}, ${c.userId}, ${c.body.body})`.execute(
      c.trx,
    )
    return this.room(c, c.params.id)
  }

  @Post(':id/read')
  @Endpoint({ op: 'readChat', access: PERM, params: idParams, body: empty, response: Room })
  async read(@C() c: Ctx) {
    await sql`UPDATE care.chat SET unread_staff = 0 WHERE id = ${c.params.id} AND unread_staff > 0`.execute(
      c.trx,
    )
    return this.room(c, c.params.id)
  }

  @Post(':id/close')
  @Endpoint({ op: 'closeChat', access: PERM, params: idParams, body: empty, response: Room })
  async close(@C() c: Ctx) {
    const done = await one(
      c.trx,
      sql`UPDATE care.chat SET status = 'CLOSED', closed_at = now(), unread_staff = 0 WHERE id = ${c.params.id} AND status = 'OPEN' RETURNING id`,
    )
    if (!done) {
      await this.room(c, c.params.id)
      throw new RcError('STATE_INVALID')
    }
    return this.room(c, c.params.id)
  }
}
