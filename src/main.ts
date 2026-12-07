import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './config';

export async function createApp() {
  // rawBody is needed to verify Paystack webhook signatures
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  return app;
}

if (require.main === module) {
  createApp().then((app) => app.listen(config.port)).then(() => console.log(`Tow It API on :${config.port}`));
}
