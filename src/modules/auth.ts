import { Controller, Get, Inject, Injectable, Post } from '@nestjs/common'
import { randomInt, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  Crypto,
  matchTotp,
  newToken,
  newTotpSecret,
  safeEqual,
  sha384,
} from '../platform/crypto.js'
import type { Config } from '../platform/config.js'
import { one, rows, sql, type Db, type Trx } from '../platform/db.js'
import { at, C, empty, Endpoint, obj, phone, text, uuid, type Ctx } from '../platform/endpoint.js'
import { log } from '../platform/log.js'
import { CONFIG, DB, hit } from '../platform/pipeline.js'
import { RcError } from '../platform/rc.js'

const ACCESS_MIN = 10,
  OTP_MIN = 5
const REFRESH_DAYS = { CUSTOMER: 30, STAFF: 1 } as const
type Kind = keyof typeof REFRESH_DAYS
export const Session = obj({
  accessToken: z.string(),
  accessExpiresAt: at,
  refreshToken: z.string(),
  refreshExpiresAt: at,
  mfaSetupRequired: z.boolean(),
})
const RefreshBody = obj({ refreshToken: z.string().regex(/^[\w-]{43}$/) })
const Done = obj({ done: z.literal(true) })

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(Crypto) private readonly crypto: Crypto,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  // ----- penumpang: nomor HP + kode sekali pakai -----
  async requestOtp(c: Ctx<{ phone: string }>) {
    await hit(this.db, this.crypto, 'otp-phone', c.body.phone, 5, 900)
    const id = randomUUID(),
      code = String(randomInt(0, 1_000_000)).padStart(6, '0'),
      ph = this.phoneHash(c.body.phone)
    const resend = await this.resendGuard(c.trx, ph)
    await sql`UPDATE iam.otp SET used_at = now() WHERE phone_hash = ${ph} AND used_at IS NULL`.execute(
      c.trx,
    ) // hanya kode terakhir yang berlaku
    await sql`INSERT INTO iam.otp (id, phone_hash, payload_enc, code_mac, expires_at) VALUES (${id}, ${ph}, ${this.crypto.encrypt(`iam.otp:${id}`, JSON.stringify({ phone: c.body.phone, code }))},
      ${this.crypto.hmac('otp', `${id}:${code}`).toString('hex')}, now() + make_interval(mins => ${OTP_MIN}))`.execute(
      c.trx,
    )
    await sql`INSERT INTO core.outbox (topic, payload) VALUES ('otp.send', ${JSON.stringify({ otpId: id })}::jsonb)`.execute(
      c.trx,
    )
    return {
      expiresInSeconds: OTP_MIN * 60,
      codeLength: 6,
      resendInSeconds: resend,
      // Hanya demo lokal: aplikasi langsung memakai kode ini, jadi penumpang tidak perlu mengetiknya.
      demoCode: this.config.APP_ENV === 'local' && this.config.DEMO_NO_OTP ? code : null,
    }
  }
  // fungsi untuk menahan kirim ulang sampai jedanya habis; permintaan bersamaan antre di kunci yang sama
  private async resendGuard(trx: Trx, phoneHash: string) {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`otp:${phoneHash}`}))`.execute(trx)
    const row = (await one(
      trx,
      sql<{ pause: number; left: number }>`
      SELECT core.num('auth.otp_resend_seconds')::int AS pause,
        COALESCE((SELECT ceil(extract(epoch FROM o.created_at - now()) + core.num('auth.otp_resend_seconds'))::int
          FROM iam.otp o WHERE o.phone_hash = ${phoneHash} AND o.used_at IS NULL ORDER BY o.created_at DESC LIMIT 1), 0) AS left`,
    ))!
    if (row.left > 0) throw new RcError('OTP_WAIT', undefined, row.left)
    return row.pause
  }

  async verifyOtp(c: Ctx<{ phone: string; code: string; name?: string }>) {
    // Percobaan dicatat di luar transaksi utama, jadi kode salah tetap terhitung.
    const o = await one(
      this.db,
      sql<{
        id: string
        code_mac: string
        attempts: number
      }>`UPDATE iam.otp SET attempts = attempts + 1 WHERE id = (SELECT id FROM iam.otp
      WHERE phone_hash = ${this.phoneHash(c.body.phone)} AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1) RETURNING id, code_mac, attempts`,
    )
    const good =
      !!o &&
      o.attempts <= 5 &&
      safeEqual(Buffer.from(o.code_mac, 'hex'), this.crypto.hmac('otp', `${o.id}:${c.body.code}`))
    if (!good) throw new RcError('OTP_INVALID')
    const used = await one(
      c.trx,
      sql<{
        id: string
      }>`UPDATE iam.otp SET used_at = now() WHERE id = ${o.id} AND used_at IS NULL RETURNING id`,
    )
    if (!used) throw new RcError('OTP_INVALID')
    await sql`INSERT INTO iam.app_user (kind, full_name, phone) VALUES ('CUSTOMER', ${c.body.name ?? 'Penumpang'}, ${c.body.phone}) ON CONFLICT (phone) DO NOTHING`.execute(
      c.trx,
    )
    const u = await one(
      c.trx,
      sql<{
        id: string
      }>`SELECT id FROM iam.app_user WHERE phone = ${c.body.phone} AND kind = 'CUSTOMER' AND status = 'ACTIVE'`,
    )
    if (!u) throw new RcError('OTP_INVALID')
    return this.issue(c.trx, u.id, 'CUSTOMER', true, false)
  }
  private phoneHash(p: string) {
    return this.crypto.hmac('phone', p).toString('hex')
  }

  // ----- pegawai: kata sandi + TOTP -----
  async staffLogin(c: Ctx<{ email: string; password: string; code?: string }>) {
    const who = c.body.email.toLowerCase()
    await hit(this.db, this.crypto, 'login-pair', `${who}|${c.ip}`, 5, 900)
    await hit(this.db, this.crypto, 'login-account', who, 30, 900)
    const u = await one(
      c.trx,
      sql<{
        id: string
        password_hash: string | null
        secret_enc: Buffer | null
        last_step: number | null
        need: boolean
      }>`
      SELECT u.id, u.password_hash, m.secret_enc, m.last_step, EXISTS (SELECT 1 FROM iam.user_role ur JOIN iam.role r ON r.code = ur.role_code WHERE ur.user_id = u.id AND r.mfa_required) AS need
      FROM iam.app_user u LEFT JOIN iam.mfa m ON m.user_id = u.id AND m.enabled_at IS NOT NULL WHERE u.email = ${who} AND u.kind = 'STAFF' AND u.status = 'ACTIVE' AND NOT (u.must_change_password AND COALESCE(u.password_expires_at < now(), false))`,
    )
    if (!(await this.crypto.verifyPassword(c.body.password, u?.password_hash ?? null)) || !u)
      throw new RcError('LOGIN_FAILED')
    if (this.config.APP_ENV === 'local' && this.config.DEV_NO_MFA) {
      return this.issue(c.trx, u.id, 'STAFF', true, false)
    }
    if (u.secret_enc) {
      if (!c.body.code) throw new RcError('MFA_REQUIRED')
      await this.useTotp(c.trx, u.id, u.secret_enc, c.body.code)
    }
    return this.issue(c.trx, u.id, 'STAFF', !!u.secret_enc, u.need && !u.secret_enc)
  }
  // Kata sandi sementara dari admin hanya bisa dipakai untuk sampai ke sini. Sesi lain dimatikan.
  async changePassword(c: Ctx<{ current: string; next: string }>) {
    const u = (await one(
      c.trx,
      sql<{
        password_hash: string | null
        email: string
        employee_no: string
      }>`SELECT password_hash, email, employee_no FROM iam.app_user WHERE id = ${c.userId} FOR NO KEY UPDATE`,
    ))!
    if (!(await this.crypto.verifyPassword(c.body.current, u.password_hash)))
      throw new RcError('LOGIN_FAILED')
    const n = c.body.next,
      low = n.toLowerCase(),
      own = [
        u.email.split('@')[0]!,
        u.employee_no,
        ...c.user.name.split(/\s+/),
        'damri',
        'password',
        'sandi',
        'qwerty',
        '12345',
      ]
        .map((x) => x.toLowerCase())
        .filter((x) => x.length >= 4)
    if (n === c.body.current || new Set(low).size < 6 || own.some((x) => low.includes(x)))
      throw new RcError('PASSWORD_WEAK')
    await sql`UPDATE iam.app_user SET password_hash = ${await this.crypto.hashPassword(n)}, must_change_password = false, password_expires_at = NULL WHERE id = ${c.userId}`.execute(
      c.trx,
    )
    await sql`UPDATE iam.session SET revoked_at = now() WHERE user_id = ${c.userId} AND id <> ${c.user.sessionId} AND revoked_at IS NULL`.execute(
      c.trx,
    )
    return { done: true as const }
  }
  private async useTotp(trx: Trx, userId: string, enc: Buffer, code: string) {
    const m = await one(
      trx,
      sql<{
        last_step: number
      }>`SELECT last_step FROM iam.mfa WHERE user_id = ${userId} FOR UPDATE`,
    )
    const step = matchTotp(this.crypto.decrypt(`iam.mfa:${userId}`, enc), code, m!.last_step)
    if (step === null) throw new RcError('LOGIN_FAILED')
    await sql`UPDATE iam.mfa SET last_step = ${step} WHERE user_id = ${userId}`.execute(trx)
  }
  async setupMfa(c: Ctx) {
    const secret = newTotpSecret()
    const ok = await one(
      c.trx,
      sql<{
        user_id: string
      }>`INSERT INTO iam.mfa (user_id, secret_enc) VALUES (${c.userId}, ${this.crypto.encrypt(`iam.mfa:${c.userId}`, secret)})
      ON CONFLICT (user_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, last_step = 0 WHERE iam.mfa.enabled_at IS NULL RETURNING user_id`,
    )
    if (!ok) throw new RcError('STATE_INVALID') // sudah aktif; penggantian harus lewat admin
    return {
      secret,
      uri: `otpauth://totp/DAMRI:${encodeURIComponent(c.user.name)}?secret=${secret}&issuer=DAMRI&digits=6&period=30`,
    }
  }
  async verifyMfa(c: Ctx<{ code: string }>) {
    const m = await one(
      c.trx,
      sql<{
        secret_enc: Buffer
      }>`SELECT secret_enc FROM iam.mfa WHERE user_id = ${c.userId} AND enabled_at IS NULL`,
    )
    if (!m) throw new RcError('STATE_INVALID')
    await this.useTotp(c.trx, c.userId, m.secret_enc, c.body.code)
    await sql`UPDATE iam.mfa SET enabled_at = now() WHERE user_id = ${c.userId}`.execute(c.trx)
    await sql`UPDATE iam.app_user SET mfa_enabled = true WHERE id = ${c.userId}`.execute(c.trx)
    await sql`UPDATE iam.session SET mfa_ok = (id = ${c.user.sessionId}), revoked_at = CASE WHEN id = ${c.user.sessionId} THEN NULL ELSE now() END WHERE user_id = ${c.userId} AND revoked_at IS NULL`.execute(
      c.trx,
    )
    return { done: true as const }
  }

  // ----- sesi -----
  private async issue(
    trx: Trx,
    userId: string,
    kind: Kind,
    mfaOk: boolean,
    mfaSetupRequired: boolean,
  ) {
    const accessToken = newToken(),
      refreshToken = newToken()
    const s = await one(
      trx,
      sql<{
        access_expires_at: string
        expires_at: string
      }>`INSERT INTO iam.session (user_id, surface, refresh_hash, access_hash, access_expires_at, expires_at, mfa_ok)
      VALUES (${userId}, ${kind}, ${sha384(refreshToken)}, ${sha384(accessToken)}, now() + make_interval(mins => ${ACCESS_MIN}), now() + make_interval(days => ${REFRESH_DAYS[kind]}), ${mfaOk}) RETURNING access_expires_at, expires_at`,
    )
    return {
      accessToken,
      accessExpiresAt: s!.access_expires_at,
      refreshToken,
      refreshExpiresAt: s!.expires_at,
      mfaSetupRequired,
    }
  }
  async refresh(c: Ctx<{ refreshToken: string }>, kind: Kind) {
    const old = sha384(c.body.refreshToken),
      accessToken = newToken(),
      refreshToken = newToken()
    const s = await one(
      c.trx,
      sql<{
        id: string
        access_expires_at: string
        expires_at: string
        setup: boolean
      }>`UPDATE iam.session s SET refresh_hash = ${sha384(refreshToken)}, access_hash = ${sha384(accessToken)},
      access_expires_at = LEAST(now() + make_interval(mins => ${ACCESS_MIN}), s.expires_at) FROM iam.app_user u WHERE u.id = s.user_id AND u.status = 'ACTIVE'
      AND s.refresh_hash = ${old} AND s.surface = ${kind} AND s.revoked_at IS NULL AND s.expires_at > now() RETURNING s.id, s.access_expires_at, s.expires_at,
      NOT s.mfa_ok AND EXISTS (SELECT 1 FROM iam.user_role ur JOIN iam.role r ON r.code = ur.role_code WHERE ur.user_id = u.id AND r.mfa_required) AS setup`,
    )
    if (!s) {
      // Token lama dipakai lagi = kemungkinan dicuri. Matikan sesinya di luar transaksi ini supaya tetap tersimpan.
      const stolen = await one(
        this.db,
        sql<{
          id: string
        }>`UPDATE iam.session SET revoked_at = now() WHERE revoked_at IS NULL AND id = (SELECT session_id FROM iam.refresh_used WHERE hash = ${old}) RETURNING id`,
      )
      if (stolen)
        log.warn('refresh token dipakai ulang, sesi dimatikan', {
          requestId: c.requestId,
          session: stolen.id,
        })
      throw new RcError('UNAUTHENTICATED')
    }
    await sql`INSERT INTO iam.refresh_used (hash, session_id) VALUES (${old}, ${s.id})`.execute(
      c.trx,
    )
    return {
      accessToken,
      accessExpiresAt: s.access_expires_at,
      refreshToken,
      refreshExpiresAt: s.expires_at,
      mfaSetupRequired: s.setup,
    }
  }
  async logout(c: Ctx) {
    await sql`UPDATE iam.session SET revoked_at = now() WHERE id = ${c.user.sessionId}`.execute(
      c.trx,
    )
    return { done: true as const }
  }
}

