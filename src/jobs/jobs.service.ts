import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Db, Queryable } from '../db/db.service';
import { Pricing, isTow } from '../pricing/pricing.service';
import { Payments } from '../payments/payments.service';
import { Dispatch } from '../dispatch/dispatch.service';
import { Notifications } from '../notifications/notifications.service';
import { lockJob, logEvent, transition } from './state';
import { AuthUser } from '../auth/auth';
import { ghs } from '../common/http';
import { Channel } from '../payments/gateway';

/** What a provider gets if the customer cancels after they were assigned (pesewas). */
export const LATE_CANCEL_FEE = 5000;
/** Photos required before work starts and after a tow is dropped off. */
export const BEFORE_PHOTOS_TOW = 4, BEFORE_PHOTOS_OTHER = 1, AFTER_PHOTOS_TOW = 2;

export interface CreateJob {
  service: string;
  pickup: { lat: number; lng: number; address?: string; landmark?: string };
  dropoff?: { lat: number; lng: number; label?: string };
  vehicle?: string; notes?: string;
  payment: { channel: Channel; phone: string };
}

@Injectable()
export class Jobs {
  constructor(private db: Db, private pricing: Pricing, private payments: Payments, private dispatch: Dispatch, private notify: Notifications) {}

  // ---------- motorist ----------

