import type { MiddlewareHandler } from 'hono';
import { createDb, type Database, type DbHandle } from '../db/client';
import type { WorkerEnv } from '../env';
import type { staffUsers, users } from '../db/schema';

export type CustomerUserRow = typeof users.$inferSelect;
export type StaffUserRow = typeof staffUsers.$inferSelect;

export interface AppVariables {
  requestId: string;
  dbHandle?: DbHandle;
  db?: Database;
  customer?: CustomerUserRow;
  customerTokenId?: number;
  staff?: StaffUserRow;
  staffTokenId?: number;
  clientIp: string;
  userAgent: string | null;
}

export function getClientIp(headers: Headers): string {
  return (
    headers.get('CF-Connecting-IP') ??
    headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ??
    '127.0.0.1'
  );
}

export function attachRequestContext(): MiddlewareHandler<{
  Bindings: WorkerEnv;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const requestId = c.req.header('X-Request-Id') ?? crypto.randomUUID();
    c.set('requestId', requestId);
    c.set('clientIp', getClientIp(c.req.raw.headers));
    c.set('userAgent', c.req.header('User-Agent') ?? null);
    c.header('X-Request-Id', requestId);

    const handle = createDb(c.env, 5);
    c.set('dbHandle', handle);
    c.set('db', handle.db);

    try {
      await next();
    } finally {
      await handle.close().catch(() => undefined);
    }
  };
}

export function getDb(c: { get: (k: 'db') => Database | undefined }): Database {
  const db = c.get('db');
  if (!db) {
    throw new Error('Request database handle was not initialized.');
  }
  return db;
}

export function getDbHandle(c: { get: (k: 'dbHandle') => DbHandle | undefined }): DbHandle {
  const handle = c.get('dbHandle');
  if (!handle) {
    throw new Error('Request DbHandle was not initialized.');
  }
  return handle;
}
