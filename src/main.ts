import { createServer } from 'node:http'
import { onePort } from './one-port.js'
import { loadConfig, type Config } from './platform/config.js'
import { Crypto } from './platform/crypto.js'
import { createDb, loadDataKeys } from './platform/db.js'
import { log } from './platform/log.js'
import { publicApp, staffApp } from './surfaces.js'

async function start(config: Config) {
  const crypto = Crypto.fromConfig(config),
    db = createDb(config)
  await loadDataKeys(db, crypto)
  if (config.APP_ENV === 'demo') {
    const { server } = await onePort({ config, db, crypto })
    server.listen(Number(process.env.PORT ?? config.PUBLIC_PORT))
  } else {
    const pub = await publicApp({ config, db, crypto }),
      staff = await staffApp({ config, db, crypto })
    await pub.listen(config.PUBLIC_PORT, config.APP_ENV === 'local' ? '127.0.0.1' : '0.0.0.0')
    await staff.listen(config.STAFF_PORT, config.STAFF_HOST)
  }
  // sambungan yang tidak diputus lawan bicara tidak boleh menahan proses
  const STOP_MS = 5_000
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => setTimeout(() => process.exit(0), STOP_MS).unref())
  log.info('siap', {
    env: config.APP_ENV,
    public: config.PUBLIC_PORT,
    staff: config.STAFF_PORT,
    tls: !!config.TLS_CERT_FILE,
    pqc: config.TLS_PQC,
  })
}

// Di Vercel, kegagalan menyala dijawab 503; alasannya hanya masuk log server.
function unavailable(e: unknown) {
  log.error('tidak bisa menyala', { error: e instanceof Error ? e.message : 'unknown' })
  createServer((_, res) => {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({ rc: '9001', desc: 'Sistem sibuk, coba lagi', data: null, requestId: null }),
    )
  }).listen(Number(process.env.PORT ?? 3000))
}

try {
  await start(loadConfig())
} catch (e) {
  if (!process.env.VERCEL) throw e
  unavailable(e)
}
