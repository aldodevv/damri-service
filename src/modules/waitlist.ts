// Daftar tunggu: memberi kabar saat kursi kosong, tidak memesankan kursi. Yang membayar lebih dulu yang mendapatkannya.
import { Controller, Get, Post } from '@nestjs/common'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import { at, C, empty, Endpoint, idParams, obj, uuid, type Ctx } from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import { keysOf } from '../platform/table.js'
import { num } from './catalog.js'

const STATUS = {
  WAITING: 'Menunggu kursi',
  OFFERED: 'Kursi tersedia',
  BOOKED: 'Sudah dipesan',
  PASSED: 'Lewat',
  CANCELLED: 'Dibatalkan',
} as const
const Item = obj({
  id: uuid,
  tripId: uuid,
  route: z.string(),
  fromSeq: z.int(),
  toSeq: z.int(),
  fromName: z.string(),
  toName: z.string(),
  departAt: at,
  timezone: z.string(),
  seats: z.int(),
  status: z.enum(keysOf(STATUS)),
  statusLabel: z.string(),
  position: z.int().nullable(),
  canBook: z.boolean(),
  canCancel: z.boolean(),
})
const Body = obj({
  tripId: uuid,
  fromSeq: z.int().min(1),
  toSeq: z.int().min(2),
  seats: z.int().min(1).max(4),
})

@Controller('customer/v1/waitlist')
export class WaitlistController {
  private async list(c: Ctx<any, any, any>, id?: string) {
    const items = await rows(
      c.trx,
      sql<
        Omit<z.infer<typeof Item>, 'statusLabel' | 'canBook' | 'canCancel'> & {
          open: boolean
          free: number
        }
      >`
        SELECT w.id, w.trip_id AS "tripId", r.name AS route, w.from_seq AS "fromSeq", w.to_seq AS "toSeq", sa.name AS "fromName", sb.name AS "toName",
          t.depart_at + make_interval(mins => a.offset_min + t.delay_min) AS "departAt", sa.timezone, w.seats, w.status,
          t.status = 'SCHEDULED' AND t.depart_at > now() AS open, n.free,
          CASE WHEN w.status = 'WAITING' THEN (SELECT count(*)::int FROM sales.waitlist o
            WHERE o.trip_id = w.trip_id AND o.status = 'WAITING' AND (o.created_at, o.id) <= (w.created_at, w.id)) END AS position
        FROM sales.waitlist w JOIN ops.trip t ON t.id = w.trip_id JOIN network.route r ON r.id = t.route_id
          JOIN ops.trip_stop a ON a.trip_id = t.id AND a.seq = w.from_seq JOIN network.stop sa ON sa.id = a.stop_id
          JOIN ops.trip_stop b ON b.trip_id = t.id AND b.seq = w.to_seq JOIN network.stop sb ON sb.id = b.stop_id
          CROSS JOIN LATERAL ops.seat_count(t.id, w.from_seq, w.to_seq) n
        WHERE w.customer_id = ${c.userId} AND (${id ?? null}::uuid IS NULL OR w.id = ${id ?? null}::uuid)
        ORDER BY (w.status = 'OFFERED') DESC, (w.status = 'WAITING') DESC, w.created_at DESC LIMIT 30`,
    )
    return items.map(({ open, free, ...w }) => {
      const active = w.status === 'WAITING' || w.status === 'OFFERED'
      return {
        ...w,
        statusLabel: STATUS[w.status],
        canBook: open && active && free >= w.seats,
        canCancel: active,
      }
    })
  }

  @Get()
  @Endpoint({ op: 'listMyWaitlist', access: { self: true }, response: z.array(Item) })
  all(@C() c: Ctx) {
    return this.list(c)
  }

  @Post()
  @Endpoint({
    op: 'joinWaitlist',
    access: { self: true },
    status: 201,
    limit: [30, 3600],
    body: Body,
    response: Item,
  })
  async join(@C() c: Ctx<z.infer<typeof Body>>) {
    const b = c.body
    await sql`SELECT 1 FROM iam.app_user WHERE id = ${c.userId} FOR NO KEY UPDATE`.execute(c.trx)
    const trip = await one(
      c.trx,
      sql<{ free: number; total: number; open: boolean; ok: boolean }>`
        SELECT n.free, n.total, t.status = 'SCHEDULED' AND t.depart_at > now() AND t.group_id IS NULL AS open,
          EXISTS (SELECT 1 FROM ops.trip_stop a JOIN ops.trip_stop z ON z.trip_id = a.trip_id AND z.seq = ${b.toSeq} AND z.dropoff
            WHERE a.trip_id = t.id AND a.seq = ${b.fromSeq} AND a.pickup AND a.seq < z.seq) AS ok
        FROM ops.trip t CROSS JOIN LATERAL ops.seat_count(t.id, ${b.fromSeq}, ${b.toSeq}) n WHERE t.id = ${b.tripId}`,
    )
    if (!trip) throw new RcError('NOT_FOUND')
    if (!trip.ok) throw new RcError('STOP_INVALID')
    if (!trip.open) throw new RcError('TRIP_CLOSED')
    if (trip.free >= b.seats) throw new RcError('SEATS_AVAILABLE')
    const open = await one(
      c.trx,
      sql<{
        n: number
      }>`SELECT count(*)::int AS n FROM sales.waitlist WHERE customer_id = ${c.userId} AND status IN ('WAITING','OFFERED')`,
    )
    if (open!.n >= (await num(c.trx, 'waitlist.max_open'))) throw new RcError('WAITLIST_LIMIT')
    const row = await one(
      c.trx,
      sql<{ id: string }>`INSERT INTO sales.waitlist (trip_id, customer_id, seats, from_seq, to_seq)
        VALUES (${b.tripId}, ${c.userId}, ${b.seats}, ${b.fromSeq}, ${b.toSeq}) RETURNING id`,
    )
    return (await this.list(c, row!.id))[0]
  }

  @Post(':id/cancel')
  @Endpoint({
    op: 'leaveWaitlist',
    access: { self: true },
    params: idParams,
    body: empty,
    response: Item,
  })
  async cancel(@C() c: Ctx) {
    const [item] = await this.list(c, c.params.id)
    if (!item) throw new RcError('NOT_FOUND')
    if (!item.canCancel) throw new RcError('STATE_INVALID')
    await sql`UPDATE sales.waitlist SET status = 'CANCELLED' WHERE id = ${item.id}`.execute(c.trx)
    return (await this.list(c, item.id))[0]
  }
}
