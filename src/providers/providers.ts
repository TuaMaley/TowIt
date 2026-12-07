import { Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../db/db.service';
import { AuthUser, CurrentUser, Roles, signToken } from '../auth/auth';
import { parse } from '../common/http';
import { Dispatch } from '../dispatch/dispatch.service';
import { ACTIVE_FOR_PROVIDER } from '../jobs/state';

const DOC_KINDS = ['ghana_card', 'driver_licence', 'roadworthy', 'insurance'] as const;

@Injectable()
export class Providers {
  constructor(private db: Db) {}

  async mine(userId: string) {
    const p = await this.db.one(`SELECT * FROM providers WHERE user_id=$1`, [userId]);
    if (!p) throw new NotFoundException('Apply as a provider first');
    return p;
  }

  async apply(user: AuthUser, b: { businessName?: string; equipment: string; vehiclePlate?: string; momoNumber: string; momoNetwork: string; name: string }) {
    return this.db.tx(async (c) => {
      const exists = await this.db.one(`SELECT 1 FROM providers WHERE user_id=$1`, [user.id], c);
      if (exists) throw new ConflictException('Already applied');
      const u = await this.db.one(`UPDATE users SET role='provider', name=$2 WHERE id=$1 RETURNING id, role, phone, name`, [user.id, b.name], c);
      const p = await this.db.one(
        `INSERT INTO providers (user_id, business_name, equipment, vehicle_plate, momo_number, momo_network)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [user.id, b.businessName ?? null, b.equipment, b.vehiclePlate ?? null, b.momoNumber, b.momoNetwork], c);
      for (const k of DOC_KINDS) await this.db.query(`INSERT INTO provider_documents (provider_id, kind) VALUES ($1,$2)`, [p.id, k], c);
      // Role changed, so issue a fresh token
      return { provider: p, token: signToken(u) };
    });
  }

  async profile(userId: string) {
    const p = await this.mine(userId);
    const [docs, today, active] = await Promise.all([
      this.db.query(`SELECT kind, file_url, verified FROM provider_documents WHERE provider_id=$1 ORDER BY kind`, [p.id]),
      this.db.one(`SELECT COALESCE(SUM(net_amount),0)::int AS earned, count(*)::int AS jobs FROM payouts
                    WHERE provider_id=$1 AND created_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Accra') AT TIME ZONE 'Africa/Accra'`, [p.id]),
      this.db.one(`SELECT id, ref, status FROM jobs WHERE provider_id=$1 AND status = ANY($2::job_status[])`, [p.id, ACTIVE_FOR_PROVIDER]),
    ]);
    return {
      id: p.id, status: p.status, availability: p.availability, equipment: p.equipment, plate: p.vehicle_plate,
      rating: p.rating_count ? Math.round((p.rating_sum / p.rating_count) * 10) / 10 : null,
      acceptanceRate: p.offers_accepted + p.offers_missed ? Math.round((100 * p.offers_accepted) / (p.offers_accepted + p.offers_missed)) : null,
      documents: docs, today, activeJob: active ?? null,
    };
  }
}

@Roles('provider', 'motorist')
@Controller('v1/provider')
export class ProviderController {
  constructor(private providers: Providers, private db: Db) {}

  /** A motorist account becomes a provider applicant. Returns a new token with the provider role. */
  @Roles('motorist') @Post('apply')
  apply(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const b = parse(z.object({
      name: z.string().min(2).max(80), businessName: z.string().max(120).optional(),
      equipment: z.enum(['flatbed', 'wheel_lift', 'mechanic', 'fuel_runner']), vehiclePlate: z.string().max(20).optional(),
      momoNumber: z.string().regex(/^0\d{9}$/), momoNetwork: z.enum(['mtn', 'vod', 'atl']),
    }), body);
    return this.providers.apply(u, b);
  }

  @Roles('provider') @Get('me')
  me(@CurrentUser() u: AuthUser) {
    return this.providers.profile(u.id);
  }

  @Roles('provider') @Put('documents/:kind')
  async doc(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Body() body: unknown) {
    const k = parse(z.enum(DOC_KINDS), kind);
    const { fileUrl } = parse(z.object({ fileUrl: z.string().url() }), body);
    const p = await this.providers.mine(u.id);
    // A new upload needs checking again
    await this.db.query(`UPDATE provider_documents SET file_url=$3, verified=false, verified_at=NULL, verified_by=NULL WHERE provider_id=$1 AND kind=$2`, [p.id, k, fileUrl]);
    return { kind: k, fileUrl, verified: false };
  }

  @Roles('provider') @Put('status')
  async status(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const { online } = parse(z.object({ online: z.boolean() }), body);
    const p = await this.providers.mine(u.id);
    if (online && p.status !== 'approved') throw new ForbiddenException(`Your account is ${p.status}`);
    await this.db.query(`UPDATE providers SET availability=$2 WHERE id=$1`, [p.id, online ? 'online' : 'offline']);
    return { availability: online ? 'online' : 'offline' };
  }

  /** The provider app sends this every few seconds while online. */
  @Roles('provider') @Put('location') @HttpCode(200)
  async location(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const b = parse(z.object({ lat: z.number().min(4).max(12), lng: z.number().min(-4).max(2) }), body);
    const r = await this.db.one(`UPDATE providers SET lat=$2, lng=$3, location_at=now() WHERE user_id=$1 RETURNING id`, [u.id, b.lat, b.lng]);
    if (!r) throw new NotFoundException('Apply as a provider first');
    return { ok: true };
  }

  @Roles('provider') @Get('offers')
  async offers(@CurrentUser() u: AuthUser) {
    const p = await this.providers.mine(u.id);
    return this.db.query(
      `SELECT o.id, o.distance_km, o.eta_minutes, o.provider_earning, o.expires_at,
              j.ref, j.service, j.pickup_lat, j.pickup_lng, j.pickup_address, j.landmark, j.dropoff_label, j.vehicle_desc, j.notes
         FROM job_offers o JOIN jobs j ON j.id=o.job_id
        WHERE o.provider_id=$1 AND o.status='pending' AND o.expires_at > now()`, [p.id]);
  }
}

@Roles('provider')
@Controller('v1/offers')
export class OffersController {
  constructor(private dispatch: Dispatch) {}

  @Post(':id/accept') @HttpCode(200)
  accept(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.dispatch.accept(u.id, id);
  }

  @Post(':id/decline') @HttpCode(200)
  decline(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.dispatch.decline(u.id, id);
  }
}
