/**
 * Blockchain registry: config + chain-specific adapter.
 * All blockchain-specific logic lives here. The rest of the app is chain-agnostic.
 */

/** A chain whose fee has one price per unit of size; the price itself is the `normal` level of `getFeeRate`. */
export interface FeeInfo {
  label: string;    // "Gas" for EVM, "Fee rate" for UTXO
  unit: string;     // what `getFeeRate` counts in: "Gwei" for EVM, "sat/vB" for Bitcoin
  decimals: number; // decimal places to shift the rate by for display; 0 — shown as the service gives it
}

export interface BlockchainConfig {
  code: string;             // short code for Core API: 'eth', 'trx', ...
  title?: string;           // human name when the id does not read as one: 'Bitcoin Cash'
  symbol: string;           // native currency symbol: 'ETH', 'TRX', ...
  confirmations: number;    // blocks until tx is considered final
  blockTime: number;        // approximate seconds per block
  explorerAddress: string;  // base URL for address page (append address)
  explorerTx: string;       // base URL for tx page (append txid)
  coinType: number;         // BIP-44 coin type: 60=ETH, 195=TRX, ...
  addressRegex: RegExp;     // validation regex for addresses
  addressHint: string;      // what an address looks like, for input placeholders: '0x...', 'T...'
  txHint: string;           // what a txid looks like, for input placeholders: '0x + 64 hex', '64 hex, no 0x'
  addressScan?: boolean;
  tokenStandard: string;    // what tokens are called on this chain: 'ERC-20', 'TRC-20', 'Jetton'
  feeInfo?: FeeInfo;        // fee rate polling config (gas/energy/etc.)
  derivationPath?: string;
  mempoolLimit?: number;
  gasPriceDecimals?: number;
  prepareWithPublicKey?: boolean;
  feePayer?: boolean;
  destinationTags?: boolean;
  sendComment?: boolean;
  sendHint?: string;
  utxo?: boolean;
  replaceByFee?: boolean;
  cpfp?: boolean;
}

export interface FeeTopupStep {
  type: 'fee-topup' | 'energy-rent' | 'energy-delegate';
  from: string;
  to: string;
  amount: string;
  token_contract: string | null;
  token_symbol: string | null;
}

export interface FeeTopupPlan {
  steps: FeeTopupStep[];
  error?: string;
  note?: string;
}

export interface FeeTopupParams {
  prepareResponse: any;
  feeSource: string | null;
  toAddress: string;
  toBalance: string;
  queuedTokenSends: number;
  energyOnly: boolean;
  blockchain: string;
}

export interface BlockchainAdapter {
  config: BlockchainConfig;

  /** Create a new HD wallet: mnemonic + first address */
  createWallet(encryptionKey: string): { mnemonic: string; address: string; seedEncrypted: string };

  /** Derive address from encrypted seed by HD index */
  deriveAddress(seedEncrypted: string, index: number, encryptionKey: string): string;

  /** Derive private key from encrypted seed by HD index */
  derivePrivateKey(seedEncrypted: string, index: number, encryptionKey: string): string;

  /** Derive public key (hex) from encrypted seed by HD index */
  derivePublicKey(seedEncrypted: string, index: number, encryptionKey: string): string;

  /** Derive public key (hex) from an encrypted-stored private key (imported addresses) */
  getPublicKeyFromEncryptedKey(keyEncrypted: string, encryptionKey: string): string;

  /** Import an external private key → { address, keyEncrypted } */
  importPrivateKey(privateKey: string, encryptionKey: string): { address: string; keyEncrypted: string };

  /** Validate an address string */
  isValidAddress(address: string): boolean;

  signHashes(privateKey: string, hashes: Record<string, string>): Record<string, Signature>;

  signInputs?(hashes: Record<string, string>, keyFor: (address: string) => string | null): Record<string, Signature>;

  normalizeAddress?(address: string): string;

  /** Parse a raw token amount string to bigint given decimals */
  parseUnits(amount: string, decimals: number): bigint;

  /** Format a raw token amount to human-readable string */
  formatUnits(raw: string, decimals: number): string;

  /** Validate a transaction hash string */
  isValidTxHash(txHash: string): boolean;

  normalizeContract?(contract: string): string;

  buildFeeTopupPlan(params: FeeTopupParams): Promise<FeeTopupPlan>;

  readTxParams?(prepareResponse: any): { nonce: number | null; fees: TxFees | null };

  checkPrepared?(prepareResponse: any): string | null;

  bumpFees?(previous: TxFees, current: TxFees): TxFees;

  priceFields?(fees: TxFees): Record<string, string>;
}

export type Signature = string | { signature: string; public_key: string };

export interface TxFees {
  maxFee: string;
  priorityFee: string | null;
}

// --- Registry ---

const adapters = new Map<string, BlockchainAdapter>();

export function registerBlockchain(name: string, adapter: BlockchainAdapter): void {
  adapters.set(name, adapter);
}

export function getBlockchain(name: string): BlockchainAdapter {
  const adapter = adapters.get(name);
  if (!adapter) throw new Error(`Blockchain "${name}" is not registered`);
  return adapter;
}

export function getAllBlockchains(): string[] {
  return [...adapters.keys()];
}

export function getBlockchainConfig(name: string): BlockchainConfig {
  return getBlockchain(name).config;
}

export function parseTag(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n <= 4294967295 ? n : null;
}

export function isUtxo(name: string): boolean {
  return !!adapters.get(name)?.config.utxo;
}

export function normalizeAddress(name: string, address: string): string {
  const adapter = adapters.get(name);
  return adapter?.normalizeAddress ? adapter.normalizeAddress(address) : address;
}

export function usesSendComment(name: string): boolean {
  return !!adapters.get(name)?.config.sendComment;
}

export function usesDestinationTags(name: string): boolean {
  return !!adapters.get(name)?.config.destinationTags;
}

/**
 * Reverse lookup: Core chain code → registered blockchain name.
 * Watchlist callbacks carry the normalized UPPERCASE chain code ("ETH"), not the
 * worker/path name ("eth"), so the comparison is case-insensitive.
 * Returns null for chains this cabinet doesn't know about.
 */
export function getBlockchainByCode(code: string): string | null {
  const needle = String(code || '').toLowerCase();
  for (const [name, adapter] of adapters) {
    if (adapter.config.code.toLowerCase() === needle) return name;
  }
  return null;
}
