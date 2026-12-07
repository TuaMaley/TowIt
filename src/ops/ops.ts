import { Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../db/db.service';
import { AuthUser, CurrentUser, Roles } from '../auth/auth';
import { parse } from '../common/http';
import { Dispatch } from '../dispatch/dispatch.service';
import { Jobs } from '../jobs/jobs.service';
import { Payments } from '../payments/payments.service';
import { Notifications } from '../notifications/notifications.service';
import { logEvent } from '../jobs/state';
import { ghs } from '../common/http';

const Uuid = new ParseUUIDPipe();

/** The operations console's API: live jobs, manual dispatch, provider approvals and disputes. */
@Roles('ops')
@Controller('v1/ops')
export class OpsController {
  constructor(private db: Db, private dispatch: Dispatch, private jobs: Jobs, private payments: Payments, private notify: Notifications) {}

  @Get('dashboard')
  async dashboard() {
    return this.db.one(`SELECT
      (SELECT count(*) FROM jobs WHERE status NOT IN ('completed','cancelled'))::int AS active_jobs,
      (SELECT count(*) FROM jobs WHERE status IN ('searching','needs_ops'))::int AS unassigned,
      (SELECT count(*) FROM jobs WHERE status='needs_ops')::int AS needs_ops,
      (SELECT count(*) FROM providers p WHERE p.availability='online' AND p.status='approved'
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.provider_id=p.id AND j.status IN ('assigned','on_site','in_progress','towing')))::int AS providers_free,
      (SELECT count(*) FROM providers WHERE status='pending')::int AS pending_approvals,
      (SELECT count(*) FROM disputes WHERE status='open')::int AS open_disputes`);
  }

  @Get('jobs')
  jobsList(@Query('status') status?: string) {
    return this.db.query(
      `SELECT j.id, j.ref, j.service, j.status, j.pickup_lat, j.pickup_lng, j.pickup_address, j.landmark, j.missed_offers,
              j.quoted_amount + j.extras_amount AS total, u.name AS provider_name, j.created_at
         FROM jobs j LEFT JOIN providers p ON p.id=j.provider_id LEFT JOIN users u ON u.id=p.user_id
        WHERE ($1::job_status IS NULL OR j.status=$1::job_status)
        ORDER BY (j.status='needs_ops') DESC, j.created_at DESC LIMIT 200`, [status ?? null]);
  }

  @Get('jobs/:id')
  job(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string) {
    return this.jobs.view(id, u);
  }

  /** Providers who could take this job, nearest first, for manual dispatch. */
  @Get('jobs/:id/candidates')
  async candidates(@Param('id', Uuid) id: string) {
    const job = await this.db.one(`SELECT * FROM jobs WHERE id=$1`, [id]);
    if (!job) throw new NotFoundException('Job not found');
    return this.dispatch.candidates(this.db.pool, { ...job, id: '00000000-0000-0000-0000-000000000000' });
  }

  @Post('jobs/:id/assign') @HttpCode(200)
  assign(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const { providerId } = parse(z.object({ providerId: z.string().uuid() }), body);
    return this.dispatch.manualAssign(u.id, id, providerId);
  }

  @Post('jobs/:id/cancel') @HttpCode(200)
  cancel(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const { reason } = parse(z.object({ reason: z.string().min(3).max(300) }), body);
    return this.jobs.cancel(u, id, reason);
  }

  @Get('providers')
  providers(@Query('status') status?: string) {
    return this.db.query(
      `SELECT p.id, u.name, u.phone, p.business_name, p.equipment, p.vehicle_plate, p.status, p.availability, p.created_at,
              json_agg(json_build_object('kind', d.kind, 'fileUrl', d.file_url, 'verified', d.verified) ORDER BY d.kind) AS documents
         FROM providers p JOIN users u ON u.id=p.user_id LEFT JOIN provider_documents d ON d.provider_id=p.id
        WHERE ($1::provider_status IS NULL OR p.status=$1::provider_status)
        GROUP BY p.id, u.id ORDER BY p.created_at`, [status ?? null]);
  }

  @Post('providers/:id/documents/:kind/verify') @HttpCode(200)
  async verify(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Param('kind') kind: string) {
    const r = await this.db.one(
      `UPDATE provider_documents SET verified=true, verified_by=$3, verified_at=now()
        WHERE provider_id=$1 AND kind=$2 AND file_url IS NOT NULL RETURNING kind, verified`, [id, kind, u.id]);
    if (!r) throw new ConflictException('No uploaded document of that kind to verify');
    return r;
  }

  @Post('providers/:id/:decision') @HttpCode(200)
  async decide(@Param('id', Uuid) id: string, @Param('decision') decision: string, @Body() body: unknown) {
    const d = parse(z.enum(['approve', 'reject', 'suspend']), decision);
    const { reason } = parse(z.object({ reason: z.string().max(300).optional() }), body ?? {});
    const p = await this.db.one(`SELECT p.*, u.phone FROM providers p JOIN users u ON u.id=p.user_id WHERE p.id=$1`, [id]);
    if (!p) throw new NotFoundException('Provider not found');
    if (d === 'approve') {
      const missing = await this.db.query(`SELECT kind FROM provider_documents WHERE provider_id=$1 AND NOT verified`, [id]);
      if (missing.length) throw new ConflictException(`Verify these first: ${missing.map((m) => m.kind).join(', ')}`);
    }
    const status = { approve: 'approved', reject: 'rejected', suspend: 'suspended' }[d];
    await this.db.query(`UPDATE providers SET status=$2::provider_status, availability=CASE WHEN $2::provider_status='approved' THEN availability ELSE 'offline'::availability END WHERE id=$1`, [id, status]);
    await this.notify.sms(p.user_id, d === 'approve' ? 'You are approved on Tow It. Go online in the app to get jobs.' : `Your Tow It provider account was ${status}.${reason ? ' Reason: ' + reason : ''}`);
    return { id, status };
  }

  @Get('disputes')
  disputes(@Query('status') status?: string) {
    return this.db.query(
      `SELECT d.*, j.ref, j.quoted_amount + j.extras_amount AS job_total
         FROM disputes d JOIN jobs j ON j.id=d.job_id
        WHERE ($1::dispute_status IS NULL OR d.status=$1::dispute_status) ORDER BY d.created_at`, [status ?? null]);
  }

  /** Settles a dispute: optional partial refund to the customer, then releases the provider's payout. */
  @Post('disputes/:id/resolve') @HttpCode(200)
  async resolve(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const b = parse(z.object({ refundAmount: z.number().int().min(0), resolution: z.string().min(3).max(1000) }), body);
    return this.db.tx(async (c) => {
      const d = await this.db.one(`SELECT d.*, j.ref, j.motorist_id FROM disputes d JOIN jobs j ON j.id=d.job_id WHERE d.id=$1 FOR UPDATE OF d`, [id], c);
      if (!d) throw new NotFoundException('Dispute not found');
      if (d.status !== 'open') throw new ConflictException('Already resolved');
      const refunded = b.refundAmount ? await this.payments.refund(c, d.job_id, b.refundAmount) : 0;
      await this.db.query(
        `UPDATE disputes SET status='resolved', resolution=$2, refund_amount=$3, resolved_by=$4, resolved_at=now() WHERE id=$1`,
        [id, b.resolution, refunded, u.id], c);
      await this.db.query(`UPDATE payouts SET status='scheduled' WHERE job_id=$1 AND status='on_hold'`, [d.job_id], c);
      await logEvent(this.db, c, d.job_id, 'dispute_resolved', u.id, { refunded });
      await this.notify.sms(d.motorist_id, `Tow It ${d.ref}: your complaint is resolved. ${refunded ? `${ghs(refunded)} refunded to your wallet. ` : ''}${b.resolution}`, undefined, c);
      const payout = await this.db.one(`SELECT gross_amount, platform_fee, net_amount, status FROM payouts WHERE job_id=$1`, [d.job_id], c);
      return { id, status: 'resolved', refunded, payout };
    });
  }

  @Get('alerts')
  alerts() {
    return this.db.query(`SELECT id, message, created_at FROM notifications WHERE channel='ops' ORDER BY id DESC LIMIT 50`);
  }
}
