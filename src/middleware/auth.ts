import { and, eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import type { Database } from '../db/client';
import { personalAccessTokens, staffUsers, users } from '../db/schema';
import type { WorkerEnv } from '../env';
import { constantTimeEqual, randomHex, sha256Hex } from '../lib/crypto';
import {
  canCustomerTransact,
  CUSTOMER_TOKENABLE_TYPE,
  STAFF_TOKENABLE_TYPE,
  type StaffRole,
} from '../domains/identity/constants';
import { getDb, type AppVariables } from './context';

export async function createPersonalAccessToken(
  db: Database,
  tokenableType: string,
  tokenableId: number,
  name: string,
  abilities: string[],
  expiresAt: Date | null = null,
): Promise<string> {
  const plain = randomHex(20);
  const hashed = await sha256Hex(plain);
  const now = new Date();

  const [created] = await db
    .insert(personalAccessTokens)
    .values({
      tokenableType,
      tokenableId,
      name,
      token: hashed,
      abilities: JSON.stringify(abilities),
      expiresAt,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: personalAccessTokens.id });

  if (!created) {
    throw new Error('Failed to persist personal access token.');
  }

  return `${created.id}|${plain}`;
}

export async function revokeTokenById(db: Database, tokenId: number): Promise<void> {
  await db.delete(personalAccessTokens).where(eq(personalAccessTokens.id, tokenId));
}

export async function revokeAllTokens(
  db: Database,
  tokenableType: string,
  tokenableId: number,
): Promise<void> {
  await db
    .delete(personalAccessTokens)
    .where(
      and(
        eq(personalAccessTokens.tokenableType, tokenableType),
        eq(personalAccessTokens.tokenableId, tokenableId),
      ),
    );
}

async function resolveTokenRecord(
  db: Database,
  bearerHeader: string | undefined,
  expectedTokenableType: string,
) {
  if (!bearerHeader || !bearerHeader.startsWith('Bearer ')) {
    return null;
  }

  const raw = bearerHeader.slice('Bearer '.length).trim();
  const pipeIndex = raw.indexOf('|');
  if (pipeIndex <= 0) {
    return null;
  }

  const idPart = raw.slice(0, pipeIndex);
  const plainPart = raw.slice(pipeIndex + 1);
  if (!/^\d+$/.test(idPart) || !plainPart) {
    return null;
  }

  const tokenId = Number.parseInt(idPart, 10);
  const expectedHash = await sha256Hex(plainPart);

  const [tokenRow] = await db
    .select()
    .from(personalAccessTokens)
    .where(
      and(
        eq(personalAccessTokens.id, tokenId),
        eq(personalAccessTokens.tokenableType, expectedTokenableType),
      ),
    )
    .limit(1);

  if (!tokenRow) {
    return null;
  }

  if (!constantTimeEqual(tokenRow.token, expectedHash)) {
    return null;
  }

  if (tokenRow.expiresAt && tokenRow.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  await db
    .update(personalAccessTokens)
    .set({ lastUsedAt: new Date(), updatedAt: new Date() })
    .where(eq(personalAccessTokens.id, tokenRow.id));

  return tokenRow;
}

export const requireCustomerAuth: MiddlewareHandler<{
  Bindings: WorkerEnv;
  Variables: AppVariables;
}> = async (c, next) => {
  const db = getDb(c);
  const tokenRow = await resolveTokenRecord(db, c.req.header('Authorization'), CUSTOMER_TOKENABLE_TYPE);

  if (!tokenRow) {
    return c.json({ message: 'Unauthenticated.' }, 401);
  }

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, tokenRow.tokenableId))
    .limit(1);

  if (!user) {
    return c.json({ message: 'Unauthenticated.' }, 401);
  }

  c.set('customer', user);
  c.set('customerTokenId', tokenRow.id);
  await next();
};

export const requireCustomerActive: MiddlewareHandler<{
  Bindings: WorkerEnv;
  Variables: AppVariables;
}> = async (c, next) => {
  const user = c.get('customer');
  if (!user) {
    return c.json({ message: 'Customer authentication required.' }, 401);
  }

  if (!canCustomerTransact(user.status)) {
    return c.json(
      {
        message: 'Account status does not permit this action.',
        account_status: user.status,
      },
      403,
    );
  }

  await next();
};

export const requireStaffAuth: MiddlewareHandler<{
  Bindings: WorkerEnv;
  Variables: AppVariables;
}> = async (c, next) => {
  const db = getDb(c);
  const tokenRow = await resolveTokenRecord(db, c.req.header('Authorization'), STAFF_TOKENABLE_TYPE);

  if (!tokenRow) {
    return c.json({ message: 'Staff authentication required.' }, 401);
  }

  const [staff] = await db
    .select()
    .from(staffUsers)
    .where(eq(staffUsers.id, tokenRow.tokenableId))
    .limit(1);

  if (!staff) {
    return c.json({ message: 'Staff authentication required.' }, 401);
  }

  if (!staff.isActive) {
    return c.json({ message: 'Staff account is disabled.' }, 403);
  }

  c.set('staff', staff);
  c.set('staffTokenId', tokenRow.id);
  await next();
};

export function requireStaffRoles(
  ...allowedRoles: StaffRole[]
): MiddlewareHandler<{
  Bindings: WorkerEnv;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const staff = c.get('staff');
    if (!staff) {
      return c.json({ message: 'Staff authentication required.' }, 403);
    }

    if (!staff.isActive) {
      return c.json({ message: 'Staff account is disabled.' }, 403);
    }

    if (allowedRoles.length > 0 && !allowedRoles.includes(staff.role as StaffRole)) {
      return c.json({ message: 'Insufficient staff role permissions.' }, 403);
    }

    await next();
  };
}
