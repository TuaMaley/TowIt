// End-to-end tests against a real PostgreSQL database.
// Needs TEST_DATABASE_URL pointing at an empty, throwaway database (it is wiped on each run).
process.env.NODE_ENV = 'test';
process.env.EXPOSE_OTP = 'true';
process.env.PAYMENT_GATEWAY = 'mock';
process.env.SMS_PROVIDER = 'log';
process.env.FCM_SERVICE_ACCOUNT = '';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://towit@localhost:5433/towit_test';

import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Client } from 'pg';
import { createApp } from '../src/main';
import { migrate } from '../src/db/migrate';
import { seed } from '../src/db/seed';
import { signToken, AuthUser } from '../src/auth/auth';
import { paystackSignature, MockGateway, PAYMENT_GATEWAY } from '../src/payments/gateway';
import { Dispatch } from '../src/dispatch/dispatch.service';
import { Db } from '../src/db/db.service';

let app: INestApplication;
let db: Db;
let http: any;
let n = 0;

// Spintex Road pickup, Abossey Okai drop-off
const SPINTEX = { lat: 5.636, lng: -0.12 };
const ABOSSEY = { lat: 5.553, lng: -0.235 };

const phone = () => `024${String(1000000 + ++n).slice(-7)}`;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function user(role: 'motorist' | 'ops', name = 'Test'): Promise<{ u: AuthUser; token: string }> {
  const row = await db.one(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, role, phone`, [phone(), name, role]);
  return { u: row, token: signToken(row) };
}

let ops: { token: string };

/** Creates an approved, online provider at a location, through the real API. */
async function provider(equipment: string, at: { lat: number; lng: number }, name = 'Provider') {
  const m = await user('motorist', name);
  const a = await request(http).post('/v1/provider/apply').set(auth(m.token))
    .send({ name, equipment, vehiclePlate: `GR ${n}-24`, momoNumber: '0244000000', momoNetwork: 'mtn' }).expect(201);
  const token = a.body.token;
  for (const k of ['ghana_card', 'driver_licence', 'roadworthy', 'insurance']) {
    await request(http).put(`/v1/provider/documents/${k}`).set(auth(token)).send({ fileUrl: `https://files.towit.app/${k}.jpg` }).expect(200);
    await request(http).post(`/v1/ops/providers/${a.body.provider.id}/documents/${k}/verify`).set(auth(ops.token)).expect(200);
  }
  await request(http).post(`/v1/ops/providers/${a.body.provider.id}/approve`).set(auth(ops.token)).send({}).expect(200);
  await request(http).put('/v1/provider/status').set(auth(token)).send({ online: true }).expect(200);
  await request(http).put('/v1/provider/location').set(auth(token)).send(at).expect(200);
  return { token, id: a.body.provider.id as string };
}

function webhook(reference: string, event = 'charge.success') {
  const raw = JSON.stringify({ event, data: { reference } });
  return request(http).post('/v1/payments/webhook').set('Content-Type', 'application/json')
    .set('x-paystack-signature', paystackSignature(raw)).send(raw);
}

async function towJob(token: string) {
  const r = await request(http).post('/v1/jobs').set(auth(token)).send({
    service: 'tow_light',
    pickup: { ...SPINTEX, address: 'Spintex Road, GA-543-0921', landmark: 'Opposite the Shell station' },
    dropoff: { ...ABOSSEY, label: 'My mechanic, Abossey Okai' },
    vehicle: 'Toyota Corolla GR 1234-20',
    payment: { channel: 'mtn', phone: '0245550123' },
  }).expect(201);
  return r.body;
}

const offersFor = (token: string) => request(http).get('/v1/provider/offers').set(auth(token)).expect(200).then((r) => r.body);

/** Takes all providers offline so each test controls who is available. */
const resetAvailability = () => db.query(`UPDATE providers SET availability='offline'`);

beforeAll(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
  await migrate(process.env.DATABASE_URL);
  await seed(process.env.DATABASE_URL);
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  db = app.get(Db);
  ops = await user('ops', 'Ops lead');
});

afterAll(async () => {
  await app.close();
});

