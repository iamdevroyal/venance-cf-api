import type { KVNamespace } from '@cloudflare/workers-types';
import type { SettingsResolver } from '../catalog/settingsCatalog';
import { randomHex } from '../lib/crypto';
import type { FetchLike } from './verychainRpc';

export interface StoreAvailabilityResult {
  available: boolean;
  unitPriceKobo: number;
  reason?: string;
}

export interface ProviderPurchaseResult {
  status: 'succeeded' | 'failed' | 'timeout';
  providerTransactionId: string | null;
  httpStatus: number;
  rawPayload: Record<string, unknown>;
  errorMessage?: string | null;
  receiptData?: Record<string, unknown> | null;
}

export class NigerianVasHttpProvider {
  constructor(
    private readonly resolver: SettingsResolver,
    private readonly kv?: KVNamespace,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
  ) {}

  public checkAvailability(
    product: {
      isActive: boolean;
      denominationType: string;
      fixedAmountKobo: number | null;
      minAmountKobo: number;
      maxAmountKobo: number;
    },
    denominationKobo: number,
  ): StoreAvailabilityResult {
    if (!product.isActive) {
      return { available: false, unitPriceKobo: denominationKobo, reason: 'Product is inactive.' };
    }

    if (product.denominationType === 'fixed') {
      const fixed = Number(product.fixedAmountKobo ?? 0);
      if (fixed <= 0 || denominationKobo !== fixed) {
        return {
          available: false,
          unitPriceKobo: fixed,
          reason: 'Invalid fixed product denomination.',
        };
      }
    } else if (
      denominationKobo < product.minAmountKobo ||
      denominationKobo > product.maxAmountKobo
    ) {
      return {
        available: false,
        unitPriceKobo: denominationKobo,
        reason: 'Requested denomination is outside product limits.',
      };
    }

    return { available: true, unitPriceKobo: denominationKobo };
  }

  public async purchase(
    order: {
      subtotalKobo: number;
      recipientIdentifier: string;
    },
    product: {
      code: string;
      name: string;
      category: string;
      providerCode: string;
      providerProductCode: string;
      countryCode: string;
      metadata: Record<string, unknown> | null;
    },
    requestReference: string,
  ): Promise<ProviderPurchaseResult> {
    const driver = this.resolver.string('store_provider_driver', 'sandbox').toLowerCase();

    if (driver === 'sandbox') {
      return {
        status: 'succeeded',
        providerTransactionId: `${product.providerCode.toUpperCase()}-SBX-${randomHex(5).toUpperCase()}`,
        httpStatus: 200,
        rawPayload: {
          mode: 'sandbox',
          request_reference: requestReference,
          product_code: product.code,
          recipient: order.recipientIdentifier,
          amount_kobo: order.subtotalKobo,
        },
        receiptData: {
          provider: product.providerCode,
          product: product.name,
          recipient: order.recipientIdentifier,
          voucher_or_token:
            product.category === 'gift_card'
              ? `VNC-GC-${randomHex(6).toUpperCase()}`
              : null,
          delivered_at: new Date().toISOString(),
        },
      };
    }

    const timeoutMs = Math.max(3, this.resolver.int('store_timeout_seconds', 15)) * 1000;

    try {
      if (product.providerCode === 'reloadly') {
        return await this.purchaseReloadly(order, product, requestReference, timeoutMs);
      }
      return await this.purchaseVtpass(order, product, requestReference, timeoutMs);
    } catch (err) {
      return {
        status: 'timeout',
        providerTransactionId: null,
        httpStatus: 504,
        rawPayload: { exception: err instanceof Error ? err.message : String(err) },
        errorMessage: 'VAS provider request timed out; awaiting reconciliation status query.',
      };
    }
  }

