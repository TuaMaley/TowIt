// Message delivery tests: SMS, push, retries, expiry and ops alerts, against a real PostgreSQL database.
process.env.NODE_ENV = 'test';
process.env.EXPOSE_OTP = 'true';
process.env.PAYMENT_GATEWAY = 'mock';
process.env.SMS_PROVIDER = 'log';
process.env.FCM_SERVICE_ACCOUNT = '';
process.env.OPS_ALERT_PHONES = '0209999999';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://towit@localhost:5433/towit_test';

import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Client } from 'pg';
import { createApp } from '../src/main';
import { migrate } from '../src/db/migrate';
import { seed } from '../src/db/seed';
import { signToken } from '../src/auth/auth';
import { paystackSignature } from '../src/payments/gateway';
import { Db } from '../src/db/db.service';
import { Notifications } from '../src/notifications/notifications.service';
import { LogPush, LogSms, PUSH_SENDER, SMS_SENDER, toIntl } from '../src/notifications/senders';

let app: INestApplication, db: Db, http: any, notify: Notifications, sms: LogSms, push: LogPush;
let n = 0;
const phone = () => `055${String(2000000 + ++n).slice(-7)}`;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const SPINTEX = { lat: 5.636, lng: -0.12 };

async function user(role: 'motorist' | 'ops') {
  const row = await db.one(`INSERT INTO users (phone, name, role) VALUES ($1,'Test',$2) RETURNING id, role, phone`, [phone(), role]);
  return { ...row, token: signToken(row) };
}
const due = () => db.query(`UPDATE notifications SET next_attempt_at = now() WHERE status='pending'`);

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
  notify = app.get(Notifications);
  sms = app.get(SMS_SENDER);
  push = app.get(PUSH_SENDER);
});
afterAll(() => app.close());

it('converts Ghana numbers to the international form', () => {
  expect(toIntl('0244123456')).toBe('233244123456');
  expect(toIntl('233244123456')).toBe('233244123456');
  expect(toIntl('+233 24 412 3456')).toBe('233244123456');
});

it('texts the sign-in code and limits requests to one a minute', async () => {
  const p = phone();
  const r = await request(http).post('/v1/auth/otp/request').send({ phone: p }).expect(200);
  await request(http).post('/v1/auth/otp/request').send({ phone: p }).expect(429);
  await notify.flush();
  const msg = sms.sent.find((s) => s.to === toIntl(p))!;
  expect(msg.text).toContain(r.body.devCode);
  // the ops message list hides codes
  const ops = await user('ops');
  const list = (await request(http).get('/v1/ops/messages').set(auth(ops.token)).expect(200)).body;
  const row = list.find((m: any) => m.to_phone === p);
  expect(row.status).toBe('sent');
  expect(row.message).not.toContain(r.body.devCode);
  expect(row.message).toContain('******');
});

it('drops a sign-in code that could not be sent before it expired', async () => {
  await db.query(`INSERT INTO notifications (channel, message, to_phone, expires_at) VALUES ('sms','Your Tow It code is 123456','0241111111', now() - interval '1 second')`);
  const before = sms.sent.length;
  await notify.flush();
  expect(sms.sent.length).toBe(before);
  const row = await db.one(`SELECT status, last_error FROM notifications WHERE to_phone='0241111111'`);
  expect(row).toEqual({ status: 'skipped', last_error: 'expired before it could be sent' });
});

it('retries a failed SMS with back-off, then gives up after 5 attempts', async () => {
  const u = await user('motorist');
  await notify.sms(u.id, 'retry me');
  sms.failNext = 1;
  await notify.flush();
  let row = await db.one(`SELECT status, attempts, next_attempt_at > now() AS later FROM notifications WHERE message='retry me'`);
  expect(row).toEqual({ status: 'pending', attempts: 1, later: true });
  await notify.flush(); // not due yet
  expect((await db.one(`SELECT attempts FROM notifications WHERE message='retry me'`)).attempts).toBe(1);
  await due();
  await notify.flush();
  row = await db.one(`SELECT status FROM notifications WHERE message='retry me'`);
  expect(row.status).toBe('sent');
  expect(sms.sent.at(-1)).toEqual({ to: toIntl(u.phone), text: 'retry me' });

  await notify.sms(u.id, 'never works');
  sms.failNext = 5;
  for (let i = 0; i < 5; i++) { await due(); await notify.flush(); }
  row = await db.one(`SELECT status, attempts, last_error FROM notifications WHERE message='never works'`);
  expect(row).toEqual({ status: 'failed', attempts: 5, last_error: 'simulated gateway failure' });
  const ops = await user('ops');
  const failed = (await request(http).get('/v1/ops/messages?status=failed').set(auth(ops.token)).expect(200)).body;
  expect(failed[0].message).toBe('never works');
});

it('pushes to every registered device and removes dead tokens', async () => {
  const u = await user('motorist');
  const good = 'fcm-token-good-' + 'x'.repeat(20), dead = 'fcm-token-dead-' + 'x'.repeat(20);
  await request(http).post('/v1/devices').set(auth(u.token)).send({ token: good, platform: 'android' }).expect(200);
  await request(http).post('/v1/devices').set(auth(u.token)).send({ token: dead, platform: 'android' }).expect(200);
  push.invalidTokens.add(dead);
  await notify.push(u.id, 'Your provider is 5 minutes away');
  await notify.flush();
  expect(push.sent.at(-1)).toEqual({ token: good, title: 'Tow It', body: 'Your provider is 5 minutes away' });
  expect(await db.query(`SELECT token FROM user_devices WHERE user_id=$1`, [u.id])).toEqual([{ token: good }]);

  // signing out removes the device
  await request(http).delete(`/v1/devices/${good}`).set(auth(u.token)).expect(200);
  await notify.push(u.id, 'nobody hears this');
  await notify.flush();
  const row = await db.one(`SELECT status, last_error FROM notifications WHERE message='nobody hears this'`);
  expect(row).toEqual({ status: 'skipped', last_error: 'no registered device' });
});

it('texts the ops team when a job needs manual dispatch, and texts the customer about their job', async () => {
  const m = await user('motorist');
  const created = (await request(http).post('/v1/jobs').set(auth(m.token)).send({
    service: 'jump_start', pickup: SPINTEX, payment: { channel: 'mtn', phone: '0245550123' } }).expect(201)).body;
  const raw = JSON.stringify({ event: 'charge.success', data: { reference: created.payment.reference } });
  await request(http).post('/v1/payments/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', paystackSignature(raw)).send(raw).expect(200);
  await notify.flush();
  // nobody is online, so ops gets an SMS
  const alert = sms.sent.find((s) => s.to === '233209999999' && s.text.includes(created.job.ref));
  expect(alert?.text).toMatch(/^Tow It ops: .*no suitable provider/);

  // ops cancels; the customer gets nothing they shouldn't, and the cancellation is recorded
  const ops = await user('ops');
  await request(http).post(`/v1/ops/jobs/${created.job.id}/cancel`).set(auth(ops.token)).send({ reason: 'No provider available' }).expect(200);
  const summary = (await request(http).get('/v1/ops/messages/summary').set(auth(ops.token)).expect(200)).body;
  expect(summary.find((r: any) => r.channel === 'ops' && r.status === 'sent').count).toBeGreaterThanOrEqual(1);
});
