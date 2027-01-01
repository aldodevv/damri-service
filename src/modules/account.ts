// Akun penumpang: profil, pengaturan, penumpang tersimpan, dan pusat pemberitahuan.
import { Controller, Delete, Get, Inject, Post, Put } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Crypto } from '../platform/crypto.js'
import { one, rows, sql } from '../platform/db.js'
import {
  at,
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
import { keysOf } from '../platform/table.js'
import { num, TITLES } from './catalog.js'

const Done = obj({ done: z.literal(true) })
const Me = obj({
  id: uuid,
  name: z.string(),
  phoneMasked: z.string().nullable(),
  easyMode: z.boolean(),
  personalize: z.boolean().nullable(),
})
const Saved = obj({
  id: uuid,
  name: z.string(),
  title: z.enum(keysOf(TITLES)),
  titleLabel: z.string(),
  relation: z.string().nullable(),
  disability: z.boolean(),
  nikMasked: z.string().nullable(),
})
const SavedBody = obj({
  name: text(80, 2),
  title: z.enum(keysOf(TITLES)),
  relation: text(30, 2).optional(),
  disability: z.boolean().default(false),
  nik: z
    .string()
    .regex(/^\d{16}$/)
    .optional(),
})
const Profile = obj({
  name: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  title: z.enum(keysOf(TITLES)).nullable(),
  titleLabel: z.string().nullable(),
  disability: z.boolean(),
  nikMasked: z.string().nullable(),
  complete: z.boolean(),
})
const ProfileBody = obj({
  name: text(80, 2),
  title: z.enum(keysOf(TITLES)),
  disability: z.boolean().default(false),
  email: z.email().max(120).nullable().optional(),
  nik: z
    .string()
    .regex(/^\d{16}$/)
    .optional(),
})
type SavedInput = z.infer<typeof SavedBody>
const Notice = obj({
  id: uuid,
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  createdAt: at,
  read: z.boolean(),
})

@Controller('customer/v1')
export class AccountController {
  constructor(@Inject(Crypto) private readonly crypto: Crypto) {}

  @Get('me')
  @Endpoint({ op: 'getMe', access: { self: true }, response: Me })
  me(@C() c: Ctx<any, any, any>) {
    return one(
      c.trx,
      sql`SELECT id, full_name AS name, left(phone, 5) || '****' || right(phone, 3) AS "phoneMasked",
        easy_mode AS "easyMode", personalize FROM iam.app_user WHERE id = ${c.userId}`,
    )
  }

  // fungsi untuk mengubah nama dan persetujuan saran perjalanan; menolak berarti catatannya ikut dihapus
  @Put('me/preferences')
  @Endpoint({
    op: 'updatePreferences',
    access: { self: true },
    body: obj({ name: text(80, 2).optional(), personalize: z.boolean().optional() }),
    response: Me,
  })
  async preferences(@C() c: Ctx<{ name?: string; personalize?: boolean }>) {
    await sql`UPDATE iam.app_user SET full_name = COALESCE(${c.body.name ?? null}, full_name),
      personalize = COALESCE(${c.body.personalize ?? null}, personalize) WHERE id = ${c.userId}`.execute(
      c.trx,
    )
    return this.me(c)
  }

  // Nomor HP dikirim utuh karena ini milik pemilik akun sendiri; NIK tetap disamarkan.
  @Get('me/profile')
  @Endpoint({ op: 'getProfile', access: { self: true }, response: Profile })
  async profile(@C() c: Ctx<any, any, any>) {
    const p = (await one(
      c.trx,
      sql<{
        name: string
        phone: string | null
        email: string | null
        title: keyof typeof TITLES | null
        disability: boolean
        last4: string | null
      }>`SELECT u.full_name AS name, u.phone, p.email::text AS email, p.title, COALESCE(p.disability, false) AS disability, p.nik_last4 AS last4
        FROM iam.app_user u LEFT JOIN iam.profile p ON p.user_id = u.id WHERE u.id = ${c.userId}`,
    ))!
    const { last4, ...rest } = p
    return {
      ...rest,
      // Nama bawaan akun baru bukan nama orang; biarkan kosong supaya diisi sesuai KTP.
      name: p.name === 'Penumpang' ? '' : p.name,
      titleLabel: p.title && TITLES[p.title],
      nikMasked: last4 && `************${last4}`,
      complete: !!p.title,
    }
  }

  // fungsi untuk menyimpan data diri sekali saja, supaya pemesanan berikutnya terisi sendiri
  @Put('me/profile')
  @Endpoint({ op: 'updateProfile', access: { self: true }, body: ProfileBody, response: Profile })
  async saveProfile(@C() c: Ctx<z.infer<typeof ProfileBody>>) {
    const b = c.body
    const nik = b.nik ? this.crypto.encrypt(`iam.profile.nik:${c.userId}`, b.nik) : null
    await sql`UPDATE iam.app_user SET full_name = ${b.name} WHERE id = ${c.userId}`.execute(c.trx)
    await sql`INSERT INTO iam.profile (user_id, title, disability, email, nik_enc, nik_last4) VALUES (${c.userId}, ${b.title}, ${b.disability}, ${b.email ?? null}, ${nik}, ${b.nik?.slice(-4) ?? null})
      ON CONFLICT (user_id) DO UPDATE SET title = EXCLUDED.title, disability = EXCLUDED.disability, email = EXCLUDED.email,
        nik_enc = COALESCE(EXCLUDED.nik_enc, profile.nik_enc), nik_last4 = COALESCE(EXCLUDED.nik_last4, profile.nik_last4), updated_at = now()`.execute(
      c.trx,
    )
    return this.profile(c)
  }

  // fungsi untuk membaca penumpang tersimpan milik akun ini
  private async saved(c: Ctx<any, any, any>, id?: string) {
    const list = await rows(
      c.trx,
      sql<{
        id: string
        name: string
        title: keyof typeof TITLES
        relation: string | null
        disability: boolean
        last4: string | null
      }>`
        SELECT id, full_name AS name, title, relation, disability, nik_last4 AS last4 FROM iam.saved_passenger
        WHERE owner_id = ${c.userId} AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid) ORDER BY created_at, id`,
    )
    return list.map(({ last4, ...p }) => ({
      ...p,
      titleLabel: TITLES[p.title],
      nikMasked: last4 && `************${last4}`,
    }))
  }

  @Get('me/passengers')
  @Endpoint({
    op: 'listSavedPassengers',
    access: { self: true },
    response: obj({ max: z.int(), items: z.array(Saved) }),
  })
  async passengers(@C() c: Ctx) {
    return { max: await num(c.trx, 'passenger.max_saved'), items: await this.saved(c) }
  }

  @Post('me/passengers')
  @Endpoint({
    op: 'addSavedPassenger',
    access: { self: true },
    status: 201,
    body: SavedBody,
    response: Saved,
  })
  async addPassenger(@C() c: Ctx<SavedInput>) {
    await sql`SELECT 1 FROM iam.app_user WHERE id = ${c.userId} FOR NO KEY UPDATE`.execute(c.trx)
    if ((await this.saved(c)).length >= (await num(c.trx, 'passenger.max_saved')))
      throw new RcError('PASSENGER_LIMIT')
    const id = randomUUID()
    await sql`INSERT INTO iam.saved_passenger (id, owner_id, full_name, title, relation, disability, nik_enc, nik_last4)
      VALUES (${id}, ${c.userId}, ${c.body.name}, ${c.body.title}, ${c.body.relation ?? null}, ${c.body.disability}, ${this.seal(id, c.body.nik)}, ${c.body.nik?.slice(-4) ?? null})`.execute(
      c.trx,
    )
    return (await this.saved(c, id))[0]
  }

  // fungsi untuk mengubah penumpang; NIK lama tetap dipakai bila tidak diisi ulang
  @Put('me/passengers/:id')
  @Endpoint({
    op: 'updateSavedPassenger',
    access: { self: true },
    params: idParams,
    body: SavedBody,
    response: Saved,
  })
  async updatePassenger(@C() c: Ctx<SavedInput>) {
    const { id } = c.params
    await sql`UPDATE iam.saved_passenger SET full_name = ${c.body.name}, title = ${c.body.title}, relation = ${c.body.relation ?? null}, disability = ${c.body.disability},
      nik_enc = COALESCE(${this.seal(id, c.body.nik)}, nik_enc), nik_last4 = COALESCE(${c.body.nik?.slice(-4) ?? null}, nik_last4)
      WHERE id = ${id} AND owner_id = ${c.userId}`.execute(c.trx)
    const [item] = await this.saved(c, id)
    if (!item) throw new RcError('NOT_FOUND')
    return item
  }

  @Delete('me/passengers/:id')
  @Endpoint({
    op: 'deleteSavedPassenger',
    access: { self: true },
    params: idParams,
    response: Done,
  })
  async deletePassenger(@C() c: Ctx) {
    const gone = await one(
      c.trx,
      sql`DELETE FROM iam.saved_passenger WHERE id = ${c.params.id} AND owner_id = ${c.userId} RETURNING id`,
    )
    if (!gone) throw new RcError('NOT_FOUND')
    return { done: true as const }
  }

  private seal(id: string, nik?: string) {
    return nik ? this.crypto.encrypt(`iam.saved_passenger.nik:${id}`, nik) : null
  }

  @Get('me/notifications')
  @Endpoint({
    op: 'listNotifications',
    access: { self: true },
    response: obj({ unread: z.int(), items: z.array(Notice) }),
  })
  async notifications(@C() c: Ctx) {
    const { unread } = await unreadNotices(c)
    const items = await rows(
      c.trx,
      sql`SELECT id, title, body, link, created_at AS "createdAt", read_at IS NOT NULL AS read
        FROM care.notification WHERE user_id = ${c.userId} ORDER BY created_at DESC LIMIT 50`,
    )
    return { unread, items }
  }

  @Post('me/notifications/read')
  @Endpoint({ op: 'readNotifications', access: { self: true }, body: empty, response: Done })
  async read(@C() c: Ctx) {
    await sql`UPDATE care.notification SET read_at = now() WHERE user_id = ${c.userId} AND read_at IS NULL`.execute(
      c.trx,
    )
    return { done: true as const }
  }
}

// fungsi untuk menghitung pemberitahuan penumpang yang belum dibaca
export const unreadNotices = async (c: Pick<Ctx, 'trx' | 'userId'>) =>
  (await one(
    c.trx,
    sql<{
      unread: number
    }>`SELECT count(*)::int AS unread FROM care.notification WHERE user_id = ${c.userId} AND read_at IS NULL`,
  ))!
