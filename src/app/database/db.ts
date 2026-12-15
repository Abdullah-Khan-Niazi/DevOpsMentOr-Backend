import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { env } from '../config';
import { logger } from '../../shared/logger';
import { dbMetrics, instrumentMysqlPool, isObservabilityActive } from '../../shared/observability';
import * as schema from './schema';

const globalForDb = globalThis as unknown as {
  pool?: mysql.Pool;
};

// Aiven/MySQL often require TLS. mysql2 ignores the `ssl-mode` query param in
// the URI, so enable SSL explicitly and, when a CA is provided, verify it.
const dbUrl = new URL(env.DATABASE_URL);
const sslMode = dbUrl.searchParams.get('ssl-mode');
const useSsl = sslMode !== null && sslMode.toUpperCase() !== 'DISABLED';
dbUrl.searchParams.delete('ssl-mode');

// All TIMESTAMP columns are read by drizzle as UTC, so every session must run in UTC. Without
// this a MySQL server on a non-UTC host clock (NOW()/defaultNow() in local time) makes every
// stored time read back shifted by the host's UTC offset (e.g. +5h on a Pakistan-time host).
const poolConfig: mysql.PoolOptions = { uri: dbUrl.toString(), timezone: 'Z' };
if (useSsl) {
  const rawCa = env.DB_SSL_CA;
  const ca =
    rawCa && rawCa.includes('-----BEGIN CERTIFICATE-----')
      ? rawCa
      : rawCa
        ? readFileSync(rawCa, 'utf8')
        : undefined;
  if (!ca) {
    // Never silently downgrade to rejectUnauthorized=false: that accepts any
    // certificate and turns TLS into an unauthenticated channel.
    throw new Error(
      'DATABASE_URL enables ssl-mode but DB_SSL_CA is not configured. Provide the CA certificate ' +
        '(PEM contents or a file path) so the database TLS connection can be verified.',
    );
  }
  poolConfig.ssl = { rejectUnauthorized: true, ca };
}

export const pool = globalForDb.pool ?? mysql.createPool(poolConfig);

if (env.NODE_ENV !== 'production') {
  globalForDb.pool = pool;
}

(
  pool as unknown as {
    pool: { on: (event: 'connection', cb: (c: { query: (sql: string) => void }) => void) => void };
  }
).pool.on('connection', (connection) => {
  connection.query("SET time_zone = '+00:00'");
});

// Times every query (pool + transaction connections) for the observability
// dashboard; recording is a no-op until the server starts the flusher.
instrumentMysqlPool(pool, () => (isObservabilityActive() ? dbMetrics : null));

export const db = drizzle(pool, { schema, mode: 'default' });

export async function connectDatabase(): Promise<void> {
  const client = await pool.getConnection();
  client.release();
  logger.info('Database connected.');
}

export async function disconnectDatabase(): Promise<void> {
  await pool.end();
  logger.info('Database disconnected.');
}
