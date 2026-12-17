import type { KVNamespace } from '@cloudflare/workers-types';
import type { SettingsResolver } from '../catalog/settingsCatalog';
import type { WorkerEnv } from '../env';
import { constantTimeEqual, hmacHex, randomHex } from '../lib/crypto';
import { AppHttpError, throwFieldError } from '../lib/validation';
import type { FetchLike } from './verychainRpc';

export interface NigerianBank {
  code: string;
  name: string;
  slug: string | null;
  type: string | null;
}

export interface BankResolvePreview {
  resolved: boolean;
  account_name: string | null;
  source: string;
  message: string | null;
}

export interface PaymentInitResult {
  reference: string;
  authorization_url: string;
  access_code: string;
  provider: 'sandbox' | 'paystack';
}

export interface PaymentVerifyResult {
  verified: boolean;
  reference: string;
  amount_kobo: number;
  currency: string;
  status: string;
  raw_payload: Record<string, unknown>;
}

export interface TransferPayoutResult {
  initiated: boolean;
  reference: string;
  transfer_code: string;
  status: string;
  raw_payload: Record<string, unknown>;
}

const FALLBACK_BANKS: NigerianBank[] = [
  { code: '044', name: 'Access Bank', slug: 'access-bank', type: 'nuban' },
  { code: '050', name: 'Ecobank Nigeria', slug: 'ecobank-nigeria', type: 'nuban' },
  { code: '070', name: 'Fidelity Bank', slug: 'fidelity-bank', type: 'nuban' },
  { code: '011', name: 'First Bank of Nigeria', slug: 'first-bank-of-nigeria', type: 'nuban' },
  { code: '214', name: 'First City Monument Bank', slug: 'fcmb', type: 'nuban' },
  { code: '058', name: 'Guaranty Trust Bank', slug: 'guaranty-trust-bank', type: 'nuban' },
  { code: '50211', name: 'Kuda Bank', slug: 'kuda-bank', type: 'nuban' },
  { code: '999992', name: 'OPay Digital Services Limited (OPay)', slug: 'paycom', type: 'nuban' },
  { code: '999991', name: 'PalmPay', slug: 'palmpay', type: 'nuban' },
  { code: '033', name: 'United Bank For Africa', slug: 'united-bank-for-africa', type: 'nuban' },
  { code: '035', name: 'Wema Bank', slug: 'wema-bank', type: 'nuban' },
  { code: '057', name: 'Zenith Bank', slug: 'zenith-bank', type: 'nuban' },
];

export class BankAccountResolver {
  constructor(
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
    private readonly kv?: KVNamespace,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
  ) {}