@Controller('public/v1/auth')
export class PublicAuthController {
  constructor(@Inject(AuthService) private readonly s: AuthService) {}
  @Post('otp')
  @Endpoint({
    op: 'requestOtp',
    access: 'public',
    limit: [60, 600],
    body: obj({ phone }),
    response: obj({
      expiresInSeconds: z.int(),
      codeLength: z.int(),
      resendInSeconds: z.int(),
      demoCode: z.string().nullable(),
    }),
  })
  otp(@C() c: Ctx<{ phone: string }>) {
    return this.s.requestOtp(c)
  }
  @Post('otp/verify')
  @Endpoint({
    op: 'verifyOtp',
    access: 'public',
    limit: [120, 600],
    body: obj({ phone, code: z.string().regex(/^\d{6}$/), name: text(80).optional() }),
    response: Session,
  })
  verify(@C() c: Ctx<{ phone: string; code: string; name?: string }>) {
    return this.s.verifyOtp(c)
  }
  @Post('refresh')
  @Endpoint({
    op: 'refresh',
    access: 'public',
    limit: [300, 600],
    body: RefreshBody,
    response: Session,
  })
  refresh(@C() c: Ctx<{ refreshToken: string }>) {
    return this.s.refresh(c, 'CUSTOMER')
  }
}

