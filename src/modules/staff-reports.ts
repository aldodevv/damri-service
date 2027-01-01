import { Controller, Get, Post } from '@nestjs/common'
import { z } from 'zod'
import { sha384 } from '../platform/crypto.js'
import { one, rows, sql } from '../platform/db.js'
import { at, branchScope, C, Endpoint, obj, rupiah, uuid, type Ctx } from '../platform/endpoint.js'
import type { FileOut } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'
import { toCsv, toXlsx, type Cell } from '../platform/sheet.js'
import {
  all,
  between,
  both,
  branchOptions,
  Branches,
  CHANNELS,
  equals,
  freeText,
  keysOf,
  like,
  limit,
  maskName,
  options,
  Options,
  PageInfo,
  pageInfo,
  paging,
  range,
  scopeFilter,
  SERVICES,
  wibText,
} from '../platform/table.js'
import { PAY_METHODS } from './catalog.js'
import { CharterQuery, charterList, type CharterQ } from './charter.js'
import { complaintList, ComplaintQuery, type ComplaintQ } from './care.js'
import { auditList, AuditQuery, type AuditQ } from './staff-control.js'
import { cashList, CashQuery, type CashQ } from './staff-counter.js'
import {
  findingCounts,
  FindingQuery,
  findings,
  inScope,
  vehicleCounts,
  VehicleQuery,
  vehicles,
  type FindingQ,
  type VehicleQ,
} from './staff-fleet.js'
import { tripList, TripQuery, type TripQ } from './staff-ops.js'
import { refundList, RefundQuery, type RefundQ } from './staff-refund.js'

const STATUS = {
  PAID: 'Lunas',
  PENDING: 'Menunggu bayar',
  EXPIRED: 'Kedaluwarsa',
  CANCELLED: 'Dibatalkan',
  REFUNDED: 'Dikembalikan',
} as const
const METHODS = { ...PAY_METHODS, CASH: 'Tunai' } as const
const label = (o: Record<string, string>, k: string | null) =>
  k === null ? 'Belum memilih' : (o[k] ?? k)
export const TxQuery = obj({
  ...range,
  ...scopeFilter,
  channel: z.enum(keysOf(CHANNELS)).optional(),
  method: z.enum(keysOf(METHODS)).optional(),
  status: z.enum(keysOf(STATUS)).optional(),
  q: freeText,
  sort: z.enum(['latest', 'oldest', 'amount']).default('latest'),
  ...paging,
})
export type TxQ = z.infer<typeof TxQuery>
const Tx = obj({
  id: uuid,
  code: z.string(),
  createdAt: at,
  paidAt: at.nullable(),
  channel: z.string(),
  channelLabel: z.string(),
  methodLabel: z.string(),
  branch: z.string(),
  route: z.string(),
  serviceLabel: z.string(),
  tripCode: z.string(),
  departAt: at,
  contact: z.string(),
  tickets: z.int(),
  gross: rupiah,
  discount: rupiah,
  total: rupiah,
  refunded: rupiah,
  net: rupiah,
  status: z.enum(keysOf(STATUS)),
  statusLabel: z.string(),
  simulated: z.boolean(),
})
const where = (q: Partial<TxQ>, scope: string[] | null) =>
  all([
    inScope('x.branch_id', scope),
    equals('x.branch_id', q.branchId),
    equals('x.service', q.service),
    equals('x.channel', q.channel),
    equals('x.method', q.method),
    equals('x.status', q.status),
    between('x.created_at', q),
    q.q &&
      sql`(x.code ILIKE ${like(q.q)} OR x.route ILIKE ${like(q.q)} OR x.trip_code ILIKE ${like(q.q)} OR x.contact_name ILIKE ${like(q.q)})`,
  ])
