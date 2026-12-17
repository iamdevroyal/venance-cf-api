import { inArray } from 'drizzle-orm';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { BlockchainGateway } from '../../clients/verychainRpc';
import type { Database } from '../../db/client';
import { ledgerAccounts, riskAlerts } from '../../db/schema';
import { WeiAmount } from '../../lib/precision';

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export class EscrowReconciliationService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly gateway: BlockchainGateway,
  ) {}

  public async reconcile() {
    const escrowAddress = this.resolver.activeEscrowAddress();
    const { balance: onchain } = await this.gateway.getNativeBalance(escrowAddress);

    const codes = [
      'escrow_asset_onchain',
      'store_escrow_asset_very',
      'escrow_liability_open_orders',
      'escrow_pending_release_liability',
      'escrow_pending_refund_liability',
      'store_very_escrow_liability',
      'store_refund_payable_very',
    ];

    const rows = await this.db
      .select({ code: ledgerAccounts.code, balance: ledgerAccounts.balanceBaseUnits })
      .from(ledgerAccounts)
      .where(inArray(ledgerAccounts.code, codes));

    const map = new Map(rows.map((r) => [r.code, normalizeInt(r.balance)]));
    const weiOf = (code: string) => WeiAmount.fromWei(map.get(code) ?? '0');

    const assetBalance = weiOf('escrow_asset_onchain').add(weiOf('store_escrow_asset_very'));
    const obligations = weiOf('escrow_liability_open_orders')
      .add(weiOf('escrow_pending_release_liability'))
      .add(weiOf('escrow_pending_refund_liability'))
      .add(weiOf('store_very_escrow_liability'))
      .add(weiOf('store_refund_payable_very'));

    const varianceBigInt = onchain.toBigInt() - assetBalance.toBigInt();
    const isBalanced = varianceBigInt === 0n && onchain.gte(obligations);

    if (!isBalanced) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        alertType: 'escrow_reconciliation_mismatch',
        severity: 'critical',
        status: 'open',
        details: {
          escrow_address: escrowAddress,
          onchain_wei: onchain.toWei(),
          ledger_asset_wei: assetBalance.toWei(),
          obligations_wei: obligations.toWei(),
          variance_wei: varianceBigInt.toString(),
        },
        createdAt: now,
        updatedAt: now,
      });
    }

    return {
      escrow_address: escrowAddress,
      onchain_wei: onchain.toWei(),
      ledger_asset_wei: assetBalance.toWei(),
      obligations_wei: obligations.toWei(),
      is_balanced: isBalanced,
      variance_wei: varianceBigInt.toString(),
    };
  }
}
