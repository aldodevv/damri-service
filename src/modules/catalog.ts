import { Controller, Get, Injectable, Inject, Post } from '@nestjs/common'
import { PayMethod, payMethods } from './pay-methods.js'
import { PlaceList, PlaceSearch, TripHint, type Side } from './place-search.js'
import { z } from 'zod'
import { one, rows, sql, type Trx } from '../platform/db.js'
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
import { RC, RcError } from '../platform/rc.js'

export const TITLES = {
  ADULT_MALE: 'Pria dewasa',
  ADULT_FEMALE: 'Wanita dewasa',
  CHILD_MALE: 'Anak laki-laki',
  CHILD_FEMALE: 'Anak perempuan',
  ELDERLY_MALE: 'Pria lansia',
  ELDERLY_FEMALE: 'Wanita lansia',
} as const
export const PAY_METHODS = {
  VA: 'Transfer Virtual Account',
  QRIS: 'QRIS',
  GOPAY: 'GoPay',
  OVO: 'OVO',
  LINKAJA: 'LinkAja',
  SHOPEEPAY: 'ShopeePay',
} as const
const AVAIL = {
  AVAILABLE: 'Tersedia',
  ALMOST_FULL: 'Hampir penuh',
  FULL: 'Penuh',
  DEPARTED: 'Sudah berangkat',
  CANCELLED: 'Dibatalkan',
  NO_PRICE: 'Belum dijual',
} as const
type Avail = keyof typeof AVAIL
const keys = <T extends Record<string, unknown>>(o: T) =>
  Object.keys(o) as [keyof T & string, ...(keyof T & string)[]]
const seq = z.coerce.number().int().min(1).max(200)

export async function setting<T>(trx: Trx, key: string): Promise<T> {
  const r = await one(trx, sql<{ value: T }>`SELECT value FROM core.setting WHERE key = ${key}`)
  if (!r) throw new Error(`pengaturan ${key} tidak ada`)
  return r.value
}
// Nilai jsonb bisa angka atau teks angka.
export const num = async (trx: Trx, key: string) => Number(await setting(trx, key))

export const StopTime = obj({
  seq: z.int(),
  code: z.string(),
  name: z.string(),
  city: z.string(),
  at,
  timezone: z.string(),
})
export const TripCard = obj({
  id: uuid,
  code: z.string(),
  from: StopTime,
  to: StopTime,
  durationMinutes: z.int(),
  className: z.string(),
  amenities: z.array(z.string()),
  service: z.string(),
  seatSelection: z.boolean(),
  availability: z.enum(keys(AVAIL)),
  availabilityLabel: z.string(),
  seatsTotal: z.int(),
  seatsLeft: z.int().nonnegative(),
  maxPassengers: z.int().nonnegative(),
  canBook: z.boolean(),
  price: rupiah.nullable(),
  delayMinutes: z.int(),
  simulated: z.boolean(),
})
type Card = z.infer<typeof TripCard>
interface CardRow {
  id: string
  code: string
  status: string
  service: string
  seat_selection: boolean
  delay_min: number
  is_demo: boolean
  class_name: string
  amenities: string[]
  from: Card['from']
  to: Card['to']
  total: number
  free: number
  price: number | null
}

export const PassengerPick = obj({
  seatNo: z
    .string()
    .regex(/^[\w-]{1,6}$/)
    .optional(),
  addons: z
    .array(obj({ code: z.string().max(30), qty: z.int().min(1).max(999) }))
    .max(10)
    .default([]),
})
export const Quote = obj({
  tripId: uuid,
  fromSeq: z.int(),
  toSeq: z.int(),
  passengerCount: z.int(),
  seatsLeft: z.int(),
  farePerPassenger: rupiah,
  lines: z.array(
    obj({
      kind: z.enum(['FARE', 'ADDON', 'DISCOUNT']),
      code: z.string(),
      label: z.string(),
      qty: z.int(),
      unitPrice: z.int(),
      amount: z.int(),
    }),
  ),
  fareTotal: rupiah,
  addonTotal: rupiah,
  discount: rupiah,
  total: rupiah,
  promo: obj({ code: z.string(), applied: z.boolean(), message: z.string() }).nullable(),
})
export const PROMO_MSG: Record<string, string> = {
  INVALID: 'Promo tidak berlaku',
  SCOPE: 'Promo tidak berlaku untuk perjalanan ini',
  QUOTA: 'Kuota promo habis',
  MIN_SPEND: 'Belanja belum mencapai batas promo',
  USED: 'Promo sudah pernah dipakai',
}