async function txList(c: Ctx<any, any, any>, q: Partial<TxQ>, scope: string[] | null) {
  const list = await rows(
    c.trx,
    sql<
      Omit<
        z.infer<typeof Tx>,
        'channelLabel' | 'methodLabel' | 'serviceLabel' | 'statusLabel' | 'contact'
      > & { method: string | null; service: string; name: string }
    >`SELECT x.id, x.code, x.created_at AS "createdAt", x.paid_at AS "paidAt", x.channel, x.method, b.name AS branch, x.route, x.service, x.trip_code AS "tripCode", x.depart_at AS "departAt", x.contact_name AS name, x.tickets,
      x.gross, x.discount, x.total, x.refunded, x.net, x.status, x.is_demo AS simulated FROM sales.v_transaction x JOIN iam.branch b ON b.id = x.branch_id WHERE ${where(q, scope)}
    ORDER BY ${q.sort === 'amount' ? sql`x.total DESC` : q.sort === 'oldest' ? sql`x.created_at` : sql`x.created_at DESC`}, x.id ${limit({ page: q.page ?? 1, size: q.size ?? 25 })}`,
  )
  return list.map(({ method, service, name, ...x }) => ({
    ...x,
    contact: maskName(name),
    channelLabel: label(CHANNELS, x.channel),
    methodLabel: label(METHODS, method),
    serviceLabel: label(SERVICES, service),
    statusLabel: STATUS[x.status],
  }))
}
const Money = obj({
  gross: rupiah,
  discount: rupiah,
  refunded: rupiah,
  net: rupiah,
  orders: z.int(),
  tickets: z.int(),
})
const Group = obj({
  code: z.string(),
  label: z.string(),
  orders: z.int(),
  tickets: z.int(),
  net: rupiah,
})
interface Sum {
  by: string
  key: string | null
  orders: number
  tickets: number
  sold: number
  sold_tickets: number
  gross: number
  discount: number
  refunded: number
  net: number
  sim: boolean
}
// Uang hanya dihitung dari pesanan yang dibayar. Yang menunggu, batal, atau kedaluwarsa cuma masuk hitungan jumlah.
const PAID = sql`(x.status IN ('PAID','REFUNDED'))`
async function sums(c: Ctx<any, any, any>, q: Partial<TxQ>, scope: string[] | null) {
  return rows(
    c.trx,
    sql<Sum>`SELECT CASE WHEN grouping(x.status) = 0 THEN 'status' WHEN grouping(x.channel) = 0 THEN 'channel' WHEN grouping(x.method) = 0 THEN 'method' WHEN grouping(day) = 0 THEN 'day' ELSE 'all' END AS by, COALESCE(x.status, x.channel, x.method, day::text) AS key,
      count(*)::int AS orders, COALESCE(sum(x.tickets), 0)::int AS tickets, (count(*) FILTER (WHERE ${PAID}))::int AS sold, COALESCE(sum(x.tickets) FILTER (WHERE ${PAID}), 0)::int AS sold_tickets, COALESCE(sum(x.gross) FILTER (WHERE ${PAID}), 0)::bigint AS gross, COALESCE(sum(x.discount) FILTER (WHERE ${PAID}), 0)::bigint AS discount,
      COALESCE(sum(x.refunded) FILTER (WHERE ${PAID}), 0)::bigint AS refunded, COALESCE(sum(x.net), 0)::bigint AS net, COALESCE(bool_or(x.is_demo), false) AS sim
    FROM (SELECT x.*, (x.created_at AT TIME ZONE 'Asia/Jakarta')::date AS day FROM sales.v_transaction x WHERE ${where(q, scope)}) x GROUP BY GROUPING SETS ((), (x.status), (x.channel), (x.method), (day)) ORDER BY 1, 2`,
  )
}
const period = (q: { from?: string; to?: string }) =>
  q.from && q.to
    ? `${q.from} s.d. ${q.to}`
    : q.from
      ? `Sejak ${q.from}`
      : q.to
        ? `Sampai ${q.to}`
        : 'Semua tanggal'
