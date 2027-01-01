import { loadConfig, type Config } from './platform/config.js'
import { Crypto } from './platform/crypto.js'
import { createDb, loadDataKeys } from './platform/db.js'
import { log } from './platform/log.js'
import { startDemo } from './start.js'
import { publicApp, staffApp } from './surfaces.js'

async function start(config: Config) {
  if (config.APP_ENV === 'demo') {
    const server = await startDemo()
    server.listen(Number(process.env.PORT ?? config.PUBLIC_PORT))
    log.info('siap', { env: config.APP_ENV })
    return
  }
  const crypto = Crypto.fromConfig(config),
    db = createDb(config)
  await loadDataKeys(db, crypto)
  const pub = await publicApp({ config, db, crypto }),
    staff = await staffApp({ config, db, crypto })
  await pub.listen(config.PUBLIC_PORT, config.APP_ENV === 'local' ? '127.0.0.1' : '0.0.0.0')
  await staff.listen(config.STAFF_PORT, config.STAFF_HOST)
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

await start(loadConfig())