  public async resolveAccountName(
    bankCode: string,
    accountNumber: string,
    declaredName?: string | null,
  ): Promise<string> {
    const driver = this.resolver.string('payment_bank_resolver_driver', 'local').toLowerCase();
    const secret = (await this.resolver.secret('paystack_secret_key', '')).trim();
    const isTest = (this.env.APP_ENV ?? 'local').toLowerCase() === 'test';
    const isProd = (this.env.APP_ENV ?? 'local').toLowerCase() === 'production';

    if (driver === 'paystack' || (secret !== '' && !isTest)) {
      if (!secret) {
        throwFieldError('account_number', 'Bank verification provider is not configured.');
      }

      const baseUrl = this.resolver
        .string('paystack_base_url', 'https://api.paystack.co')
        .replace(/\/+$/, '');
      const url = new URL(`${baseUrl}/bank/resolve`);
      url.searchParams.set('account_number', accountNumber);
      url.searchParams.set('bank_code', bankCode);

      const response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8_000),
      });

      const body = (await response.json().catch(() => ({}))) as {
        status?: boolean;
        message?: string;
        data?: { account_name?: string };
      };

      if (!response.ok || body.status !== true) {
        throwFieldError(
          'account_number',
          body.message ?? 'Unable to verify Nigerian bank account details with bank resolver.',
        );
      }

      const resolved = String(body.data?.account_name ?? '').trim();
      if (!resolved) {
        throwFieldError('account_number', 'Bank resolver returned an empty account name.');
      }

      return resolved;
    }

    if (isProd) {
      throwFieldError(
        'account_number',
        'A verified NIBSS/payment-partner bank account resolver is required in production.',
      );
    }

    if (!declaredName || declaredName.trim() === '') {
      throwFieldError('account_name', 'Account name is required in local development mode.');
    }

    return declaredName.trim();
  }

  public async listNigerianBanks(): Promise<{ banks: NigerianBank[]; source: string }> {
    const cacheKey = 'venance:paystack:ngn_banks:v1';
    if (this.kv) {
      const cached = (await this.kv.get(cacheKey, 'json').catch(() => null)) as {
        banks?: NigerianBank[];
        source?: string;
      } | null;
      if (cached && Array.isArray(cached.banks) && cached.banks.length > 0) {
        return { banks: cached.banks, source: cached.source ?? 'paystack' };
      }
    }

    if ((this.env.APP_ENV ?? 'local').toLowerCase() === 'test') {
      return { banks: FALLBACK_BANKS, source: 'testing_fallback' };
    }

    const baseUrl = this.resolver
      .string('paystack_base_url', 'https://api.paystack.co')
      .replace(/\/+$/, '');
    const secret = (await this.resolver.secret('paystack_secret_key', '')).trim();

    try {
      const url = new URL(`${baseUrl}/bank`);
      url.searchParams.set('country', 'nigeria');
      url.searchParams.set('perPage', '100');
      url.searchParams.set('use_cursor', 'false');

      const headers: Record<string, string> = { Accept: 'application/json' };
      if (secret) {
        headers.Authorization = `Bearer ${secret}`;
      }

      const response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8_000),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        status?: boolean;
        data?: Array<Record<string, unknown>>;
      };

      if (response.ok && payload.status === true && Array.isArray(payload.data)) {
        const seen = new Set<string>();
        const banks: NigerianBank[] = [];

        for (const row of payload.data) {
          if (row.active === false || row.is_deleted === true) continue;
          const code = String(row.code ?? '').trim();
          const name = String(row.name ?? '').trim();
          if (!code || !name || seen.has(code)) continue;
          seen.add(code);
          banks.push({
            code,
            name,
            slug: typeof row.slug === 'string' ? row.slug : null,
            type: typeof row.type === 'string' ? row.type : null,
          });
        }

        if (banks.length > 0) {
          banks.sort((a, b) => a.name.localeCompare(b.name));
          const result = { banks, source: 'paystack' };
          if (this.kv) {
            await this.kv
              .put(cacheKey, JSON.stringify(result), { expirationTtl: 6 * 3600 })
              .catch(() => undefined);
          }
          return result;
        }
      }
    } catch {
      // Fallback cleanly if Paystack directory is temporarily unreachable.
    }

    return { banks: FALLBACK_BANKS, source: 'fallback' };
  }

  public async resolveAccountPreview(
    bankCode: string,
    accountNumber: string,
  ): Promise<BankResolvePreview> {
    const cleanBank = bankCode.trim();
    const cleanAcct = accountNumber.trim();
    const secret = (await this.resolver.secret('paystack_secret_key', '')).trim();

    if (!secret) {
      return {
        resolved: false,
        account_name: null,
        source: 'manual',
        message: 'Enter your legal account holder name matching your KYC profile.',
      };
    }

    const baseUrl = this.resolver
      .string('paystack_base_url', 'https://api.paystack.co')
      .replace(/\/+$/, '');
    const url = new URL(`${baseUrl}/bank/resolve`);
    url.searchParams.set('account_number', cleanAcct);
    url.searchParams.set('bank_code', cleanBank);

    let response: Response;
    try {
      response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return {
        resolved: false,
        account_name: null,
        source: 'unavailable',
        message:
          'Automatic bank name lookup is temporarily unreachable. Enter your legal account name manually.',
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        resolved: false,
        account_name: null,
        source: 'unavailable',
        message:
          'Bank verification service credentials need attention. Enter your legal account name manually.',
      };
    }

    const payload = (await response.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { account_name?: string };
    };

    if (!response.ok || payload.status !== true) {
      throwFieldError(
        'account_number',
        payload.message ?? 'Could not resolve this 10-digit account number for the selected bank.',
      );
    }

    const resolvedName = String(payload.data?.account_name ?? '').trim();
    if (!resolvedName) {
      throwFieldError('account_number', 'Bank lookup returned an empty account holder name.');
    }

    return {
      resolved: true,
      account_name: resolvedName,
      source: 'paystack',
      message: null,
    };
  }
}

export class PaystackPaymentGateway {
  constructor(
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
  ) {}

  public async initializeTransaction(
    email: string,
    amountKobo: number,
    reference: string,
    metadata: Record<string, unknown> = {},
  ): Promise<PaymentInitResult> {
    const driver = this.resolveDriver();
    if (driver === 'sandbox') {
      return {
        reference,
        authorization_url: `https://checkout.paystack.com/sandbox/${reference}`,
        access_code: `SBX_${randomHex(5).toUpperCase()}`,
        provider: 'sandbox',
      };
    }

    const secret = await this.requireSecretKey();
    const baseUrl = this.resolver
      .string('paystack_base_url', 'https://api.paystack.co')
      .replace(/\/+$/, '');

    const response = await this.fetchFn(`${baseUrl}/transaction/initialize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email,
        amount: amountKobo,
        currency: 'NGN',
        reference,
        metadata,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const body = (await response.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { reference?: string; authorization_url?: string; access_code?: string };
    };

    if (!response.ok || body.status !== true) {
      throwFieldError(
        'payment',
        `Unable to initialize Paystack NGN checkout: ${body.message ?? response.status}`,
      );
    }

    return {
      reference: String(body.data?.reference ?? reference),
      authorization_url: String(body.data?.authorization_url ?? ''),
      access_code: String(body.data?.access_code ?? ''),
      provider: 'paystack',
    };
  }

  public async verifyTransaction(reference: string): Promise<PaymentVerifyResult> {
    const cleanRef = reference.trim();
    if (!cleanRef) {
      throwFieldError(
        'payment_reference',
        'Payment reference is required for NGN gateway verification.',
      );
    }

    const driver = this.resolveDriver();
    if (driver === 'sandbox') {
      return {
        verified: true,
        reference: cleanRef,
        amount_kobo: 0,
        currency: 'NGN',
        status: 'success',
        raw_payload: { mode: 'sandbox', reference: cleanRef },
      };
    }

    const secret = await this.requireSecretKey();
    const baseUrl = this.resolver
      .string('paystack_base_url', 'https://api.paystack.co')
      .replace(/\/+$/, '');

    const response = await this.fetchFn(
      `${baseUrl}/transaction/verify/${encodeURIComponent(cleanRef)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      },
    );

    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || body.status !== true) {
      return {
        verified: false,
        reference: cleanRef,
        amount_kobo: 0,
        currency: 'NGN',
        status: 'failed',
        raw_payload: body,
      };
    }