const scopeLabel = async (c: Ctx<any, any, any>, scope: string[] | null, branchId?: string) => {
  const list = await rows(
    c.trx,
    sql<{
      name: string
    }>`SELECT name FROM iam.branch WHERE (${scope === null} OR id = ANY (${scope ?? []}::uuid[])) AND (${branchId ?? null}::uuid IS NULL OR id = ${branchId ?? null}::uuid) ORDER BY name`,
  )
  return scope === null && !branchId
    ? 'Semua cabang'
    : list.map((b) => b.name).join(', ') || 'Tidak ada cabang'
}

// Satu definisi untuk setiap laporan: izin baca aslinya tetap berlaku di samping report.export.
type C0 = Ctx<any, any, any>
interface Report<Q> {
  title: string
  perms: string[]
  query: z.ZodType<Q>
  head: string[]
  run(c: C0, q: Q, scope: string[] | null): Promise<{ total: number; rows: Cell[][] }>
}
const report = <Q>(r: Report<Q>) => r as unknown as Report<Record<string, unknown>>
const yes = (v: boolean) => (v ? 'Ya' : 'Tidak')
const REPORTS = {
  transactions: report<TxQ>({
    title: 'Laporan Transaksi',
    perms: ['transaction.read'],
    query: TxQuery,
    head: [
      'Kode',
      'Dibuat',
      'Dibayar',
      'Kanal',
      'Metode',
      'Cabang',
      'Rute',
      'Layanan',
      'Perjalanan',
      'Pemesan',
      'Tiket',
      'Bruto (Rp)',
      'Promo (Rp)',
      'Refund (Rp)',
      'Netto (Rp)',
      'Status',
    ],
    run: async (c, q, s) => ({
      total: (await one(
        c.trx,
        sql<{ n: number }>`SELECT count(*) AS n FROM sales.v_transaction x WHERE ${where(q, s)}`,
      ))!.n,
      rows: (await txList(c, q, s)).map((x) => [
        x.code,
        wibText(x.createdAt),
        wibText(x.paidAt),
        x.channelLabel,
        x.methodLabel,
        x.branch,
        x.route,
        x.serviceLabel,
        x.tripCode,
        x.contact,
        x.tickets,
        x.gross,
        x.discount,
        x.refunded,
        x.net,
        x.statusLabel,
      ]),
    }),
  }),
  trips: report<TripQ>({
    title: 'Laporan Perjalanan',
    perms: ['trip.read'],
    query: TripQuery,
    head: [
      'Kode',
      'Rute',
      'Cabang',
      'Berangkat',
      'Status',
      'Bus',
      'Kursi',
      'Terisi',
      'Terlambat (menit)',
      'Catatan',
    ],
    run: async (c, q, s) => {
      const r = await tripList(c, q, s)
      return {
        total: r.total,
        rows: r.items.map((x) => [
          x.code,
          x.route,
          x.branch,
          wibText(x.departAt),
          x.statusLabel,
          x.vehicle,
          x.seatsTotal,
          x.seatsFilled,
          x.delayMinutes,
          x.blockedReason,
        ]),
      }
    },
  }),
  vehicles: report<VehicleQ>({
    title: 'Laporan Armada',
    perms: ['fleet.read'],
    query: VehicleQuery,
    head: [
      'Kode',
      'Nomor polisi',
      'Jenis',
      'Kelas',
      'Cabang',
      'Tahun',
      'Odometer (km)',
      'Siap jalan',
      'Alasan terkunci',
      'Skor risiko',
      'Tingkat',
      'Dokumen terdekat',
      'Berlaku sampai',
    ],
    run: async (c, q, s) => ({
      total: (await vehicleCounts(c, q, s)).total,
      rows: (await vehicles(c, q, s)).map((v) => [
        v.code,
        v.plateNo,
        v.type,
        v.className,
        v.branch,
        v.yearMade,
        v.odometerKm,
        yes(v.ready),
        v.blockedReason,
        v.riskScore,
        v.riskLabel,
        v.nextDocument?.label ?? null,
        v.nextDocument?.expiresOn ?? null,
      ]),
    }),
  }),
  findings: report<FindingQ>({
    title: 'Laporan Perawatan',
    perms: ['inspection.read'],
    query: FindingQuery,
    head: [
      'Bus',
      'Tingkat',
      'Temuan',
      'Status',
      'Dilaporkan',
      'Pelapor',
      'Diperbaiki oleh',
      'Disahkan oleh',
    ],
    run: async (c, q, s) => ({
      total: (await findingCounts(c, q, s)).total,
      rows: (await findings(c, q, s)).map((f) => [
        f.vehicleCode,
        f.severityLabel,
        f.description,
        f.statusLabel,
        wibText(f.createdAt),
        f.reportedBy,
        f.fixedBy,
        f.verifiedBy,
      ]),
    }),
  }),
  refunds: report<RefundQ>({
    title: 'Laporan Refund',
    perms: ['refund.approve', 'refund.request'],
    query: RefundQuery,
    head: [
      'Kode pesanan',
      'Penumpang',
      'Rute',
      'Berangkat',
      'Harga (Rp)',
      'Potongan (Rp)',
      'Biaya (Rp)',
      'Dikembalikan (Rp)',
      'Bank',
      'Rekening',
      'Status',
      'Diajukan',
      'Pengaju',
      'Pengesah',
      'Bukti transfer',
    ],
    run: async (c, q, s) => {
      const r = await refundList(c, q, s)
      return {
        total: r.total,
        rows: r.items.map((f) => [
          f.bookingCode,
          maskName(f.passengerName),
          f.route,
          wibText(f.departAt),
          f.price,
          f.deduction,
          f.fee,
          f.amount,
          f.bankName,
          f.accountMasked,
          f.statusLabel,
          wibText(f.requestedAt),
          f.requestedBy,
          f.decidedBy,
          f.transferRef,
        ]),
      }
    },
  }),
  cash: report<CashQ>({
    title: 'Laporan Kas Loket',
    perms: ['cash.approve'],
    query: CashQuery,
    head: [
      'Loket',
      'Kasir',
      'Dibuka',
      'Ditutup',
      'Modal (Rp)',
      'Pesanan',
      'Tiket',
      'Seharusnya (Rp)',
      'Dihitung (Rp)',
      'Selisih (Rp)',
      'Catatan',
      'Status',
      'Disahkan oleh',
    ],
    run: async (c, q, s) => {
      const r = await cashList(c, q, undefined, s)
      return {
        total: r.total,
        rows: r.items.map((x) => [
          x.counterName,
          x.cashierName,
          wibText(x.openedAt),
          wibText(x.closedAt),
          x.openingCash,
          x.bookingCount,
          x.ticketCount,
          x.expectedCash,
          x.countedCash,
          x.difference,
          x.note,
          x.statusLabel,
          x.approvedBy,
        ]),
      }
    },
  }),
  complaints: report<ComplaintQ>({
    title: 'Laporan Pengaduan',
    perms: ['complaint.manage', 'complaint.escalate'],
    query: ComplaintQuery,
    head: [
      'Kode',
      'Jenis',
      'Status',
      'Pelapor',
      'Cabang',
      'Kode pesanan',
      'Dibuat',
      'Batas balas',
      'Ketepatan',
      'Dieskalasi',
      'Petugas',
    ],
    run: async (c, q, s) => {
      const r = await complaintList(c, q, s)
      return {
        total: r.total,
        rows: r.items.map((x) => [
          x.code,
          x.categoryLabel,
          x.statusLabel,
          maskName(x.reporter),
          x.branch,
          x.bookingCode,
          wibText(x.createdAt),
          wibText(x.slaDueAt),
          x.slaLabel,
          yes(x.escalated),
          x.assignedTo,
        ]),
      }
    },
  }),
  charters: report<CharterQ>({
    title: 'Laporan Sewa Bus',
    perms: ['charter.manage', 'charter.approve'],
    query: CharterQuery,
    head: [
      'Kode',
      'Pemesan',
      'Instansi',
      'Keperluan',
      'Jemput',
      'Tujuan',
      'Berangkat',
      'Kembali',
      'Peserta',
      'Penawaran terakhir (Rp)',
      'Status',
    ],
    run: async (c, q, s) => {
      const r = await charterList(c, q, s)
      return {
        total: r.total,
        rows: r.items.map((x) => [
          x.code,
          maskName(x.contactName),
          x.company,
          x.purpose,
          x.pickup,
          x.destination,
          wibText(x.pickupAt),
          wibText(x.returnAt),
          x.passengers,
          x.latestTotal,
          x.statusLabel,
        ]),
      }
    },
  }),
  audit: report<AuditQ>({
    title: 'Laporan Jejak Audit',
    perms: ['audit.read'],
    query: AuditQuery,
    head: ['Nomor', 'Waktu', 'Pelaku', 'Tindakan', 'Data', 'Kolom berubah', 'Tersegel'],
    run: async (c, q) => {
      const r = await auditList(c, q, MAX + 1)
      return {
        total: r.items.length,
        rows: r.items
          .slice(0, MAX)
          .map((x) => [
            x.id,
            wibText(x.at),
            x.actor,
            x.action,
            x.entity,
            x.changedFields.join(', '),
            yes(x.sealed),
          ]),
      }
    },
  }),
}
const MAX = 10_000
const ExportQuery = z
  .object({ report: z.enum(keysOf(REPORTS)), format: z.enum(['csv', 'xlsx']) })
  .loose() // sisanya diperiksa ketat oleh laporan yang dipilih

