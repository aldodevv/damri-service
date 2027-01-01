import { createHmac } from 'node:crypto'
import { safeEqual } from '../platform/crypto.js'

export interface PaymentInstruction {
  simulated: boolean
  title: string
  code: string
}
export interface PaymentEvent {
  eventId: string
  reference: string
  amount: number
  paid: boolean
}
export interface PaymentGateway {
  readonly name: string
  instruct(method: string, reference: string): PaymentInstruction
  // null = tanda tangan tidak sah
  readWebhook(
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): PaymentEvent | null
}
export const PAYMENT = Symbol('payment')

export class DemoPayment implements PaymentGateway {
  readonly name = 'DEMO'
  constructor(private readonly secret: string) {}
  instruct(method: string, reference: string) {
    return { simulated: true, title: `Simulasi ${method}`, code: reference }
  }

  sign(raw: string | Buffer, ts: string) {
    return createHmac('sha512', this.secret).update(`${ts}.`).update(raw).digest('hex')
  }
  readWebhook(raw: Buffer, h: Record<string, string | string[] | undefined>) {
    const ts = String(h['x-timestamp'] ?? ''),
      sig = String(h['x-signature'] ?? '')
    if (
      !/^\d{10}$/.test(ts) ||
      Math.abs(Date.now() / 1000 - Number(ts)) > 300 ||
      !/^[0-9a-f]{128}$/.test(sig)
    )
      return null
    if (!safeEqual(Buffer.from(sig, 'hex'), Buffer.from(this.sign(raw, ts), 'hex'))) return null
    try {
      const b = JSON.parse(raw.toString()) as Record<string, unknown>
      if (
        typeof b.eventId !== 'string' ||
        typeof b.reference !== 'string' ||
        !Number.isSafeInteger(b.amount)
      )
        return null
      return {
        eventId: b.eventId,
        reference: b.reference,
        amount: b.amount as number,
        paid: b.status === 'PAID',
      }
    } catch {
      return null
    }
  }
}
