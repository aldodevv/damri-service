import { Controller, Get, Inject, Post } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql, type Db } from '../platform/db.js'
import {
  at,
  C,
  Endpoint,
  idParams,
  obj,
  rupiah,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { DB } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'
import { maskName } from '../platform/table.js'
import { TICKET } from './booking.js'
import { guessLimit, last4 } from './care.js'
import { Journey, journey, MapStop } from './map.js'

const BOOKING = {
  PENDING: 'Menunggu pembayaran',
  PAID: 'Lunas',
  EXPIRED: 'Kedaluwarsa',
  CANCELLED: 'Dibatalkan',
} as const
@Controller('public/v1')
export class SupportController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}
  // Hanya status. Tidak ada QR, NIK, nomor HP, atau nama lengkap.
  @Post('tickets/check')
  @Endpoint({
    op: 'checkTicket',
    access: 'public',
    readOnly: true,
    body: obj({
      code: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z0-9]{6,12}$/),
      phoneLast4: last4,
    }),
    response: obj({
      code: z.string(),
      status: z.enum(['PENDING', 'PAID', 'EXPIRED', 'CANCELLED']),
      statusLabel: z.string(),
      route: z.string(),
      from: z.string(),
      to: z.string(),
      departAt: at,
      timezone: z.string(),
      delayMinutes: z.int(),
      tripCancelled: z.boolean(),
      notice: z.string().nullable(),
      simulated: z.boolean(),
      tickets: z.array(
        obj({ passenger: z.string(), seatNo: z.string().nullable(), statusLabel: z.string() }),
      ),
    }),
  })
  async check(@C() c: Ctx<{ code: string; phoneLast4: string }>) {
    await guessLimit(this.db, this.crypto, c, 'ticket', c.body.code)
    const list = await rows(
        c.trx,
        sql<{
          code: string
          status: keyof typeof BOOKING
          name: string
          seatNo: string | null
          ticket: keyof typeof TICKET
          route: string
          from: string
          to: string
          departAt: string
          timezone: string
          delayMinutes: number
          tripCancelled: boolean
          simulated: boolean
        }>`
      SELECT b.code, b.status, k.passenger_name AS name, k.seat_no AS "seatNo", k.status AS ticket, r.name AS route, sa.name AS "from", sb.name AS "to", t.depart_at + make_interval(mins => a.offset_min + t.delay_min) AS "departAt", sa.timezone, t.delay_min AS "delayMinutes", t.status = 'CANCELLED' AS "tripCancelled", t.is_demo AS simulated
      FROM sales.booking b JOIN sales.ticket k ON k.booking_id = b.id JOIN ops.trip t ON t.id = k.trip_id JOIN network.route r ON r.id = t.route_id JOIN ops.trip_stop a ON a.trip_id = t.id AND a.seq = k.from_seq JOIN network.stop sa ON sa.id = a.stop_id JOIN ops.trip_stop z ON z.trip_id = t.id AND z.seq = k.to_seq JOIN network.stop sb ON sb.id = z.stop_id
      WHERE b.code = ${c.body.code} AND right(b.contact_phone, 4) = ${c.body.phoneLast4} AND k.status <> 'RESCHEDULED' ORDER BY k.seat_no, k.id`,
      ),
      x = list[0]
    if (!x) throw new RcError('NOT_FOUND')
    const { name: _, seatNo: _s, ticket: _t, ...head } = x
    return {
      ...head,
      statusLabel: BOOKING[x.status],
      notice: x.tripCancelled
        ? 'Perjalanan dibatalkan. Dana dapat dikembalikan penuh.'
        : x.delayMinutes > 0
          ? `Perkiraan terlambat ${x.delayMinutes} menit.`
          : null,
      tickets: list.map((k) => ({
        passenger: maskName(k.name),
        seatNo: k.seatNo,
        statusLabel: TICKET[k.ticket],
      })),
    }
  }
  @Get('fleet-classes')
  @Endpoint({
    op: 'listFleetClasses',
    access: 'public',
    response: z.array(
      obj({
        code: z.string(),
        name: z.string(),
        types: z.array(obj({ name: z.string(), capacity: z.int() })),
        amenities: z.array(z.string()),
      }),
    ),
  })
  classes(@C() c: Ctx) {
    return rows(
      c.trx,
      sql`SELECT s.code, s.name, jsonb_agg(jsonb_build_object('name', y.name, 'capacity', y.capacity) ORDER BY y.capacity DESC, y.name) AS types, ARRAY(SELECT DISTINCT a FROM fleet.vehicle_type z, unnest(z.amenities) a WHERE z.class_code = s.code ORDER BY 1) AS amenities FROM fleet.service_class s JOIN fleet.vehicle_type y ON y.class_code = s.code GROUP BY s.code ORDER BY s.rank DESC`,
    )
  }
}