@Controller('staff/v1/admin')
export class StaffReportController {
  @Post('transactions/search')
  @Endpoint({
    op: 'searchTransactions',
    access: { perm: ['transaction.read'] },
    readOnly: true,
    body: TxQuery,
    response: obj({
      serverTime: at,
      scopeLabel: z.string(),
      periodLabel: z.string(),
      simulated: z.boolean(),
      summary: Money,
      byStatus: z.array(Group),
      byChannel: z.array(Group),
      byMethod: z.array(Group),
      byDay: z.array(Group),
      page: PageInfo,
      items: z.array(Tx),
      options: obj({
        branches: Branches,
        services: Options,
        channels: Options,
        methods: Options,
        statuses: Options,
      }),
    }),
  })
  async transactions(@C() c: Ctx<TxQ>) {
    const q = c.body,
      scope = branchScope(c.user, 'transaction.read'),
      s = await sums(c, q, scope),
      t = s.find((x) => x.by === 'all')
    const group = (by: string, names?: Record<string, string>) =>
      s
        .filter((x) => x.by === by)
        .map((x) => ({
          code: x.key ?? 'NONE',
          label: names ? label(names, x.key) : x.key!,
          orders: x.orders,
          tickets: x.tickets,
          net: x.net,
        }))
    return {
      serverTime: new Date().toISOString(),
      scopeLabel: await scopeLabel(c, scope, q.branchId),
      periodLabel: period(q),
      simulated: t?.sim ?? false,
      summary: {
        gross: t?.gross ?? 0,
        discount: t?.discount ?? 0,
        refunded: t?.refunded ?? 0,
        net: t?.net ?? 0,
        orders: t?.sold ?? 0,
        tickets: t?.sold_tickets ?? 0,
      },
      byStatus: group('status', STATUS),
      byChannel: group('channel', CHANNELS),
      byMethod: group('method', METHODS),
      byDay: group('day'),
      page: pageInfo(q, t?.orders ?? 0),
      items: await txList(c, q, scope),
      options: {
        branches: await branchOptions(c.trx, scope),
        services: options(SERVICES),
        channels: options(CHANNELS),
        methods: options(METHODS),
        statuses: options(STATUS),
      },
    }
  }