describe('auth', () => {
  it('signs in with a one-time code', async () => {
    const p = phone();
    const r = await request(http).post('/v1/auth/otp/request').send({ phone: p }).expect(200);
    expect(r.body.devCode).toMatch(/^\d{6}$/);
    await request(http).post('/v1/auth/otp/verify').send({ phone: p, code: '000000' === r.body.devCode ? '111111' : '000000' }).expect(401);
    // a wrong guess does not burn the code (attempt limit is 5)
    const v = await request(http).post('/v1/auth/otp/verify').send({ phone: p, code: r.body.devCode, name: 'Ama' }).expect(200);
    expect(v.body.user.role).toBe('motorist');
    await request(http).get('/health').expect(200);
  });

  it('blocks missing tokens and wrong roles', async () => {
    await request(http).post('/v1/quotes').send({}).expect(401);
    const m = await user('motorist');
    await request(http).get('/v1/ops/dashboard').set(auth(m.token)).expect(403);
  });

  it('rejects bad input with a readable 400', async () => {
    const m = await user('motorist');
    const r = await request(http).post('/v1/quotes').set(auth(m.token)).send({ service: 'helicopter', pickup: SPINTEX }).expect(400);
    expect(r.body.issues.join(' ')).toContain('service');
  });
});

describe('pricing', () => {
  it('quotes a tow by distance and a jump-start at a fixed price', async () => {
    const m = await user('motorist');
    const tow = await request(http).post('/v1/quotes').set(auth(m.token)).send({ service: 'tow_light', pickup: SPINTEX, dropoff: ABOSSEY }).expect(200);
    expect(tow.body.distanceKm).toBeGreaterThan(15);
    expect(tow.body.amount).toBeGreaterThanOrEqual(60000); // ~GHS 600+ for this distance
    expect(tow.body.amount % 100).toBe(0);
    expect(tow.body.providerEarning).toBe(tow.body.amount - Math.round(tow.body.amount * 0.15));
    const jump = await request(http).post('/v1/quotes').set(auth(m.token)).send({ service: 'jump_start', pickup: SPINTEX }).expect(200);
    expect(jump.body.amount).toBe(13000);
    await request(http).post('/v1/quotes').set(auth(m.token)).send({ service: 'tow_light', pickup: SPINTEX }).expect(400);
  });
});

