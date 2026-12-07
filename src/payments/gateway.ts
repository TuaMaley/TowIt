import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { config } from '../config';

export type Channel = 'mtn' | 'vod' | 'atl' | 'card' | 'cash';

export interface ChargeRequest { reference: string; amount: number; phone: string; channel: Channel; email: string }
export interface ChargeResult { status: 'pending' | 'success' | 'failed'; gatewayData: Record<string, unknown> }

/** Anything that can take mobile money, refund it and verify its webhooks. */
export interface PaymentGateway {
  charge(req: ChargeRequest): Promise<ChargeResult>;
  refund(reference: string, amount: number): Promise<{ ok: boolean; gatewayData: Record<string, unknown> }>;
  verifyWebhook(rawBody: Buffer | string, signature: string | undefined): boolean;
}

/** Paystack uses HMAC-SHA512 of the raw body with the secret key, in the x-paystack-signature header. */
export function paystackSignature(rawBody: Buffer | string, secret = config.paystackSecretKey): string {
  return createHmac('sha512', secret).update(rawBody).digest('hex');
}
function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Live Paystack Ghana: mobile money through the Charge API (amounts in pesewas, currency GHS). */
export class PaystackGateway implements PaymentGateway {
  private base = 'https://api.paystack.co';
  private async call(path: string, body: unknown) {
    const r = await fetch(this.base + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.paystackSecretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await r.json()) as any;
  }
  async charge(req: ChargeRequest): Promise<ChargeResult> {
    if (req.channel === 'card' || req.channel === 'cash') throw new Error(`Channel ${req.channel} is not charged through the Charge API`);
    const res = await this.call('/charge', {
      email: req.email, amount: req.amount, currency: 'GHS', reference: req.reference,
      mobile_money: { phone: req.phone, provider: req.channel },
    });
    const s = res?.data?.status;
    return { status: s === 'success' ? 'success' : s === 'failed' ? 'failed' : 'pending', gatewayData: res ?? {} };
  }
  async refund(reference: string, amount: number) {
    const res = await this.call('/refund', { transaction: reference, amount });
    return { ok: !!res?.status, gatewayData: res ?? {} };
  }
  verifyWebhook(rawBody: Buffer | string, signature?: string) {
    return !!signature && safeEqual(paystackSignature(rawBody), signature);
  }
}

/**
 * Development and test gateway. Charges stay 'pending' until a signed webhook arrives,
 * exactly like a real MoMo prompt waiting for the customer's PIN.
 */
export class MockGateway implements PaymentGateway {
  readonly charges: ChargeRequest[] = [];
  readonly refunds: { reference: string; amount: number }[] = [];
  async charge(req: ChargeRequest): Promise<ChargeResult> {
    this.charges.push(req);
    return { status: 'pending', gatewayData: { mock: true, id: randomUUID() } };
  }
  async refund(reference: string, amount: number) {
    this.refunds.push({ reference, amount });
    return { ok: true, gatewayData: { mock: true } };
  }
  verifyWebhook(rawBody: Buffer | string, signature?: string) {
    return !!signature && safeEqual(paystackSignature(rawBody), signature);
  }
}

export const PAYMENT_GATEWAY = 'PAYMENT_GATEWAY';
export const gatewayFactory = () => (config.paymentGateway === 'paystack' ? new PaystackGateway() : new MockGateway());
