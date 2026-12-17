import type { SettingsResolver } from '../catalog/settingsCatalog';
import { WeiAmount } from '../lib/precision';

export class BlockchainGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockchainGatewayError';
  }
}

export class ChainMismatchError extends BlockchainGatewayError {
  constructor(message: string) {
    super(message);
    this.name = 'ChainMismatchError';
  }
}

export interface BalanceReadResult {
  balance: WeiAmount;
  blockNumber: number | null;
  provider: string;
}

export interface ChainTransactionData {
  txHash: string;
  chainId: number;
  fromAddress: string;
  toAddress: string | null;
  value: WeiAmount;
  blockNumber: number | null;
  blockHash: string | null;
  receiptSucceeded: boolean | null;
  confirmations: number;
  provider: string;
}

export interface BlockchainGateway {
  assertChainId(): Promise<number>;
  getHeadBlockNumber(): Promise<number>;
  getNativeBalance(address: string): Promise<BalanceReadResult>;
  getTransactionDetails(txHash: string): Promise<ChainTransactionData | null>;
  getBlockHash(blockNumber: number): Promise<string | null>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function hexToNumber(hex: string): number {
  const clean = hex.trim().toLowerCase();
  return Number.parseInt(clean.startsWith('0x') ? clean.slice(2) : clean, 16);
}

export class VeryChainRpcClient implements BlockchainGateway {
  constructor(
    private readonly resolver: SettingsResolver,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
  ) {}

  public async assertChainId(): Promise<number> {
    const expected = this.resolver.int('verychain_chain_id', 4613);
    const [rawChainId] = await this.callWithFallback('eth_chainId', []);

    if (typeof rawChainId !== 'string') {
      throw new BlockchainGatewayError('Invalid eth_chainId response from VeryChain RPC.');
    }

    const actual = hexToNumber(rawChainId);
    if (!Number.isFinite(actual) || actual !== expected) {
      throw new ChainMismatchError(`Chain ID mismatch: expected ${expected}, got ${actual}.`);
    }

    return actual;
  }

  public async getHeadBlockNumber(): Promise<number> {
    await this.assertChainId();
    return this.fetchHeadBlockNumberDirect();
  }

  public async getNativeBalance(address: string): Promise<BalanceReadResult> {
    await this.assertChainId();
    const [rawBalance, provider] = await this.callWithFallback('eth_getBalance', [
      address.toLowerCase(),
      'latest',
    ]);
    const [rawBlock] = await this.callWithFallback('eth_blockNumber', []);

    if (typeof rawBalance !== 'string') {
      throw new BlockchainGatewayError('Invalid eth_getBalance response from VeryChain RPC.');
    }

    return {
      balance: WeiAmount.fromHex(rawBalance),
      blockNumber: typeof rawBlock === 'string' ? hexToNumber(rawBlock) : null,
      provider,
    };
  }

  public async getTransactionDetails(txHash: string): Promise<ChainTransactionData | null> {
    const chainId = await this.assertChainId();
    const normalizedHash = txHash.trim().toLowerCase();

    const [tx, provider] = await this.callWithFallback('eth_getTransactionByHash', [normalizedHash]);
    if (!tx || typeof tx !== 'object') {
      return null;
    }

    const txObj = tx as Record<string, unknown>;
    const [receipt] = await this.callWithFallback('eth_getTransactionReceipt', [normalizedHash]);

    const blockNumber =
      typeof txObj.blockNumber === 'string' ? hexToNumber(txObj.blockNumber) : null;

    let confirmations = 0;
    if (blockNumber !== null) {
      const headBlock = await this.fetchHeadBlockNumberDirect();
      if (headBlock >= blockNumber) {
        confirmations = headBlock - blockNumber + 1;
      }
    }

    let receiptSucceeded: boolean | null = null;
    if (receipt && typeof receipt === 'object') {
      const recObj = receipt as Record<string, unknown>;
      if (typeof recObj.status === 'string') {
        receiptSucceeded = recObj.status.toLowerCase() === '0x1';
      }
    }

    const valueHex = typeof txObj.value === 'string' ? txObj.value : '0x0';

    return {
      txHash: String(txObj.hash ?? normalizedHash).toLowerCase(),
      chainId,
      fromAddress: String(txObj.from ?? '').toLowerCase(),
      toAddress: typeof txObj.to === 'string' ? txObj.to.toLowerCase() : null,
      value: WeiAmount.fromHex(valueHex),
      blockNumber,
      blockHash: typeof txObj.blockHash === 'string' ? txObj.blockHash.toLowerCase() : null,
      receiptSucceeded,
      confirmations,
      provider,
    };
  }

  public async getBlockHash(blockNumber: number): Promise<string | null> {
    await this.assertChainId();
    const hexBlock = `0x${blockNumber.toString(16)}`;
    const [block] = await this.callWithFallback('eth_getBlockByNumber', [hexBlock, false]);

    if (!block || typeof block !== 'object') {
      return null;
    }

    const hash = (block as Record<string, unknown>).hash;
    return typeof hash === 'string' ? hash.toLowerCase() : null;
  }

  private async fetchHeadBlockNumberDirect(): Promise<number> {
    const [rawBlock] = await this.callWithFallback('eth_blockNumber', []);
    if (typeof rawBlock !== 'string') {
      throw new BlockchainGatewayError('Invalid eth_blockNumber response from VeryChain RPC.');
    }
    return hexToNumber(rawBlock);
  }

  private async callWithFallback(method: string, params: unknown[]): Promise<[unknown, string]> {
    const primary = this.resolver.string('verychain_rpc_url', 'https://rpc.verylabs.io').trim();
    const fallback = this.resolver.string('verychain_fallback_rpc_url', '').trim();
    const endpoints = [primary, fallback].filter(Boolean);

    let lastErr: Error | null = null;

    for (const endpoint of endpoints) {
      try {
        const result = await this.postJsonRpc(endpoint, method, params);
        return [result, endpoint];
      } catch (err) {
        if (err instanceof ChainMismatchError) {
          throw err;
        }
        lastErr = err instanceof Error ? err : new BlockchainGatewayError(String(err));
      }
    }

    throw lastErr ?? new BlockchainGatewayError(`No VeryChain RPC endpoints configured for ${method}.`);
  }

  private async postJsonRpc(endpoint: string, method: string, params: unknown[]): Promise<unknown> {
    const timeoutSeconds = Math.max(2, this.resolver.int('verychain_rpc_timeout_seconds', 8));

    let response: Response;
    try {
      response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params,
        }),
        signal: AbortSignal.timeout(timeoutSeconds * 1000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BlockchainGatewayError(`VeryChain RPC connection failure on ${method}: ${msg}`);
    }

    if (!response.ok) {
      throw new BlockchainGatewayError(`VeryChain RPC HTTP ${response.status} on ${method}.`);
    }

    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object') {
      throw new BlockchainGatewayError(`Malformed JSON-RPC payload on ${method}.`);
    }

    if (payload.error !== undefined && payload.error !== null) {
      const message =
        typeof payload.error === 'object' && payload.error !== null
          ? String((payload.error as Record<string, unknown>).message ?? 'Unknown RPC error')
          : 'RPC error';
      throw new BlockchainGatewayError(`VeryChain RPC error on ${method}: ${message}`);
    }

    return payload.result ?? null;
  }
}
