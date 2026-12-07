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

  // Messaging. SMS_PROVIDER: 'log' (print only, for development), 'hubtel' or 'mnotify'
  smsProvider: (process.env.SMS_PROVIDER ?? 'log') as 'log' | 'hubtel' | 'mnotify',
  smsSenderId: process.env.SMS_SENDER_ID ?? 'TowIt', // max 11 characters, approved by the SMS provider
  hubtelClientId: process.env.HUBTEL_CLIENT_ID ?? '',
  hubtelClientSecret: process.env.HUBTEL_CLIENT_SECRET ?? '',
  mnotifyApiKey: process.env.MNOTIFY_API_KEY ?? '',
  // Firebase service account JSON (the whole file, as one line) for push notifications
  fcmServiceAccount: process.env.FCM_SERVICE_ACCOUNT ?? '',
  // Comma-separated phones that get ops alerts by SMS, e.g. 0243072801,0200000002
  opsAlertPhones: (process.env.OPS_ALERT_PHONES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  messageMaxAttempts: Number(process.env.MESSAGE_MAX_ATTEMPTS ?? 5),
};
