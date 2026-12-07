# Tow It backend

API for Tow It, an on-demand towing and roadside-assist marketplace for Ghana. It serves the motorist app, the provider app and the operations console.

**Stack:** Node.js 20+, NestJS, TypeScript, PostgreSQL 16. Payments go through Paystack (mobile money first). Money is stored in pesewas (GHS 1 = 100).

## Run it locally

```bash
cp .env.example .env            # then edit values (the app reads .env itself)
docker compose up -d db         # or use any PostgreSQL 16
npm install
npm run migrate && npm run seed
npm run dev                     # http://localhost:3000/health
```

Sign in: `POST /v1/auth/otp/request {"phone":"024..."}` returns `devCode` when `EXPOSE_OTP=true`; send it to `POST /v1/auth/otp/verify` to get a token. The `OPS_PHONE` number becomes an ops user after `npm run seed`.

With `PAYMENT_GATEWAY=mock`, approve a MoMo prompt by calling `POST /v1/payments/dev/simulate {"reference":"TOWIT-J-1001-H"}`.

## Tests

The tests run the whole API against a real, throwaway PostgreSQL database, which they wipe each run.

```bash
createdb towit_test
TEST_DATABASE_URL=postgres://towit:towit@localhost:5432/towit_test npm test
```

They cover sign-in, quotes, SMS and push delivery with retries, a full tow from booking to payout and rating, dispatch moving on after declines and timeouts and then handing off to ops, manual dispatch, failed payments, late cancellation with a call-out fee, provider approval, and a dispute with a partial refund.

## How a job moves

```
awaiting_payment → searching → assigned → on_site → in_progress → towing → completed
        │              │  ↘ needs_ops ↗ (ops assigns)                 (tows only)
        └──────────────┴──────────→ cancelled (until the provider starts work)
```

- **Booking:** `POST /v1/jobs` fixes the price and sends a MoMo prompt. The money is *held*, not paid out.
- **Payment confirmed** (Paystack webhook) → `searching`, and dispatch starts.
- **Dispatch** offers the job to the nearest online provider whose equipment fits (`flatbed`/`wheel_lift` for tows, `mechanic` for jump-starts, tyres and lockouts). Each offer lasts `OFFER_TIMEOUT_SECONDS`. After `MAX_MISSED_OFFERS` declines or timeouts, or with nobody nearby, the job goes to `needs_ops` and ops gets an alert.
- **On site** the provider must take before photos (4 for a tow, 1 otherwise) before starting, and 2 after photos before completing a tow.
- **Extra work** is a change request. It is done only after the customer approves it and the top-up payment is held.
- **Completion** settles the held money into a provider payout minus `PLATFORM_FEE_PERCENT`.
- **Cancellation:** a full refund before a provider is assigned; after that, GHS 50 goes to the provider for the call-out.
- **Disputes** freeze the payout until ops resolves them, with an optional partial refund.

Every stage change is logged in `job_events`, which the ops console shows as a timeline.

## API

All routes need `Authorization: Bearer <token>` except auth, health and the payment webhook.

| Who | Method and path | What it does |
| --- | --- | --- |
| Anyone | `POST /v1/auth/otp/request`, `/verify` | Phone sign-in |
| Motorist | `POST /v1/quotes` | Price for a service (and distance for a tow) |
| Motorist | `POST /v1/jobs` | Book and send the MoMo prompt |
| All three | `GET /v1/jobs/:id` | Job, provider and live location, photos, change requests |
| Motorist, ops | `POST /v1/jobs/:id/cancel` | Cancel with the refund rules above |
| Motorist | `POST /v1/jobs/:id/change-orders/:coId/approve` or `/decline` | Answer a change request |
| Motorist | `POST /v1/jobs/:id/rating`, `/disputes` | Rate the provider, raise a complaint |
| Paystack | `POST /v1/payments/webhook` | Signed payment results |
| Motorist | `POST /v1/provider/apply` | Become a provider applicant (returns a new token) |
| Provider | `GET /v1/provider/me` | Status, documents, today's earnings, active job |
| Provider | `PUT /v1/provider/documents/:kind`, `/status`, `/location` | Upload documents, go online, send GPS |
| Provider | `GET /v1/provider/offers`, `POST /v1/offers/:id/accept` or `/decline` | Job offers |
| Provider | `POST /v1/jobs/:id/arrive`, `/photos`, `/start`, `/change-orders`, `/loaded`, `/complete` | Work the job |
| Ops | `GET /v1/ops/dashboard`, `/jobs`, `/jobs/:id`, `/jobs/:id/candidates`, `/alerts` | Live view |
| Ops | `POST /v1/ops/jobs/:id/assign`, `/cancel` | Manual dispatch |
| Ops | `GET /v1/ops/providers`, `POST .../documents/:kind/verify`, `.../approve`, `/reject`, `/suspend` | Provider vetting |
| Ops | `GET /v1/ops/disputes`, `POST /v1/ops/disputes/:id/resolve` | Disputes |
| Ops | `GET /v1/ops/messages`, `/v1/ops/messages/summary` | SMS and push delivery |
| Anyone signed in | `POST /v1/devices`, `DELETE /v1/devices/:token` | Register a phone for push |

