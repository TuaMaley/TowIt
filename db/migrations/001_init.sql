-- Tow It: initial schema
-- Money is stored as integer pesewas (GHS 1 = 100 pesewas). Locations are WGS84 lat/lng.
-- PostGIS and H3 can replace the plain lat/lng columns when volume needs spatial indexes.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE user_role AS ENUM ('motorist', 'provider', 'ops');
CREATE TYPE service_type AS ENUM ('tow_light', 'tow_suv', 'jump_start', 'flat_tyre', 'fuel_delivery', 'lockout');
CREATE TYPE equipment_type AS ENUM ('flatbed', 'wheel_lift', 'mechanic', 'fuel_runner');
CREATE TYPE provider_status AS ENUM ('pending', 'approved', 'rejected', 'suspended');
CREATE TYPE availability AS ENUM ('offline', 'online');
CREATE TYPE job_status AS ENUM (
  'awaiting_payment', 'searching', 'needs_ops', 'assigned', 'on_site',
  'in_progress', 'towing', 'completed', 'cancelled'
);
CREATE TYPE offer_status AS ENUM ('pending', 'accepted', 'declined', 'expired', 'withdrawn');
CREATE TYPE change_order_status AS ENUM ('pending', 'approved', 'declined');
CREATE TYPE payment_kind AS ENUM ('hold', 'topup', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'held', 'failed', 'refunded', 'settled');
CREATE TYPE payment_channel AS ENUM ('mtn', 'vod', 'atl', 'card', 'cash');
CREATE TYPE photo_kind AS ENUM ('before', 'after');
CREATE TYPE dispute_status AS ENUM ('open', 'resolved');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone         text NOT NULL UNIQUE,
  name          text,
  role          user_role NOT NULL DEFAULT 'motorist',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE otp_codes (
  phone         text PRIMARY KEY,
  code_hash     text NOT NULL,
  expires_at    timestamptz NOT NULL,
  attempts      int NOT NULL DEFAULT 0
);

-- Cars that motorists save in the app
CREATE TABLE customer_vehicles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id),
  make_model    text NOT NULL,
  plate         text,
  size          text NOT NULL DEFAULT 'light' CHECK (size IN ('light', 'suv')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE providers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL UNIQUE REFERENCES users(id),
  business_name   text,
  equipment       equipment_type NOT NULL,
  vehicle_plate   text,
  momo_number     text NOT NULL,
  momo_network    payment_channel NOT NULL DEFAULT 'mtn',
  status          provider_status NOT NULL DEFAULT 'pending',
  availability    availability NOT NULL DEFAULT 'offline',
  lat             double precision,
  lng             double precision,
  location_at     timestamptz,
  rating_sum      int NOT NULL DEFAULT 0,
  rating_count    int NOT NULL DEFAULT 0,
  offers_missed   int NOT NULL DEFAULT 0,
  offers_accepted int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX providers_dispatch_idx ON providers (status, availability, equipment);

CREATE TABLE provider_documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id   uuid NOT NULL REFERENCES providers(id),
  kind          text NOT NULL CHECK (kind IN ('ghana_card', 'driver_licence', 'roadworthy', 'insurance')),
  file_url      text,
  verified      boolean NOT NULL DEFAULT false,
  verified_by   uuid REFERENCES users(id),
  verified_at   timestamptz,
  UNIQUE (provider_id, kind)
);

-- Price bands per service and zone, in pesewas
CREATE TABLE price_bands (
  service       service_type NOT NULL,
  zone          text NOT NULL,
  callout_fee   int NOT NULL,
  per_km        int NOT NULL DEFAULT 0,
  minimum       int NOT NULL DEFAULT 0,
  PRIMARY KEY (service, zone)
);

CREATE TABLE jobs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref             text NOT NULL UNIQUE,
  motorist_id     uuid NOT NULL REFERENCES users(id),
  provider_id     uuid REFERENCES providers(id),
  service         service_type NOT NULL,
  status          job_status NOT NULL DEFAULT 'awaiting_payment',
  zone            text NOT NULL,
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  pickup_address  text,
  landmark        text,
  dropoff_lat     double precision,
  dropoff_lng     double precision,
  dropoff_label   text,
  vehicle_desc    text,
  notes           text,
  quoted_amount   int NOT NULL,
  extras_amount   int NOT NULL DEFAULT 0,
  payment_channel payment_channel NOT NULL,
  payer_phone     text NOT NULL,
  missed_offers   int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((service IN ('tow_light', 'tow_suv')) = (dropoff_lat IS NOT NULL))
);
CREATE INDEX jobs_status_idx ON jobs (status);
CREATE INDEX jobs_provider_idx ON jobs (provider_id, status);
CREATE SEQUENCE job_ref_seq START 1001;

-- Every state change, for audit and the ops timeline
CREATE TABLE job_events (
  id            bigserial PRIMARY KEY,
  job_id        uuid NOT NULL REFERENCES jobs(id),
  from_status   job_status,
  to_status     job_status,
  event         text NOT NULL,
  actor_id      uuid REFERENCES users(id),
  data          jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_events_job_idx ON job_events (job_id, id);

CREATE TABLE job_offers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL REFERENCES jobs(id),
  provider_id   uuid NOT NULL REFERENCES providers(id),
  status        offer_status NOT NULL DEFAULT 'pending',
  distance_km   double precision NOT NULL,
  eta_minutes   int NOT NULL,
  provider_earning int NOT NULL,
  expires_at    timestamptz NOT NULL,
  responded_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, provider_id)
);
CREATE INDEX job_offers_pending_idx ON job_offers (status, expires_at);

CREATE TABLE job_photos (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL REFERENCES jobs(id),
  kind          photo_kind NOT NULL,
  label         text NOT NULL,
  url           text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE change_orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL REFERENCES jobs(id),
  reason        text NOT NULL,
  amount        int NOT NULL CHECK (amount > 0),
  status        change_order_status NOT NULL DEFAULT 'pending',
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz
);

CREATE TABLE payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL REFERENCES jobs(id),
  change_order_id uuid REFERENCES change_orders(id),
  kind          payment_kind NOT NULL,
  channel       payment_channel NOT NULL,
  amount        int NOT NULL CHECK (amount > 0),
  status        payment_status NOT NULL DEFAULT 'pending',
  reference     text NOT NULL UNIQUE,
  gateway_data  jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_job_idx ON payments (job_id);

-- What each provider is owed; paid out daily to their MoMo wallet
CREATE TABLE payouts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL UNIQUE REFERENCES jobs(id),
  provider_id   uuid NOT NULL REFERENCES providers(id),
  gross_amount  int NOT NULL,
  platform_fee  int NOT NULL,
  net_amount    int NOT NULL,
  status        text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('on_hold', 'scheduled', 'paid')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ratings (
  job_id        uuid PRIMARY KEY REFERENCES jobs(id),
  stars         int NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment       text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE disputes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL REFERENCES jobs(id),
  opened_by     uuid NOT NULL REFERENCES users(id),
  reason        text NOT NULL,
  status        dispute_status NOT NULL DEFAULT 'open',
  resolution    text,
  refund_amount int NOT NULL DEFAULT 0,
  resolved_by   uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz
);

-- Outbox of SMS and push messages; a worker sends them through Hubtel / FCM
CREATE TABLE notifications (
  id            bigserial PRIMARY KEY,
  user_id       uuid REFERENCES users(id),
  channel       text NOT NULL CHECK (channel IN ('sms', 'push', 'ops')),
  message       text NOT NULL,
  sent_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
