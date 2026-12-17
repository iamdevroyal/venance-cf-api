import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { BankAccountResolver } from '../../clients/paystack';
import { userPayoutAccounts, userProfiles } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { parseOrThrow422 } from '../../lib/validation';
import { requireCustomerActive, requireCustomerAuth } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import {
  evaluateKycNameMatch,
  PayoutAccountService,
  serializePayoutAccount,
} from './payoutService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createPayoutAccountRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireCustomerAuth, requireCustomerActive);

  router.get('/banks', async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const bankResolver = new BankAccountResolver(resolver, c.env, c.env.VENANCE_CACHE);
    return c.json(await bankResolver.listNigerianBanks());
  });

  router.get('/resolve', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const input = parseOrThrow422(
      z.object({
        bank_code: z.string().trim().min(1).max(16),
        account_number: z.string().regex(/^\d{10}$/, 'Account number must be 10 digits.'),
      }),
      {
        bank_code: c.req.query('bank_code') ?? '',
        account_number: c.req.query('account_number') ?? '',
      },
    );

    const resolver = await SettingsResolver.load(db, c.env);
    const bankResolver = new BankAccountResolver(resolver, c.env, c.env.VENANCE_CACHE);
    const preview = await bankResolver.resolveAccountPreview(input.bank_code, input.account_number);

    let kycNameMatched: boolean | null = null;
    let matchScore: number | null = null;

    if (preview.resolved && preview.account_name) {
      const [profile] = await db
        .select()
        .from(userProfiles)
        .where(eq(userProfiles.userId, user.id))
        .limit(1);
      if (profile) {
        const match = evaluateKycNameMatch(profile, preview.account_name);
        kycNameMatched = match.matched;
        matchScore = match.score;
      }
    }

    return c.json({
      resolved: preview.resolved,
      account_name: preview.account_name,
      bank_code: input.bank_code.trim(),
      account_number: input.account_number.trim(),
      kyc_name_matched: kycNameMatched,
      kyc_name_match_score: matchScore,
      source: preview.source,
      message: preview.message,
    });
  });

  router.get('/', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const accounts = await db
      .select()
      .from(userPayoutAccounts)
      .where(and(eq(userPayoutAccounts.userId, user.id), eq(userPayoutAccounts.isActive, true)));

    return c.json({ payout_accounts: accounts.map(serializePayoutAccount) });
  });

  router.post('/', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const input = parseOrThrow422(
      z.object({
        bank_code: z.string().trim().min(1).max(16),
        bank_name: z.string().trim().min(1).max(100),
        account_number: z.string().regex(/^\d{10}$/, 'Account number must be 10 digits.'),
        account_name: z.string().trim().max(160).optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const resolver = await SettingsResolver.load(db, c.env);
    const bankResolver = new BankAccountResolver(resolver, c.env, c.env.VENANCE_CACHE);
    const service = new PayoutAccountService(db, bankResolver);

    const account = await service.register(
      user,
      input.bank_code,
      input.bank_name,
      input.account_number,
      input.account_name ?? null,
      { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
    );

    return c.json({ payout_account: serializePayoutAccount(account) }, 201);
  });

  return router;
}