  // Penyaring dan izinnya sama persis dengan layar. Bila pencatatan gagal, transaksi batal dan berkas tidak dikirim.
  @Get('reports/export')
  @Endpoint({
    op: 'exportReport',
    access: { perm: ['report.export'] },
    writes: true,
    raw: 'file',
    limit: [30, 600],
    query: ExportQuery,
    response: z.custom<FileOut>((v) => Buffer.isBuffer((v as FileOut | null)?.body)),
  })
  async export(@C() c: Ctx<unknown, z.infer<typeof ExportQuery>>): Promise<FileOut> {
    const { report: name, format, ...rest } = c.query,
      r = REPORTS[name],
      perms = r.perms.filter((p) => c.user.grants.has(p))
    if (!perms.length) throw new RcError('FORBIDDEN')
    if ('page' in rest || 'size' in rest || 'before' in rest || 'q' in rest)
      throw new RcError('BAD_REQUEST') // kata cari bisa memuat nama; tidak boleh ada di alamat
    const q = r.query.parse({
        ...rest,
        ...(name === 'charters' && 'waiting' in rest ? { waiting: rest.waiting === 'true' } : {}),
      }),
      scope = both(branchScope(c.user, 'report.export'), branchScope(c.user, ...perms))
    const out = await r.run(c, name === 'audit' ? q : { ...q, page: 1, size: MAX }, scope)
    if (out.total > MAX)
      throw new RcError('BAD_REQUEST', { from: 'Lebih dari 10.000 baris. Persempit tanggalnya' })
    const now = new Date().toISOString(),
      sheet = {
        title: `Perum DAMRI | ${r.title}`,
        head: r.head,
        rows: out.rows,
        info: [
          `Cabang: ${await scopeLabel(c, scope, q.branchId as string | undefined)}`,
          `Periode: ${period(q)}`,
          `Dibuat: ${wibText(now)} oleh ${c.user.name}`,
          `Nomor permintaan: ${c.requestId}`,
          ...((await demo(c)) ? ['DATA SIMULASI'] : []),
        ],
      }
    const body = format === 'csv' ? toCsv(sheet) : toXlsx(sheet)
    await sql`INSERT INTO audit.export_log (actor_id, report, format, filters, rows, sha384, request_id) VALUES (${c.userId}, ${name}, ${format}, ${JSON.stringify(rest)}::jsonb, ${out.rows.length}, ${sha384(body)}, ${c.requestId})`.execute(
      c.trx,
    )
    return {
      filename: `damri-${name}-${now.slice(0, 10)}.${format}`,
      contentType:
        format === 'csv'
          ? 'text/csv; charset=utf-8'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      body,
    }
  }

