
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '@shared/schema';
import { config } from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Try loading .env from current dir, then up the tree
if (!process.env.DATABASE_URL) {
  config();
}

if (!process.env.DATABASE_URL) {
  // Try root .env (3 levels up from apps/api/src/database/db.ts)
  const rootEnv = path.resolve(__dirname, '../../../../.env');
  if (fs.existsSync(rootEnv)) {
    config({ path: rootEnv });
  }
}

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL must be set');
}

// Hard cap: Supabase free tier allows 60 connections across ALL clients.
// With PM2 cluster + local dev, we must be very conservative.
const poolMax = Math.min(parseInt(process.env.DB_POOL_MAX || '2'), 5);

console.log(`🔌 DB Pool: max=${poolMax} connections (Supabase free tier safe)`);

// Times live in "timestamp without time zone" columns as UTC: the database session runs in UTC and drizzle
// reads and writes them as UTC. Plain pg queries used the server's local zone instead, which put times
// hours off wherever the server is not on UTC (e.g. a laptop in IST). Make them use UTC too.
pg.defaults.parseInputDatesAsUTC = true;
pg.types.setTypeParser(pg.types.builtins.TIMESTAMP, (value: string) =>
  /^\d{4}-\d{2}-\d{2}[ T]\d/.test(value) ? new Date(`${value.replace(" ", "T")}Z`) : (value as unknown as Date),
);

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: poolMax,
  idleTimeoutMillis: 10000,         // Release idle connections after 10s (was 30s)
  connectionTimeoutMillis: 10000,
});

// Add error listener to pool to catch and log connection issues
pool.on('error', (err) => {
  console.error('❌ PostgreSQL Pool Error:', err);
});

export const db = drizzle(pool, { schema });