  async create(user: AuthUser, dto: CreateJob) {
    if (isTow(dto.service) !== !!dto.dropoff) throw new BadRequestException(isTow(dto.service) ? 'A tow needs a drop-off' : 'Only tows take a drop-off');
    const active = await this.db.one(
      `SELECT ref FROM jobs WHERE motorist_id=$1 AND status NOT IN ('completed','cancelled')`, [user.id]);
    if (active) throw new ConflictException(`You already have an open request (${active.ref})`);
    const q = await this.pricing.quote(dto.service, dto.pickup, dto.dropoff);
    const { job, payment } = await this.db.tx(async (c) => {
      const job = await this.db.one(
        `INSERT INTO jobs (ref, motorist_id, service, zone, pickup_lat, pickup_lng, pickup_address, landmark,
                           dropoff_lat, dropoff_lng, dropoff_label, vehicle_desc, notes, quoted_amount, payment_channel, payer_phone)
         VALUES ('J-' || nextval('job_ref_seq'), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [user.id, dto.service, q.zone, dto.pickup.lat, dto.pickup.lng, dto.pickup.address ?? null, dto.pickup.landmark ?? null,
         dto.dropoff?.lat ?? null, dto.dropoff?.lng ?? null, dto.dropoff?.label ?? null, dto.vehicle ?? null, dto.notes ?? null,
         q.amount, dto.payment.channel, dto.payment.phone], c);
      await logEvent(this.db, c, job.id, 'created', user.id, { quote: q });
      const payment = await this.payments.create(c, { jobId: job.id, jobRef: job.ref, kind: 'hold', amount: q.amount, channel: dto.payment.channel });
      return { job, payment };
    });
    const status = await this.payments.charge(payment, dto.payment.phone, `${user.phone}@customers.towit.app`);
    if (status !== 'pending') await this.onPaymentResult(payment.reference, status === 'success');
    return {
      job: await this.view(job.id),
      payment: { reference: payment.reference, amount: payment.amount, status: 'pending',
        message: payment.channel === 'cash' ? 'Pay the provider in cash; ops will confirm.' : `Approve the ${ghs(payment.amount)} prompt on ${dto.payment.phone}. Your money is held until the job is done.` },
    };
  }

  /** Called from the payment webhook (or at once for instant results). */
  async onPaymentResult(reference: string, ok: boolean) {
    const next = await this.db.tx(async (c) => {
      const p = await this.payments.markResult(c, reference, ok);
      if (!p) return null; // already handled: webhooks can arrive twice
      const job = await lockJob(this.db, c, p.job_id);
      if (p.kind === 'hold') {
        if (job.status !== 'awaiting_payment') return null;
        if (ok) {
          await transition(this.db, c, job, 'searching', 'payment_held', null, { reference });
          return job.id;
        }
        await transition(this.db, c, job, 'cancelled', 'payment_failed', null, { reference });
        await this.notify.sms(job.motorist_id, `Tow It ${job.ref}: the payment did not go through, so the request was cancelled. Try again or call us.`, undefined, c);
        return null;
      }
      // top-up for a change order
      const co = await this.db.one(`SELECT * FROM change_orders WHERE id=$1 FOR UPDATE`, [p.change_order_id], c);
      if (!co || co.status !== 'pending') return null;
      await this.db.query(`UPDATE change_orders SET status=$2, decided_at=now() WHERE id=$1`, [co.id, ok ? 'approved' : 'declined'], c);
      if (ok) await this.db.query(`UPDATE jobs SET extras_amount = extras_amount + $2, updated_at=now() WHERE id=$1`, [job.id, co.amount], c);
      await logEvent(this.db, c, job.id, ok ? 'change_order_approved' : 'change_order_payment_failed', null, { changeOrderId: co.id, amount: co.amount });
      const pu = await this.db.one(`SELECT user_id FROM providers WHERE id=$1`, [job.provider_id], c);
      if (pu) await this.notify.push(pu.user_id, ok ? `${job.ref}: customer approved ${co.reason} (+${ghs(co.amount)}). Go ahead.` : `${job.ref}: the extra payment failed. Do only the original job.`, c);
      return null;
    });
    if (next) await this.dispatch.dispatchNext(next);
  }

  async cancel(user: AuthUser, jobId: string, reason?: string) {
    const out = await this.db.tx(async (c) => {
      const job = await lockJob(this.db, c, jobId);
      if (job.motorist_id !== user.id && user.role !== 'ops') throw new ForbiddenException();
      if (!['awaiting_payment', 'searching', 'needs_ops', 'assigned', 'on_site'].includes(job.status)) {
        throw new ConflictException('This job can no longer be cancelled');
      }
      const wasAssigned = ['assigned', 'on_site'].includes(job.status);
      const providerId = job.provider_id;
      await transition(this.db, c, job, 'cancelled', 'cancelled', user.id, { reason, by: user.role });
      await this.db.query(`UPDATE job_offers SET status='withdrawn' WHERE job_id=$1 AND status='pending'`, [jobId], c);
      await this.db.query(`UPDATE payments SET status='failed', updated_at=now() WHERE job_id=$1 AND status='pending'`, [jobId], c);
      const held = await this.payments.heldTotal(c, jobId);
      const fee = wasAssigned && user.role === 'motorist' ? Math.min(LATE_CANCEL_FEE, held) : 0;
      const refunded = await this.payments.refund(c, jobId, held - fee);
      if (fee > 0) await this.payments.settle(c, jobId, providerId);
      if (providerId) {
        const pu = await this.db.one(`SELECT user_id FROM providers WHERE id=$1`, [providerId], c);
        await this.notify.push(pu.user_id, `${job.ref} was cancelled by the ${user.role === 'ops' ? 'ops team' : 'customer'}.${fee ? ` You get ${ghs(fee)} for the call-out.` : ''}`, c);
      }
      return { status: job.status, refunded, cancellationFee: fee };
    });
    return out;
  }

  async approveChangeOrder(user: AuthUser, jobId: string, coId: string, approve: boolean) {
    const res = await this.db.tx(async (c) => {
      const job = await lockJob(this.db, c, jobId);
      if (job.motorist_id !== user.id) throw new ForbiddenException();
      const co = await this.db.one(`SELECT * FROM change_orders WHERE id=$1 AND job_id=$2 FOR UPDATE`, [coId, jobId], c);
      if (!co) throw new NotFoundException('Change request not found');
      if (co.status !== 'pending') throw new ConflictException(`Already ${co.status}`);
      const busy = await this.db.one(`SELECT 1 FROM payments WHERE change_order_id=$1 AND status='pending'`, [coId], c);
      if (busy) throw new ConflictException('Waiting for the payment prompt to be approved');
      if (!approve) {
        await this.db.query(`UPDATE change_orders SET status='declined', decided_at=now() WHERE id=$1`, [coId], c);
        await logEvent(this.db, c, jobId, 'change_order_declined', user.id, { changeOrderId: coId });
        const pu = await this.db.one(`SELECT user_id FROM providers WHERE id=$1`, [job.provider_id], c);
        await this.notify.push(pu.user_id, `${job.ref}: customer declined ${co.reason}. Finish the original job only.`, c);
        return { status: 'declined' as const };
      }
      const payment = await this.payments.create(c, { jobId, jobRef: job.ref, kind: 'topup', amount: co.amount, channel: job.payment_channel, changeOrderId: coId });
      return { status: 'payment_pending' as const, payment, phone: job.payer_phone };
    });
    if (res.status === 'payment_pending') {
      const r = await this.payments.charge(res.payment, res.phone, `${user.phone}@customers.towit.app`);
      if (r !== 'pending') await this.onPaymentResult(res.payment.reference, r === 'success');
      return { status: 'payment_pending', reference: res.payment.reference, message: `Approve the ${ghs(res.payment.amount)} prompt on ${res.phone}.` };
    }
    return res;
  }

  async rate(user: AuthUser, jobId: string, stars: number, comment?: string) {
    return this.db.tx(async (c) => {
      const job = await lockJob(this.db, c, jobId);
      if (job.motorist_id !== user.id) throw new ForbiddenException();
      if (job.status !== 'completed') throw new ConflictException('You can rate after the job is completed');
      const ins = await this.db.one(`INSERT INTO ratings (job_id, stars, comment) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING job_id`, [jobId, stars, comment ?? null], c);
      if (!ins) throw new ConflictException('Already rated');
      await this.db.query(`UPDATE providers SET rating_sum = rating_sum + $2, rating_count = rating_count + 1 WHERE id=$1`, [job.provider_id, stars], c);
      return { rated: true };
    });
  }

  async openDispute(user: AuthUser, jobId: string, reason: string) {
    return this.db.tx(async (c) => {
      const job = await lockJob(this.db, c, jobId);
      if (job.motorist_id !== user.id) throw new ForbiddenException();
      if (job.status !== 'completed') throw new ConflictException('Disputes are for completed jobs; cancel or call us for an open job');
      const open = await this.db.one(`SELECT 1 FROM disputes WHERE job_id=$1 AND status='open'`, [jobId], c);
      if (open) throw new ConflictException('A dispute is already open for this job');
      const d = await this.db.one(`INSERT INTO disputes (job_id, opened_by, reason) VALUES ($1,$2,$3) RETURNING *`, [jobId, user.id, reason], c);
      // Freeze the provider's payout until ops decides
      await this.db.query(`UPDATE payouts SET status='on_hold' WHERE job_id=$1 AND status='scheduled'`, [jobId], c);
      await logEvent(this.db, c, jobId, 'dispute_opened', user.id, { disputeId: d.id });
      await this.notify.ops(`${job.ref}: customer opened a dispute: ${reason}`, c);
      return d;
    });
  }

  // ---------- provider ----------

  private async providerJob(c: Queryable, user: AuthUser, jobId: string) {
    const job = await lockJob(this.db, c, jobId);
    const p = await this.db.one(`SELECT id FROM providers WHERE user_id=$1`, [user.id], c);
    if (!p || job.provider_id !== p.id) throw new ForbiddenException('Not your job');
    return job;
  }

  async arrive(user: AuthUser, jobId: string) {
    return this.db.tx(async (c) => {
      const job = await this.providerJob(c, user, jobId);
      await transition(this.db, c, job, 'on_site', 'arrived', user.id);
      await this.notify.sms(job.motorist_id, `Tow It ${job.ref}: your provider has arrived.`, undefined, c);
      return { status: job.status };
    });
  }

  async addPhoto(user: AuthUser, jobId: string, kind: 'before' | 'after', label: string, url: string) {
    return this.db.tx(async (c) => {
      const job = await this.providerJob(c, user, jobId);
      const ok = kind === 'before' ? ['on_site'] : ['in_progress', 'towing'];
      if (!ok.includes(job.status)) throw new ConflictException(`${kind} photos are taken when the job is ${ok.join(' or ')}`);
      const ph = await this.db.one(`INSERT INTO job_photos (job_id, kind, label, url) VALUES ($1,$2,$3,$4) RETURNING *`, [jobId, kind, label, url], c);
      return ph;
    });
  }

  private async photoCount(c: Queryable, jobId: string, kind: string) {
    return Number((await this.db.one(`SELECT count(*) AS n FROM job_photos WHERE job_id=$1 AND kind=$2`, [jobId, kind], c)).n);
  }

  async start(user: AuthUser, jobId: string) {
    return this.db.tx(async (c) => {
      const job = await this.providerJob(c, user, jobId);
      const need = isTow(job.service) ? BEFORE_PHOTOS_TOW : BEFORE_PHOTOS_OTHER;
      const have = await this.photoCount(c, jobId, 'before');
      if (have < need) throw new ConflictException(`Take ${need - have} more before photo(s) first`);
      await transition(this.db, c, job, 'in_progress', 'work_started', user.id);
      return { status: job.status };
    });
  }

  async requestChangeOrder(user: AuthUser, jobId: string, reason: string, amount: number) {
    return this.db.tx(async (c) => {
      const job = await this.providerJob(c, user, jobId);
      if (!['on_site', 'in_progress', 'towing'].includes(job.status)) throw new ConflictException('Change requests are made on site');
      const pending = await this.db.one(`SELECT 1 FROM change_orders WHERE job_id=$1 AND status='pending'`, [jobId], c);
      if (pending) throw new ConflictException('Wait for the customer to answer the last change request');
      const co = await this.db.one(`INSERT INTO change_orders (job_id, reason, amount) VALUES ($1,$2,$3) RETURNING *`, [jobId, reason, amount], c);
      await logEvent(this.db, c, jobId, 'change_order_requested', user.id, { changeOrderId: co.id, amount, reason });
      await this.notify.push(job.motorist_id, `${job.ref}: your provider asks for ${reason} (+${ghs(amount)}). Approve or decline in the app.`, c);
      return co;
    });
  }

  async loaded(user: AuthUser, jobId: string) {
    return this.db.tx(async (c) => {
      const job = await this.providerJob(c, user, jobId);
      if (!isTow(job.service)) throw new ConflictException('Only tows are loaded');
      await transition(this.db, c, job, 'towing', 'vehicle_loaded', user.id);
      await this.notify.sms(job.motorist_id, `Tow It ${job.ref}: your vehicle is loaded and on its way to ${job.dropoff_label ?? 'the drop-off'}.`, undefined, c);
      return { status: job.status };
    });
  }

  async complete(user: AuthUser, jobId: string) {
    return this.db.tx(async (c) => {
      const job = await this.providerJob(c, user, jobId);
      if (isTow(job.service)) {
        if (job.status !== 'towing') throw new ConflictException('Load the vehicle and tow it before completing');
        const have = await this.photoCount(c, jobId, 'after');
        if (have < AFTER_PHOTOS_TOW) throw new ConflictException(`Take ${AFTER_PHOTOS_TOW - have} more after photo(s) first`);
      }
      const pendingCo = await this.db.one(`SELECT 1 FROM change_orders WHERE job_id=$1 AND status='pending'`, [jobId], c);
      if (pendingCo) throw new ConflictException('A change request is still waiting for the customer');
      await transition(this.db, c, job, 'completed', 'completed', user.id);
      const payout = await this.payments.settle(c, jobId, job.provider_id);
      await this.notify.sms(job.motorist_id, `Tow It ${job.ref} is complete. Total ${ghs(payout.gross_amount)}. Please rate your provider in the app.`, undefined, c);
      return { status: job.status, payout: { gross: payout.gross_amount, fee: payout.platform_fee, net: payout.net_amount } };
    });
  }

  // ---------- shared ----------

  /** Job as the motorist, the assigned provider or ops sees it. */
  async view(jobId: string, user?: AuthUser) {
    const job = await this.db.one(
      `SELECT j.*, u.name AS provider_name, p.vehicle_plate, p.equipment, p.lat AS provider_lat, p.lng AS provider_lng,
              p.user_id AS provider_user_id,
              CASE WHEN p.rating_count > 0 THEN round(p.rating_sum::numeric / p.rating_count, 1) END AS provider_rating
         FROM jobs j LEFT JOIN providers p ON p.id=j.provider_id LEFT JOIN users u ON u.id=p.user_id WHERE j.id=$1`, [jobId]);
    if (!job) throw new NotFoundException('Job not found');
    if (user && user.role !== 'ops' && job.motorist_id !== user.id && job.provider_user_id !== user.id) throw new ForbiddenException();
    const [photos, changeOrders, events] = await Promise.all([
      this.db.query(`SELECT kind, label, url, created_at FROM job_photos WHERE job_id=$1 ORDER BY created_at`, [jobId]),
      this.db.query(`SELECT id, reason, amount, status, created_at FROM change_orders WHERE job_id=$1 ORDER BY created_at`, [jobId]),
      this.db.query(`SELECT event, from_status, to_status, data, created_at FROM job_events WHERE job_id=$1 ORDER BY id`, [jobId]),
    ]);
    const showProviderLocation = ['assigned', 'on_site', 'in_progress', 'towing'].includes(job.status);
    return {
      id: job.id, ref: job.ref, service: job.service, status: job.status,
      pickup: { lat: job.pickup_lat, lng: job.pickup_lng, address: job.pickup_address, landmark: job.landmark },
      dropoff: job.dropoff_lat ? { lat: job.dropoff_lat, lng: job.dropoff_lng, label: job.dropoff_label } : null,
      vehicle: job.vehicle_desc, notes: job.notes,
      price: { quoted: job.quoted_amount, extras: job.extras_amount, total: job.quoted_amount + job.extras_amount },
      provider: job.provider_id ? {
        name: job.provider_name, plate: job.vehicle_plate, equipment: job.equipment, rating: job.provider_rating,
        location: showProviderLocation ? { lat: job.provider_lat, lng: job.provider_lng } : null,
      } : null,
      photos, changeOrders,
      events: user?.role === 'ops' ? events : events.map(({ event, created_at }) => ({ event, created_at })),
      createdAt: job.created_at,
    };
  }
}