  public async queryTransaction(tx: {
    providerCode: string;
    requestReference: string;
    providerTransactionId: string | null;
  }): Promise<ProviderPurchaseResult> {
    const driver = this.resolver.string('store_provider_driver', 'sandbox').toLowerCase();
    if (driver === 'sandbox') {
      return {
        status: 'succeeded',
        providerTransactionId:
          tx.providerTransactionId || `SBX-REQUERY-${randomHex(4).toUpperCase()}`,
        httpStatus: 200,
        rawPayload: { mode: 'sandbox_requery', request_reference: tx.requestReference },
        receiptData: {
          provider: tx.providerCode,
          request_reference: tx.requestReference,
          delivered_at: new Date().toISOString(),
        },
      };
    }

    const timeoutMs = Math.max(3, this.resolver.int('store_timeout_seconds', 15)) * 1000;

    try {
      if (tx.providerCode === 'reloadly') {
        const baseUrl = this.resolver
          .string('store_reloadly_base_url', 'https://topups-sandbox.reloadly.com')
          .replace(/\/+$/, '');
        const token = await this.getReloadlyToken(baseUrl, timeoutMs);
        const res = await this.fetchFn(
          `${baseUrl}/topups/reports/transactions/${tx.providerTransactionId ?? ''}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/json',
            },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const status = String(body.status ?? '').toUpperCase();

        return {
          status:
            status === 'SUCCESSFUL'
              ? 'succeeded'
              : status === 'FAILED' || status === 'REFUNDED'
                ? 'failed'
                : 'timeout',
          providerTransactionId: String(
            body.transactionId ?? tx.providerTransactionId ?? '',
          ),
          httpStatus: res.status,
          rawPayload: body,
        };
      }

      const baseUrl = this.resolver
        .string('store_vtpass_base_url', 'https://sandbox.vtpass.com/api')
        .replace(/\/+$/, '');
      const apiKey = await this.resolver.secret('store_vtpass_api_key', '');
      const secretKey = await this.resolver.secret('store_vtpass_secret_key', '');

      const res = await this.fetchFn(`${baseUrl}/requery`, {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'secret-key': secretKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ request_id: tx.requestReference }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const code = String(body.code ?? '');
      const content =
        body.content && typeof body.content === 'object'
          ? (body.content as Record<string, unknown>)
          : {};
      const transactions =
        content.transactions && typeof content.transactions === 'object'
          ? (content.transactions as Record<string, unknown>)
          : {};
      const txStatus = String(transactions.status ?? '').toLowerCase();

      const mapped: 'succeeded' | 'failed' | 'timeout' =
        code === '000' && txStatus === 'delivered'
          ? 'succeeded'
          : ['016', '011', '012', '014', '020'].includes(code) || txStatus === 'failed'
            ? 'failed'
            : 'timeout';

      return {
        status: mapped,
        providerTransactionId: String(
          transactions.transactionId ?? tx.providerTransactionId ?? '',
        ),
        httpStatus: res.status,
        rawPayload: body,
      };
    } catch (err) {
      return {
        status: 'timeout',
        providerTransactionId: tx.providerTransactionId,
        httpStatus: 504,
        rawPayload: { exception: err instanceof Error ? err.message : String(err) },
        errorMessage: 'VAS requery timed out.',
      };
    }
  }

  private async purchaseVtpass(
    order: { subtotalKobo: number; recipientIdentifier: string },
    product: {
      providerProductCode: string;
      category: string;
      metadata: Record<string, unknown> | null;
    },
    requestReference: string,
    timeoutMs: number,
  ): Promise<ProviderPurchaseResult> {
    const baseUrl = this.resolver
      .string('store_vtpass_base_url', 'https://sandbox.vtpass.com/api')
      .replace(/\/+$/, '');
    const apiKey = await this.resolver.secret('store_vtpass_api_key', '');
    const secretKey = await this.resolver.secret('store_vtpass_secret_key', '');
    const amountNgn = Math.floor(order.subtotalKobo / 100);

    const payload: Record<string, unknown> = {
      request_id: requestReference,
      serviceID: product.providerProductCode,
      billersCode: order.recipientIdentifier,
      phone: order.recipientIdentifier,
      amount: amountNgn,
    };

    const variation = product.metadata?.variation_code;
    if (variation !== undefined && variation !== null && product.category === 'data') {
      payload.variation_code = variation;
    }

    const res = await this.fetchFn(`${baseUrl}/pay`, {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'secret-key': secretKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const code = String(body.code ?? '');
    const content =
      body.content && typeof body.content === 'object'
        ? (body.content as Record<string, unknown>)
        : {};
    const transactions =
      content.transactions && typeof content.transactions === 'object'
        ? (content.transactions as Record<string, unknown>)
        : {};
    const txStatus = String(transactions.status ?? '').toLowerCase();

    const mapped: 'succeeded' | 'failed' | 'timeout' =
      code === '000' && (txStatus === 'delivered' || txStatus === '')
        ? 'succeeded'
        : ['016', '011', '012', '014', '020', '030'].includes(code) || txStatus === 'failed'
          ? 'failed'
          : 'timeout';

    return {
      status: mapped,
      providerTransactionId: transactions.transactionId
        ? String(transactions.transactionId)
        : null,
      httpStatus: res.status,
      rawPayload: body,
      errorMessage:
        mapped === 'failed'
          ? String(body.response_description ?? 'VTpass transaction failed.')
          : null,
      receiptData:
        mapped === 'succeeded'
          ? {
              provider: 'vtpass',
              token: body.purchased_code ?? null,
              delivered_at: new Date().toISOString(),
            }
          : null,
    };
  }

  private async purchaseReloadly(
    order: { subtotalKobo: number; recipientIdentifier: string },
    product: { providerProductCode: string; countryCode: string },
    requestReference: string,
    timeoutMs: number,
  ): Promise<ProviderPurchaseResult> {
    const baseUrl = this.resolver
      .string('store_reloadly_base_url', 'https://topups-sandbox.reloadly.com')
      .replace(/\/+$/, '');
    const amountNgn = (order.subtotalKobo / 100).toFixed(2);
    const token = await this.getReloadlyToken(baseUrl, timeoutMs);

    const res = await this.fetchFn(`${baseUrl}/topups`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        customIdentifier: requestReference,
        operatorId: product.providerProductCode,
        amount: amountNgn,
        recipientPhone: {
          countryCode: product.countryCode,
          number: order.recipientIdentifier,
        },
        recipientEmail: order.recipientIdentifier.includes('@')
          ? order.recipientIdentifier
          : null,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const status = String(body.status ?? '').toUpperCase();

    const mapped: 'succeeded' | 'failed' | 'timeout' =
      res.ok && (status === 'SUCCESSFUL' || status === '')
        ? 'succeeded'
        : (res.status >= 400 && res.status < 500) || status === 'FAILED'
          ? 'failed'
          : 'timeout';

    return {
      status: mapped,
      providerTransactionId: body.transactionId ? String(body.transactionId) : null,
      httpStatus: res.status,
      rawPayload: body,
      errorMessage:
        mapped === 'failed'
          ? String(body.message ?? 'Reloadly transaction failed.')
          : null,
      receiptData:
        mapped === 'succeeded'
          ? {
              provider: 'reloadly',
              pin_detail: body.pinDetail ?? null,
              delivered_at: new Date().toISOString(),
            }
          : null,
    };
  }

  private async getReloadlyToken(audienceUrl: string, timeoutMs: number): Promise<string> {
    const cacheKey = `store:reloadly:token:${audienceUrl}`;
    if (this.kv) {
      const cached = await this.kv.get(cacheKey).catch(() => null);
      if (cached) return cached;
    }

    const clientId = await this.resolver.secret('store_reloadly_client_id', '');
    const clientSecret = await this.resolver.secret('store_reloadly_client_secret', '');
    if (!clientId || !clientSecret) return '';

    const res = await this.fetchFn('https://auth.reloadly.com/oauth/token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'client_credentials',
        audience: audienceUrl,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const data = (await res.json().catch(() => ({}))) as { access_token?: string };
    const token = String(data.access_token ?? '');
    if (token && this.kv) {
      await this.kv.put(cacheKey, token, { expirationTtl: 3000 }).catch(() => undefined);
    }
    return token;
  }
}