## Code map

| Path | Contents |
| --- | --- |
| `db/migrations/001_init.sql` | Full schema |
| `src/db/seed.ts` | Price bands for Accra (light tow anchored on ~GHS 600) and the first ops user |
| `src/auth/auth.ts` | OTP sign-in, JWT, role guard |
| `src/pricing/pricing.service.ts` | Quotes, platform fee, which equipment can do which service |
| `src/jobs/state.ts` | Allowed stage changes and the event log |
| `src/jobs/jobs.service.ts` | Booking, payments, provider actions, change requests, cancellation, rating, disputes |
| `src/dispatch/dispatch.service.ts` | Matching, offers, timeouts, manual assignment |
| `src/payments/` | Paystack and mock gateways, holds, settlement, refunds, webhook |
| `src/providers/providers.ts` | Provider onboarding, availability, location, offers |
| `src/ops/ops.ts` | Operations console API |
| `src/notifications/` | Message outbox and sender (Hubtel, mNotify, Firebase), device registration |

## Messages (SMS and push)

Every message is written to the `notifications` table in the same transaction as the change it describes, then a sender inside the app delivers it within a few seconds:

- **SMS** through Hubtel or mNotify (`SMS_PROVIDER`). Numbers are sent in international form (0244123456 → 233244123456) from the sender name `SMS_SENDER_ID`, which the provider must approve first.
- **Push** through Firebase Cloud Messaging when `FCM_SERVICE_ACCOUNT` is set. The apps register their token with `POST /v1/devices` after sign-in and remove it with `DELETE /v1/devices/:token` on sign-out. Dead tokens are removed automatically.
- **Ops alerts** (a job nobody took, a new dispute) appear in the console and are texted to `OPS_ALERT_PHONES`.
- **Failures** are retried after 30 s, 60 s, 90 s… and marked `failed` after `MESSAGE_MAX_ATTEMPTS`. Sign-in codes that can't go out within 5 minutes are dropped. Ops can see delivery at `GET /v1/ops/messages?status=failed` and `GET /v1/ops/messages/summary` (codes are masked).
- **Sign-in codes** are limited to one request per number per minute.

**Going live with real sign-in:** set `SMS_PROVIDER` and its keys, check that a code arrives on your phone, then set `EXPOSE_OTP=false` and change `JWT_SECRET` (this signs everyone out, including any test tokens).

With `SMS_PROVIDER=log`, messages are printed to the server log instead of sent.

## Not built yet

- **Live tracking for the apps:** providers post GPS to `/v1/provider/location`; apps currently poll `GET /v1/jobs/:id`. Add WebSockets for smoother tracking.
- **Daily payouts:** payouts are recorded as `scheduled`; a daily job should pay them with Paystack Transfers to each provider's MoMo wallet and mark them `paid`.
- **Ghana Card and DVLA checks:** ops verify documents by hand. Plug in a KYC vendor (for example Sumsub or Dojah) for Ghana Card PIN + selfie checks.
- **Maps:** distances use straight-line distance × 1.3 and a 25 km/h average speed. Switch to Google Distance Matrix for real ETAs, and PostGIS/H3 when there are many providers.
- **Photo uploads:** the API stores photo URLs; add signed upload links to object storage (S3 or Google Cloud Storage).
- **Card payments and USSD booking.**
- Before going live, run a Paystack test-mode integration against their sandbox and confirm the webhook payloads match `src/payments/payments.controller.ts`.
