import {
  Catch,
  HttpException,
  Inject,
  Injectable,
  type ArgumentsHost,
  type CallHandler,
  type CanActivate,
  type ExceptionFilter,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common'
import type { FastifyReply } from 'fastify'
import { from, lastValueFrom, type Observable } from 'rxjs'
import { ZodError, type ZodType } from 'zod'
import { Crypto, sha384 } from './crypto.js'
import { one, sql, type Db, type Trx } from './db.js'
import {
  ENDPOINT,
  type Ctx,
  type DamriRequest,
  type EndpointDef,
  type Principal,
  type Surface,
} from './endpoint.js'
import { log } from './log.js'
import { isPgError, RC, rcFromPg, RcError, type RcKey } from './rc.js'

// DB untuk kueri singkat di luar transaksi permintaan; MAIN_DB khusus transaksi permintaan.
// Keduanya kolam koneksi terpisah: bila satu kolam, permintaan yang ramai saling menunggu koneksi kedua sampai macet.
export const MAIN_DB = Symbol('main-db'),
  DB = Symbol('db'),
  SURFACE = Symbol('surface'),
  CONFIG = Symbol('config')
// cache: hanya untuk berkas umum tanpa data orang, misalnya petak peta.
export interface FileOut {
  filename: string
  contentType: string
  body: Buffer
  cache?: string
}
export const defOf = (x: ExecutionContext) =>
  Reflect.getMetadata(ENDPOINT, x.getHandler()) as EndpointDef | undefined

// Batas laju di database: berlaku sama untuk semua server, dan tetap tercatat walau permintaannya gagal.
export async function hit(
  db: Db,
  crypto: Crypto,
  name: string,
  who: string,
  limit: number,
  seconds: number,
) {
  const key = `${name}:${crypto.hmac('rate', who).toString('base64url').slice(0, 32)}`
  const r = await one(db, sql<{ ok: boolean }>`SELECT core.hit(${key}, ${limit}, ${seconds}) AS ok`)
  if (!r?.ok) throw new RcError('RATE_LIMITED')
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SURFACE) private readonly surface: Surface,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}

  async canActivate(x: ExecutionContext) {
    const req = x.switchToHttp().getRequest<DamriRequest>(),
      def = defOf(x)
    if (!def) throw new RcError('NOT_FOUND') // endpoint tanpa deklarasi akses tidak pernah terbuka
    req.damri.op = def.op
    if (def.access !== 'public' && def.access !== 'signature') {
      const user = await this.session(req),
        a = def.access
      req.damri.user = user
      if (user.mustChange && !('self' in a && a.beforeMfa))
        throw new RcError('PASSWORD_CHANGE_REQUIRED')
      if (user.needMfa && !user.mfaOk && !('self' in a && a.beforeMfa))
        throw new RcError('MFA_SETUP_REQUIRED')
      if ('perm' in a && !a.perm.some((p) => user.grants.has(p))) throw new RcError('FORBIDDEN')
    }
    if (def.limit)
      await hit(
        this.db,
        this.crypto,
        def.op,
        req.damri.user?.userId ?? req.ip,
        def.limit[0],
        def.limit[1],
      )
    return true
  }

  private async session(req: DamriRequest): Promise<Principal> {
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
    if (!token) throw new RcError('UNAUTHENTICATED')
    const user = await principal(
      this.db,
      this.surface,
      sql`s.access_hash = ${sha384(token)} AND s.access_expires_at > now()`,
    )
    if (!user) throw new RcError('UNAUTHENTICATED')
    return user
  }
}

