// Log satu baris JSON. Hanya kolom yang ditulis eksplisit; badan permintaan, token, dan nama orang tidak pernah masuk.
type Fields = Record<string, string | number | boolean | undefined | null>
let sink: (line: string) => void = (l) => process.stdout.write(l + '\n')
export const setLogSink = (f: typeof sink) => {
  sink = f
}
const write =
  (level: string) =>
  (msg: string, f: Fields = {}) =>
    sink(JSON.stringify({ at: new Date().toISOString(), level, msg, ...f }))
export const log = { info: write('info'), warn: write('warn'), error: write('error') }
