// WebSocket untuk data yang berubah terus. Tiap topik memakai endpoint GET yang sama, jadi izin dan isi jawabannya tidak pernah berbeda.
import type { Type } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { BlockList, isIP, isIPv6 } from 'node:net'
import type { Duplex } from 'node:stream'
import pg from 'pg'
import { WebSocketServer, type WebSocket } from 'ws'
import type { ZodType } from 'zod'
import type { Config } from './config.js'
import { sha384 } from './crypto.js'
import { one, sql, type Db } from './db.js'
import { ENDPOINT, type Ctx, type EndpointDef, type Principal, type Surface } from './endpoint.js'
import { log } from './log.js'
import { principal } from './pipeline.js'
import { RcError } from './rc.js'

// Satu topik: endpoint mana yang dijalankan, dan seberapa sering datanya diperiksa.
export interface Topic {
  match: RegExp
  controller: Type
  method: string
  seconds: number
  input?: (m: RegExpExecArray) => { params?: object; query?: object }
}
interface Client {
  socket: WebSocket
  session: string | null
  user: Principal | undefined
  topics: Map<string, { topic: Topic; args: RegExpExecArray; last: string; due: number }>
  busy: boolean
  alive: boolean
  ip: string
}

const PING_MS = 25_000
const TICK_MS = 250
const MAX_TOPICS = 12
const MAX_PER_IP = 30
const MAX_CLIENTS = 5_000

// fungsi untuk membaca alamat asli pengguna; header penerus hanya dipercaya bila datang dari proxy yang terdaftar
function clientIp(req: IncomingMessage, trusted: string[]) {
  const plain = (x: string) => x.trim().replace(/^::ffff:/, '')
  const from = plain(req.socket.remoteAddress ?? '')
  const list = new BlockList()
  for (const t of trusted) {
    const [net = '', bits] = t.split('/')
    const kind = isIPv6(net) ? 'ipv6' : 'ipv4'
    if (bits) list.addSubnet(net, Number(bits), kind)
    else if (isIP(net)) list.addAddress(net, kind)
  }
  const isProxy = (x: string) => isIP(x) > 0 && list.check(x, isIPv6(x) ? 'ipv6' : 'ipv4')
  const hops = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map(plain)
    .filter((x) => isIP(x))
  let ip = from
  while (isProxy(ip) && hops.length) ip = hops.pop()!
  return ip
}

export class SocketHub {
  private readonly server = new WebSocketServer({
    noServer: true,
    maxPayload: 4_096,
    handleProtocols: (list) => (list.has('damri.v1') ? 'damri.v1' : false),
  })
  private readonly clients = new Set<Client>()
  private readonly shared = new Map<string, { at: number; data: Promise<string> }>()
  private readonly timers: NodeJS.Timeout[] = []
  private listener: pg.Client | undefined
  private closed = false

  constructor(
    private readonly surface: Surface,
    private readonly app: NestFastifyApplication,
    private readonly db: Db,
    private readonly config: Config,
    private readonly topics: Topic[],
  ) {}

  // fungsi untuk memasang WebSocket di port yang sama dengan API
  attach() {
    const http = this.app.getHttpServer() as {
      on(e: 'upgrade', f: (r: IncomingMessage, s: Duplex, h: Buffer) => void): void
    }
    http.on('upgrade', (req, socket, head) => void this.upgrade(req, socket, head))
    this.timers.push(
      setInterval(() => this.tick(), TICK_MS),
      setInterval(() => void this.heartbeat(), PING_MS),
    )
    void this.listen()
  }

