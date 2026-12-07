import { BadRequestException, Body, Controller, ForbiddenException, Headers, HttpCode, Post, Req, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { Public } from '../auth/auth';
import { Jobs } from '../jobs/jobs.service';
import { Payments } from './payments.service';
import { MockGateway } from './gateway';

@Controller('v1/payments')
export class PaymentsController {
  constructor(private jobs: Jobs, private payments: Payments) {}

  /** Paystack webhook. Verifies the signature on the raw body, then applies charge.success / charge.failed. */
  @Public() @Post('webhook') @HttpCode(200)
  async webhook(@Req() req: Request & { rawBody?: Buffer }, @Headers('x-paystack-signature') sig?: string) {
    const raw = req.rawBody;
    if (!raw || !this.payments.gateway.verifyWebhook(raw, sig)) throw new UnauthorizedException('Bad signature');
    const evt = JSON.parse(raw.toString('utf8'));
    const reference = evt?.data?.reference;
    if (!reference) throw new BadRequestException('No reference');
    if (evt.event === 'charge.success') await this.jobs.onPaymentResult(reference, true);
    else if (evt.event === 'charge.failed') await this.jobs.onPaymentResult(reference, false);
    return { received: true };
  }

  /** Development only: simulates the customer entering their MoMo PIN (or refusing). */
  @Public() @Post('dev/simulate') @HttpCode(200)
  async simulate(@Body() body: { reference: string; success?: boolean }) {
    if (!(this.payments.gateway instanceof MockGateway)) throw new ForbiddenException('Only with the mock gateway');
    if (!body?.reference) throw new BadRequestException('reference is required');
    await this.jobs.onPaymentResult(body.reference, body.success !== false);
    return { applied: true };
  }
}
