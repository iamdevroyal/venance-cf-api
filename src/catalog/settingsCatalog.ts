import { eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/client';
import { escrowWalletConfiguration, lendingPools, systemSettings } from '../db/schema';
import { parseEnvBool, parseEnvInt, type WorkerEnv } from '../env';
import { decryptSecretValue, encryptSecretValue, maskSecretValue } from '../lib/crypto';
import { AppHttpError } from '../lib/validation';

export const PLACEHOLDER_ADDRESSES = [
  '0x000000000000000000000000000000000000e5c0',
  '0x000000000000000000000000000000000000ea01',
  '0x000000000000000000000000000000000000c011',
  '0x0000000000000000000000000000000000000000',
] as const;

export interface SettingDefinition {
  key: string;
  category: string;
  label: string;
  value_type: 'string' | 'integer' | 'boolean';
  is_secret: boolean;
  options?: string[];
  defaultValue: (env: WorkerEnv) => string;
  description: string;
}

export const SETTINGS_CATALOG: SettingDefinition[] = [
  // --- Custody & Escrow ---
  {
    key: 'escrow_shared_address',
    category: 'custody',
    label: 'P2P Shared Escrow Address',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => (env.ESCROW_SHARED_ADDRESS || '0x000000000000000000000000000000000000e5c0').toLowerCase(),
    description: 'Platform-controlled VeryChain shared escrow deposit wallet (0x...). Must stay strictly segregated from Earn & Loan custody.',
  },
  {
    key: 'escrow_max_liability_wei',
    category: 'custody',
    label: 'Max Open Escrow Liability (wei)',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '100000000000000000000000',
    description: 'Maximum open aggregate escrow obligation allowed across active orders.',
  },
  {
    key: 'escrow_high_value_threshold_wei',
    category: 'custody',
    label: 'Dual-Approval Threshold (wei)',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '5000000000000000000000',
    description: 'Orders at or above this wei value require second-officer dual approval before release or refund.',
  },
  {
    key: 'escrow_signer_mode',
    category: 'custody',
    label: 'Escrow Payout Mode',
    value_type: 'string',
    is_secret: false,
    options: ['manual', 'remote'],
    defaultValue: (env) => (env.ESCROW_SIGNER_MODE || 'manual').toLowerCase(),
    description: 'manual = operator signs externally and records verified tx_hash in Admin; remote = delegates to automated signer.',
  },
  {
    key: 'earn_pool_address',
    category: 'custody',
    label: 'Earn Pool Custody Address',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => (env.EARN_POOL_ADDRESS || '0x000000000000000000000000000000000000ea01').toLowerCase(),
    description: 'Segregated VeryChain custody address for VERY Earn pools (must differ from P2P escrow and loan collateral vault).',
  },
  {
    key: 'collateral_vault_address',
    category: 'custody',
    label: 'Collateral Vault Address',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => (env.COLLATERAL_VAULT_ADDRESS || '0x000000000000000000000000000000000000c011').toLowerCase(),
    description: 'Segregated VeryChain custody address for loan collateral deposits (must differ from P2P escrow and earn pool).',
  },
  {
    key: 'p2p_fee_bps',
    category: 'custody',
    label: 'P2P Fee (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '50',
    description: 'Platform fee deducted from released P2P VERY escrow in basis points.',
  },
  {
    key: 'p2p_min_order_wei',
    category: 'custody',
    label: 'P2P Min Order (wei)',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '1000000000000000000',
    description: 'Platform floor for P2P advertisement min_order_wei.',
  },
  {
    key: 'p2p_deposit_deadline_minutes',
    category: 'custody',
    label: 'Deposit Deadline (min)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '30',
    description: 'Minutes given to seller to fund VERY escrow before order auto-expires.',
  },
  {
    key: 'p2p_payment_deadline_minutes',
    category: 'custody',
    label: 'Fiat Payment Deadline (min)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '30',
    description: 'Minutes given to buyer to transfer NGN after escrow finality.',
  },
  {
    key: 'p2p_refund_gas_deduction_wei',
    category: 'custody',
    label: 'Refund Gas Deduction (wei)',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '21000000000000',
    description: 'Optional network gas deduction applied to exception refunds when deduct_gas=true.',
  },

  // --- P2P & Global Price Oracle ---
  {
    key: 'very_reference_usd_micros',
    category: 'p2p',
    label: 'Global VERY Ref Price (micro-USD)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '3500',
    description: 'Global USD anchor per VERY in micro-USD (3500 = $0.0035) used when VeryScan coin_price is unavailable.',
  },
  {
    key: 'veryscan_price_sync_enabled',
    category: 'p2p',
    label: 'Auto-Sync VeryScan Price',
    value_type: 'boolean',
    is_secret: false,
    defaultValue: () => 'true',
    description: 'Poll VeryScan /api/v2/stats coin_price automatically so VERY/USD switches live post-TGE.',
  },
  {
    key: 'p2p_price_band_mode',
    category: 'p2p',
    label: 'P2P Price Regulation Mode',
    value_type: 'string',
    is_secret: false,
    options: ['collar', 'fixed_peg', 'off'],
    defaultValue: () => 'collar',
    description: 'collar = restrict P2P ads within +-collar_bps of global ref; fixed_peg = exact global ref only; off = unrestricted.',
  },
  {
    key: 'p2p_price_collar_bps',
    category: 'p2p',
    label: 'P2P Price Collar Width (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '3500',
    description: 'Permitted deviation band above and below global reference in basis points (3500 = +-35%).',
  },
  {
    key: 'oracle_manual_usd_ngn_kobo',
    category: 'p2p',
    label: 'Manual USD/NGN Override (kobo)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '0',
    description: 'Optional fixed USD/NGN exchange rate in kobo (0 = use live open.er-api.com USD/NGN feed).',
  },
  {
    key: 'oracle_last_usd_ngn_kobo',
    category: 'p2p',
    label: 'Cached FX USD/NGN (kobo)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '136925',
    description: 'Last synced USD/NGN rate in kobo from open.er-api.com (used as offline/rate-limit fallback).',
  },

  // --- VeryChain & RPC ---
  {
    key: 'verychain_network_name',
    category: 'verychain',
    label: 'Network Display Name',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => env.VERYCHAIN_NETWORK_NAME || 'Verychain',
    description: 'Human-readable network label returned in wallet responses.',
  },
  {
    key: 'verychain_chain_id',
    category: 'verychain',
    label: 'Chain ID',
    value_type: 'integer',
    is_secret: false,
    defaultValue: (env) => String(parseEnvInt(env.VERYCHAIN_CHAIN_ID, 4613)),
    description: 'Authoritative EVM chain ID asserted before every RPC verification (default 4613).',
  },
  {
    key: 'verychain_rpc_url',
    category: 'verychain',
    label: 'Primary JSON-RPC URL',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => env.VERYCHAIN_RPC_URL || 'https://rpc.verylabs.io',
    description: 'Primary VeryChain JSON-RPC endpoint for authoritative deposit & balance verification.',
  },
  {
    key: 'verychain_fallback_rpc_url',
    category: 'verychain',
    label: 'Fallback JSON-RPC URL',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => env.VERYCHAIN_FALLBACK_RPC_URL || '',
    description: 'Optional secondary VeryChain JSON-RPC URL used if primary fails.',
  },
  {
    key: 'verychain_rpc_timeout_seconds',
    category: 'verychain',
    label: 'RPC Timeout (sec)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '8',
    description: 'HTTP request timeout in seconds for JSON-RPC calls.',
  },
  {
    key: 'verychain_confirmations_required',
    category: 'verychain',
    label: 'Finality Confirmations',
    value_type: 'integer',
    is_secret: false,
    defaultValue: (env) => String(parseEnvInt(env.VERYCHAIN_CONFIRMATIONS, 12)),
    description: 'Minimum VeryChain confirmations before crediting escrow deposits.',
  },
  {
    key: 'verychain_veryscan_base_url',
    category: 'verychain',
    label: 'VeryScan Explorer Base URL',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => env.VERYSCAN_BASE_URL || 'https://www.veryscan.io',
    description: 'Secondary Blockscout explorer base URL used for discovery and monitoring.',
  },
  {
    key: 'verychain_veryscan_timeout_seconds',
    category: 'verychain',
    label: 'VeryScan Timeout (sec)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '8',
    description: 'HTTP timeout in seconds for VeryScan explorer API queries.',
  },

  // --- Auth, OTP, Termii & Wallets ---
  {
    key: 'otp_enabled',
    category: 'auth',
    label: 'Enable SMS OTP Verification',
    value_type: 'boolean',
    is_secret: false,
    defaultValue: () => 'false',
    description: 'Require SMS OTP verification for registration, OTP login, and PIN recovery.',
  },
  {
    key: 'otp_driver',
    category: 'auth',
    label: 'SMS OTP Driver',
    value_type: 'string',
    is_secret: false,
    options: ['log', 'termii'],
    defaultValue: () => 'log',
    description: 'SMS delivery adapter (log for local dev, termii for production Nigeria DND SMS).',
  },
  {
    key: 'otp_ttl_minutes',
    category: 'auth',
    label: 'OTP Expiry (min)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '10',
    description: 'Lifetime in minutes of issued OTP codes.',
  },
  {
    key: 'pin_max_attempts',
    category: 'auth',
    label: 'PIN Lockout Threshold',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '5',
    description: 'Failed PIN attempts before temporary lockout and risk alert.',
  },
  {
    key: 'pin_lockout_minutes',
    category: 'auth',
    label: 'PIN Lockout Window (min)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '15',
    description: 'Duration of customer login lockout after repeated bad PINs.',
  },
  {
    key: 'termii_base_url',
    category: 'auth',
    label: 'Termii API Base URL',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => 'https://api.ng.termii.com',
    description: 'Termii messaging API root URL.',
  },
  {
    key: 'termii_sender_id',
    category: 'auth',
    label: 'Termii Sender ID',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => 'Venance',
    description: 'Approved Termii alphanumeric sender ID.',
  },
  {
    key: 'termii_channel',
    category: 'auth',
    label: 'Termii Channel',
    value_type: 'string',
    is_secret: false,
    options: ['dnd', 'generic', 'whatsapp'],
    defaultValue: () => 'dnd',
    description: 'Termii SMS routing channel (dnd recommended for Nigerian OTP delivery).',
  },
  {
    key: 'termii_api_key',
    category: 'auth',
    label: 'Termii API Key (Secret)',
    value_type: 'string',
    is_secret: true,
    defaultValue: (env) => env.TERMII_API_KEY || '',
    description: 'Termii API secret credential (stored encrypted; never returned in plaintext).',
  },
  {
    key: 'wallet_max_active_per_user',
    category: 'auth',
    label: 'Max Linked Wallets per User',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '1',
    description: 'Maximum simultaneous active read-only wallet addresses per customer.',
  },
  {
    key: 'wallet_change_cooldown_hours',
    category: 'auth',
    label: 'Wallet Change Cooldown (hrs)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '4',
    description: 'Cooling-off window in hours after wallet disconnect/change or PIN recovery.',
  },
  {
    key: 'wallet_poll_interval_seconds',
    category: 'auth',
    label: 'Wallet Balance Poll Interval (sec)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '30',
    description: 'Interval communicated to customer frontend for balance polling.',
  },
  {
    key: 'wallet_balance_cache_ttl_seconds',
    category: 'auth',
    label: 'Balance Snapshot Cache TTL (sec)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '15',
    description: 'Freshness TTL before passive /wallets reads call VeryChain RPC.',
  },
  {
    key: 'active_tos_version',
    category: 'auth',
    label: 'Active Terms Version',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '2026.12.1',
    description: 'Required Terms of Service version for customer onboarding.',
  },
  {
    key: 'active_privacy_version',
    category: 'auth',
    label: 'Active Privacy Version',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '2026.12.1',
    description: 'Required Privacy Notice version for customer onboarding.',
  },
  {
    key: 'active_risk_disclosure_version',
    category: 'auth',
    label: 'Active Risk Disclosure Version',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '2026.12.1',
    description: 'Required Risk Disclosure version for customer onboarding.',
  },

  // --- Payments & Paystack ---
  {
    key: 'payment_bank_resolver_driver',
    category: 'payments',
    label: 'Bank Account Resolver Driver',
    value_type: 'string',
    is_secret: false,
    options: ['local', 'paystack'],
    defaultValue: () => 'local',
    description: 'Resolver used to verify Nigerian NUBAN account names (paystack required in prod).',
  },
  {
    key: 'payment_gateway_driver',
    category: 'payments',
    label: 'NGN Payment Gateway Driver',
    value_type: 'string',
    is_secret: false,
    options: ['sandbox', 'paystack'],
    defaultValue: () => 'sandbox',
    description: 'Payment gateway used for Store checkout, Swaps NGN payouts, and Loan repayments.',
  },
  {
    key: 'paystack_base_url',
    category: 'payments',
    label: 'Paystack API Base URL',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => 'https://api.paystack.co',
    description: 'Paystack REST API base URL.',
  },
  {
    key: 'paystack_public_key',
    category: 'payments',
    label: 'Paystack Public Key',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => env.PAYSTACK_PUBLIC_KEY || '',
    description: 'Paystack public key.',
  },
  {
    key: 'paystack_secret_key',
    category: 'payments',
    label: 'Paystack Secret Key (Secret)',
    value_type: 'string',
    is_secret: true,
    defaultValue: (env) => env.PAYSTACK_SECRET_KEY || '',
    description: 'Paystack secret API key & webhook HMAC verifier (encrypted at rest).',
  },

  // --- Store & VAS ---
  {
    key: 'store_enabled',
    category: 'store',
    label: 'Enable VERY Store',
    value_type: 'boolean',
    is_secret: false,
    defaultValue: (env) => (parseEnvBool(env.STORE_ENABLED, false) ? 'true' : 'false'),
    description: 'Master gate for VERY Store customer checkout.',
  },
  {
    key: 'store_provider_driver',
    category: 'store',
    label: 'VAS Fulfillment Driver',
    value_type: 'string',
    is_secret: false,
    options: ['sandbox', 'vtpass', 'reloadly', 'hybrid'],
    defaultValue: () => 'sandbox',
    description: 'Aggregator driver used by NigerianVasHttpProvider.',
  },
  {
    key: 'store_fee_bps',
    category: 'store',
    label: 'Store Fee (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '150',
    description: 'Store service fee in basis points.',
  },
  {
    key: 'store_min_kyc_tier',
    category: 'store',
    label: 'Store Min KYC Tier',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '1',
    description: 'Minimum KYC tier required to place store orders.',
  },
  {
    key: 'store_payment_ttl_minutes',
    category: 'store',
    label: 'Store Payment TTL (min)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '15',
    description: 'Payment expiry window in minutes for VERY Store orders.',
  },
  {
    key: 'store_max_order_kobo',
    category: 'store',
    label: 'Store Max Order (kobo)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '10000000',
    description: 'Maximum single VERY Store order value in kobo.',
  },
  {
    key: 'store_timeout_seconds',
    category: 'store',
    label: 'VAS HTTP Timeout (sec)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '15',
    description: 'Timeout for outbound VTPass / Reloadly requests.',
  },
  {
    key: 'store_vtpass_base_url',
    category: 'store',
    label: 'VTPass Base URL',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => 'https://sandbox.vtpass.com/api',
    description: 'VTPass API root URL.',
  },
  {
    key: 'store_vtpass_api_key',
    category: 'store',
    label: 'VTPass API Key (Secret)',
    value_type: 'string',
    is_secret: true,
    defaultValue: (env) => env.STORE_VTPASS_API_KEY || '',
    description: 'VTPass API key (encrypted at rest).',
  },
  {
    key: 'store_vtpass_secret_key',
    category: 'store',
    label: 'VTPass Secret Key (Secret)',
    value_type: 'string',
    is_secret: true,
    defaultValue: (env) => env.STORE_VTPASS_SECRET_KEY || '',
    description: 'VTPass secret key (encrypted at rest).',
  },
  {
    key: 'store_reloadly_base_url',
    category: 'store',
    label: 'Reloadly Base URL',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => 'https://topups-sandbox.reloadly.com',
    description: 'Reloadly API root URL.',
  },
  {
    key: 'store_reloadly_client_id',
    category: 'store',
    label: 'Reloadly Client ID (Secret)',
    value_type: 'string',
    is_secret: true,
    defaultValue: (env) => env.STORE_RELOADLY_CLIENT_ID || '',
    description: 'Reloadly OAuth client ID (encrypted at rest).',
  },
  {
    key: 'store_reloadly_client_secret',
    category: 'store',
    label: 'Reloadly Client Secret (Secret)',
    value_type: 'string',
    is_secret: true,
    defaultValue: (env) => env.STORE_RELOADLY_CLIENT_SECRET || '',
    description: 'Reloadly OAuth client secret (encrypted at rest).',
  },
  {
    key: 'store_webhook_secret',
    category: 'store',
    label: 'Store Webhook HMAC Secret (Secret)',
    value_type: 'string',
    is_secret: true,
    defaultValue: (env) => env.STORE_WEBHOOK_SECRET || '',
    description: 'HMAC-SHA256 secret verifying inbound /webhooks/store/{provider} requests.',
  },

  // --- Swaps & Market ---
  {
    key: 'swaps_enabled',
    category: 'swaps',
    label: 'Enable Instant Swaps',
    value_type: 'boolean',
    is_secret: false,
    defaultValue: (env) => (parseEnvBool(env.SWAPS_ENABLED, false) ? 'true' : 'false'),
    description: 'Master gate for instant VERY <-> NGN swaps.',
  },
  {
    key: 'swaps_quote_ttl_seconds',
    category: 'swaps',
    label: 'Swap Quote TTL (sec)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '30',
    description: 'Executable swap quote expiry window in seconds.',
  },
  {
    key: 'swaps_fee_bps',
    category: 'swaps',
    label: 'Swap Fee (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '50',
    description: 'Instant swap fee in basis points.',
  },
  {
    key: 'swaps_min_kyc_tier',
    category: 'swaps',
    label: 'Swaps Min KYC Tier',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '1',
    description: 'Minimum KYC tier required to request or execute swaps.',
  },
  {
    key: 'swaps_min_very_wei',
    category: 'swaps',
    label: 'Swap Min Size (wei)',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '1000000000000000000',
    description: 'Minimum swap size in VERY wei.',
  },
  {
    key: 'swaps_max_very_wei',
    category: 'swaps',
    label: 'Swap Max Size (wei)',
    value_type: 'string',
    is_secret: false,
    defaultValue: () => '5000000000000000000000',
    description: 'Maximum swap size in VERY wei.',
  },
  {
    key: 'swaps_max_deviation_bps',
    category: 'swaps',
    label: 'Max Market Deviation (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '500',
    description: 'Maximum allowed quote & market outlier deviation in basis points.',
  },

  // --- Earn & Lending ---
  {
    key: 'earn_enabled',
    category: 'lending',
    label: 'Enable Earn Pools',
    value_type: 'boolean',
    is_secret: false,
    defaultValue: (env) => (parseEnvBool(env.EARN_ENABLED, false) ? 'true' : 'false'),
    description: 'Master gate for VERY Earn pools (keep false until legal & custody sign-off).',
  },
  {
    key: 'loans_enabled',
    category: 'lending',
    label: 'Enable Collateral Loans',
    value_type: 'boolean',
    is_secret: false,
    defaultValue: (env) => (parseEnvBool(env.LOANS_ENABLED, false) ? 'true' : 'false'),
    description: 'Master gate for over-collateralized NGN borrowing.',
  },
  {
    key: 'lending_min_kyc_tier',
    category: 'lending',
    label: 'Lending Min KYC Tier',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '1',
    description: 'Minimum KYC tier required for Earn & Borrowing.',
  },
  {
    key: 'loans_initial_ltv_bps',
    category: 'lending',
    label: 'Initial Max LTV (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '5000',
    description: 'Maximum initial Loan-to-Value in basis points.',
  },
  {
    key: 'loans_margin_call_ltv_bps',
    category: 'lending',
    label: 'Margin Call LTV (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '6500',
    description: 'Margin call warning LTV threshold in basis points.',
  },
  {
    key: 'loans_liquidation_ltv_bps',
    category: 'lending',
    label: 'Liquidation LTV (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '7500',
    description: 'Liquidation LTV threshold in basis points.',
  },
  {
    key: 'loans_base_apr_bps',
    category: 'lending',
    label: 'Loan Base APR (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '1800',
    description: 'Annualized loan interest rate in basis points.',
  },
  {
    key: 'loans_origination_fee_bps',
    category: 'lending',
    label: 'Origination Fee (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '100',
    description: 'Loan origination fee in basis points.',
  },
  {
    key: 'loans_liquidation_penalty_bps',
    category: 'lending',
    label: 'Liquidation Penalty (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '500',
    description: 'Penalty fee on collateral liquidation in basis points.',
  },
  {
    key: 'loans_cure_period_hours',
    category: 'lending',
    label: 'Cure Window (hrs)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '24',
    description: 'Grace period in hours after margin call.',
  },
  {
    key: 'loans_stale_price_ttl_minutes',
    category: 'lending',
    label: 'Stale Valuation TTL (min)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '30',
    description: 'Max snapshot age permitted for loan origination.',
  },
  {
    key: 'earn_platform_fee_bps',
    category: 'lending',
    label: 'Earn Platform Fee (bps)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '1000',
    description: 'Platform fee share of accrued Earn yield.',
  },
  {
    key: 'loans_min_ngn_kobo',
    category: 'lending',
    label: 'Min Loan Principal (kobo)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '500000',
    description: 'Minimum loan disbursement principal in NGN kobo.',
  },
  {
    key: 'loans_max_ngn_kobo',
    category: 'lending',
    label: 'Max Loan Principal (kobo)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '500000000',
    description: 'Maximum loan disbursement principal in NGN kobo.',
  },
  {
    key: 'loans_fallback_rate_kobo_per_very',
    category: 'lending',
    label: 'Fallback Collateral Rate (kobo/VERY)',
    value_type: 'integer',
    is_secret: false,
    defaultValue: () => '0',
    description: 'Admin fallback VERY/NGN valuation in kobo used when live 24h P2P volume has fewer than 3 valid trades or snapshot is stale (0 = disabled).',
  },

  // --- System ---
  {
    key: 'emergency_pause',
    category: 'system',
    label: 'Global Emergency Pause',
    value_type: 'boolean',
    is_secret: false,
    defaultValue: (env) => (parseEnvBool(env.VENANCE_EMERGENCY_PAUSE, false) ? 'true' : 'false'),
    description: 'Global emergency pause halting new orders and escrow settlements.',
  },
  {
    key: 'initial_market',
    category: 'system',
    label: 'Initial Market Country Code',
    value_type: 'string',
    is_secret: false,
    defaultValue: (env) => env.VENANCE_INITIAL_MARKET || 'NG',
    description: 'ISO-3166 country code for default customer market profiles.',
  },
];

export const SETTINGS_BY_KEY = new Map<string, SettingDefinition>(
  SETTINGS_CATALOG.map((def) => [def.key, def]),
);

export const URL_SETTING_KEYS = new Set([
  'verychain_rpc_url',
  'verychain_fallback_rpc_url',
  'verychain_veryscan_base_url',
  'termii_base_url',
  'paystack_base_url',
  'store_vtpass_base_url',
  'store_reloadly_base_url',
]);

export type SettingRow = typeof systemSettings.$inferSelect;

export class SettingsResolver {
  private rowsByKey: Map<string, SettingRow>;

  constructor(
    rows: SettingRow[],
    private readonly env: WorkerEnv,
  ) {
    this.rowsByKey = new Map(rows.map((r) => [r.key, r]));
  }

  public static async load(db: Database, env: WorkerEnv): Promise<SettingsResolver> {
    const rows = await db.select().from(systemSettings);
    return new SettingsResolver(rows, env);
  }

  public getRaw(key: string): string | null {
    return this.rowsByKey.get(key)?.value ?? null;
  }

  public hasRow(key: string): boolean {
    return this.rowsByKey.has(key);
  }

  public string(key: string, fallback?: string): string {
    const row = this.rowsByKey.get(key);
    if (row && row.value !== null && row.value !== '') {
      return row.value;
    }
    const def = SETTINGS_BY_KEY.get(key);
    if (def) {
      return def.defaultValue(this.env);
    }
    return fallback ?? '';
  }

  public bool(key: string, fallback = false): boolean {
    const raw = this.rowsByKey.get(key)?.value;
    if (raw !== null && raw !== undefined && raw.trim() !== '') {
      return parseEnvBool(raw, fallback);
    }
    const def = SETTINGS_BY_KEY.get(key);
    if (def) {
      return parseEnvBool(def.defaultValue(this.env), fallback);
    }
    return fallback;
  }

  public int(key: string, fallback = 0): number {
    const raw = this.rowsByKey.get(key)?.value;
    if (raw !== null && raw !== undefined && /^-?\d+$/.test(raw.trim())) {
      return Number.parseInt(raw.trim(), 10);
    }
    const def = SETTINGS_BY_KEY.get(key);
    if (def) {
      const defVal = def.defaultValue(this.env);
      if (/^-?\d+$/.test(defVal)) {
        return Number.parseInt(defVal, 10);
      }
    }
    return fallback;
  }

  public async secret(key: string, fallback = ''): Promise<string> {
    const stored = this.rowsByKey.get(key)?.value;
    if (stored !== null && stored !== undefined && stored.trim() !== '') {
      if (this.env.APP_MASTER_KEY) {
        const decrypted = await decryptSecretValue(stored, this.env.APP_MASTER_KEY);
        if (decrypted !== null) {
          return decrypted;
        }
      }
      if (!stored.startsWith('enc:v1:')) {
        return stored;
      }
    }
    const def = SETTINGS_BY_KEY.get(key);
    return def ? def.defaultValue(this.env) : fallback;
  }

  public activeEscrowAddress(): string {
    return this.string('escrow_shared_address').trim().toLowerCase();
  }

  public earnPoolAddress(): string {
    return this.string('earn_pool_address').trim().toLowerCase();
  }

  public collateralVaultAddress(): string {
    return this.string('collateral_vault_address').trim().toLowerCase();
  }

  public signerMode(): 'manual' | 'remote' {
    const mode = this.string('escrow_signer_mode', 'manual').trim().toLowerCase();
    return mode === 'remote' ? 'remote' : 'manual';
  }
}

export async function validateAndSyncCustody(
  db: Database,
  env: WorkerEnv,
  pendingOverrides: Record<string, string>,
): Promise<void> {
  const resolver = await SettingsResolver.load(db, env);
  const escrow = (pendingOverrides.escrow_shared_address ?? resolver.activeEscrowAddress()).trim().toLowerCase();
  const earn = (pendingOverrides.earn_pool_address ?? resolver.earnPoolAddress()).trim().toLowerCase();
  const vault = (pendingOverrides.collateral_vault_address ?? resolver.collateralVaultAddress()).trim().toLowerCase();

  const isProd = (env.APP_ENV ?? 'local').toLowerCase() === 'production';

  for (const [field, addr] of Object.entries({
    escrow_shared_address: escrow,
    earn_pool_address: earn,
    collateral_vault_address: vault,
  })) {
    if (!/^0x[0-9a-f]{40}$/.test(addr) || addr === '0x0000000000000000000000000000000000000000') {
      throw new AppHttpError(422, `Setting ${field} must be a valid non-zero EVM 0x address.`, {
        [`settings.${field}`]: [`Setting ${field} must be a valid non-zero EVM 0x address.`],
      });
    }

    if (isProd && (PLACEHOLDER_ADDRESSES as readonly string[]).includes(addr)) {
      throw new AppHttpError(422, `Placeholder address cannot be used for ${field} in production.`, {
        [`settings.${field}`]: [`Placeholder address cannot be used for ${field} in production.`],
      });
    }
  }

  if (escrow === earn || escrow === vault || earn === vault) {
    throw new AppHttpError(
      422,
      'P2P escrow, Earn pool, and Collateral vault addresses MUST be strictly distinct and segregated.',
      {
        custody: ['P2P escrow, Earn pool, and Collateral vault addresses MUST be strictly distinct and segregated.'],
      },
    );
  }

  if (
    pendingOverrides.escrow_shared_address !== undefined ||
    pendingOverrides.escrow_max_liability_wei !== undefined ||
    pendingOverrides.escrow_high_value_threshold_wei !== undefined
  ) {
    const maxLiab = (
      pendingOverrides.escrow_max_liability_wei ?? resolver.string('escrow_max_liability_wei')
    ).trim();
    const highVal = (
      pendingOverrides.escrow_high_value_threshold_wei ??
      resolver.string('escrow_high_value_threshold_wei')
    ).trim();

    for (const [k, v] of Object.entries({
      escrow_max_liability_wei: maxLiab,
      escrow_high_value_threshold_wei: highVal,
    })) {
      if (!/^\d+$/.test(v)) {
        throw new AppHttpError(422, `${k} must be a non-negative integer wei string.`, {
          [`settings.${k}`]: [`${k} must be a non-negative integer wei string.`],
        });
      }
    }

    const activeConfigs = await db
      .select()
      .from(escrowWalletConfiguration)
      .where(eq(escrowWalletConfiguration.isActive, true))
      .limit(1);

    const active = activeConfigs[0];
    if (active) {
      const existingByAddr = await db
        .select()
        .from(escrowWalletConfiguration)
        .where(eq(escrowWalletConfiguration.address, escrow))
        .limit(1);

      const target = existingByAddr[0];
      const now = new Date();
      if (target && target.id !== active.id) {
        await db
          .update(escrowWalletConfiguration)
          .set({ isActive: false, updatedAt: now })
          .where(eq(escrowWalletConfiguration.id, active.id));
        await db
          .update(escrowWalletConfiguration)
          .set({
            maxLiabilityWei: maxLiab,
            highValueThresholdWei: highVal,
            isActive: true,
            updatedAt: now,
          })
          .where(eq(escrowWalletConfiguration.id, target.id));
      } else {
        await db
          .update(escrowWalletConfiguration)
          .set({
            address: escrow,
            maxLiabilityWei: maxLiab,
            highValueThresholdWei: highVal,
            updatedAt: now,
          })
          .where(eq(escrowWalletConfiguration.id, active.id));
      }
    }
  }

  if (pendingOverrides.earn_pool_address !== undefined) {
    await db
      .update(lendingPools)
      .set({ poolWalletAddress: earn, updatedAt: new Date() })
      .where(eq(lendingPools.isActive, true));
  }
}

export async function formatSettingsResponse(db: Database, env: WorkerEnv) {
  const rows = await db.select().from(systemSettings);
  const rowsByKey = new Map(rows.map((r) => [r.key, r]));
  const resolver = new SettingsResolver(rows, env);

  const items: Array<Record<string, unknown>> = [];

  for (const def of SETTINGS_CATALOG) {
    const row = rowsByKey.get(def.key);
    if (def.is_secret) {
      const effective = await resolver.secret(def.key, '');
      items.push({
        key: def.key,
        category: def.category,
        label: def.label,
        value: '',
        value_type: def.value_type,
        is_secret: true,
        has_value: effective.trim() !== '',
        masked_preview: maskSecretValue(effective),
        options: def.options ?? null,
        description: def.description,
        updated_at: row?.updatedAt ? row.updatedAt.toISOString() : null,
      });
    } else {
      items.push({
        key: def.key,
        category: def.category,
        label: def.label,
        value: row ? String(row.value ?? '') : def.defaultValue(env),
        value_type: row?.valueType || def.value_type,
        is_secret: false,
        has_value: true,
        masked_preview: null,
        options: def.options ?? null,
        description: row?.description || def.description,
        updated_at: row?.updatedAt ? row.updatedAt.toISOString() : null,
      });
    }
  }

  const catalogKeys = new Set(SETTINGS_CATALOG.map((d) => d.key));
  for (const row of rows) {
    if (catalogKeys.has(row.key)) {
      continue;
    }
    items.push({
      key: row.key,
      category: 'custom',
      label: row.key,
      value: String(row.value ?? ''),
      value_type: row.valueType,
      is_secret: false,
      has_value: true,
      masked_preview: null,
      options: null,
      description: row.description,
      updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    });
  }

  const otpDriver = resolver.string('otp_driver', 'log').toLowerCase();
  const termiiKey = (await resolver.secret('termii_api_key', '')).trim();
  const paystackKey = (await resolver.secret('paystack_secret_key', '')).trim();

  const otpEnabled =
    otpDriver === 'termii'
      ? resolver.bool('otp_enabled', false) && termiiKey !== ''
      : resolver.hasRow('otp_enabled')
        ? resolver.bool('otp_enabled', false)
        : (env.APP_ENV ?? 'local') === 'test';

  return {
    settings: items,
    runtime: {
      app_env: env.APP_ENV || 'local',
      otp_driver: otpDriver,
      otp_enabled: otpEnabled,
      termii_configured: termiiKey !== '',
      bank_resolver_driver: resolver.string('payment_bank_resolver_driver', 'local').toLowerCase(),
      payment_gateway_driver: resolver.string('payment_gateway_driver', 'sandbox').toLowerCase(),
      paystack_configured: paystackKey !== '',
      store_provider_driver: resolver.string('store_provider_driver', 'sandbox').toLowerCase(),
      verychain_chain_id: resolver.int('verychain_chain_id', 4613),
      escrow_signer_mode: resolver.signerMode(),
      escrow_shared_address: resolver.activeEscrowAddress(),
      earn_pool_address: resolver.earnPoolAddress(),
      collateral_vault_address: resolver.collateralVaultAddress(),
    },
  };
}

export async function storeEncryptedOrPlainSetting(
  db: Database,
  env: WorkerEnv,
  staffId: number,
  key: string,
  value: string,
  valueType: string,
  description: string | null,
  isSecret: boolean,
): Promise<void> {
  const storedValue =
    isSecret && value !== ''
      ? await encryptSecretValue(value, env.APP_MASTER_KEY || 'local-dev-master-key-change-me')
      : value;

  const existing = await db
    .select({ id: systemSettings.id })
    .from(systemSettings)
    .where(eq(systemSettings.key, key))
    .limit(1);

  const now = new Date();
  if (existing[0]) {
    await db
      .update(systemSettings)
      .set({
        value: storedValue,
        valueType,
        description,
        updatedByStaffId: staffId,
        updatedAt: now,
      })
      .where(eq(systemSettings.id, existing[0].id));
  } else {
    await db.insert(systemSettings).values({
      key,
      value: storedValue,
      valueType,
      description,
      updatedByStaffId: staffId,
      createdAt: now,
      updatedAt: now,
    });
  }
}

export async function getSettingRowsByKeys(db: Database, keys: string[]): Promise<SettingRow[]> {
  if (keys.length === 0) return [];
  return db.select().from(systemSettings).where(inArray(systemSettings.key, keys));
}