export interface PriceInput {
  tripId: string
  fromSeq: number
  toSeq: number
  passengers: { seatNo?: string; addons: { code: string; qty: number }[] }[]
  promoCode?: string
  userId?: string
}
export interface PricedAddon {
  id: string
  code: string
  name: string
  price: number
  qty: number
}

// Yang boleh dijual: halte naik dan turunnya tidak dilewati, dan bukan bus rombongan.
const OPEN = sql`a.pickup AND b.dropoff AND t.group_id IS NULL`
@Injectable()
export class CatalogService {
  private async cards(trx: Trx, where: ReturnType<typeof sql>): Promise<Card[]> {
    const max = await num(trx, 'booking.max_passengers'),
      few = await num(trx, 'booking.almost_full_seats')
    const stop = (
      s: string,
      r: string,
    ) => sql`jsonb_build_object('seq', ${sql.ref(r)}.seq, 'code', ${sql.ref(s)}.code, 'name', ${sql.ref(s)}.name, 'city', ${sql.ref(s)}.city, 'timezone', ${sql.ref(s)}.timezone,
      'at', to_char(t.depart_at + make_interval(mins => ${sql.ref(r)}.offset_min + t.delay_min), 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))`
    const list = await rows(
      trx,
      sql<CardRow>`SELECT t.id, t.code, t.status, r.service, r.seat_selection, t.delay_min, t.is_demo, sc.name AS class_name, y.amenities,
        ${stop('sa', 'a')} AS "from", ${stop('sb', 'b')} AS "to", n.total, n.free, pricing.try_total(t.id, a.seq, b.seq) AS price
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN ops.trip_stop a ON a.trip_id = t.id JOIN network.stop sa ON sa.id = a.stop_id
      JOIN ops.trip_stop b ON b.trip_id = t.id AND b.seq > a.seq JOIN network.stop sb ON sb.id = b.stop_id
      JOIN fleet.vehicle_type y ON y.id = t.vehicle_type_id JOIN fleet.service_class sc ON sc.code = y.class_code
      CROSS JOIN LATERAL ops.seat_count(t.id, a.seq, b.seq) n WHERE t.inventory_owner = 'LOCAL' AND ${where} ORDER BY t.depart_at, t.id LIMIT 200`,
    )
    return list.map((x) => {
      const gone = ['DEPARTED', 'ARRIVED'].includes(x.status) || Date.parse(x.from.at) <= Date.now()
      const availability: Avail =
        x.status === 'CANCELLED'
          ? 'CANCELLED'
          : gone
            ? 'DEPARTED'
            : x.price === null
              ? 'NO_PRICE'
              : x.free === 0
                ? 'FULL'
                : x.free <= few
                  ? 'ALMOST_FULL'
                  : 'AVAILABLE'
      const canBook = availability === 'AVAILABLE' || availability === 'ALMOST_FULL'
      return {
        id: x.id,
        code: x.code,
        from: x.from,
        to: x.to,
        durationMinutes: Math.round((Date.parse(x.to.at) - Date.parse(x.from.at)) / 60_000),
        className: x.class_name,
        amenities: x.amenities,
        service: x.service,
        seatSelection: x.seat_selection,
        availability,
        availabilityLabel: AVAIL[availability],
        seatsTotal: x.total,
        seatsLeft: x.free,
        maxPassengers: canBook ? Math.min(max, x.free) : 0,
        canBook,
        price: x.price,
        delayMinutes: x.delay_min,
        simulated: x.is_demo,
      }
    })
  }
  // scope: cabang rute yang boleh dilihat. undefined = tidak dibatasi (penumpang).
  search(trx: Trx, q: { from: string; to: string; date: string }, scope?: string[] | null) {
    const place = (s: string, v: string) =>
      v.startsWith('S:')
        ? sql`${sql.ref(s)}.code = ${v.slice(2)}`
        : sql`${sql.ref(s)}.city = ${v.slice(2)}`
    return this.cards(
      trx,
      sql`${OPEN} AND ${place('sa', q.from)} AND ${place('sb', q.to)} AND t.service_date BETWEEN ${q.date}::date - 2 AND ${q.date}::date
      AND ((t.depart_at + make_interval(mins => a.offset_min)) AT TIME ZONE sa.timezone)::date = ${q.date}::date AND (${scope ?? null}::uuid[] IS NULL OR r.branch_id = ANY (${scope ?? null}::uuid[]))`,
    )
  }
  // sold: tiketnya sudah ada, jadi halte yang kini dilewati tetap ditampilkan.
  async card(trx: Trx, id: string, from: number, to: number, sold = false) {
    const [c] = await this.cards(
      trx,
      sql`${sold ? sql`true` : OPEN} AND t.id = ${id} AND a.seq = ${from} AND b.seq = ${to}`,
    )
    if (!c) throw new RcError('NOT_FOUND')
    return c
  }

