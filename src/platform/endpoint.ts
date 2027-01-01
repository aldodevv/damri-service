import 'reflect-metadata'
import {
  applyDecorators,
  createParamDecorator,
  HttpCode,
  SetMetadata,
  type ExecutionContext,
} from '@nestjs/common'
import type { FastifyRequest } from 'fastify'
import { z, type ZodType } from 'zod'
import type { Trx } from './db.js'

export type Surface = 'PUBLIC' | 'STAFF' // dua port terpisah
// public: tanpa login. self: sudah masuk. perm: punya salah satu izin. signature: tanda tangan sistem luar.
export type Access =
  'public' | 'signature' | { self: true; beforeMfa?: boolean } | { perm: readonly string[] }

export interface EndpointDef {
  op: string
  access: Access
  response: ZodType
  params?: ZodType
  query?: ZodType
  body?: ZodType
  status?: number
  // Wajib untuk permintaan yang membuat pesanan, pembayaran, atau refund.
  idempotent?: boolean
  // POST yang hanya menghitung: transaksi dibuka READ ONLY, sama seperti GET.
  readOnly?: boolean
  // GET yang tetap menulis catatan, misalnya ekspor.
  writes?: boolean
  // Jawaban berhasil bukan JSON. Kegagalannya tetap { rc, desc }.
  raw?: 'file'
  // Batas khusus per akun/IP: [jumlah, detik].
  limit?: readonly [number, number]
}
export const ENDPOINT = Symbol('damri.endpoint')
export const Endpoint = (d: EndpointDef) =>
  applyDecorators(SetMetadata(ENDPOINT, d), HttpCode(d.status ?? 200))

export interface Principal {
  userId: string
  sessionId: string
  name: string
  branchId: string | null
  mfaOk: boolean
  needMfa: boolean
  mustChange: boolean
  // Hanya Super Admin: boleh mengesahkan pengajuannya sendiri. Dijaga juga oleh iam.two_people() di database.
  selfApprove: boolean
  // izin -> cabang yang boleh; null = semua cabang
  grants: Map<string, Set<string> | null>
}
export interface Ctx<B = unknown, Q = unknown, P = { id: string }> {
  trx: Trx
  user: Principal
  userId: string
  body: B
  query: Q
  params: P
  requestId: string
  ip: string
  req: DamriRequest
}
export interface DamriRequest extends FastifyRequest {
  damri: { requestId: string; startedAt: number; user?: Principal; ctx?: Ctx; op?: string }
  rawBody?: Buffer
}
export const C = createParamDecorator(
  (_: unknown, x: ExecutionContext) => x.switchToHttp().getRequest<DamriRequest>().damri.ctx,
)

// Cabang yang boleh dilihat dengan izin ini. null = semua.
export function branchScope(user: Principal, ...perms: string[]): string[] | null {
  const out = new Set<string>()
  for (const p of perms) {
    const g = user.grants.get(p)
    if (g === null) return null
    g?.forEach((b) => out.add(b))
  }
  return [...out]
}

// Boleh memutuskan pengajuan milik orang ini?
export const mayDecide = (c: Pick<Ctx, 'user' | 'userId'>, owner: string | null) =>
  owner !== c.userId || c.user.selfApprove

// Bentuk umum. strictObject: kolom yang tidak dijanjikan kontrak membuat jawaban ditolak, jadi data tidak bisa bocor diam-diam.
export const obj = z.strictObject
export const uuid = z.uuid()
export const idParams = obj({ id: uuid })
export const at = z.iso.datetime()
export const rupiah = z.number().int().nonnegative()
export const empty = obj({})
export const text = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .regex(/^[^\p{Cc}<>]*$/u)
export const phone = z
  .string()
  .trim()
  .transform((v) =>
    v.replace(/[\s-]/g, '').replace(/^0/, '+62').replace(/^62/, '+62').replace(/^8/, '+628'),
  )
  .pipe(z.string().regex(/^\+62\d{8,12}$/))