// Baca ulang pemilik sesi beserta izinnya. undefined bila sesi dicabut atau akun tidak aktif.
export async function principal(
  db: Db,
  surface: Surface,
  where: ReturnType<typeof sql>,
): Promise<Principal | undefined> {
  const s = await one(
    db,
    sql<{
      id: string
      user_id: string
      full_name: string
      branch_id: string | null
      mfa_ok: boolean
      need_mfa: boolean
      must_change_password: boolean
      self_approve: boolean
      grants: { p: string; b: string | null }[]
    }>`
      SELECT s.id, s.user_id, u.full_name, u.branch_id, s.mfa_ok, u.must_change_password,
        EXISTS (SELECT 1 FROM iam.user_role ur JOIN iam.role r ON r.code = ur.role_code WHERE ur.user_id = u.id AND r.mfa_required) AS need_mfa, iam.may_self_approve(u.id) AS self_approve,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('p', rp.permission_code, 'b', ur.branch_id)) FROM iam.user_role ur
          JOIN iam.role_permission rp ON rp.role_code = ur.role_code WHERE ur.user_id = u.id), '[]') AS grants
      FROM iam.session s JOIN iam.app_user u ON u.id = s.user_id
      WHERE ${where} AND s.surface = ${surface === 'STAFF' ? 'STAFF' : 'CUSTOMER'} AND s.revoked_at IS NULL AND s.expires_at > now()
        AND u.status = 'ACTIVE' AND u.kind = ${surface === 'STAFF' ? 'STAFF' : 'CUSTOMER'}`,
  )
  if (!s) return undefined
  const grants: Principal['grants'] = new Map()
  for (const g of s.grants) {
    if (g.b === null) grants.set(g.p, null)
    else if (grants.get(g.p) !== null) grants.set(g.p, (grants.get(g.p) ?? new Set()).add(g.b))
  }
  return {
    userId: s.user_id,
    sessionId: s.id,
    name: s.full_name,
    branchId: s.branch_id,
    mfaOk: s.mfa_ok,
    needMfa: s.need_mfa,
    mustChange: s.must_change_password,
    selfApprove: s.self_approve,
    grants,
  }
}

function parse(schema: ZodType | undefined, v: unknown) {
  if (schema) return schema.parse(v ?? {})
  if (v && typeof v === 'object' && Object.keys(v).length) throw new RcError('BAD_REQUEST')
  return {}
}

/**
 * Satu permintaan = satu transaksi. Jawaban divalidasi terhadap kontrak SEBELUM commit:
 * bila tidak cocok, seluruh perubahan dibatalkan, jadi "berhasil" selalu berarti data tersimpan dan isinya benar.
 */
@Injectable()
export class Pipeline implements NestInterceptor {
  constructor(
    @Inject(MAIN_DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
  ) {}

  intercept(x: ExecutionContext, next: CallHandler): Observable<unknown> {
    return from(this.run(x, next))
  }

  private async run(x: ExecutionContext, next: CallHandler) {
    const http = x.switchToHttp(),
      req = http.getRequest<DamriRequest>(),
      res = http.getResponse<FastifyReply>(),
      def = defOf(x)!
    const input = {
      params: parse(def.params, req.params),
      query: parse(def.query, req.query),
      body: parse(def.body, req.body),
    }
    const user = req.damri.user,
      readOnly = def.readOnly || (req.method === 'GET' && !def.writes)
    const idem = def.idempotent ? req.headers['idempotency-key'] : undefined
    if (def.idempotent && (typeof idem !== 'string' || !/^[\w-]{16,64}$/.test(idem)))
      throw new RcError('IDEMPOTENCY_REQUIRED')

    const attempt = () =>
      this.db
        .transaction()
        .setAccessMode(readOnly ? 'read only' : 'read write')
        .execute(async (trx) => {
          if (!readOnly)
            await sql`SELECT set_config('app.user_id', ${user?.userId ?? ''}, true)`.execute(trx)
          const scope = `${user?.userId ?? 'public'}:${def.op}`
          if (idem) {
            const old = await this.claim(trx, scope, idem as string, JSON.stringify(input))
            if (old !== undefined) return old
          }
          req.damri.ctx = {
            ...input,
            trx,
            user: user!,
            userId: user?.userId ?? '',
            requestId: req.damri.requestId,
            ip: req.ip,
            req,
          } as Ctx
          const out = def.response.safeParse(await lastValueFrom(next.handle()))
          if (!out.success) {
            log.error('jawaban tidak sesuai kontrak', {
              op: def.op,
              requestId: req.damri.requestId,
              paths: out.error.issues.map((i) => i.path.join('.') + ':' + i.code).join(','),
            })
            throw new RcError('INTERNAL')
          }
          if (idem)
            await sql`UPDATE core.idempotency_key SET response = ${JSON.stringify({ enc: this.crypto.encrypt(`idem:${scope}:${idem}`, JSON.stringify(out.data)).toString('base64') })}::jsonb,
        status_code = ${def.status ?? 200} WHERE scope = ${scope} AND key = ${idem as string}`.execute(
              trx,
            )
          return out.data
        })
    const data = await retry(attempt)
    res.header('cache-control', 'no-store')
    if (def.raw === 'file') {
      const f = data as FileOut
      res
        .header('content-type', f.contentType)
        .header('content-disposition', `attachment; filename="${f.filename}"`)
        .header('x-content-type-options', 'nosniff')
      if (f.cache) res.header('cache-control', f.cache)
      return f.body
    }
    return { rc: RC.OK[0], desc: RC.OK[2], data, requestId: req.damri.requestId }
  }

  // Permintaan kembar yang datang bersamaan menunggu yang pertama selesai, lalu menerima jawaban yang sama.
  private async claim(trx: Trx, scope: string, key: string, input: string) {
    const hash = this.crypto.hmac('idempotency', input).toString('base64url')
    const fresh = await one(
      trx,
      sql<{
        key: string
      }>`INSERT INTO core.idempotency_key (scope, key, request_hash) VALUES (${scope}, ${key}, ${hash}) ON CONFLICT DO NOTHING RETURNING key`,
    )
    if (fresh) return undefined
    const old = await one(
      trx,
      sql<{
        request_hash: string
        response: { enc: string }
      }>`SELECT request_hash, response FROM core.idempotency_key WHERE scope = ${scope} AND key = ${key}`,
    )
    if (!old || old.request_hash !== hash) throw new RcError('IDEMPOTENCY_REUSED')
    return JSON.parse(
      this.crypto.decrypt(`idem:${scope}:${key}`, Buffer.from(old.response.enc, 'base64')),
    ) as unknown
  }
}

async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await f()
    } catch (e) {
      if (n >= 3 || !isPgError(e) || !['40001', '40P01'].includes(e.code)) throw e // sudah dibatalkan database, aman diulang
      await new Promise((r) => setTimeout(r, 20 * n + Math.random() * 30))
    }
  }
}