  async seatMap(trx: Trx, id: string, f: number, t: number) {
    const trip = await this.card(trx, id, f, t)
    const raw = await rows(
      trx,
      sql<{
        deck: number
        row: number
        col: number
        kind: string
        no: string | null
        position: string | null
        state: 'FREE' | 'TAKEN' | 'HELD' | 'CLOSED' | null
      }>`
      SELECT deck, row_no AS row, col_no AS col, kind, seat_no AS no, position, state FROM ops.seat_state(${id}, ${f}, ${t}) ORDER BY 1, 2, 3`,
    )
    const cells = trip.seatSelection
      ? raw.map((x) => ({ ...x, selectable: trip.canBook && x.state === 'FREE' }))
      : []
    // baris terdepan yang punya kursi, disarankan untuk lansia dan disabilitas
    const front = [...new Set(cells.filter((x) => x.kind === 'SEAT').map((x) => x.row))]
      .sort((a, b) => a - b)
      .slice(0, await num(trx, 'seat.priority_rows'))
    const n = (s: string) => cells.filter((x) => x.state === s).length,
      top = (k: 'deck' | 'row' | 'col') => Math.max(0, ...cells.map((x) => x[k]))
    return {
      trip,
      decks: top('deck'),
      rows: top('row'),
      cols: top('col'),
      summary: {
        total: cells.filter((x) => x.kind === 'SEAT').length,
        free: n('FREE'),
        held: n('HELD'),
        taken: n('TAKEN'),
        closed: n('CLOSED'),
      },
      legend: [
        { state: 'FREE', label: 'Kosong' },
        { state: 'HELD', label: 'Sedang dipesan' },
        { state: 'TAKEN', label: 'Terisi' },
        { state: 'CLOSED', label: 'Tidak dijual' },
      ],
      priorityLabel: front.length ? 'Disarankan untuk lansia dan disabilitas' : null,
      cells: cells.map((x) => ({
        ...x,
        priority: x.kind === 'SEAT' && front.includes(x.row),
      })),
    }
  }