    const data =
      body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : {};
    const txStatus = String(data.status ?? '').toLowerCase();
    const currency = String(data.currency ?? '').toUpperCase();
    const amountKobo = Number(data.amount ?? 0);

    return {
      verified: txStatus === 'success' && currency === 'NGN' && amountKobo > 0,
      reference: String(data.reference ?? cleanRef),
      amount_kobo: amountKobo,
      currency,
      status: txStatus,
      raw_payload: body,
    };
  }

  public async sendNgnPayout(
    bankCode: string,
    accountNumber: string,
    accountName: string,
    amountKobo: number,
    reference: string,
    reason: string,
  ): Promise<TransferPayoutResult> {
    const driver = this.resolveDriver();
    let cleanRef = reference.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    if (cleanRef.length < 16) {
      cleanRef = `${cleanRef}_`.padEnd(16, '0');
    }
    cleanRef = cleanRef.slice(0, 50);

    if (driver === 'sandbox') {
      return {
        initiated: true,
        reference: cleanRef,
        transfer_code: `SBX-TRF-${randomHex(5).toUpperCase()}`,
        status: 'success',
        raw_payload: { mode: 'sandbox', amount: amountKobo, bank_code: bankCode },
      };
    }

    const secret = await this.requireSecretKey();
    const baseUrl = this.resolver
      .string('paystack_base_url', 'https://api.paystack.co')
      .replace(/\/+$/, '');

    const recipientRes = await this.fetchFn(`${baseUrl}/transferrecipient`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'nuban',
        name: accountName,
        account_number: accountNumber,
        bank_code: bankCode,
        currency: 'NGN',
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const recipientBody = (await recipientRes.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { recipient_code?: string };
    };
    const recipientCode = String(recipientBody.data?.recipient_code ?? '');

    if (!recipientRes.ok || recipientBody.status !== true || !recipientCode) {
      throw new AppHttpError(
        422,
        `Unable to register Paystack NGN transfer recipient: ${recipientBody.message ?? recipientRes.status}`,
        {
          payout: [
            `Unable to register Paystack NGN transfer recipient: ${recipientBody.message ?? recipientRes.status}`,
          ],
        },
      );
    }

    const transferRes = await this.fetchFn(`${baseUrl}/transfer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source: 'balance',
        amount: amountKobo,
        recipient: recipientCode,
        reference: cleanRef,
        reason,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const transferBody = (await transferRes.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { reference?: string; transfer_code?: string; status?: string };
    };

    if (!transferRes.ok || transferBody.status !== true) {
      throwFieldError(
        'payout',
        `Paystack NGN transfer failed: ${transferBody.message ?? transferRes.status}`,
      );
    }

    return {
      initiated: true,
      reference: String(transferBody.data?.reference ?? cleanRef),
      transfer_code: String(transferBody.data?.transfer_code ?? ''),
      status: String(transferBody.data?.status ?? 'pending'),
      raw_payload: transferBody as unknown as Record<string, unknown>,
    };
  }

  public async verifyWebhookSignature(rawBody: string, signatureHeader: string): Promise<boolean> {
    const secret = (await this.resolver.secret('paystack_secret_key', '')).trim();
    if (!secret) {
      return false;
    }

    const cleanSig = signatureHeader.trim().toLowerCase();
    if (!cleanSig) {
      return false;
    }

    const expected = await hmacHex('SHA-512', secret, rawBody);
    return constantTimeEqual(expected, cleanSig);
  }

  private resolveDriver(): string {
    const driver = this.resolver.string('payment_gateway_driver', 'sandbox').toLowerCase();
    if (
      driver !== 'paystack' &&
      (this.env.APP_ENV ?? 'local').toLowerCase() === 'production'
    ) {
      throwFieldError(
        'payment',
        'Paystack payment gateway driver is required in production (payment_gateway_driver=paystack).',
      );
    }
    return driver;
  }

  private async requireSecretKey(): Promise<string> {
    const secret = (await this.resolver.secret('paystack_secret_key', '')).trim();
    if (!secret) {
      throwFieldError('payment', 'PAYSTACK_SECRET_KEY is not configured.');
    }
    return secret;
  }
}
