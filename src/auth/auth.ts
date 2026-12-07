import {
  CanActivate, Controller, createParamDecorator, ExecutionContext, ForbiddenException, Injectable,
  Post, Body, SetMetadata, UnauthorizedException, HttpCode, HttpException, HttpStatus,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, randomInt } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config';
import { Db } from '../db/db.service';
import { parse } from '../common/http';
import { Notifications } from '../notifications/notifications.service';

export type Role = 'motorist' | 'provider' | 'ops';
export interface AuthUser { id: string; role: Role; phone: string }

export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);
export const Public = () => SetMetadata('public', true);
export const CurrentUser = createParamDecorator((_d, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().user as AuthUser);

export function signToken(u: AuthUser): string {
  return jwt.sign({ sub: u.id, role: u.role, phone: u.phone }, config.jwtSecret, { expiresIn: '30d' });
}

/** Global guard: every route needs a valid Bearer token unless marked @Public(); @Roles() narrows it further. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const target = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>('public', target)) return true;
    const req = ctx.switchToHttp().getRequest();
    const h: string = req.headers.authorization ?? '';
    if (!h.startsWith('Bearer ')) throw new UnauthorizedException('Missing token');
    try {
      const p = jwt.verify(h.slice(7), config.jwtSecret) as any;
      req.user = { id: p.sub, role: p.role, phone: p.phone } as AuthUser;
    } catch {
      throw new UnauthorizedException('Invalid token');
    }
    const roles = this.reflector.getAllAndOverride<Role[]>('roles', target);
    if (roles && !roles.includes(req.user.role)) throw new ForbiddenException('Not allowed for this role');
    return true;
  }
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const Phone = z.string().regex(/^0\d{9}$/, 'Ghana mobile number, 10 digits starting with 0');

@Controller('v1/auth')
export class AuthController {
  constructor(private db: Db, private notify: Notifications) {}

  /** Sends a 6-digit code by SMS. */
  @Public() @Post('otp/request') @HttpCode(200)
  async request(@Body() body: unknown) {
    const { phone } = parse(z.object({ phone: Phone }), body);
    // One code per minute per number: each SMS costs money and floods are a common abuse
    const recent = await this.db.one(`SELECT 1 FROM otp_codes WHERE phone=$1 AND expires_at > now() + interval '4 minutes'`, [phone]);
    if (recent) throw new HttpException('Wait a minute before asking for another code', HttpStatus.TOO_MANY_REQUESTS);
    const code = String(randomInt(100000, 1000000));
    await this.db.query(
      `INSERT INTO otp_codes (phone, code_hash, expires_at, attempts) VALUES ($1,$2, now() + interval '5 minutes', 0)
       ON CONFLICT (phone) DO UPDATE SET code_hash=$2, expires_at=now() + interval '5 minutes', attempts=0`,
      [phone, hash(phone + code)],
    );
    await this.notify.sms(null, `Your Tow It code is ${code}. It expires in 5 minutes. Do not share it.`, phone, undefined, 300);
    return config.exposeOtp ? { sent: true, devCode: code } : { sent: true };
  }

  /** Checks the code and returns a token. New numbers become motorist accounts. */
  @Public() @Post('otp/verify') @HttpCode(200)
  async verify(@Body() body: unknown) {
    const { phone, code, name } = parse(z.object({ phone: Phone, code: z.string().length(6), name: z.string().max(80).optional() }), body);
    const row = await this.db.one('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone=$1 RETURNING code_hash, expires_at, attempts', [phone]);
    if (!row || row.attempts > 5 || new Date(row.expires_at) < new Date() || row.code_hash !== hash(phone + code)) {
      throw new UnauthorizedException('Wrong or expired code');
    }
    await this.db.query('DELETE FROM otp_codes WHERE phone=$1', [phone]);
    const user = await this.db.one(
      `INSERT INTO users (phone, name) VALUES ($1,$2) ON CONFLICT (phone) DO UPDATE SET name = COALESCE(users.name, EXCLUDED.name)
       RETURNING id, role, phone, name`,
      [phone, name ?? null],
    );
    return { token: signToken(user), user };
  }
}
