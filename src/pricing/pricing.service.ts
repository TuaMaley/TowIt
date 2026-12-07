import { BadRequestException, Injectable } from '@nestjs/common';
import { Db } from '../db/db.service';
import { roadKm, zoneFor } from '../common/geo';
import { config } from '../config';

export const TOW_SERVICES = ['tow_light', 'tow_suv'] as const;
export const isTow = (s: string) => (TOW_SERVICES as readonly string[]).includes(s);

export interface Quote {
  service: string; zone: string; amount: number; distanceKm: number | null;
  breakdown: { calloutFee: number; distanceFee: number; minimumApplied: boolean };
  providerEarning: number;
}

@Injectable()
export class Pricing {
  constructor(private db: Db) {}

  /** Fixed quote: call-out fee, plus per-km from pickup to drop-off for tows, never below the minimum. */
  async quote(service: string, pickup: { lat: number; lng: number }, dropoff?: { lat: number; lng: number }): Promise<Quote> {
    const zone = zoneFor(pickup.lat, pickup.lng);
    const band = await this.db.one('SELECT * FROM price_bands WHERE service=$1 AND zone=$2', [service, zone]);
    if (!band) throw new BadRequestException(`No price set for ${service} in ${zone}`);
    if (isTow(service) && !dropoff) throw new BadRequestException('A tow needs a drop-off location');
    const km = isTow(service) && dropoff ? Math.round(roadKm(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng) * 10) / 10 : null;
    const distanceFee = km ? Math.round(km * band.per_km) : 0;
    const raw = band.callout_fee + distanceFee;
    // Round up to the next whole cedi so prices read cleanly
    const amount = Math.ceil(Math.max(raw, band.minimum) / 100) * 100;
    return {
      service, zone, amount, distanceKm: km,
      breakdown: { calloutFee: band.callout_fee, distanceFee, minimumApplied: band.minimum > raw },
      providerEarning: providerShare(amount),
    };
  }
}

export const platformFee = (gross: number) => Math.round((gross * config.platformFeePercent) / 100);
export const providerShare = (gross: number) => gross - platformFee(gross);

/** Which equipment can do which service. */
export const CAPABLE: Record<string, string[]> = {
  tow_light: ['flatbed', 'wheel_lift'],
  tow_suv: ['flatbed'],
  jump_start: ['mechanic'],
  flat_tyre: ['mechanic'],
  lockout: ['mechanic'],
  fuel_delivery: ['fuel_runner', 'mechanic'],
};
