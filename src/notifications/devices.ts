import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../db/db.service';
import { AuthUser, CurrentUser, Roles } from '../auth/auth';
import { parse } from '../common/http';

/** The apps register their Firebase token after sign-in so they can receive push notifications. */
@Controller('v1/devices')
export class DevicesController {
  constructor(private db: Db) {}

  @Post() @HttpCode(200)
  async register(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const b = parse(z.object({ token: z.string().min(20).max(4096), platform: z.enum(['android', 'ios', 'web']) }), body);
    // A token belongs to one phone; if someone else signs in on it, it moves to them
    await this.db.query(
      `INSERT INTO user_devices (token, user_id, platform) VALUES ($1,$2,$3)
       ON CONFLICT (token) DO UPDATE SET user_id=$2, platform=$3, last_seen_at=now()`, [b.token, u.id, b.platform]);
    return { registered: true };
  }

  /** Call on sign-out so the phone stops getting this user's notifications. */
  @Delete(':token') @HttpCode(200)
  async remove(@CurrentUser() u: AuthUser, @Param('token') token: string) {
    await this.db.query(`DELETE FROM user_devices WHERE token=$1 AND user_id=$2`, [token, u.id]);
    return { removed: true };
  }
}

/** Ops view of message delivery, to spot a gateway outage or an unfunded SMS account. */
@Roles('ops')
@Controller('v1/ops/messages')
export class OpsMessagesController {
  constructor(private db: Db) {}

  @Get()
  list(@Query('status') status?: string) {
    const s = status ? parse(z.enum(['pending', 'sent', 'failed', 'skipped']), status) : null;
    return this.db.query(
      `SELECT id, channel, user_id, to_phone, status, attempts, last_error,
              CASE WHEN message ~ 'code is [0-9]{6}' THEN regexp_replace(message, '[0-9]{6}', '******') ELSE message END AS message,
              created_at, sent_at
         FROM notifications WHERE ($1::text IS NULL OR status=$1) ORDER BY id DESC LIMIT 100`, [s]);
  }

  @Get('summary')
  summary() {
    return this.db.query(`SELECT channel, status, count(*)::int AS count FROM notifications
                           WHERE created_at > now() - interval '24 hours' GROUP BY 1,2 ORDER BY 1,2`);
  }
}