  // Satu-satunya tempat menghitung total. Dipakai layar rincian DAN pembuatan pesanan, jadi angkanya tidak bisa berbeda.
  async price(trx: Trx, p: PriceInput) {
    const card = await this.card(trx, p.tripId, p.fromSeq, p.toSeq),
      n = p.passengers.length,
      max = await num(trx, 'booking.max_passengers')
    if (n > max) throw new RcError('PASSENGER_LIMIT')
    if (['DEPARTED', 'CANCELLED'].includes(card.availability)) throw new RcError('TRIP_CLOSED')
    if (card.price === null) throw new RcError('FARE_NOT_FOUND')
    if (card.seatsLeft < n) throw new RcError('SEATS_NOT_ENOUGH')
    const seats = p.passengers.flatMap((x) => x.seatNo ?? [])
    if (new Set(seats).size !== seats.length) throw new RcError('SEAT_DUPLICATE')
    if (!card.seatSelection && seats.length) throw new RcError('SEAT_INVALID')
    if (seats.length) {
      const st = await rows(
        trx,
        sql<{
          seat_no: string
          state: string
        }>`SELECT seat_no, state FROM ops.seat_state(${p.tripId}, ${p.fromSeq}, ${p.toSeq}) WHERE seat_no = ANY (${seats})`,
      )
      if (st.length !== seats.length || st.some((s) => s.state === 'CLOSED'))
        throw new RcError('SEAT_INVALID')
      if (st.some((s) => s.state !== 'FREE')) throw new RcError('SEAT_TAKEN')
    }
    const q = (await one(
      trx,
      sql<{
        total: number
        detail: unknown
      }>`SELECT total, detail FROM pricing.quote(${p.tripId}, ${p.fromSeq}, ${p.toSeq})`,
    ))!

    const codes = [...new Set(p.passengers.flatMap((x) => x.addons.map((a) => a.code)))]
    const found = codes.length
      ? await rows(
          trx,
          sql<{
            id: string
            code: string
            name: string
            price: number
            max: number
            stock: number | null
          }>`SELECT a.id, a.code, a.name, a.price, a.max_per_ticket AS max, s.qty - s.sold AS stock
      FROM pricing.addon a LEFT JOIN pricing.addon_stock s ON s.addon_id = a.id AND s.trip_id = ${p.tripId} WHERE a.active AND (a.services IS NULL OR ${card.service} = ANY (a.services)) AND a.code = ANY (${codes})`,
        )
      : []
    if (found.length !== codes.length) throw new RcError('ADDON_INVALID')
    const sum = new Map<string, number>()
    const addons = p.passengers.map((x) => {
      if (new Set(x.addons.map((a) => a.code)).size !== x.addons.length)
        throw new RcError('ADDON_LIMIT')
      return x.addons.map((a): PricedAddon => {
        const f = found.find((y) => y.code === a.code)!
        if (a.qty > f.max) throw new RcError('ADDON_LIMIT')
        sum.set(a.code, (sum.get(a.code) ?? 0) + a.qty)
        return { id: f.id, code: f.code, name: f.name, price: f.price, qty: a.qty }
      })
    })
    for (const f of found)
      if (f.stock !== null && sum.get(f.code)! > f.stock) throw new RcError('ADDON_LIMIT')

    const fareTotal = q.total * n,
      addonTotal = found.reduce((s, f) => s + f.price * sum.get(f.code)!, 0)
    let discount = 0,
      promo: z.infer<typeof Quote>['promo'] = null
    if (p.promoCode) {
      const r = (await one(
        trx,
        sql<{
          promo_id: string | null
          discount: number
          reason: string | null
        }>`SELECT * FROM pricing.promo_check(${p.promoCode}, ${fareTotal + addonTotal}, ${p.userId ?? null}, ${p.tripId})`,
      ))!
      discount = r.discount
      promo = {
        code: p.promoCode.toUpperCase(),
        applied: !!r.promo_id,
        message: r.promo_id ? 'Promo dipakai' : PROMO_MSG[r.reason ?? 'INVALID']!,
      }
    }
    const lines: z.infer<typeof Quote>['lines'] = [
      {
        kind: 'FARE',
        code: 'FARE',
        label: `Tiket ${card.className}`,
        qty: n,
        unitPrice: q.total,
        amount: fareTotal,
      },
      ...found.map((f) => ({
        kind: 'ADDON' as const,
        code: f.code,
        label: f.name,
        qty: sum.get(f.code)!,
        unitPrice: f.price,
        amount: f.price * sum.get(f.code)!,
      })),
      ...(discount
        ? [
            {
              kind: 'DISCOUNT' as const,
              code: promo!.code,
              label: 'Promo',
              qty: 1,
              unitPrice: -discount,
              amount: -discount,
            },
          ]
        : []),
    ]
    return {
      card,
      addons,
      detail: q.detail,
      quote: {
        tripId: p.tripId,
        fromSeq: p.fromSeq,
        toSeq: p.toSeq,
        passengerCount: n,
        seatsLeft: card.seatsLeft,
        farePerPassenger: q.total,
        lines,
        fareTotal,
        addonTotal,
        discount,
        total: fareTotal + addonTotal - discount,
        promo,
      },
    }
  }
}

