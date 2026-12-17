import { and, eq } from 'drizzle-orm';
import { BankAccountResolver } from '../../clients/paystack';
import type { Database } from '../../db/client';
import { paymentMethods, userPayoutAccounts, userProfiles } from '../../db/schema';
import { throwFieldError } from '../../lib/validation';
import type { CustomerUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { CUSTOMER_TOKENABLE_TYPE } from '../identity/constants';

export type UserProfileRow = typeof userProfiles.$inferSelect;
export type UserPayoutAccountRow = typeof userPayoutAccounts.$inferSelect;

function normalizeToken(token: string): string {
  return token.trim().toLowerCase().replace(/[^a-z]/g, '');
}

function tokenizeName(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function evaluateKycNameMatch(
  profile: { firstName: string; middleName: string | null; lastName: string },
  bankAccountName: string,
): { matched: boolean; score: number } {
  const first = normalizeToken(profile.firstName);
  const last = normalizeToken(profile.lastName);
  const middle = profile.middleName ? normalizeToken(profile.middleName) : null;

  const tokens = tokenizeName(bankAccountName);
  if (!first || !last || tokens.length === 0) {
    return { matched: false, score: 0 };
  }

  const hasFirst = tokens.includes(first);
  const hasLast = tokens.includes(last);
  const hasMiddle = Boolean(middle && tokens.includes(middle));

  if (hasFirst && hasLast) {
    return { matched: true, score: hasMiddle ? 100 : 90 };
  }

  const matchedCount = (hasFirst ? 1 : 0) + (hasLast ? 1 : 0) + (hasMiddle ? 1 : 0);
  const denom = middle ? 3 : 2;
  return { matched: false, score: Math.round((matchedCount / denom) * 100) };
}

export function serializePayoutAccount(row: UserPayoutAccountRow) {
  return {
    id: row.id,
    user_id: row.userId,
    payment_method_id: row.paymentMethodId,
    bank_code: row.bankCode,
    bank_name: row.bankName,
    account_number: row.accountNumber,
    account_name: row.accountName,
    kyc_name_match_score: row.kycNameMatchScore,
    kyc_name_matched: row.kycNameMatched,
    is_verified: row.isVerified,
    is_active: row.isActive,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export class PayoutAccountService {
  constructor(
    private readonly db: Database,
    private readonly bankResolver: BankAccountResolver,
  ) {}

  public async register(
    user: CustomerUserRow,
    bankCode: string,
    bankName: string,
    accountNumber: string,
    declaredAccountName: string | null,
    auditContext: { ipAddress: string; userAgent: string | null },
  ): Promise<UserPayoutAccountRow> {
    const [profile] = await this.db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, user.id))
      .limit(1);

    if (!profile) {
      throwFieldError(
        'account_name',
        'Complete your KYC profile name before adding a Nigerian payout bank account.',
      );
    }

    // External HTTP lookup happens strictly outside any DB transaction.
    const verifiedAccountName = await this.bankResolver.resolveAccountName(
      bankCode,
      accountNumber,
      declaredAccountName,
    );

    const match = evaluateKycNameMatch(profile, verifiedAccountName);
    if (!match.matched) {
      throwFieldError(
        'account_name',
        'Bank account holder name must match your verified KYC legal name (third-party accounts are not permitted).',
      );
    }

    const [method] = await this.db
      .select()
      .from(paymentMethods)
      .where(and(eq(paymentMethods.code, 'ngn_bank_transfer'), eq(paymentMethods.isActive, true)))
      .limit(1);

    if (!method) {
      throwFieldError('payment_method', 'NGN bank transfer payment method is not enabled.');
    }

    const now = new Date();
    const [account] = await this.db
      .insert(userPayoutAccounts)
      .values({
        userId: user.id,
        paymentMethodId: method.id,
        bankCode: bankCode.trim(),
        bankName: bankName.trim(),
        accountNumber: accountNumber.trim(),
        accountName: verifiedAccountName,
        kycNameMatchScore: match.score,
        kycNameMatched: true,
        isVerified: true,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!account) {
      throw new Error('Failed to create payout account.');
    }

    await recordAdminAudit(this.db, {
      actorType: CUSTOMER_TOKENABLE_TYPE,
      actorId: user.id,
      action: 'payout_account.registered',
      targetType: 'App\\Domains\\PaymentVerification\\Models\\UserPayoutAccount',
      targetId: account.id,
      afterState: {
        bank_code: account.bankCode,
        account_tail: account.accountNumber.slice(-4),
        kyc_name_match_score: account.kycNameMatchScore,
      },
      ipAddress: auditContext.ipAddress,
      userAgent: auditContext.userAgent,
    });

    return account;
  }
}
