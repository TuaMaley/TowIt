import { BadRequestException } from '@nestjs/common';
import { ZodSchema } from 'zod';

/** Validates a request body with zod and returns typed data, or a 400 listing the problems. */
export function parse<T>(schema: ZodSchema<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw new BadRequestException({ message: 'Invalid request', issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
  }
  return r.data;
}

export const ghs = (pesewas: number) => `GHS ${(pesewas / 100).toFixed(2)}`;
