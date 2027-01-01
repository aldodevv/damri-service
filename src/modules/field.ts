import { Controller, Get, Inject, Post } from '@nestjs/common'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
  branchScope,
  C,
  empty,
  Endpoint,
  idParams,
  obj,
  text,
  uuid,
  type Ctx,
} from '../platform/endpoint.js'
import { RcError } from '../platform/rc.js'
import { all, keysOf } from '../platform/table.js'
import { BookingService } from './booking.js'
import { inScope } from './staff-fleet.js'
import { TRIP } from './staff-ops.js'
import { INCIDENT } from './crew.js'

const KIND = { TRIP: 'Perjalanan', FINDING: 'Perbaikan', INSPECTION: 'Pemeriksaan' } as const
const Task = obj({
  id: z.string(),
  kind: z.enum(['TRIP', 'FINDING', 'INSPECTION']),
  kindLabel: z.string(),
  title: z.string(),
  detail: z.string(),
  at: at.nullable(),
  statusLabel: z.string(),
  notice: z.string().nullable(),
  urgent: z.boolean(),
  tripId: uuid.nullable(),
  vehicleId: uuid.nullable(),
  actions: obj({
    confirm: z.boolean(),
    inspect: z.boolean(),
    scan: z.boolean(),
    nextStatus: z.enum(['BOARDING', 'DEPARTED', 'ARRIVED']).nullable(),
    fix: z.boolean(),
    decline: z.boolean(),
    report: z.boolean(),
    rest: z.enum(['REST_START', 'REST_END']).nullable(),
    odometer: z.enum(['START', 'END']).nullable(),
    explain: z.boolean(),
  }),
  nextStop: obj({ seq: z.int(), name: z.string() }).nullable(),
})
type T = z.infer<typeof Task>
const none: T['actions'] = {
  confirm: false,
  inspect: false,
  scan: false,
  nextStatus: null,
  fix: false,
  decline: false,
  report: false,
  rest: null,
  odometer: null,
  explain: false,
}
const SCAN = {
  BOARDED: 'Silakan naik',
  ALREADY: 'Sudah naik',
  WRONG_TRIP: 'Tiket untuk bus lain',
  NOT_ACTIVE: 'Tiket tidak berlaku',
  INVALID: 'QR tidak dikenal',
} as const
const Done = obj({ done: z.literal(true) })

@Controller('staff/v1/field')
export class FieldController {
  constructor(@Inject(BookingService) private readonly booking: BookingService) {}
  // Kru melihat tugasnya sendiri; petugas keberangkatan melihat cabangnya.
  private trip(c: Ctx<any>, perm: string) {
    const own = sql`EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = t.id AND x.active AND w.user_id = ${c.userId})`
    return c.user.grants.has(perm)
      ? all([
          inScope('r.branch_id', branchScope(c.user, perm)),
          !c.user.grants.has('trip.read') && own,
        ])
      : sql`false`
  }

