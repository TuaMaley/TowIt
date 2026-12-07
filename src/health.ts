import { Controller, Get } from '@nestjs/common';
import { Public } from './auth/auth';
import { Db } from './db/db.service';

@Controller()
export class HealthController {
  constructor(private db: Db) {}
  @Public() @Get('health')
  async health() {
    await this.db.query('SELECT 1');
    return { ok: true };
  }
}
