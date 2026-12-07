import { Inject, Injectable, Logger } from '@nestjs/common';
import { Db, Queryable } from '../db/db.service';
import { Channel, PAYMENT_GATEWAY, PaymentGateway } from './gateway';
import { platformFee } from '../pricing/pricing.service';

export interface PaymentRow {
  id: string; job_id: string; change_order_id: string | null; kind: 'hold' | 'topup' | 'refund';
  channel: Channel; amount: number; status: string; reference: string;
}

/**
 * Money flow: the customer's payment is held when they book, extra work is held as a top-up
 * when they approve it, and both are settled into a provider payout when the job completes.
 */
@Injectable()
export class Payments {
  private log = new Logger('Payments');
  constructor(private db: Db, @Inject(PAYMENT_GATEWAY) readonly gateway: PaymentGateway) {}

  /** Creates a pending payment row. Call inside the booking transaction, then charge() after commit. */
  async create(c: Queryable, p: { jobId: string; jobRef: string; kind: 'hold' | 'topup'; amount: number; channel: Channel; changeOrderId?: string }) {
    const suffix = p.kind === 'hold' ? 'H' : `T${Date.now().toString(36)}`;
    return (await this.db.one<PaymentRow>(
      `INSERT INTO payments (job_id, change_order_id, kind, channel, amount, reference)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [p.jobId, p.changeOrderId ?? null, p.kind, p.channel, p.amount, `TOWIT-${p.jobRef}-${suffix}`], c,
    ))!;
  }

  /** Sends the MoMo prompt. Returns 'success' if the gateway confirmed at once (rare); usually 'pending'. */
  async charge(payment: PaymentRow, phone: string, email: string) {
    if (payment.channel === 'cash') return 'pending' as const;
    try {
      const r = await this.gateway.charge({ reference: payment.reference, amount: payment.amount, phone, channel: payment.channel, email });
      await this.db.query('UPDATE payments SET gateway_data=$2, updated_at=now() WHERE id=$1', [payment.id, r.gatewayData]);
      return r.status;
    } catch (e) {
      this.log.error(`charge ${payment.reference} failed: ${(e as Error).message}`);
      return 'failed' as const;
    }
  }

  /** Marks a pending payment as held or failed. Returns the row if it changed, or undefined if already handled. */
  async markResult(c: Queryable, reference: string, ok: boolean) {
    return this.db.one<PaymentRow>(
      `UPDATE payments SET status=$2, updated_at=now() WHERE reference=$1 AND status='pending' RETURNING *`,
      [reference, ok ? 'held' : 'failed'], c,
    );
  }

  /** Total currently held for a job, net of refunds. */
  async heldTotal(c: Queryable, jobId: string): Promise<number> {
    const r = await this.db.one(
      `SELECT COALESCE(SUM(CASE WHEN kind IN ('hold','topup') AND status IN ('held','settled') THEN amount ELSE 0 END),0)
            - COALESCE(SUM(CASE WHEN kind='refund' THEN amount ELSE 0 END),0) AS total
       FROM payments WHERE job_id=$1`, [jobId], c);
    return Number(r.total);
  }

  /** Job done: held money becomes a provider payout minus the platform fee. */
  async settle(c: Queryable, jobId: string, providerId: string, onHold = false) {
    await this.db.query(`UPDATE payments SET status='settled', updated_at=now() WHERE job_id=$1 AND status='held'`, [jobId], c);
    const gross = await this.heldTotal(c, jobId);
    const fee = platformFee(gross);
    return this.db.one(
      `INSERT INTO payouts (job_id, provider_id, gross_amount, platform_fee, net_amount, status)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [jobId, providerId, gross, fee, gross - fee, onHold ? 'on_hold' : 'scheduled'], c,
    );
  }

  /**
   * Refunds part of a job's held money to the customer and, if a payout exists and is unpaid,
   * shrinks it to match. Returns the amount actually refunded.
   */
  async refund(c: Queryable, jobId: string, amount: number): Promise<number> {
    const available = await this.heldTotal(c, jobId);
    const amt = Math.min(amount, available);
    if (amt <= 0) return 0;
    const hold = await this.db.one<PaymentRow>(
      `SELECT * FROM payments WHERE job_id=$1 AND kind IN ('hold','topup') AND status IN ('held','settled') ORDER BY created_at LIMIT 1`, [jobId], c);
    if (!hold) return 0;
    const g = hold.channel === 'cash' ? { ok: true, gatewayData: { cash: true } } : await this.gateway.refund(hold.reference, amt);
    if (!g.ok) throw new Error('Refund failed at the payment gateway');
    await this.db.query(
      `INSERT INTO payments (job_id, kind, channel, amount, status, reference, gateway_data)
       VALUES ($1,'refund',$2,$3,'refunded',$4,$5)`,
      [jobId, hold.channel, amt, `${hold.reference}-R${Date.now().toString(36)}`, g.gatewayData], c,
    );
    const gross = available - amt, fee = platformFee(gross);
    await this.db.query(
      `UPDATE payouts SET gross_amount=$2, platform_fee=$3, net_amount=$4 WHERE job_id=$1 AND status <> 'paid'`,
      [jobId, gross, fee, gross - fee], c,
    );
    return amt;
  }
}
