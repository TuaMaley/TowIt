import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Db, Queryable } from '../db/db.service';
import { config } from '../config';
import { PUSH_SENDER, PushSender, SMS_SENDER, SmsSender, toIntl } from './senders';

/**
 * Messages go into the notifications outbox inside the same transaction as the change they
 * describe, so nothing is announced that didn't happen. The sender below delivers them
 * (SMS through Hubtel or mNotify, push through Firebase), retrying failures with back-off.
 */
@Injectable()
export class Notifications implements OnModuleInit, OnModuleDestroy {
  private log = new Logger('Messages');
  private timer?: NodeJS.Timeout;
  private soon?: NodeJS.Timeout;
  private running = false;

  constructor(private db: Db, @Inject(SMS_SENDER) readonly smsSender: SmsSender, @Inject(PUSH_SENDER) readonly pushSender: PushSender) {}

  onModuleInit() {
    this.log.log(`SMS via ${this.smsSender.name}, push via ${this.pushSender.name}`);
    if (config.exposeOtp) this.log.warn('EXPOSE_OTP=true: sign-in codes are returned by the API. Turn this off before real users sign in.');
    if (process.env.NODE_ENV !== 'test') this.timer = setInterval(() => this.flush().catch((e) => this.log.error(e)), 3000);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
  }

  /** Queues an SMS to a user (by id) or to a phone number. expiresInSec drops it if it can't go out in time (sign-in codes). */
  async sms(userId: string | null, message: string, phone?: string, c?: Queryable, expiresInSec?: number) {
    await this.db.query(
      `INSERT INTO notifications (user_id, channel, message, to_phone, expires_at)
       VALUES ($1,'sms',$2,$3, CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(secs => $4::int) END)`,
      [userId, message, phone ?? null, expiresInSec ?? null], c);
    this.kick();
  }

  /** Queues a push notification to every device the user has registered. */
  async push(userId: string, message: string, c?: Queryable, title = 'Tow It') {
    await this.db.query(`INSERT INTO notifications (user_id, channel, message, title) VALUES ($1,'push',$2,$3)`, [userId, message, title], c);
    this.kick();
  }

  /** Alert for the ops team: shown in the console and sent by SMS to OPS_ALERT_PHONES. */
  async ops(message: string, c?: Queryable) {
    this.log.warn(`OPS: ${message}`);
    await this.db.query(`INSERT INTO notifications (user_id, channel, message) VALUES (NULL,'ops',$1)`, [message], c);
    this.kick();
  }

  /** Sends soon rather than waiting for the next 3-second tick (gives the caller's transaction time to commit). */
  private kick() {
    if (process.env.NODE_ENV === 'test' || this.soon) return;
    this.soon = setTimeout(() => { this.soon = undefined; this.flush().catch((e) => this.log.error(e)); }, 250);
  }

  /** Delivers due messages. Returns how many were processed. Safe to run from several servers at once. */
  async flush(limit = 50): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      // Claim a batch by pushing its next attempt a minute ahead, so another worker skips it
      const batch = await this.db.query(
        `UPDATE notifications SET next_attempt_at = now() + interval '1 minute'
          WHERE id IN (SELECT id FROM notifications WHERE status='pending' AND next_attempt_at <= now()
                        ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING id, user_id, channel, message, title, to_phone, attempts, expires_at`, [limit]);
      for (const m of batch) await this.deliver(m);
      return batch.length;
    } finally {
      this.running = false;
    }
  }

  private async deliver(m: any) {
    try {
      if (m.expires_at && new Date(m.expires_at) < new Date()) return this.finish(m.id, 'skipped', 'expired before it could be sent');
      if (m.channel === 'sms') {
        const phone = m.to_phone ?? (await this.db.one(`SELECT phone FROM users WHERE id=$1`, [m.user_id]))?.phone;
        if (!phone) return this.finish(m.id, 'skipped', 'no phone number');
        await this.smsSender.send(toIntl(phone), m.message);
        return this.finish(m.id, 'sent');
      }
      if (m.channel === 'ops') {
        if (!config.opsAlertPhones.length) return this.finish(m.id, 'skipped', 'OPS_ALERT_PHONES not set; shown in the console only');
        for (const p of config.opsAlertPhones) await this.smsSender.send(toIntl(p), `Tow It ops: ${m.message}`);
        return this.finish(m.id, 'sent');
      }
      // push
      const devices = await this.db.query(`SELECT token FROM user_devices WHERE user_id=$1`, [m.user_id]);
      if (!devices.length) return this.finish(m.id, 'skipped', 'no registered device');
      let delivered = 0;
      for (const d of devices) {
        const r = await this.pushSender.send(d.token, m.title ?? 'Tow It', m.message);
        if (r === 'invalid') await this.db.query(`DELETE FROM user_devices WHERE token=$1`, [d.token]);
        else delivered++;
      }
      return this.finish(m.id, delivered ? 'sent' : 'skipped', delivered ? null : 'all device tokens were invalid');
    } catch (e) {
      const attempts = m.attempts + 1;
      const err = (e as Error).message.slice(0, 500);
      this.log.error(`message ${m.id} attempt ${attempts} failed: ${err}`);
      if (attempts >= config.messageMaxAttempts) {
        await this.db.query(`UPDATE notifications SET status='failed', attempts=$2, last_error=$3 WHERE id=$1`, [m.id, attempts, err]);
      } else {
        // back-off: 30 s, 60 s, 90 s, ...
        await this.db.query(
          `UPDATE notifications SET attempts=$2, last_error=$3, next_attempt_at = now() + make_interval(secs => $2 * 30) WHERE id=$1`,
          [m.id, attempts, err]);
      }
    }
  }

  private async finish(id: number, status: 'sent' | 'skipped', note: string | null = null) {
    await this.db.query(
      `UPDATE notifications SET status=$2, last_error=$3, sent_at = CASE WHEN $2='sent' THEN now() ELSE sent_at END WHERE id=$1`,
      [id, status, note]);
  }
}