  close() {
    this.closed = true
    this.timers.forEach(clearInterval)
    for (const c of this.clients) c.socket.terminate()
    this.server.close()
    void this.listener?.end().catch(() => undefined)
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<unknown> {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
    socket.on('error', () => socket.destroy())
    try {
      const path = this.surface === 'STAFF' ? '/staff/v1/ws' : '/public/v1/ws'
      const origin = req.headers.origin
      const ip = clientIp(req, this.config.TRUST_PROXY)
      if (req.url !== path) return refuse('404 Not Found')
      // browser selalu mengirim Origin; aplikasi HP tidak
      if (origin && !this.config.CORS_ORIGINS.includes(origin)) return refuse('403 Forbidden')
      if (
        this.clients.size >= MAX_CLIENTS ||
        [...this.clients].filter((c) => c.ip === ip).length >= MAX_PER_IP
      )
        return refuse('429 Too Many Requests')
      const session = await this.session(req)
      if (session === false || (this.surface === 'STAFF' && !session))
        return refuse('401 Unauthorized')
      const user = session ? await this.who(session) : undefined
      if (session && !user) return refuse('401 Unauthorized')
      return this.server.handleUpgrade(req, socket, head, (ws) => this.join(ws, session, user, ip))
    } catch (e) {
      log.error('websocket gagal dibuka', { error: e instanceof Error ? e.name : 'unknown' })
      return refuse('503 Service Unavailable')
    }
  }

  // fungsi untuk mencari sesi dari header (HP) atau tiket sekali pakai (dashboard); false berarti tidak sah
  private async session(req: IncomingMessage): Promise<string | null | false> {
    const bearer = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
    if (bearer) {
      const row = await one(
        this.db,
        sql<{
          id: string
        }>`SELECT id FROM iam.session WHERE access_hash = ${sha384(bearer)} AND access_expires_at > now()`,
      )
      return row?.id ?? false
    }
    const ticket = /(?:^|, ?)ticket\.([\w-]{43})(?:,|$)/.exec(
      req.headers['sec-websocket-protocol'] ?? '',
    )?.[1]
    if (ticket) {
      const row = await one(
        this.db,
        sql<{
          id: string
        }>`DELETE FROM iam.ws_ticket WHERE hash = ${sha384(ticket)} AND expires_at > now() RETURNING session_id AS id`,
      )
      return row?.id ?? false
    }
    return req.headers.authorization ? false : null
  }

  private async who(session: string) {
    const user = await principal(this.db, this.surface, sql`s.id = ${session}`)
    return user && !user.mustChange && !(user.needMfa && !user.mfaOk) ? user : undefined
  }

  private join(socket: WebSocket, session: string | null, user: Principal | undefined, ip: string) {
    const client: Client = {
      socket,
      session,
      user,
      ip,
      topics: new Map(),
      busy: false,
      alive: true,
    }
    this.clients.add(client)
    socket.on('pong', () => (client.alive = true))
    socket.on('message', (raw) => this.subscribe(client, String(raw)))
    socket.on('close', () => this.clients.delete(client))
    socket.on('error', () => socket.terminate())
    socket.send(JSON.stringify({ topic: 'ready', data: null }))
  }

  // fungsi untuk mengganti daftar topik; topik yang tidak dikenal atau tidak diizinkan dijawab "denied"
  private subscribe(client: Client, raw: string) {
    let names: unknown
    try {
      names = (JSON.parse(raw) as { sub?: unknown }).sub
    } catch {
      return client.socket.close(1003)
    }
    if (
      !Array.isArray(names) ||
      names.length > MAX_TOPICS ||
      names.some((n) => typeof n !== 'string' || n.length > 200)
    )
      return client.socket.close(1008)
    const next: Client['topics'] = new Map()
    for (const name of new Set(names as string[])) {
      const kept = client.topics.get(name)
      const found = this.find(name)
      if (kept) next.set(name, kept)
      else if (found && this.allowed(found.topic, client.user))
        next.set(name, { ...found, last: '', due: 0 })
      else client.socket.send(JSON.stringify({ topic: 'denied', data: name }))
    }
    client.topics = next
  }

  private find(name: string) {
    for (const topic of this.topics) {
      const args = topic.match.exec(name)
      if (args) return { topic, args }
    }
    return undefined
  }

  private def(t: Topic) {
    return Reflect.getMetadata(ENDPOINT, t.controller.prototype[t.method] as object) as EndpointDef
  }

  private allowed(t: Topic, user: Principal | undefined) {
    const access = this.def(t).access
    if (access === 'public') return true
    if (access === 'signature' || !user) return false
    return 'self' in access || access.perm.some((p) => user.grants.has(p))
  }

  private tick() {
    const now = Date.now()
    for (const [key, x] of this.shared) if (now - x.at > 60_000) this.shared.delete(key)
    for (const client of this.clients) {
      if (client.busy || client.socket.readyState !== client.socket.OPEN) continue
      const due = [...client.topics].filter(([, t]) => t.due <= now)
      if (!due.length) continue
      client.busy = true
      void Promise.all(due.map(([name, t]) => this.push(client, name, t))).finally(
        () => (client.busy = false),
      )
    }
  }

  // fungsi untuk mengirim satu topik, hanya bila isinya berubah
  private async push(
    client: Client,
    name: string,
    t: NonNullable<ReturnType<Client['topics']['get']>>,
  ) {
    t.due = Date.now() + t.topic.seconds * 1000
    try {
      const text = await this.load(client, name, t.topic, t.args)
      const mark = text.replace(/"serverTime":"[^"]*"/, '')
      if (
        mark === t.last ||
        client.topics.get(name) !== t ||
        client.socket.readyState !== client.socket.OPEN
      )
        return
      t.last = mark
      // klien yang lambat dilewati dulu supaya antreannya tidak menumpuk di server
      if (client.socket.bufferedAmount < 1_000_000)
        client.socket.send(`{"topic":${JSON.stringify(name)},"data":${text}}`)
    } catch (e) {
      const key = (e as { key?: string }).key
      if (key) {
        client.topics.delete(name)
        client.socket.send(JSON.stringify({ topic: 'denied', data: name }))
      } else
        log.error('websocket gagal membaca', {
          topic: t.topic.method,
          error: e instanceof Error ? e.name : 'unknown',
        })
    }
  }

  // fungsi untuk menjalankan endpoint; topik umum dihitung sekali untuk semua pendengarnya
  private load(client: Client, name: string, topic: Topic, args: RegExpExecArray) {
    const def = this.def(topic)
    if (def.access !== 'public') return this.private(client, topic, def, args)
    const hit = this.shared.get(name)
    if (hit && Date.now() - hit.at < topic.seconds * 900) return hit.data
    const data = this.run(topic, def, args, undefined)
    data.catch(() => this.shared.delete(name))
    this.shared.set(name, { at: Date.now(), data })
    return data
  }

  // fungsi untuk topik pribadi: sesi dan izin dibaca ulang tiap kiriman, jadi akun yang dinonaktifkan berhenti saat itu juga
  private async private(client: Client, topic: Topic, def: EndpointDef, args: RegExpExecArray) {
    client.user = client.session ? await this.who(client.session) : undefined
    if (!client.user) client.socket.close(4401)
    if (!this.allowed(topic, client.user)) throw new RcError('FORBIDDEN')
    return this.run(topic, def, args, client.user)
  }

  private async run(
    topic: Topic,
    def: EndpointDef,
    args: RegExpExecArray,
    user: Principal | undefined,
  ) {
    const input = topic.input?.(args) ?? {}
    const parse = (schema: ZodType | undefined, value: unknown) =>
      schema ? schema.parse(value ?? {}) : {}
    const controller = this.app.get<Record<string, (c: Ctx) => unknown>>(topic.controller, {
      strict: false,
    })
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        const ctx = {
          trx,
          user,
          userId: user?.userId ?? '',
          body: {},
          query: parse(def.query, input.query),
          params: parse(def.params, input.params),
          requestId: 'ws',
          ip: '',
        }
        return JSON.stringify(
          def.response.parse(await controller[topic.method]!(ctx as unknown as Ctx)),
        )
      })
  }

  // fungsi untuk membuang koneksi mati dan memutus sesi yang sudah dicabut
  private async heartbeat() {
    for (const c of [...this.clients]) {
      if (!c.alive) {
        c.socket.terminate()
        continue
      }
      c.alive = false
      c.socket.ping()
      if (!c.session) continue
      try {
        c.user = await this.who(c.session)
        if (!c.user) c.socket.close(4401)
      } catch {
        // database sedang putus; sesi diperiksa lagi di putaran berikutnya
      }
    }
  }

  // fungsi untuk mendengar sinyal database, supaya kursi dan pemberitahuan terkirim saat itu juga
  private async listen() {
    if (this.closed) return
    const client = new pg.Client({
      connectionString: this.config.DATABASE_URL,
      ssl: this.config.DATABASE_CA_FILE
        ? {
            ca: readFileSync(this.config.DATABASE_CA_FILE),
            rejectUnauthorized: true,
            minVersion: 'TLSv1.3',
          }
        : undefined,
    })
    const again = () => {
      if (this.listener !== client) return
      this.listener = undefined
      client.end().catch(() => undefined)
      if (!this.closed) setTimeout(() => void this.listen(), 3_000).unref()
    }
    this.listener = client
    client.on('error', again)
    client.on('end', again)
    client.on('notification', (n) => this.signal(n.payload ?? ''))
    try {
      await client.connect()
      await client.query('LISTEN damri')
    } catch {
      again()
    }
  }

  private signal(payload: string) {
    let s: { t?: string; id?: string; user?: string }
    try {
      s = JSON.parse(payload) as typeof s
    } catch {
      return
    }
    const wake = (test: (name: string, c: Client) => boolean) => {
      for (const c of this.clients) for (const [name, t] of c.topics) if (test(name, c)) t.due = 0
    }
    if (s.t === 'trip') {
      for (const key of this.shared.keys())
        if (key.startsWith(`seats:${s.id}`)) this.shared.delete(key)
      wake((name) => name.startsWith(`seats:${s.id}`) || name === `trip:${s.id}`)
    }
    if (s.t === 'user') wake((name, c) => name === 'notifications' && c.user?.userId === s.id)
    if (s.t === 'chat')
      wake(
        (name, c) =>
          name === 'chats' ||
          name === `chat:${s.id}` ||
          (name === 'chat' && c.user?.userId === s.user),
      )
    if (s.t === 'fleet') wake((name) => name.startsWith('fleet'))
    if (s.t === 'staff') wake((name) => name === 'notifications' || name.startsWith('fleet'))
  }
}