@Controller('customer/v1/tickets')
export class CustomerTicketController {
  constructor(
    @Inject(Crypto) private readonly crypto: Crypto,
    @Inject(DB) private readonly db: Db,
  ) {}
  @Get(':id/live')
  @Endpoint({
    op: 'trackMyBus',
    access: { self: true },
    params: idParams,
    response: obj({
      serverTime: at,
      vehicle: z.string().nullable(),
      plateNo: z.string().nullable(),
      statusLabel: z.string(),
      delayMinutes: z.int(),
      ...Journey,
      stops: z.array(MapStop.extend({ mine: z.enum(['FROM', 'TO']).nullable() })),
    }),
  })
  async live(@C() c: Ctx) {
    const t = await one(
      c.trx,
      sql<{
        trip_id: string
        status: string
        delay: number
        from_seq: number
        to_seq: number
        vehicle: string | null
        plate: string | null
      }>`SELECT t.id AS trip_id, t.status, t.delay_min AS delay, k.from_seq, k.to_seq, v.code AS vehicle, v.plate_no AS plate
      FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id JOIN ops.trip t ON t.id = k.trip_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id WHERE k.id = ${c.params.id} AND b.customer_id = ${c.userId} AND k.status IN ('ISSUED','BOARDED')`,
    )
    if (!t) throw new RcError('NOT_FOUND')
    // Posisi hanya terlihat selama bus menjalankan perjalanan tiket ini.
    const j = await journey(c.trx, this.db, t.trip_id)
    return {
      ...j,
      serverTime: new Date().toISOString(),
      vehicle: t.vehicle,
      plateNo: t.plate,
      delayMinutes: t.delay,
      statusLabel:
        {
          SCHEDULED: 'Belum berangkat',
          BOARDING: 'Naik penumpang',
          DEPARTED: 'Di jalan',
          ARRIVED: 'Sudah tiba',
          CANCELLED: 'Dibatalkan',
        }[t.status] ?? t.status,
      stops: j.stops.map((s) => ({
        ...s,
        mine:
          s.seq === t.from_seq ? ('FROM' as const) : s.seq === t.to_seq ? ('TO' as const) : null,
      })),
    }
  }
  // Jumlah dana dihitung database. Persetujuan tetap di tangan Keuangan.
  @Post(':id/refund')
  @Endpoint({
    op: 'requestRefund',
    access: { self: true },
    status: 201,
    idempotent: true,
    limit: [10, 3600],
    params: idParams,
    body: obj({
      expectedAmount: rupiah,
      reason: text(200, 5),
      bankCode: z.string().regex(/^[A-Z]{2,12}$/),
      accountNumber: z.string().regex(/^\d{8,20}$/),
    }),
    response: obj({ id: uuid, amount: rupiah, statusLabel: z.string() }),
  })
  async refund(
    @C()
    c: Ctx<{ expectedAmount: number; reason: string; bankCode: string; accountNumber: string }>,
  ) {
    const b = c.body,
      id = randomUUID()
    if (
      !(await one(
        c.trx,
        sql`SELECT 1 FROM sales.ticket k JOIN sales.booking b ON b.id = k.booking_id WHERE k.id = ${c.params.id} AND b.customer_id = ${c.userId}`,
      ))
    )
      throw new RcError('NOT_FOUND')
    const r = await one(
      c.trx,
      sql<{
        amount: number
      }>`INSERT INTO sales.refund (id, ticket_id, amount, fee, reason, bank_code, account_enc, account_last4, requested_by) VALUES (${id}, ${c.params.id}, 1, 0, ${b.reason}, ${b.bankCode}, ${this.crypto.encrypt(`sales.refund.account:${id}`, b.accountNumber)}, ${b.accountNumber.slice(-4)}, ${c.userId}) RETURNING amount`,
    )
    if (r!.amount !== b.expectedAmount) throw new RcError('PRICE_CHANGED')
    return { id, amount: r!.amount, statusLabel: 'Menunggu persetujuan' }
  }
}