  @Get('export-logs')
  @Endpoint({
    op: 'listExportLogs',
    access: { perm: ['audit.read'] },
    query: obj({ ...range, ...paging }),
    response: obj({
      page: PageInfo,
      items: z.array(
        obj({
          id: z.int(),
          at,
          actor: z.string(),
          reportLabel: z.string(),
          format: z.string(),
          filters: z.string(),
          rows: z.int(),
          fingerprint: z.string(),
        }),
      ),
    }),
  })
  async logs(@C() c: Ctx<unknown, { from?: string; to?: string; page: number; size: number }>) {
    const list = await rows(
      c.trx,
      sql<{
        total: number
        report: string
        id: number
      }>`SELECT x.id, x.at, u.full_name AS actor, x.report, x.format, (SELECT COALESCE(string_agg(key || ': ' || value, ', ' ORDER BY key), 'Tanpa penyaring') FROM jsonb_each_text(x.filters)) AS filters, x.rows, left(x.sha384, 16) AS fingerprint, count(*) OVER ()::int AS total
      FROM audit.export_log x JOIN iam.app_user u ON u.id = x.actor_id WHERE ${between('x.at', c.query)} ORDER BY x.id DESC ${limit(c.query)}`,
    )
    return {
      page: pageInfo(c.query, list[0]?.total ?? 0),
      items: list.map(({ total: _, report: n, ...x }) => ({
        ...x,
        reportLabel: REPORTS[n as keyof typeof REPORTS]?.title ?? n,
      })),
    }
  }
}
const demo = async (c: C0) =>
  (await one(
    c.trx,
    sql<{ d: boolean }>`SELECT EXISTS (SELECT 1 FROM ops.trip WHERE is_demo) AS d`,
  ))!.d