export const Place = z
  .string()
  .max(80)
  .regex(/^[SC]:[\p{L}\d .'-]+$/u)
export const Segment = obj({ fromSeq: seq, toSeq: seq })
export const SeatMap = obj({
  trip: TripCard,
  decks: z.int(),
  rows: z.int(),
  cols: z.int(),
  summary: obj({ total: z.int(), free: z.int(), held: z.int(), taken: z.int(), closed: z.int() }),
  legend: z.array(obj({ state: z.string(), label: z.string() })),
  priorityLabel: z.string().nullable(),
  cells: z.array(
    obj({
      deck: z.int(),
      row: z.int(),
      col: z.int(),
      kind: z.string(),
      no: z.string().nullable(),
      position: z.string().nullable(),
      state: z.enum(['FREE', 'TAKEN', 'HELD', 'CLOSED']).nullable(),
      selectable: z.boolean(),
      priority: z.boolean(),
    }),
  ),
})
export const TripList = obj({
  date: z.iso.date(),
  count: z.int(),
  bookableCount: z.int(),
  items: z.array(TripCard),
})
// hints terisi hanya saat tidak ada jadwal
const TripSearch = TripList.extend({ hints: z.array(TripHint) })
const QuoteBody = obj({
  fromSeq: z.int().min(1),
  toSeq: z.int().min(2),
  passengers: z.array(PassengerPick).min(1).max(20),
  promoCode: text(30).optional(),
})

@Controller('public/v1')
export class CatalogController {
  private readonly finder = new PlaceSearch()

  constructor(@Inject(CatalogService) private readonly s: CatalogService) {}

  @Get('health')
  @Endpoint({
    op: 'health',
    access: 'public',
    response: obj({ ok: z.literal(true), serverTime: at }),
  })
  async health(@C() c: Ctx) {
    return one(c.trx, sql`SELECT true AS ok, now() AS "serverTime"`)
  }

  @Get('meta')
  @Endpoint({
    op: 'getMeta',
    access: 'public',
    response: obj({
      serverTime: at,
      maxPassengers: z.int(),
      nikLength: z.int(),
      titles: z.array(obj({ code: z.string(), label: z.string() })),
      paymentMethods: z.array(PayMethod),
      addons: z.array(
        obj({
          code: z.string(),
          name: z.string(),
          unit: z.string(),
          price: rupiah,
          maxPerPassenger: z.int(),
        }),
      ),
      responseCodes: z.array(obj({ rc: z.string(), desc: z.string() })),
    }),
  })
  async meta(@C() c: Ctx) {
    const now = await one(c.trx, sql<{ now: string }>`SELECT now() AS now`)
    return {
      serverTime: now!.now,
      maxPassengers: await num(c.trx, 'booking.max_passengers'),
      nikLength: 16,
      titles: Object.entries(TITLES).map(([code, label]) => ({ code, label })),
      paymentMethods: await payMethods(c.trx),
      addons: await rows(
        c.trx,
        sql`SELECT code, name, unit, price, max_per_ticket AS "maxPerPassenger" FROM pricing.addon WHERE active ORDER BY name`,
      ),
      responseCodes: Object.values(RC).map(([rc, , desc]) => ({ rc, desc })),
    }
  }

  @Get('search/places')
  @Endpoint({
    op: 'searchPlaces',
    access: 'public',
    query: obj({
      q: z.string().trim().max(40).default(''),
      side: z.enum(['from', 'to']).default('to'),
      other: Place.optional(),
    }),
    response: PlaceList,
  })
  places(@C() c: Ctx<unknown, { q: string; side: Side; other?: string }>) {
    return this.finder.suggest(c.trx, c.query.q, c.query.side, c.query.other)
  }

  @Get('trips')
  @Endpoint({
    op: 'searchTrips',
    access: 'public',
    query: obj({
      from: Place,
      to: Place,
      date: z.iso.date(),
      passengers: z.coerce.number().int().min(1).max(20).default(1),
    }),
    response: TripSearch,
  })
  async trips(
    @C() c: Ctx<unknown, { from: string; to: string; date: string; passengers: number }>,
  ) {
    const items = (await this.s.search(c.trx, c.query)).map((t) => ({
      ...t,
      canBook: t.canBook && t.maxPassengers >= c.query.passengers,
    }))
    return {
      date: c.query.date,
      count: items.length,
      bookableCount: items.filter((t) => t.canBook).length,
      items,
      hints: items.length
        ? []
        : await this.finder.hints(c.trx, c.query.from, c.query.to, c.query.date),
    }
  }

  @Get('trips/:id/seats')
  @Endpoint({
    op: 'getSeatMap',
    access: 'public',
    params: idParams,
    query: Segment,
    response: SeatMap,
  })
  seats(@C() c: Ctx<unknown, { fromSeq: number; toSeq: number }>) {
    return this.s.seatMap(c.trx, c.params.id, c.query.fromSeq, c.query.toSeq)
  }

  @Post('trips/:id/quote')
  @Endpoint({
    op: 'quoteTrip',
    access: 'public',
    readOnly: true,
    params: idParams,
    body: QuoteBody,
    response: Quote,
  })
  async quote(@C() c: Ctx<z.infer<typeof QuoteBody>>) {
    return (await this.s.price(c.trx, { tripId: c.params.id, ...c.body })).quote
  }
}
