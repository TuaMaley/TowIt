import { Client } from 'pg';
import { config } from '../config';

// Starting prices for the Accra-Tema zone, in pesewas. Light tow anchored on the
// ~GHS 600 per tow that Accra operators charge today; others still need local checks.
export const PRICE_BANDS: [string, string, number, number, number][] = [
  ['tow_light', 'accra', 40000, 1500, 50000],
  ['tow_suv', 'accra', 50000, 1800, 60000],
  ['jump_start', 'accra', 13000, 0, 13000],
  ['flat_tyre', 'accra', 12000, 0, 12000],
  ['fuel_delivery', 'accra', 10000, 0, 10000],
  ['lockout', 'accra', 18000, 0, 18000],
];

export async function seed(databaseUrl = config.databaseUrl) {
  const c = new Client({ connectionString: databaseUrl });
  await c.connect();
  try {
    for (const [s, z, call, km, min] of PRICE_BANDS) {
      await c.query(
        `INSERT INTO price_bands (service, zone, callout_fee, per_km, minimum) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (service, zone) DO UPDATE SET callout_fee=$3, per_km=$4, minimum=$5`,
        [s, z, call, km, min],
      );
    }
    const opsPhone = process.env.OPS_PHONE;
    if (opsPhone) {
      await c.query(`INSERT INTO users (phone, name, role) VALUES ($1,'Ops lead','ops') ON CONFLICT (phone) DO UPDATE SET role='ops'`, [opsPhone]);
    }
    console.log('seeded price bands' + (opsPhone ? ' and ops user' : ''));
  } finally {
    await c.end();
  }
}

if (require.main === module) seed().catch((e) => { console.error(e); process.exit(1); });
