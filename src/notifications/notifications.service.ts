import { Injectable, Logger } from '@nestjs/common';
import { Db, Queryable } from '../db/db.service';

/**
 * Writes messages to the notifications outbox. A separate worker sends them
 * (SMS through Hubtel or mNotify, push through FCM) so a slow gateway never blocks a request.
 */
@Injectable()
export class Notifications {
  private log = new Logger('Notifications');
  constructor(private db: Db) {}

  async sms(userId: string | null, message: string, phone?: string, c?: Queryable) {
    this.log.debug(`SMS ${phone ?? userId}: ${message}`);
    await this.db.query('INSERT INTO notifications (user_id, channel, message) VALUES ($1,$2,$3)', [userId, 'sms', phone ? `[${phone}] ${message}` : message], c);
  }
  async push(userId: string, message: string, c?: Queryable) {
    await this.db.query('INSERT INTO notifications (user_id, channel, message) VALUES ($1,$2,$3)', [userId, 'push', message], c);
  }
  /** Alert for the operations team (shown in the console). */
  async ops(message: string, c?: Queryable) {
    this.log.warn(`OPS: ${message}`);
    await this.db.query('INSERT INTO notifications (user_id, channel, message) VALUES (NULL,$1,$2)', ['ops', message], c);
  }
}
