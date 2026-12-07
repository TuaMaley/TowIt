import { Logger } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { config } from '../config';

/** 0244123456 -> 233244123456 (the international form SMS gateways expect). */
export function toIntl(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (d.startsWith('233')) return d;
  if (d.startsWith('0')) return '233' + d.slice(1);
  return d;
}

export interface SmsSender {
  readonly name: string;
  /** Sends one SMS. Throws with a readable message if the gateway refuses it. */
  send(phoneIntl: string, text: string): Promise<void>;
}

export interface PushSender {
  readonly name: string;
  /** Returns 'invalid' when the device token is no longer registered, so it can be removed. */
  send(token: string, title: string, body: string): Promise<'ok' | 'invalid'>;
}

async function readBody(r: Response) {
  const t = await r.text();
  try { return JSON.parse(t); } catch { return t; }
}

/** Development: prints messages instead of sending them, and keeps them for tests. */
export class LogSms implements SmsSender {
  readonly name = 'log';
  readonly sent: { to: string; text: string }[] = [];
  /** Tests set this to make the next sends fail. */
  failNext = 0;
  private log = new Logger('SMS');
  async send(to: string, text: string) {
    if (this.failNext > 0) { this.failNext--; throw new Error('simulated gateway failure'); }
    this.sent.push({ to, text });
    this.log.log(`to ${to}: ${text}`);
  }
}

/** Hubtel quick-send: GET https://smsc.hubtel.com/v1/messages/send with client id/secret as query parameters. */
export class HubtelSms implements SmsSender {
  readonly name = 'hubtel';
  async send(to: string, text: string) {
    const q = new URLSearchParams({
      clientid: config.hubtelClientId, clientsecret: config.hubtelClientSecret,
      from: config.smsSenderId, to, content: text,
    });
    const r = await fetch(`https://smsc.hubtel.com/v1/messages/send?${q}`);
    if (!r.ok) throw new Error(`Hubtel ${r.status}: ${JSON.stringify(await readBody(r)).slice(0, 300)}`);
  }
}

/** mNotify quick SMS: POST https://api.mnotify.com/api/sms/quick?key=API_KEY */
export class MnotifySms implements SmsSender {
  readonly name = 'mnotify';
  async send(to: string, text: string) {
    const r = await fetch(`https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(config.mnotifyApiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ recipient: [to], sender: config.smsSenderId, message: text, is_schedule: false, schedule_date: '' }),
    });
    const body: any = await readBody(r);
    if (!r.ok || (body && typeof body === 'object' && body.status && body.status !== 'success')) {
      throw new Error(`mNotify ${r.status}: ${JSON.stringify(body).slice(0, 300)}`);
    }
  }
}

/** Development push: prints and records. */
export class LogPush implements PushSender {
  readonly name = 'log';
  readonly sent: { token: string; title: string; body: string }[] = [];
  invalidTokens = new Set<string>();
  async send(token: string, title: string, body: string) {
    if (this.invalidTokens.has(token)) return 'invalid' as const;
    this.sent.push({ token, title, body });
    return 'ok' as const;
  }
}

/**
 * Firebase Cloud Messaging HTTP v1. Signs a short-lived JWT with the service account's
 * private key, swaps it for an access token (cached ~55 min), then posts each message.
 */
export class FcmPush implements PushSender {
  readonly name = 'fcm';
  private sa: { project_id: string; client_email: string; private_key: string };
  private token?: { value: string; expires: number };

  constructor(serviceAccountJson: string) {
    this.sa = JSON.parse(serviceAccountJson);
    if (!this.sa.project_id || !this.sa.client_email || !this.sa.private_key) throw new Error('FCM_SERVICE_ACCOUNT is missing fields');
  }

  private async accessToken() {
    if (this.token && this.token.expires > Date.now()) return this.token.value;
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign(
      { iss: this.sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 },
      this.sa.private_key, { algorithm: 'RS256' },
    );
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    const b: any = await readBody(r);
    if (!r.ok || !b.access_token) throw new Error(`Google token ${r.status}: ${JSON.stringify(b).slice(0, 200)}`);
    this.token = { value: b.access_token, expires: Date.now() + 55 * 60 * 1000 };
    return this.token.value;
  }

  async send(token: string, title: string, body: string) {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${this.sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await this.accessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, notification: { title, body }, android: { priority: 'high' } } }),
    });
    if (r.ok) return 'ok' as const;
    const b: any = await readBody(r);
    const code = JSON.stringify(b);
    if (r.status === 404 || code.includes('UNREGISTERED')) return 'invalid' as const;
    throw new Error(`FCM ${r.status}: ${code.slice(0, 300)}`);
  }
}

export const SMS_SENDER = 'SMS_SENDER';
export const PUSH_SENDER = 'PUSH_SENDER';

export function smsFactory(): SmsSender {
  if (config.smsProvider === 'hubtel') {
    if (!config.hubtelClientId || !config.hubtelClientSecret) throw new Error('SMS_PROVIDER=hubtel needs HUBTEL_CLIENT_ID and HUBTEL_CLIENT_SECRET');
    return new HubtelSms();
  }
  if (config.smsProvider === 'mnotify') {
    if (!config.mnotifyApiKey) throw new Error('SMS_PROVIDER=mnotify needs MNOTIFY_API_KEY');
    return new MnotifySms();
  }
  return new LogSms();
}

export function pushFactory(): PushSender {
  return config.fcmServiceAccount ? new FcmPush(config.fcmServiceAccount) : new LogPush();
}