const HTTP: Record<number, RcKey> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'NOT_FOUND',
  413: 'TOO_LARGE',
  415: 'UNSUPPORTED',
  429: 'RATE_LIMITED',
}
export function classify(e: unknown): { key: RcKey; fields?: Record<string, string> } {
  if (e instanceof RcError) return { key: e.key, fields: e.fields }
  if (e instanceof ZodError)
    return {
      key: 'BAD_REQUEST',
      fields: Object.fromEntries(
        e.issues
          .slice(0, 20)
          .map((i) => [
            i.path.join('.') || (i.code === 'unrecognized_keys' ? 'lainnya' : 'data'),
            'Periksa isian ini',
          ]),
      ),
    }
  if (isPgError(e)) return { key: rcFromPg(e) }
  const status =
    e instanceof HttpException ? e.getStatus() : (e as { statusCode?: number } | null)?.statusCode
  if (status && HTTP[status]) return { key: HTTP[status] }
  if (
    e instanceof Error &&
    /timeout exceeded when trying to connect|ECONNREFUSED|Connection terminated/.test(
      e.message + (e as { code?: string }).code,
    )
  )
    return { key: 'BUSY' }
  return { key: 'INTERNAL' }
}

@Catch()
export class RcFilter implements ExceptionFilter {
  catch(e: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp(),
      req = http.getRequest<DamriRequest>(),
      res = http.getResponse<FastifyReply>()
    const { key, fields } = classify(e),
      [rc, status, desc] = RC[key],
      requestId = req.damri.requestId
    // Rincian asli hanya di log server. Pesan PostgreSQL bisa memuat nilai data, jadi yang dicatat hanya kodenya.
    if (status >= 500)
      log.error('gagal', {
        requestId,
        op: req.damri.op,
        rc,
        ...(isPgError(e)
          ? { pg: e.code, constraint: e.constraint, routine: e.routine }
          : { stack: e instanceof Error && !(e instanceof RcError) ? e.stack : undefined }),
      })
    if (status === 429)
      res.header('retry-after', String((e instanceof RcError && e.retryAfter) || 60))
    void res
      .status(status)
      .header('cache-control', 'no-store')
      .send({
        rc,
        desc,
        data: null,
        requestId,
        ...(fields && Object.keys(fields).length ? { fields } : {}),
      })
  }
}
