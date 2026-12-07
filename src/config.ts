import 'dotenv/config';
// All settings come from environment variables; see .env.example.
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://towit@localhost:5432/towit',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-only-secret-change-me',
  // 'mock' for development and tests, 'paystack' in production
  paymentGateway: (process.env.PAYMENT_GATEWAY ?? 'mock') as 'mock' | 'paystack',
  paystackSecretKey: process.env.PAYSTACK_SECRET_KEY ?? 'sk_test_mock',
  platformFeePercent: Number(process.env.PLATFORM_FEE_PERCENT ?? 15),
  offerTimeoutSeconds: Number(process.env.OFFER_TIMEOUT_SECONDS ?? 30),
  maxMissedOffers: Number(process.env.MAX_MISSED_OFFERS ?? 3),
  locationFreshMinutes: Number(process.env.LOCATION_FRESH_MINUTES ?? 5),
  dispatchRadiusKm: Number(process.env.DISPATCH_RADIUS_KM ?? 40),
  // Show OTP codes in API responses (development only)
  exposeOtp: process.env.EXPOSE_OTP === 'true',
};
