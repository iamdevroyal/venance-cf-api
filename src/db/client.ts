import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import type { WorkerEnv } from '../env';

export type Database = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  db: Database;
  sql: postgres.Sql;
  close: () => Promise<void>;
}

export function resolveConnectionString(env: WorkerEnv): string {
  const url = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!url) {
    throw new Error('Database connection missing: bind HYPERDRIVE or set DATABASE_URL.');
  }
  return url;
}

/**
 * Create a per-request or per-script PostgreSQL client configured for Cloudflare Hyperdrive.
 * Prepared statements are disabled to remain compatible with Hyperdrive / PgBouncer transaction pooling.
 */
export function createDb(env: WorkerEnv, maxConnections = 5): DbHandle {
  const connectionString = resolveConnectionString(env);
  const sql = postgres(connectionString, {
    prepare: false,
    max: maxConnections,
    idle_timeout: 20,
    connect_timeout: 10,
  });

  const db = drizzle(sql, { schema });

  return {
    db,
    sql,
    close: async () => {
      await sql.end({ timeout: 5 });
    },
  };
}

export async function withTransaction<T>(
  sql: postgres.Sql,
  callback: (txDb: Database, txSql: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  return sql.begin(async (txSql) => {
    const txDb = drizzle(txSql as unknown as postgres.Sql, { schema });
    return callback(txDb, txSql);
  }) as Promise<T>;
}