  @Get('today')
  @Endpoint({
    op: 'fieldToday',
    access: { self: true },
    response: obj({
      serverTime: at,
      name: z.string(),
      simulated: z.boolean(),
      count: z.int(),
      items: z.array(Task),
    }),
  })
  async today(@C() c: Ctx) {
    const g = c.user.grants,
      items: T[] = []
    const trips = await rows(
      c.trx,
      sql<{
        id: string
        code: string
        route: string
        vehicle: string | null
        vehicle_id: string | null
        at: string
        status: keyof typeof TRIP
        mine: boolean
        confirmed: boolean
        inspected: boolean
        blocked: string | null
        notice: string | null
        demo: boolean
        swapped: boolean
        resting: boolean
        odo: boolean
        next: { seq: number; name: string } | null
      }>`SELECT t.id, t.code, r.name AS route, v.code AS vehicle, t.vehicle_id, t.depart_at AS at, t.status, m.crew_id IS NOT NULL AS mine, m.confirmed_at IS NOT NULL AS confirmed, EXISTS (SELECT 1 FROM ops.odometer_reading o WHERE o.trip_id = t.id AND o.vehicle_id = t.vehicle_id AND o.phase = 'START') AS odo, t.is_demo AS demo, t.vehicle_since IS NOT NULL AS swapped, COALESCE((SELECT e.kind = 'REST_START' FROM ops.trip_event e WHERE e.trip_id = t.id AND e.kind IN ('REST_START','REST_END') ORDER BY e.at DESC, e.id DESC LIMIT 1), false) AS resting,
        (SELECT jsonb_build_object('seq', x.seq, 'name', s.name) FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE t.status = 'DEPARTED' AND x.trip_id = t.id AND NOT x.skipped AND x.seq > GREATEST(1, (SELECT max((e.data ->> 'seq')::int) FROM ops.trip_event e WHERE e.trip_id = t.id AND e.kind = 'STOP_ARRIVED')) AND x.seq < (SELECT max(seq) FROM network.route_stop WHERE route_id = t.route_id) ORDER BY x.seq LIMIT 1) AS next,
        NULLIF(concat_ws('. ', (SELECT 'Rombongan ' || g.name FROM ops.trip_group g WHERE g.id = t.group_id), (SELECT 'Lewat ' || lower(w.name) || CASE WHEN t.variant_from > 1 THEN ' mulai ' || (SELECT s.name FROM network.route_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.route_id = t.route_id AND x.seq = t.variant_from) ELSE '' END FROM network.route_variant w WHERE w.id = t.variant_id),
          (SELECT 'Tidak berhenti di ' || string_agg(s.name, ', ' ORDER BY x.seq) FROM ops.trip_stop x JOIN network.stop s ON s.id = x.stop_id WHERE x.trip_id = t.id AND x.skipped), CASE WHEN t.delay_min > 0 AND t.status <> 'DEPARTED' THEN 'Berangkat ditunda ' || t.delay_min || ' menit' END), '') AS notice,
        CASE WHEN t.vehicle_id IS NULL THEN 'Bus belum ditentukan' ELSE fleet.block_reason(t.vehicle_id, t.service_date) END AS blocked, EXISTS (SELECT 1 FROM maint.inspection i JOIN maint.checklist k ON k.id = i.checklist_id WHERE i.trip_id = t.id AND i.vehicle_id = t.vehicle_id AND k.kind = 'PRE_TRIP' AND i.result IN ('PASS','MINOR')) AS inspected
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id LEFT JOIN fleet.vehicle v ON v.id = t.vehicle_id LEFT JOIN LATERAL (SELECT x.crew_id, x.confirmed_at FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = t.id AND x.active AND w.user_id = ${c.userId}) m ON true
      WHERE t.status IN ('SCHEDULED','BOARDING','DEPARTED') AND t.depart_at BETWEEN now() - interval '18 hours' AND now() + interval '36 hours' AND (m.crew_id IS NOT NULL OR (${g.has('trip.read')} AND ${this.trip(c, 'ticket.scan')})) ORDER BY t.depart_at LIMIT 30`,
    )
    for (const t of trips) {
      const run = g.has('trip.operate'),
        next = !run
          ? null
          : t.status === 'SCHEDULED'
            ? ('BOARDING' as const)
            : t.status === 'BOARDING'
              ? ('DEPARTED' as const)
              : ('ARRIVED' as const)
      items.push({
        id: `trip:${t.id}`,
        kind: 'TRIP',
        kindLabel: KIND.TRIP,
        title: t.route,
        detail: `${t.code} | ${t.vehicle ?? 'Bus belum ditentukan'}${t.blocked ? ` | ${t.blocked}` : ''}`,
        at: t.at,
        statusLabel: TRIP[t.status],
        notice: t.notice,
        urgent: !!t.blocked,
        tripId: t.id,
        vehicleId: t.vehicle_id,
        nextStop: t.mine ? t.next : null,
        actions: {
          confirm: t.mine && !t.confirmed && (t.status !== 'DEPARTED' || t.swapped),
          inspect:
            t.mine &&
            g.has('inspection.submit') &&
            !t.inspected &&
            !!t.vehicle_id &&
            (t.status !== 'DEPARTED' || t.swapped),
          scan: g.has('ticket.scan') && t.status !== 'DEPARTED',
          nextStatus: next,
          fix: false,
          decline: t.mine && run && t.status !== 'DEPARTED',
          report: t.mine && g.has('incident.report'),
          rest:
            t.mine && run && t.status === 'DEPARTED'
              ? t.resting
                ? 'REST_END'
                : 'REST_START'
              : null,
          odometer: t.mine && run && !!t.vehicle_id && !t.odo ? 'START' : null,
          explain: false,
        },
      })
    }
    if (g.has('trip.operate'))
      for (const t of await rows(
        c.trx,
        sql<{
          id: string
          code: string
          route: string
          vehicle: string
          at: string
          question: string | null
          km: boolean
        }>`SELECT t.id, t.code, r.name AS route, v.code AS vehicle, t.arrive_at AS at, CASE WHEN a.status = 'ASKED' AND a.explanation IS NULL THEN a.question END AS question, NOT EXISTS (SELECT 1 FROM ops.odometer_reading o WHERE o.trip_id = t.id AND o.vehicle_id = t.vehicle_id AND o.phase = 'END') AND t.arrive_at > now() - interval '24 hours' AND COALESCE(a.status IN ('CLEAR','REVIEW'), true) AS km
      FROM ops.trip t JOIN network.route r ON r.id = t.route_id JOIN fleet.vehicle v ON v.id = t.vehicle_id LEFT JOIN ops.trip_audit a ON a.trip_id = t.id WHERE t.status = 'ARRIVED' AND t.arrive_at > now() - interval '30 days' AND EXISTS (SELECT 1 FROM ops.trip_crew x JOIN ops.crew w ON w.id = x.crew_id WHERE x.trip_id = t.id AND x.until IS NULL AND x.declined_reason IS NULL AND w.user_id = ${c.userId}) ORDER BY t.arrive_at DESC LIMIT 20`,
      ))
        if (t.km || t.question)
          items.push({
            id: `done:${t.id}`,
            kind: 'TRIP',
            kindLabel: KIND.TRIP,
            title: t.route,
            detail: `${t.code} | ${t.vehicle}`,
            at: t.at,
            statusLabel: t.question ? 'Perlu dijelaskan' : 'Perlu foto KM akhir',
            notice: t.question && `Auditor bertanya: ${t.question}`,
            urgent: true,
            tripId: t.id,
            vehicleId: null,
            nextStop: null,
            actions: { ...none, odometer: t.km ? 'END' : null, explain: !!t.question },
          })
    if (g.has('workorder.write'))
      for (const f of await rows(
        c.trx,
        sql<{
          id: string
          code: string
          vehicle_id: string
          severity: string
          description: string
          status: string
          at: string
        }>`SELECT f.id, v.code, v.id AS vehicle_id, f.severity, f.description, f.status, f.created_at AS at FROM maint.finding f JOIN fleet.vehicle v ON v.id = f.vehicle_id WHERE f.status IN ('OPEN','IN_PROGRESS','FIXED') AND ${inScope('v.branch_id', branchScope(c.user, 'workorder.write'))} ORDER BY (f.status = 'FIXED'), (f.severity = 'CRITICAL') DESC, f.created_at LIMIT 30`,
      ))
        items.push({
          id: `finding:${f.id}`,
          kind: 'FINDING',
          kindLabel: KIND.FINDING,
          title: f.description,
          detail: f.code,
          at: f.at,
          statusLabel: f.status === 'FIXED' ? 'Menunggu pengesahan' : 'Perlu dikerjakan',
          notice: null,
          urgent: f.severity === 'CRITICAL' && f.status !== 'FIXED',
          tripId: null,
          vehicleId: f.vehicle_id,
          nextStop: null,
          actions: { ...none, fix: f.status !== 'FIXED' },
        })
    if (g.has('inspection.submit') && !g.has('trip.operate'))
      for (const v of await rows(
        c.trx,
        sql<{
          id: string
          code: string
          type: string
          last: string | null
          ask: string | null
          auto: boolean
          surprise: boolean
        }>`SELECT v.id, v.code, y.name AS type, (SELECT a.reason || '. Paling lambat ' || to_char(a.due_on, 'DD/MM/YYYY') FROM maint.audit_request a WHERE a.vehicle_id = v.id AND a.inspection_id IS NULL) AS ask, EXISTS (SELECT 1 FROM maint.audit_request a WHERE a.vehicle_id = v.id AND a.inspection_id IS NULL AND a.requested_by IS NULL) AS auto, EXISTS (SELECT 1 FROM maint.audit_request a WHERE a.vehicle_id = v.id AND a.inspection_id IS NULL AND a.surprise) AS surprise, (SELECT max(i.submitted_at) FROM maint.inspection i WHERE i.vehicle_id = v.id AND i.inspector_id = ${c.userId}) AS last FROM fleet.vehicle v JOIN fleet.vehicle_type y ON y.id = v.type_id WHERE v.status = 'ACTIVE' AND ${inScope('v.branch_id', branchScope(c.user, 'inspection.submit'))} ORDER BY EXISTS (SELECT 1 FROM maint.audit_request a WHERE a.vehicle_id = v.id AND a.inspection_id IS NULL) DESC, last NULLS FIRST, v.code LIMIT 30`,
      ))
        items.push({
          id: `vehicle:${v.id}`,
          kind: 'INSPECTION',
          kindLabel: KIND.INSPECTION,
          title: v.code,
          detail: v.type,
          at: v.last,
          statusLabel: v.ask
            ? v.surprise
              ? 'Audit mendadak'
              : v.auto
                ? 'Wajib audit'
                : 'Diminta kantor'
            : v.last
              ? 'Pernah Anda periksa'
              : 'Belum Anda periksa',
          notice: v.ask,
          urgent: !!v.ask,
          tripId: null,
          vehicleId: v.id,
          nextStop: null,
          actions: { ...none, inspect: true },
        })
    return {
      serverTime: new Date().toISOString(),
      name: c.user.name,
      simulated: trips.some((t) => t.demo),
      count: items.length,
      items,
    }
  }
  @Post('trips/:id/confirm')
  @Endpoint({
    op: 'confirmDuty',
    access: { self: true },
    params: idParams,
    body: empty,
    response: Done,
  })
  async confirm(@C() c: Ctx) {
    const r = await one(
      c.trx,
      sql`UPDATE ops.trip_crew x SET confirmed_at = COALESCE(x.confirmed_at, now()) FROM ops.crew w, ops.trip t WHERE w.id = x.crew_id AND t.id = x.trip_id AND x.trip_id = ${c.params.id} AND w.user_id = ${c.userId} AND x.active AND t.status IN ('SCHEDULED','BOARDING','DEPARTED') RETURNING x.trip_id`,
    )
    if (!r) throw new RcError('NOT_FOUND')
    return { done: true as const }
  }
  // Bus terkunci, pramudi belum siap, atau pemeriksaan belum lulus ditolak oleh trigger database.
  @Post('trips/:id/status')
  @Endpoint({
    op: 'setTripStatus',
    access: { perm: ['trip.operate'] },
    params: idParams,
    body: obj({ status: z.enum(['BOARDING', 'DEPARTED', 'ARRIVED']) }),
    response: obj({ status: z.string(), statusLabel: z.string() }),
  })
  async status(@C() c: Ctx<{ status: 'BOARDING' | 'DEPARTED' | 'ARRIVED' }>) {
    const t = await one(
        c.trx,
        sql<{
          id: string
          status: string
        }>`SELECT t.id, t.status FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = ${c.params.id} AND ${this.trip(c, 'trip.operate')} FOR UPDATE OF t`,
      ),
      s = c.body.status
    if (!t) throw new RcError('NOT_FOUND')
    if (t.status !== s) {
      // antrean offline boleh mengirim ulang
      await sql`UPDATE ops.trip SET status = ${s} WHERE id = ${t.id}`.execute(c.trx)
      await sql`INSERT INTO ops.trip_event (trip_id, kind, by_user) VALUES (${t.id}, ${s}, ${c.userId})`.execute(
        c.trx,
      )
    }
    return { status: s, statusLabel: TRIP[s] }
  }
  @Post('trips/:id/scans')
  @Endpoint({
    op: 'syncScans',
    access: { perm: ['ticket.scan'] },
    params: idParams,
    body: obj({
      scans: z
        .array(obj({ clientUuid: uuid, qr: z.string().max(200), at }))
        .min(1)
        .max(100),
    }),
    response: obj({
      boardedCount: z.int(),
      items: z.array(
        obj({
          clientUuid: uuid,
          result: z.enum(['BOARDED', 'ALREADY', 'WRONG_TRIP', 'NOT_ACTIVE', 'INVALID']),
          label: z.string(),
          passengerName: z.string().nullable(),
          seatNo: z.string().nullable(),
        }),
      ),
    }),
  })
  async scans(@C() c: Ctx<{ scans: { clientUuid: string; qr: string; at: string }[] }>) {
    const trip = await one(
      c.trx,
      sql<{
        id: string
        open: boolean
      }>`SELECT t.id, t.status IN ('SCHEDULED','BOARDING','DEPARTED') AS open FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = ${c.params.id} AND ${this.trip(c, 'ticket.scan')}`,
    )
    if (!trip) throw new RcError('NOT_FOUND')
    if (!trip.open) throw new RcError('STATE_INVALID')
    const items: {
      clientUuid: string
      result: keyof typeof SCAN
      label: string
      passengerName: string | null
      seatNo: string | null
    }[] = []
    for (const s of c.body.scans) {
      const [, id, secret] = /^D1\.([0-9a-f-]{36})\.([\w-]{43})$/.exec(s.qr) ?? [],
        real = id && uuid.safeParse(id).success ? Buffer.from(this.booking.qrSecret(id)) : undefined
      const k =
        real && timingSafeEqual(real, Buffer.from(secret!))
          ? await one(
              c.trx,
              sql<{
                id: string
                trip_id: string
                status: string
                name: string
                seat: string | null
              }>`SELECT id, trip_id, status, passenger_name AS name, seat_no AS seat FROM sales.ticket WHERE id = ${id!} FOR UPDATE`,
            )
          : undefined
      const result: keyof typeof SCAN = !k
        ? 'INVALID'
        : k.trip_id !== trip.id
          ? 'WRONG_TRIP'
          : k.status === 'BOARDED'
            ? 'ALREADY'
            : k.status === 'ISSUED'
              ? 'BOARDED'
              : 'NOT_ACTIVE'
      if (result === 'BOARDED') {
        await sql`UPDATE sales.ticket SET status = 'BOARDED', boarded_at = LEAST(now(), ${s.at}::timestamptz), boarded_by = ${c.userId} WHERE id = ${k!.id}`.execute(
          c.trx,
        )
        await sql`INSERT INTO ops.trip_event (client_uuid, trip_id, kind, at, by_user, data) VALUES (${s.clientUuid}, ${trip.id}, 'BOARDED', LEAST(now(), ${s.at}::timestamptz), ${c.userId}, ${JSON.stringify({ ticketId: k!.id })}::jsonb) ON CONFLICT (client_uuid) DO NOTHING`.execute(
          c.trx,
        )
      }
      const show = result === 'BOARDED' || result === 'ALREADY'
      items.push({
        clientUuid: s.clientUuid,
        result,
        label: SCAN[result],
        passengerName: show ? k!.name : null,
        seatNo: show ? k!.seat : null,
      })
    }
    return { boardedCount: items.filter((i) => i.result === 'BOARDED').length, items }
  }
  @Post('incidents')
  @Endpoint({
    op: 'reportIncident',
    access: { perm: ['incident.report'] },
    status: 201,
    limit: [30, 3600],
    body: obj({
      clientUuid: uuid,
      tripId: uuid,
      kind: z.enum(keysOf(INCIDENT)),
      severity: z.enum(['LOW', 'HIGH', 'EMERGENCY']),
      description: text(500, 3),
      photoKey: z
        .string()
        .regex(/^[0-9a-f-]{36}\.jpg$/)
        .optional(),
      at,
    }),
    response: obj({ id: uuid, message: z.string() }),
  })
  async incident(
    @C()
    c: Ctx<{
      clientUuid: string
      tripId: string
      kind: string
      severity: string
      description: string
      photoKey?: string
      at: string
    }>,
  ) {
    const b = c.body,
      severity = b.kind === 'SOS' ? 'EMERGENCY' : b.severity,
      t = await one(
        c.trx,
        sql<{
          vehicle_id: string | null
        }>`SELECT t.vehicle_id FROM ops.trip t JOIN network.route r ON r.id = t.route_id WHERE t.id = ${b.tripId} AND ${this.trip(c, 'incident.report')}`,
      )
    if (!t) throw new RcError('NOT_FOUND')
    await sql`INSERT INTO ops.incident (client_uuid, trip_id, vehicle_id, reported_by, kind, severity, description, at, photo_id, lat, lng) SELECT ${b.clientUuid}, ${b.tripId}, ${t.vehicle_id}, ${c.userId}, ${b.kind}, ${severity}, ${b.description}, LEAST(now(), ${b.at}::timestamptz), ${b.photoKey?.slice(0, 36) ?? null}::uuid, p.lat, p.lng FROM (SELECT 1) x LEFT JOIN ops.position_latest p ON p.vehicle_id = ${t.vehicle_id}::uuid ON CONFLICT (client_uuid) DO NOTHING`.execute(
      c.trx,
    )
    const r = await one(
      c.trx,
      sql<{
        id: string
      }>`SELECT id FROM ops.incident WHERE client_uuid = ${b.clientUuid} AND reported_by = ${c.userId}`,
    )
    if (!r) throw new RcError('IDEMPOTENCY_REUSED')
    return {
      id: r.id,
      message:
        severity === 'EMERGENCY'
          ? 'Terkirim. Hubungi 112 bila ada bahaya.'
          : 'Laporan terkirim ke pusat kendali.',
    }
  }
}
