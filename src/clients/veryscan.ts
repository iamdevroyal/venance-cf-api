import type { SettingsResolver } from '../catalog/settingsCatalog';
import { BlockchainGatewayError, type FetchLike } from './verychainRpc';

export interface MultiBalanceItem {
  account: string;
  balance: string;
  stale: boolean;
}

/**
 * Secondary VeryScan Blockscout API adapter (never sole escrow truth).
 */
export class VeryScanClient {
  constructor(
    private readonly resolver: SettingsResolver,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
  ) {}

  public async getAddressDetails(address: string): Promise<Record<string, unknown> | null> {
    return this.get(`/api/v2/addresses/${address.toLowerCase()}`);
  }

  public async getNetworkStats(): Promise<Record<string, unknown> | null> {
    return this.get('/api/v2/stats');
  }

  public async getAddressTransactions(
    address: string,
    cursor?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const data = await this.get(
      `/api/v2/addresses/${address.toLowerCase()}/transactions`,
      cursor,
    );
    return data ?? { items: [], next_page_params: null };
  }

  public async getMultiBalances(addresses: string[]): Promise<MultiBalanceItem[]> {
    if (addresses.length === 0) {
      return [];
    }

    const normalized = addresses.map((a) => a.toLowerCase());
    const data = await this.get('/api', {
      module: 'account',
      action: 'balancemulti',
      address: normalized.join(','),
    });

    if (!data || data.status !== '1' || !Array.isArray(data.result)) {
      return [];
    }

    const rows: MultiBalanceItem[] = [];
    for (const item of data.result) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      rows.push({
        account: String(obj.account ?? '').toLowerCase(),
        balance: String(obj.balance ?? '0'),
        stale: Boolean(obj.stale ?? false),
      });
    }

    return rows;
  }

  public async getTransactionInfo(txHash: string): Promise<Record<string, unknown> | null> {
    return this.get(`/api/v2/transactions/${txHash.toLowerCase()}`);
  }

  public async getPendingTransactions(address: string): Promise<Array<Record<string, unknown>>> {
    const data = await this.get('/api', {
      module: 'account',
      action: 'pendingtxlist',
      address: address.toLowerCase(),
    });

    if (!data || data.status !== '1' || !Array.isArray(data.result)) {
      return [];
    }

    return data.result.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
    );
  }

  private async get(
    path: string,
    query?: Record<string, string>,
  ): Promise<Record<string, unknown> | null> {
    const baseUrl = this.resolver
      .string('verychain_veryscan_base_url', 'https://www.veryscan.io')
      .replace(/\/+$/, '');
    const timeoutSeconds = Math.max(2, this.resolver.int('verychain_veryscan_timeout_seconds', 8));

    const url = new URL(`${baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        url.searchParams.set(k, v);
      }
    }

    let response: Response;
    try {
      response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutSeconds * 1000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BlockchainGatewayError(`VeryScan connection failure on ${path}: ${msg}`);
    }

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new BlockchainGatewayError(`VeryScan HTTP ${response.status} on ${path}.`);
    }

    const decoded = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return decoded && typeof decoded === 'object' ? decoded : null;
  }
}