@Controller('customer/v1')
export class CustomerAccountController {
  constructor(@Inject(AuthService) private readonly s: AuthService) {}
  @Post('auth/logout')
  @Endpoint({ op: 'logout', access: { self: true }, body: empty, response: Done })
  logout(@C() c: Ctx) {
    return this.s.logout(c)
  }
}

@Controller('staff/v1')
export class StaffAuthController {
  constructor(@Inject(AuthService) private readonly s: AuthService) {}
  @Post('auth/login')
  @Endpoint({
    op: 'staffLogin',
    access: 'public',
    limit: [30, 900],
    body: obj({
      email: z.email().max(120),
      password: z.string().min(1).max(200),
      code: z
        .string()
        .regex(/^\d{6}$/)
        .optional(),
    }),
    response: Session,
  })
  login(@C() c: Ctx<{ email: string; password: string; code?: string }>) {
    return this.s.staffLogin(c)
  }
  @Post('auth/refresh')
  @Endpoint({
    op: 'staffRefresh',
    access: 'public',
    limit: [60, 600],
    body: RefreshBody,
    response: Session,
  })
  refresh(@C() c: Ctx<{ refreshToken: string }>) {
    return this.s.refresh(c, 'STAFF')
  }
  @Post('auth/logout')
  @Endpoint({
    op: 'staffLogout',
    access: { self: true, beforeMfa: true },
    body: empty,
    response: Done,
  })
  logout(@C() c: Ctx) {
    return this.s.logout(c)
  }
  @Post('auth/password')
  @Endpoint({
    op: 'changePassword',
    access: { self: true, beforeMfa: true },
    limit: [10, 900],
    body: obj({ current: z.string().min(1).max(200), next: z.string().min(12).max(128) }),
    response: Done,
  })
  password(@C() c: Ctx<{ current: string; next: string }>) {
    return this.s.changePassword(c)
  }
  @Post('auth/mfa/setup')
  @Endpoint({
    op: 'setupMfa',
    access: { self: true, beforeMfa: true },
    limit: [10, 600],
    body: empty,
    response: obj({ secret: z.string(), uri: z.string() }),
  })
  setup(@C() c: Ctx) {
    return this.s.setupMfa(c)
  }
  @Post('auth/mfa/verify')
  @Endpoint({
    op: 'verifyMfa',
    access: { self: true, beforeMfa: true },
    limit: [5, 600],
    body: obj({ code: z.string().regex(/^\d{6}$/) }),
    response: Done,
  })
  verify(@C() c: Ctx<{ code: string }>) {
    return this.s.verifyMfa(c)
  }
  @Get('me')
  @Endpoint({
    op: 'staffMe',
    access: { self: true },
    response: obj({
      id: uuid,
      name: z.string(),
      branch: obj({ id: uuid, name: z.string() }).nullable(),
      roles: z.array(obj({ code: z.string(), name: z.string() })),
      permissions: z.array(obj({ code: z.string(), allBranches: z.boolean() })),
    }),
  })
  async me(@C() c: Ctx) {
    const branch = await one(
      c.trx,
      sql<{
        id: string
        name: string
      }>`SELECT id, name FROM iam.branch WHERE id = ${c.user.branchId}`,
    )
    const roles = await rows(
      c.trx,
      sql<{
        code: string
        name: string
      }>`SELECT DISTINCT r.code, r.name FROM iam.user_role u JOIN iam.role r ON r.code = u.role_code WHERE u.user_id = ${c.userId} ORDER BY r.code`,
    )
    return {
      id: c.userId,
      name: c.user.name,
      branch: branch ?? null,
      roles,
      permissions: [...c.user.grants].map(([code, b]) => ({ code, allBranches: b === null })),
    }
  }
}
