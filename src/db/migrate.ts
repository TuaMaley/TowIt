import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { config } from '../config';

export async function migrate(databaseUrl = config.databaseUrl) {
  const c = new Client({ connectionString: databaseUrl });
  await c.connect();
  try {
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    // Works from src/ (ts-node) and dist/src/ (compiled)
    const dir = [join(__dirname, '..', '..', 'db', 'migrations'), join(__dirname, '..', '..', '..', 'db', 'migrations')].find(existsSync)!;
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await c.query('BEGIN');
      await c.query(readFileSync(join(dir, f), 'utf8'));
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await c.query('COMMIT');
      console.log(`applied ${f}`);
    }
  } finally {
    await c.end();
  }
}

if (require.main === module) migrate().catch((e) => { console.error(e); process.exit(1); });
