// Menulis contract/openapi.json dari kode yang benar-benar berjalan. Frontend membuat klien dari file ini.
import { writeFileSync } from 'node:fs'
import { z, type ZodType } from 'zod'
import { CONTROLLERS } from '../src/surfaces.js'
import { inspectRoutes } from '../src/platform/app.js'

const js = (s: ZodType, io: 'input' | 'output') => {
  const { $schema: _, ...r } = z.toJSONSchema(s, { io, unrepresentable: 'any' }) as Record<
    string,
    unknown
  >
  return r
}
const params = (s: ZodType | undefined, where: string) => {
  if (!s) return []
  const j = js(s, 'input') as { properties?: Record<string, unknown>; required?: string[] }
  return Object.entries(j.properties ?? {}).map(([name, schema]) => ({
    name,
    in: where,
    required: where === 'path' || !!j.required?.includes(name),
    schema,
  }))
}
const paths: Record<string, Record<string, unknown>> = {}
for (const surface of ['PUBLIC', 'STAFF'] as const)
  for (const { method, path, def } of inspectRoutes(surface, CONTROLLERS[surface])) {
    const a = def.access,
      perm = typeof a === 'string' ? a : 'self' in a ? 'self' : a.perm.join('|')
    ;(paths[path.replace(/:(\w+)/g, '{$1}')] ??= {})[method.toLowerCase()] = {
      operationId: def.op,
      'x-permission': perm,
      security: a === 'public' || a === 'signature' ? [] : [{ bearer: [] }],
      parameters: [
        ...params(def.params, 'path'),
        ...params(def.query, 'query'),
        ...(def.idempotent
          ? [
              {
                name: 'Idempotency-Key',
                in: 'header',
                required: true,
                schema: { type: 'string', pattern: '^[\\w-]{16,64}$' },
              },
            ]
          : []),
      ],
      ...(def.body
        ? {
            requestBody: {
              required: true,
              content: { 'application/json': { schema: js(def.body, 'input') } },
            },
          }
        : {}),
      responses: {
        [def.status ?? 200]: {
          description: 'Berhasil',
          content:
            def.raw === 'file'
              ? {
                  'text/csv': { schema: { type: 'string', format: 'binary' } },
                  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
                    schema: { type: 'string', format: 'binary' },
                  },
                }
              : {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['rc', 'desc', 'data', 'requestId'],
                      properties: {
                        rc: { const: '0000' },
                        desc: { type: 'string' },
                        data: js(def.response, 'output'),
                        requestId: { type: 'string' },
                      },
                    },
                  },
                },
        },
        default: {
          description: 'Gagal',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        },
      },
    }
  }
writeFileSync(
  'contract/openapi.json',
  JSON.stringify(
    {
      openapi: '3.1.0',
      info: { title: 'DAMRI Terintegrasi API (sudah dibuat)', version: '0.1.0' },
      paths: Object.fromEntries(Object.entries(paths).sort()),
      components: {
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
        schemas: {
          Error: {
            type: 'object',
            required: ['rc', 'desc', 'data', 'requestId'],
            properties: {
              rc: { type: 'string' },
              desc: { type: 'string' },
              data: { type: 'null' },
              requestId: { type: 'string' },
              fields: { type: 'object', additionalProperties: { type: 'string' } },
            },
          },
        },
      },
    },
    null,
    1,
  ) + '\n',
)
