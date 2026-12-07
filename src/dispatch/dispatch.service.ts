import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Db, Queryable } from '../db/db.service';
import { config } from '../config';
import { etaMinutes, roadKm } from '../common/geo';
import { CAPABLE, providerShare } from '../pricing/pricing.service';
import { Notifications } from '../notifications/notifications.service';
import { ACTIVE_FOR_PROVIDER, lockJob, transition } from '../jobs/state';
import { ghs } from '../common/http';

/**
 * Matching: offer the job to the nearest online provider whose equipment fits, one at a time,
 * with a short window to accept. After too many misses, or with nobody suitable nearby,
 * the job goes to the ops team to dispatch by phone.
 */
@Injectable()
export class Dispatch implements OnModuleInit, OnModuleDestroy {
  private log = new Logger('Dispatch');
  private timer?: NodeJS.Timeout;
  constructor(private db: Db, private notify: Notifications) {}

  onModuleInit() {
    if (process.env.NODE_ENV !== 'test') this.timer = setInterval(() => this.expireOffers().catch((e) => this.log.error(e)), 5000);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Providers who could take this job right now, nearest first. */
  async candidates(c: Queryable, job: any) {
    const rows = await this.db.query(
      `SELECT p.id, p.user_id, p.equipment, p.lat, p.lng, p.rating_sum, p.rating_count
         FROM providers p
        WHERE p.status='approved' AND p.availability='online'
          AND p.equipment = ANY($2::equipment_type[])
          AND p.location_at > now() - make_interval(mins => $3)
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.provider_id=p.id AND j.status = ANY($4::job_status[]))
          AND NOT EXISTS (SELECT 1 FROM job_offers o WHERE o.provider_id=p.id AND o.status='pending')
          AND NOT EXISTS (SELECT 1 FROM job_offers o WHERE o.provider_id=p.id AND o.job_id=$1)`,
      [job.id, CAPABLE[job.service], config.locationFreshMinutes, ACTIVE_FOR_PROVIDER], c,
    );
    return rows
      .map((p) => {
        const km = Math.round(roadKm(p.lat, p.lng, job.pickup_lat, job.pickup_lng) * 10) / 10;
        const rating = p.rating_count ? p.rating_sum / p.rating_count : 4.5;
        return { ...p, km, eta: etaMinutes(km), rating };
      })
      .filter((p) => p.km <= config.dispatchRadiusKm)
      // Nearest first; a full star of rating is worth about 1 km
      .sort((a, b) => a.km - a.rating - (b.km - b.rating));
  }

  /** Offers the job to the next best provider, or hands it to ops. Safe to call repeatedly. */
  async dispatchNext(jobId: string) {
    await this.db.tx(async (c) => {
      const job = await lockJob(this.db, c, jobId);
      if (job.status !== 'searching') return;
      const pending = await this.db.one(`SELECT 1 FROM job_offers WHERE job_id=$1 AND status='pending'`, [jobId], c);
      if (pending) return;
      if (job.missed_offers >= config.maxMissedOffers) {
        await transition(this.db, c, job, 'needs_ops', 'dispatch_failed', null, { reason: 'too_many_missed_offers', missed: job.missed_offers });
        await this.notify.ops(`${job.ref}: ${job.missed_offers} offers missed. Dispatch by phone.`, c);
        return;
      }
      const [best] = await this.candidates(c, job);
      if (!best) {
        await transition(this.db, c, job, 'needs_ops', 'dispatch_failed', null, { reason: 'no_provider_nearby' });
        await this.notify.ops(`${job.ref}: no suitable provider online nearby. Dispatch by phone.`, c);
        return;
      }
      const earning = providerShare(job.quoted_amount);
      await this.db.query(
        `INSERT INTO job_offers (job_id, provider_id, distance_km, eta_minutes, provider_earning, expires_at)
         VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6))`,
        [jobId, best.id, best.km, best.eta, earning, config.offerTimeoutSeconds], c,
      );
      await this.notify.push(best.user_id, `New ${job.service.replace('_', ' ')} job ${best.km} km away. You earn ${ghs(earning)}. Accept within ${config.offerTimeoutSeconds}s.`, c);
    });
  }

  private async lockOffer(c: Queryable, offerId: string, userId: string) {
    const offer = await this.db.one(
      `SELECT o.*, p.user_id FROM job_offers o JOIN providers p ON p.id=o.provider_id WHERE o.id=$1 FOR UPDATE OF o`, [offerId], c);
    if (!offer) throw new NotFoundException('Offer not found');
    if (offer.user_id !== userId) throw new ForbiddenException('Not your offer');
    return offer;
  }

  async accept(userId: string, offerId: string) {
    return this.db.tx(async (c) => {
      const offer = await this.lockOffer(c, offerId, userId);
      const job = await lockJob(this.db, c, offer.job_id);
      const live = await this.db.one(`SELECT expires_at > now() AS live FROM job_offers WHERE id=$1`, [offerId], c);
      if (offer.status !== 'pending' || !live.live || job.status !== 'searching') throw new ConflictException('This offer is no longer available');
      await this.db.query(`UPDATE job_offers SET status='accepted', responded_at=now() WHERE id=$1`, [offerId], c);
      await this.db.query(`UPDATE providers SET offers_accepted = offers_accepted + 1 WHERE id=$1`, [offer.provider_id], c);
      await this.assign(c, job, offer.provider_id, userId, 'offer_accepted', offer.eta_minutes);
      return { jobId: job.id, status: job.status };
    });
  }

  async decline(userId: string, offerId: string) {
    const jobId = await this.db.tx(async (c) => {
      const offer = await this.lockOffer(c, offerId, userId);
      if (offer.status !== 'pending') throw new ConflictException('This offer is no longer pending');
      await this.miss(c, offer, 'declined');
      return offer.job_id;
    });
    await this.dispatchNext(jobId);
    return { declined: true };
  }

  /** Expires offers whose window has passed and moves each job on. Runs every 5 s outside tests. */
  async expireOffers(): Promise<number> {
    const expired = await this.db.tx(async (c) => {
      const rows = await this.db.query(
        `SELECT * FROM job_offers WHERE status='pending' AND expires_at <= now() FOR UPDATE SKIP LOCKED`, [], c);
      for (const o of rows) await this.miss(c, o, 'expired');
      return rows;
    });
    for (const o of expired) await this.dispatchNext(o.job_id);
    return expired.length;
  }

  private async miss(c: Queryable, offer: any, status: 'declined' | 'expired') {
    await this.db.query(`UPDATE job_offers SET status=$2, responded_at=now() WHERE id=$1`, [offer.id, status], c);
    await this.db.query(`UPDATE jobs SET missed_offers = missed_offers + 1, updated_at=now() WHERE id=$1`, [offer.job_id], c);
    await this.db.query(`UPDATE providers SET offers_missed = offers_missed + 1 WHERE id=$1`, [offer.provider_id], c);
  }

  /** Puts a provider on a job (from an accepted offer or by ops) and tells the customer. */
  async assign(c: Queryable, job: any, providerId: string, actorId: string, event: string, eta?: number) {
    const p = await this.db.one(
      `SELECT p.*, u.name, u.phone FROM providers p JOIN users u ON u.id=p.user_id WHERE p.id=$1 FOR UPDATE OF p`, [providerId], c);
    if (!p) throw new NotFoundException('Provider not found');
    const busy = await this.db.one(`SELECT 1 FROM jobs WHERE provider_id=$1 AND status = ANY($2::job_status[])`, [providerId, ACTIVE_FOR_PROVIDER], c);
    if (busy) throw new ConflictException('Provider is already on a job');
    await transition(this.db, c, job, 'assigned', event, actorId, { providerId, eta }, 'provider_id=$3', [providerId]);
    await this.db.query(`UPDATE job_offers SET status='withdrawn' WHERE job_id=$1 AND status='pending'`, [job.id], c);
    const etaText = eta ? ` Arriving in about ${eta} min.` : '';
    await this.notify.sms(job.motorist_id, `Tow It ${job.ref}: ${p.name ?? 'Your provider'} (${p.vehicle_plate ?? p.equipment}) is on the way.${etaText} Track them in the app.`, undefined, c);
  }

  /** Ops override: assign a chosen provider to a job that is searching or waiting for ops. */
  async manualAssign(opsUserId: string, jobId: string, providerId: string) {
    return this.db.tx(async (c) => {
      const job = await lockJob(this.db, c, jobId);
      if (!['searching', 'needs_ops'].includes(job.status)) throw new ConflictException(`Job is ${job.status}`);
      const p = await this.db.one(`SELECT * FROM providers WHERE id=$1`, [providerId], c);
      if (!p || p.status !== 'approved') throw new ConflictException('Provider is not approved');
      if (!CAPABLE[job.service].includes(p.equipment)) throw new ConflictException(`A ${p.equipment} cannot do ${job.service}`);
      await this.assign(c, job, providerId, opsUserId, 'ops_assigned');
      const pu = await this.db.one(`SELECT user_id FROM providers WHERE id=$1`, [providerId], c);
      await this.notify.push(pu.user_id, `Ops assigned you to ${job.ref}. Open the app for the pickup.`, c);
      return { jobId, status: job.status };
    });
  }
}
