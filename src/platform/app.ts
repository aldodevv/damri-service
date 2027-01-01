import helmet from '@fastify/helmet'
import { Module, type DynamicModule, type Type } from '@nestjs/common'
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { randomUUID } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { tlsFromFiles, type Config } from './config.js'
import { Crypto } from './crypto.js'
import { createDb, type Db } from './db.js'
import { ENDPOINT, type DamriRequest, type EndpointDef, type Surface } from './endpoint.js'
import { log } from './log.js'
import { SocketHub, type Topic } from './socket.js'
import { AccessGuard, CONFIG, DB, MAIN_DB, Pipeline, RcFilter, SURFACE } from './pipeline.js'

@Module({})
class SurfaceModule {}
export interface Deps {
  config: Config
  db: Db
  crypto: Crypto
}
export interface RouteInfo {
  method: string
  path: string
  def: EndpointDef
}

// Baca semua rute dan pastikan alamatnya cocok dengan jenis aksesnya. Salah satu saja, server tidak menyala.
export function inspectRoutes(surface: Surface, controllers: Type[]): RouteInfo[] {
  const out: RouteInfo[] = []
  for (const c of controllers)
    for (const name of Object.getOwnPropertyNames(c.prototype)) {
      if (name === 'constructor') continue
      const h = c.prototype[name] as object,
        sub =
          typeof h === 'function'
            ? (Reflect.getMetadata('path', h) as string | undefined)
            : undefined
      if (sub === undefined) continue
      const method =
        (['GET', 'POST', 'PUT', 'DELETE', 'PATCH'] as const)[
          Reflect.getMetadata('method', h) as number
        ] ?? '?'
      const path = `/${Reflect.getMetadata('path', c) as string}/${sub}`
        .replace(/\/+/g, '/')
        .replace(/(.)\/$/, '$1')
      const def = Reflect.getMetadata(ENDPOINT, h) as EndpointDef | undefined,
        a = def?.access
      const ok =
        !!def &&
        (path.startsWith('/public/v1/')
          ? surface === 'PUBLIC' && a === 'public'
          : path.startsWith('/webhook/v1/')
            ? surface === 'PUBLIC' && a === 'signature'
            : path.startsWith('/customer/v1/')
              ? surface === 'PUBLIC' && typeof a === 'object' && 'self' in a
              : path.startsWith('/staff/v1/')
                ? surface === 'STAFF' &&
                  (typeof a === 'object' ||
                    (a === 'public' && ['staffLogin', 'staffRefresh'].includes(def.op)))
                : false)
      if (!ok) throw new Error(`Rute tidak aman: ${method} ${path}`)
      out.push({ method, path, def })
    }
  return out
}

export async function createSurface(
  surface: Surface,
  controllers: Type[],
  providers: Type[],
  d: Deps,
  topics: Topic[] = [],
): Promise<NestFastifyApplication> {
  const routes = inspectRoutes(surface, controllers)
  const side = createDb(d.config, 10)
  const root: DynamicModule = {
    module: SurfaceModule,
    controllers,
    providers: [
      ...providers,
      { provide: MAIN_DB, useValue: d.db },
      { provide: DB, useValue: side },
      { provide: CONFIG, useValue: d.config },
      { provide: Crypto, useValue: d.crypto },
      { provide: SURFACE, useValue: surface },
      { provide: APP_GUARD, useClass: AccessGuard },
      { provide: APP_INTERCEPTOR, useClass: Pipeline },
      { provide: APP_FILTER, useClass: RcFilter },
    ],
  }
  const https = tlsFromFiles(d.config)
  const adapter = new FastifyAdapter({
    ...(https ? { https } : {}),
    bodyLimit: 64 * 1024,
    requestTimeout: 15_000,
    connectionTimeout: 20_000,
    keepAliveTimeout: 65_000,
    trustProxy: d.config.TRUST_PROXY.length ? d.config.TRUST_PROXY : false,
    logger: false,
    routerOptions: { maxParamLength: 64 },
  } as ConstructorParameters<typeof FastifyAdapter>[0])
  const app = await NestFactory.create<NestFastifyApplication>(root, adapter, {
    rawBody: true,
    logger: false,
    abortOnError: false,
  })

  const f = app.getHttpAdapter().getInstance()
  // Hanya unggahan foto dan media bukti audit yang boleh lebih besar dari 64 KB.
  f.addHook('onRoute', (r: { url: string; bodyLimit?: number }) => {
    if (r.url === '/staff/v1/field/uploads') r.bodyLimit = 2_100_000
    if (r.url === '/staff/v1/findings/:id/media') r.bodyLimit = 6_500_000
    if (r.url === '/staff/v1/vehicles/:id/photo') r.bodyLimit = 4_200_000
    if (r.url === '/staff/v1/promos/:id/image') r.bodyLimit = 2_800_000
  })
  // Batas kasar per IP di memori; batas ketat untuk masuk, OTP, dan pesanan ada di database.
  const seen = new Map<string, number>()
  setInterval(() => seen.clear(), 60_000).unref()
  f.addHook('onRequest', async (req: FastifyRequest, res: FastifyReply) => {
    const r = req as DamriRequest
    r.damri = { requestId: randomUUID(), startedAt: performance.now() } // ID dari server, bukan dari klien
    res.header('x-request-id', r.damri.requestId)
    // satu layar peta memuat puluhan potongan, dan dashboard di server lain memintanya dari satu IP
    const tiles = req.url.includes('/v1/map/tiles/')
    const key = tiles ? `peta ${req.ip}` : req.ip
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    if (n > (tiles ? 3000 : 600)) throw Object.assign(new Error('rate'), { statusCode: 429 })
  })
  f.addHook('onResponse', async (req: FastifyRequest, res: FastifyReply) => {
    const r = req as DamriRequest
    log.info('http', {
      surface,
      requestId: r.damri.requestId,
      op: r.damri.op,
      method: req.method,
      route: req.routeOptions?.url,
      status: res.statusCode,
      ms: Math.round(performance.now() - r.damri.startedAt),
      user: r.damri.user?.userId,
    })
  })
  await app.register(
    helmet as never,
    {
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      hsts: { maxAge: 63_072_000, includeSubDomains: true },
    } as never,
  )
  app.enableCors({
    origin: d.config.CORS_ORIGINS,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key'],
    exposedHeaders: ['x-request-id', 'retry-after'],
    credentials: false,
    maxAge: 600,
  })
  app.enableShutdownHooks()
  await app.init()
  const hub = new SocketHub(surface, app, d.db, d.config, topics)
  hub.attach()
  f.addHook('onClose', async () => {
    await hub.close()
    await side.destroy()
  })
  log.info('rute siap', { surface, count: routes.length })
  return app
}
