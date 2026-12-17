import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { isTable } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../src/db/schema';

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }

  const laravelEnvPath = resolve(process.cwd(), '../api/.env');
  if (existsSync(laravelEnvPath)) {
    const content = readFileSync(laravelEnvPath, 'utf8');
    const vars: Record<string, string> = {};
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      vars[k] = v;
    }

    if (vars.DB_CONNECTION === 'pgsql' && vars.DB_DATABASE) {
      const host = vars.DB_HOST || '127.0.0.1';
      const port = vars.DB_PORT || '5432';
      const user = encodeURIComponent(vars.DB_USERNAME || 'postgres');
      const pass = encodeURIComponent(vars.DB_PASSWORD || '');
      const auth = pass ? `${user}:${pass}` : user;
      return `postgres://${auth}@${host}:${port}/${vars.DB_DATABASE}`;
    }
  }

  return 'postgres://postgres@127.0.0.1:5432/venance_api';
}

async function main(): Promise<void> {
  const dbUrl = resolveDatabaseUrl();
  const sql = postgres(dbUrl, { prepare: false, max: 1 });

  try {
    const dbColumns = await sql<{ table_name: string; column_name: string; data_type: string }[]>`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position
    `;

    const pgTables = new Map<string, Map<string, string>>();
    for (const row of dbColumns) {
      let cols = pgTables.get(row.table_name);
      if (!cols) {
        cols = new Map();
        pgTables.set(row.table_name, cols);
      }
      cols.set(row.column_name, row.data_type);
    }

    const drizzleTables = new Map<string, Set<string>>();
    for (const exported of Object.values(schema)) {
      if (isTable(exported)) {
        const cfg = getTableConfig(exported as PgTable);
        drizzleTables.set(
          cfg.name,
          new Set(cfg.columns.map((col) => col.name)),
        );
      }
    }

    const ignoredTables = new Set(['migrations']);
    const diffs: string[] = [];

    for (const [tableName, pgCols] of pgTables.entries()) {
      if (ignoredTables.has(tableName)) continue;
      const drCols = drizzleTables.get(tableName);
      if (!drCols) {
        diffs.push(`MISSING_IN_DRIZZLE: table "${tableName}" exists in PostgreSQL`);
        continue;
      }

      for (const colName of pgCols.keys()) {
        if (!drCols.has(colName)) {
          diffs.push(`MISSING_COLUMN_IN_DRIZZLE: ${tableName}.${colName}`);
        }
      }
      for (const colName of drCols) {
        if (!pgCols.has(colName)) {
          diffs.push(`EXTRA_COLUMN_IN_DRIZZLE: ${tableName}.${colName}`);
        }
      }
    }

    for (const tableName of drizzleTables.keys()) {
      if (!pgTables.has(tableName)) {
        diffs.push(`EXTRA_TABLE_IN_DRIZZLE: "${tableName}" not found in PostgreSQL`);
      }
    }

    console.log(
      `Schema parity check: Postgres public tables=${pgTables.size} (excluding migrations: ${pgTables.size - (pgTables.has('migrations') ? 1 : 0)}), Drizzle tables=${drizzleTables.size}, diffs=${diffs.length}`,
    );

    if (diffs.length > 0) {
      for (const d of diffs) {
        console.error(` - ${d}`);
      }
      process.exitCode = 1;
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

void main();