describe('a full tow job', () => {
  it('runs from booking to payout and rating', async () => {
    await resetAvailability();
    const mech = await provider('mechanic', { lat: 5.6365, lng: -0.1205 }, 'Abena');   // closest, but cannot tow
    const near = await provider('flatbed', { lat: 5.64, lng: -0.11 }, 'Kwame');        // nearest truck
    const far = await provider('flatbed', { lat: 6.69, lng: -1.62 }, 'Kumasi Kofi');   // outside the radius
    const m = await user('motorist', 'Ama');

    const created = await towJob(m.token);
    const job = created.job;
    expect(job.status).toBe('awaiting_payment');
    expect(created.payment.message).toContain('Approve');
    const gw = app.get<MockGateway>(PAYMENT_GATEWAY);
    expect(gw.charges.at(-1)).toMatchObject({ channel: 'mtn', phone: '0245550123', amount: job.price.quoted });

    // one open request at a time
    await request(http).post('/v1/jobs').set(auth(m.token)).send({
      service: 'jump_start', pickup: SPINTEX, payment: { channel: 'mtn', phone: '0245550123' } }).expect(409);

    // forged webhook is refused; real one holds the money and starts dispatch
    await request(http).post('/v1/payments/webhook').set('x-paystack-signature', 'nope')
      .send({ event: 'charge.success', data: { reference: created.payment.reference } }).expect(401);
    await webhook(created.payment.reference).expect(200);
    await webhook(created.payment.reference).expect(200); // duplicate delivery is harmless

    expect(await offersFor(mech.token)).toHaveLength(0);
    expect(await offersFor(far.token)).toHaveLength(0);
    const [offer] = await offersFor(near.token);
    expect(offer.ref).toBe(job.ref);
    expect(offer.provider_earning).toBe(job.price.quoted - Math.round(job.price.quoted * 0.15));

    await request(http).post(`/v1/offers/${offer.id}/accept`).set(auth(near.token)).expect(200);
    await request(http).post(`/v1/offers/${offer.id}/accept`).set(auth(near.token)).expect(409);

    let view = (await request(http).get(`/v1/jobs/${job.id}`).set(auth(m.token)).expect(200)).body;
    expect(view.status).toBe('assigned');
    expect(view.provider).toMatchObject({ name: 'Kwame', equipment: 'flatbed' });
    expect(view.provider.location).toEqual({ lat: 5.64, lng: -0.11 });
    // other motorists cannot see it
    const stranger = await user('motorist');
    await request(http).get(`/v1/jobs/${job.id}`).set(auth(stranger.token)).expect(403);

    await request(http).post(`/v1/jobs/${job.id}/arrive`).set(auth(near.token)).expect(200);
    await request(http).post(`/v1/jobs/${job.id}/start`).set(auth(near.token)).expect(409); // no photos yet
    for (const side of ['front', 'back', 'left', 'right']) {
      await request(http).post(`/v1/jobs/${job.id}/photos`).set(auth(near.token))
        .send({ kind: 'before', label: side, url: `https://files.towit.app/${job.ref}/${side}.jpg` }).expect(201);
    }
    await request(http).post(`/v1/jobs/${job.id}/start`).set(auth(near.token)).expect(200);
    // another provider cannot act on this job
    await request(http).post(`/v1/jobs/${job.id}/loaded`).set(auth(mech.token)).expect(403);

    // change order: winching, approved and paid by MoMo top-up
    const co = (await request(http).post(`/v1/jobs/${job.id}/change-orders`).set(auth(near.token))
      .send({ reason: 'Winching out of the ditch', amount: 15000 }).expect(201)).body;
    await request(http).post(`/v1/jobs/${job.id}/complete`).set(auth(near.token)).expect(409); // tow not loaded
    const ap = (await request(http).post(`/v1/jobs/${job.id}/change-orders/${co.id}/approve`).set(auth(m.token)).expect(200)).body;
    expect(ap.status).toBe('payment_pending');
    await webhook(ap.reference).expect(200);
    view = (await request(http).get(`/v1/jobs/${job.id}`).set(auth(m.token)).expect(200)).body;
    expect(view.price.extras).toBe(15000);
    expect(view.changeOrders[0].status).toBe('approved');

    await request(http).post(`/v1/jobs/${job.id}/loaded`).set(auth(near.token)).expect(200);
    await request(http).post(`/v1/jobs/${job.id}/complete`).set(auth(near.token)).expect(409); // no after photos
    for (const label of ['unloaded', 'handover']) {
      await request(http).post(`/v1/jobs/${job.id}/photos`).set(auth(near.token))
        .send({ kind: 'after', label, url: `https://files.towit.app/${job.ref}/${label}.jpg` }).expect(201);
    }
    const done = (await request(http).post(`/v1/jobs/${job.id}/complete`).set(auth(near.token)).expect(200)).body;
    const gross = job.price.quoted + 15000;
    expect(done.payout).toEqual({ gross, fee: Math.round(gross * 0.15), net: gross - Math.round(gross * 0.15) });

    await request(http).post(`/v1/jobs/${job.id}/rating`).set(auth(m.token)).send({ stars: 5, comment: 'Fast and careful' }).expect(200);
    await request(http).post(`/v1/jobs/${job.id}/rating`).set(auth(m.token)).send({ stars: 1 }).expect(409);
    const me = (await request(http).get('/v1/provider/me').set(auth(near.token)).expect(200)).body;
    expect(me.rating).toBe(5);
    expect(me.today).toEqual({ earned: gross - Math.round(gross * 0.15), jobs: 1 });
    expect(me.activeJob).toBeNull();

    const events = (await request(http).get(`/v1/ops/jobs/${job.id}`).set(auth(ops.token)).expect(200)).body.events.map((e: any) => e.event);
    expect(events).toEqual(expect.arrayContaining(['created', 'payment_held', 'offer_accepted', 'arrived', 'work_started',
      'change_order_requested', 'change_order_approved', 'vehicle_loaded', 'completed']));
  });
});

