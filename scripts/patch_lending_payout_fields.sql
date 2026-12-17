-- Idempotent additive schema patch for Earn payout settlement, Loan NGN disbursement tracking, and Collateral release settlement.
ALTER TABLE lending_positions ADD COLUMN IF NOT EXISTS withdrawal_tx_hash varchar(66);
CREATE UNIQUE INDEX IF NOT EXISTS lending_positions_withdrawal_tx_hash_unique ON lending_positions (withdrawal_tx_hash) WHERE withdrawal_tx_hash IS NOT NULL;

ALTER TABLE loans ADD COLUMN IF NOT EXISTS disbursement_status varchar(32) NOT NULL DEFAULT 'pending';
ALTER TABLE loans ADD COLUMN IF NOT EXISTS disbursement_reference varchar(128);

ALTER TABLE collateral_positions ADD COLUMN IF NOT EXISTS release_tx_hash varchar(66);
CREATE UNIQUE INDEX IF NOT EXISTS collateral_positions_release_tx_hash_unique ON collateral_positions (release_tx_hash) WHERE release_tx_hash IS NOT NULL;

INSERT INTO ledger_accounts (code, name, asset_code, normal_balance, balance_base_units, is_system, created_at, updated_at)
VALUES ('earn_yield_reserve_very', 'Earn Treasury Yield Reserve Budget (VERY)', 'VERY', 'credit', '0', true, NOW(), NOW())
ON CONFLICT (code) DO NOTHING;
