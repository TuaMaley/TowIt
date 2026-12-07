import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Db } from './db/db.service';
import { AuthController, AuthGuard } from './auth/auth';
import { Notifications } from './notifications/notifications.service';
import { Pricing } from './pricing/pricing.service';
import { PAYMENT_GATEWAY, gatewayFactory } from './payments/gateway';
import { Payments } from './payments/payments.service';
import { PaymentsController } from './payments/payments.controller';
import { Dispatch } from './dispatch/dispatch.service';
import { Jobs } from './jobs/jobs.service';
import { JobsController } from './jobs/jobs.controller';
import { Providers, ProviderController, OffersController } from './providers/providers';
import { OpsController } from './ops/ops';
import { HealthController } from './health';
import { DevicesController, OpsMessagesController } from './notifications/devices';
import { SMS_SENDER, PUSH_SENDER, smsFactory, pushFactory } from './notifications/senders';

@Module({
  controllers: [HealthController, AuthController, JobsController, PaymentsController, ProviderController, OffersController, OpsController, DevicesController, OpsMessagesController],
  providers: [
    Db, Notifications, Pricing, Payments, Dispatch, Jobs, Providers,
    { provide: PAYMENT_GATEWAY, useFactory: gatewayFactory },
    { provide: SMS_SENDER, useFactory: smsFactory },
    { provide: PUSH_SENDER, useFactory: pushFactory },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule {}