describe('dispatch when providers do not respond', () => {
  it('moves to the next provider on decline and timeout, then hands the job to ops', async () => {
    await resetAvailability();
    const a = await provider('flatbed', { lat: 5.638, lng: -0.118 }, 'Yaw');
    const b = await provider('wheel_lift', { lat: 5.65, lng: -0.10 }, 'Kojo');
    const c = await provider('flatbed', { lat: 5.67, lng: -0.07 }, 'Samuel');
    const mech = await provider('mechanic', { lat: 5.637, lng: -0.12 }, 'Esi');
    const m = await user('motorist');
    const created = await towJob(m.token);
    await webhook(created.payment.reference).expect(200);

    const [o1] = await offersFor(a.token);
    expect(o1).toBeDefined();
    await request(http).post(`/v1/offers/${o1.id}/decline`).set(auth(a.token)).expect(200);

    const [o2] = await offersFor(b.token);
    expect(o2).toBeDefined();
    await db.query(`UPDATE job_offers SET expires_at = now() - interval '1 second' WHERE id=$1`, [o2.id]);
    expect(await app.get(Dispatch).expireOffers()).toBe(1);
    expect(await offersFor(b.token)).toHaveLength(0);

    const [o3] = await offersFor(c.token);
    await request(http).post(`/v1/offers/${o3.id}/decline`).set(auth(c.token)).expect(200);

    const job = (await request(http).get(`/v1/ops/jobs/${created.job.id}`).set(auth(ops.token)).expect(200)).body;
    expect(job.status).toBe('needs_ops');
    const alerts = (await request(http).get('/v1/ops/alerts').set(auth(ops.token)).expect(200)).body;
    expect(alerts[0].message).toContain(created.job.ref);
    const dash = (await request(http).get('/v1/ops/dashboard').set(auth(ops.token)).expect(200)).body;
    expect(dash.needs_ops).toBeGreaterThanOrEqual(1);

    // ops cannot send a mechanic to tow, but can assign a flatbed by hand
    await request(http).post(`/v1/ops/jobs/${created.job.id}/assign`).set(auth(ops.token)).send({ providerId: mech.id }).expect(409);
    const cands = (await request(http).get(`/v1/ops/jobs/${created.job.id}/candidates`).set(auth(ops.token)).expect(200)).body;
    expect(cands.map((x: any) => x.id)).toEqual([a.id, b.id, c.id]);
    await request(http).post(`/v1/ops/jobs/${created.job.id}/assign`).set(auth(ops.token)).send({ providerId: a.id }).expect(200);
    const me = (await request(http).get('/v1/provider/me').set(auth(a.token)).expect(200)).body;
    expect(me.activeJob.ref).toBe(created.job.ref);
    expect(me.acceptanceRate).toBe(0);
  });

  it('goes straight to ops when nobody suitable is online', async () => {
    await resetAvailability();
    const m = await user('motorist');
    const created = await towJob(m.token);
    await webhook(created.payment.reference).expect(200);
    const job = (await request(http).get(`/v1/jobs/${created.job.id}`).set(auth(m.token)).expect(200)).body;
    expect(job.status).toBe('needs_ops');
  });
});

describe('payments and cancellations', () => {
  it('cancels the request when the MoMo payment fails', async () => {
    const m = await user('motorist');
    const created = await towJob(m.token);
    await webhook(created.payment.reference, 'charge.failed').expect(200);
    const job = (await request(http).get(`/v1/jobs/${created.job.id}`).set(auth(m.token)).expect(200)).body;
    expect(job.status).toBe('cancelled');
  });

  it('refunds all but the call-out fee when the customer cancels after assignment', async () => {
    await resetAvailability();
    const p = await provider('flatbed', { lat: 5.639, lng: -0.119 }, 'Kweku');
    const m = await user('motorist');
    const created = await towJob(m.token);
    await webhook(created.payment.reference).expect(200);
    const [o] = await offersFor(p.token);
    await request(http).post(`/v1/offers/${o.id}/accept`).set(auth(p.token)).expect(200);
    const r = (await request(http).post(`/v1/jobs/${created.job.id}/cancel`).set(auth(m.token)).send({ reason: 'Car started' }).expect(200)).body;
    expect(r).toEqual({ status: 'cancelled', refunded: created.job.price.quoted - 5000, cancellationFee: 5000 });
    const gw = app.get<MockGateway>(PAYMENT_GATEWAY);
    expect(gw.refunds.at(-1)).toEqual({ reference: created.payment.reference, amount: created.job.price.quoted - 5000 });
    const payout = await db.one(`SELECT * FROM payouts WHERE job_id=$1`, [created.job.id]);
    expect(payout).toMatchObject({ gross_amount: 5000, platform_fee: 750, net_amount: 4250 });
    // provider is free again
    const me = (await request(http).get('/v1/provider/me').set(auth(p.token)).expect(200)).body;
    expect(me.activeJob).toBeNull();
  });
});

