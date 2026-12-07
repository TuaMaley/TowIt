import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, AuthUser, Roles } from '../auth/auth';
import { parse } from '../common/http';
import { Jobs } from './jobs.service';
import { Pricing } from '../pricing/pricing.service';

const Point = z.object({ lat: z.number().min(4).max(12), lng: z.number().min(-4).max(2) }); // Ghana's bounding box
const Service = z.enum(['tow_light', 'tow_suv', 'jump_start', 'flat_tyre', 'fuel_delivery', 'lockout']);
const QuoteBody = z.object({ service: Service, pickup: Point, dropoff: Point.optional() });
const JobBody = z.object({
  service: Service,
  pickup: Point.extend({ address: z.string().max(200).optional(), landmark: z.string().max(200).optional() }),
  dropoff: Point.extend({ label: z.string().max(200).optional() }).optional(),
  vehicle: z.string().max(120).optional(),
  notes: z.string().max(500).optional(),
  payment: z.object({ channel: z.enum(['mtn', 'vod', 'atl', 'cash']), phone: z.string().regex(/^0\d{9}$/) }),
});
const Uuid = new ParseUUIDPipe();

@Controller('v1')
export class JobsController {
  constructor(private jobs: Jobs, private pricing: Pricing) {}

  // ----- motorist -----
  @Roles('motorist') @Post('quotes') @HttpCode(200)
  quote(@Body() body: unknown) {
    const b = parse(QuoteBody, body);
    return this.pricing.quote(b.service, b.pickup, b.dropoff);
  }

  @Roles('motorist') @Post('jobs')
  create(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.jobs.create(u, parse(JobBody, body));
  }

  @Get('jobs/:id')
  get(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string) {
    return this.jobs.view(id, u);
  }

  @Roles('motorist', 'ops') @Post('jobs/:id/cancel') @HttpCode(200)
  cancel(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const b = parse(z.object({ reason: z.string().max(300).optional() }), body ?? {});
    return this.jobs.cancel(u, id, b.reason);
  }

  @Roles('motorist') @Post('jobs/:id/change-orders/:coId/:decision') @HttpCode(200)
  decide(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Param('coId', Uuid) coId: string, @Param('decision') d: string) {
    const decision = parse(z.enum(['approve', 'decline']), d);
    return this.jobs.approveChangeOrder(u, id, coId, decision === 'approve');
  }

  @Roles('motorist') @Post('jobs/:id/rating') @HttpCode(200)
  rate(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const b = parse(z.object({ stars: z.number().int().min(1).max(5), comment: z.string().max(500).optional() }), body);
    return this.jobs.rate(u, id, b.stars, b.comment);
  }

  @Roles('motorist') @Post('jobs/:id/disputes')
  dispute(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const b = parse(z.object({ reason: z.string().min(5).max(1000) }), body);
    return this.jobs.openDispute(u, id, b.reason);
  }

  // ----- provider, on their assigned job -----
  @Roles('provider') @Post('jobs/:id/arrive') @HttpCode(200)
  arrive(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string) {
    return this.jobs.arrive(u, id);
  }

  @Roles('provider') @Post('jobs/:id/photos')
  photo(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const b = parse(z.object({ kind: z.enum(['before', 'after']), label: z.string().min(1).max(60), url: z.string().url() }), body);
    return this.jobs.addPhoto(u, id, b.kind, b.label, b.url);
  }

  @Roles('provider') @Post('jobs/:id/start') @HttpCode(200)
  start(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string) {
    return this.jobs.start(u, id);
  }

  @Roles('provider') @Post('jobs/:id/change-orders')
  changeOrder(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string, @Body() body: unknown) {
    const b = parse(z.object({ reason: z.string().min(3).max(200), amount: z.number().int().positive().max(1_000_000) }), body);
    return this.jobs.requestChangeOrder(u, id, b.reason, b.amount);
  }

  @Roles('provider') @Post('jobs/:id/loaded') @HttpCode(200)
  loaded(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string) {
    return this.jobs.loaded(u, id);
  }

  @Roles('provider') @Post('jobs/:id/complete') @HttpCode(200)
  complete(@CurrentUser() u: AuthUser, @Param('id', Uuid) id: string) {
    return this.jobs.complete(u, id);
  }
}
