// Vercel tidak mengizinkan require() atas paket ESM, sedangkan @fastify/middie (dipakai NestJS) memuat path-to-regexp 9 dengan cara itu.
// Paketnya diimpor dulu, lalu hasilnya diberikan saat diminta. Hanya paket ini yang dialihkan. Hapus bila middie sudah ESM.
import Module, { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

type Load = (request: string, parent: unknown, isMain: boolean) => unknown

export async function bridgeEsm() {
  const from = (file: string, name: string) => createRequire(file).resolve(name)
  const nest = from(import.meta.url, '@nestjs/platform-fastify')
  const middie = from(nest, '@fastify/middie')
  const ready: unknown = await import(pathToFileURL(from(middie, 'path-to-regexp')).href)
  const m = Module as unknown as { _load: Load }
  const load = m._load
  m._load = function (request, parent, isMain) {
    const by = (parent as { filename?: string } | undefined)?.filename ?? ''
    return request === 'path-to-regexp' && by.includes('middie')
      ? ready
      : load.call(this, request, parent, isMain)
  }
}