describe('provider approvals', () => {
  it('needs every document verified before approval, and approval before going online', async () => {
    const m = await user('motorist', 'Mercy');
    const a = (await request(http).post('/v1/provider/apply').set(auth(m.token))
      .send({ name: 'Mercy', equipment: 'mechanic', momoNumber: '0244111222', momoNetwork: 'vod' }).expect(201)).body;
    await request(http).put('/v1/provider/status').set(auth(a.token)).send({ online: true }).expect(403);
    const pending = (await request(http).get('/v1/ops/providers?status=pending').set(auth(ops.token)).expect(200)).body;
    expect(pending.map((p: any) => p.id)).toContain(a.provider.id);
    await request(http).post(`/v1/ops/providers/${a.provider.id}/approve`).set(auth(ops.token)).send({}).expect(409);
    await request(http).post(`/v1/ops/providers/${a.provider.id}/documents/roadworthy/verify`).set(auth(ops.token)).expect(409); // nothing uploaded
    for (const k of ['ghana_card', 'driver_licence', 'roadworthy', 'insurance']) {
      await request(http).put(`/v1/provider/documents/${k}`).set(auth(a.token)).send({ fileUrl: `https://files.towit.app/m/${k}.jpg` }).expect(200);
      await request(http).post(`/v1/ops/providers/${a.provider.id}/documents/${k}/verify`).set(auth(ops.token)).expect(200);
    }
    await request(http).post(`/v1/ops/providers/${a.provider.id}/approve`).set(auth(ops.token)).send({}).expect(200);
    await request(http).put('/v1/provider/status').set(auth(a.token)).send({ online: true }).expect(200);
  });
});

describe('disputes', () => {
  it('holds the payout, refunds part of it and releases the rest', async () => {
    await resetAvailability();
    const p = await provider('mechanic', { lat: 5.6362, lng: -0.1202 }, 'Kofi');
    const m = await user('motorist');
    const created = (await request(http).post('/v1/jobs').set(auth(m.token)).send({
      service: 'flat_tyre', pickup: SPINTEX, payment: { channel: 'atl', phone: '0275550123' } }).expect(201)).body;
    await webhook(created.payment.reference).expect(200);
    const [o] = await offersFor(p.token);
    await request(http).post(`/v1/offers/${o.id}/accept`).set(auth(p.token)).expect(200);
    await request(http).post(`/v1/jobs/${created.job.id}/arrive`).set(auth(p.token)).expect(200);
    await request(http).post(`/v1/jobs/${created.job.id}/photos`).set(auth(p.token)).send({ kind: 'before', label: 'tyre', url: 'https://files.towit.app/t.jpg' }).expect(201);
    await request(http).post(`/v1/jobs/${created.job.id}/start`).set(auth(p.token)).expect(200);
    await request(http).post(`/v1/jobs/${created.job.id}/loaded`).set(auth(p.token)).expect(409); // not a tow
    await request(http).post(`/v1/jobs/${created.job.id}/complete`).set(auth(p.token)).expect(200);

    const d = (await request(http).post(`/v1/jobs/${created.job.id}/disputes`).set(auth(m.token)).send({ reason: 'Rim was scratched during the change' }).expect(201)).body;
    expect((await db.one(`SELECT status FROM payouts WHERE job_id=$1`, [created.job.id])).status).toBe('on_hold');
    const r = (await request(http).post(`/v1/ops/disputes/${d.id}/resolve`).set(auth(ops.token))
      .send({ refundAmount: 3000, resolution: 'Partial refund for the scratch.' }).expect(200)).body;
    expect(r.refunded).toBe(3000);
    expect(r.payout).toEqual({ gross_amount: 9000, platform_fee: 1350, net_amount: 7650, status: 'scheduled' });
    await request(http).post(`/v1/ops/disputes/${d.id}/resolve`).set(auth(ops.token)).send({ refundAmount: 0, resolution: 'again' }).expect(409);
  });
});
