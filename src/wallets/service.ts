/**
 * Wallet service — thin wrappers around blockchain adapters.
 * No chain-specific logic here.
 */
import { config } from '../config.js';
import { getBlockchain, getBlockchainConfig, getAllBlockchains, type Signature } from '../shared/blockchains.js';
import { decrypt } from '../shared/crypto.js';

export { getAllBlockchains } from '../shared/blockchains.js';

/**
 * Safety margin on top of the expected natural confirmation time before the
 * manual "verify status" button becomes available. 1.10 = 10% headroom over
 * (blockTime × confirmations).
 */
const VERIFY_THRESHOLD_MARGIN = 1.10;

export interface WalletCreateResult {
  mnemonic: string;
  address: string;
  seedEncrypted: string;
}

export function createWallet(blockchain: string): WalletCreateResult {
  return getBlockchain(blockchain).createWallet(config.encryptionKey);
}

export function deriveAddress(blockchain: string, seedEncrypted: string, index: number): string {
  return getBlockchain(blockchain).deriveAddress(seedEncrypted, index, config.encryptionKey);
}

export function derivePrivateKey(blockchain: string, seedEncrypted: string, index: number): string {
  return getBlockchain(blockchain).derivePrivateKey(seedEncrypted, index, config.encryptionKey);
}

export function importPrivateKey(blockchain: string, privateKey: string): { address: string; keyEncrypted: string } {
  return getBlockchain(blockchain).importPrivateKey(privateKey, config.encryptionKey);
}

export function isValidAddress(blockchain: string, address: string): boolean {
  return getBlockchain(blockchain).isValidAddress(address);
}

export function normalizeTokenContract(blockchain: string, contract: string): string {
  const adapter = getBlockchain(blockchain);
  return adapter.normalizeContract ? adapter.normalizeContract(contract) : contract.trim();
}

export function getNativeSymbol(blockchain: string): string {
  return getBlockchainConfig(blockchain).symbol;
}

export function getChainCode(blockchain: string): string {
  return getBlockchainConfig(blockchain).code;
}

export function getExplorerUrl(blockchain: string, address: string): string {
  return getBlockchainConfig(blockchain).explorerAddress + address;
}

export function getExplorerTxUrl(blockchain: string): string {
  return getBlockchainConfig(blockchain).explorerTx;
}

export function getConfirmations(blockchain: string): number {
  return getBlockchainConfig(blockchain).confirmations;
}

export function getBlockTime(blockchain: string): number {
  return getBlockchainConfig(blockchain).blockTime;
}

/**
 * How long after broadcast a transaction should naturally reach its required
 * confirmations count. Used to gate the manual "verify status" button — we don't
 * want users to force-confirm a tx before the network has had a fair chance to do
 * it organically.
 */
export function getVerifyThresholdMs(blockchain: string): number {
  const cfg = getBlockchainConfig(blockchain);
  return Math.round(cfg.blockTime * cfg.confirmations * 1000 * VERIFY_THRESHOLD_MARGIN);
}

export function formatTokenAmount(blockchain: string, raw: string, decimals: number): string {
  return getBlockchain(blockchain).formatUnits(raw, decimals);
}

export function parseTokenAmount(blockchain: string, amount: string, decimals: number): bigint {
  return getBlockchain(blockchain).parseUnits(amount, decimals);
}

export function signHashes(blockchain: string, privateKey: string, hashes: Record<string, string>): Record<string, Signature> {
  return getBlockchain(blockchain).signHashes(privateKey, hashes);
}

export function isValidTxHash(blockchain: string, txHash: string): boolean {
  return getBlockchain(blockchain).isValidTxHash(txHash);
}

interface AddrLite { path_index: number; private_key_encrypted?: string | null; }
interface WalletLite { blockchain: string; seed_encrypted: string; }

/** Public key (hex) for an address — HD-derived if path_index ≥ 0, else from imported private key. */
export function getAddressPublicKey(addr: AddrLite, wallet: WalletLite): string {
  const adapter = getBlockchain(wallet.blockchain);
  if (addr.path_index >= 0) {
    return adapter.derivePublicKey(wallet.seed_encrypted, addr.path_index, config.encryptionKey);
  }
  if (!addr.private_key_encrypted) throw new Error('Address has no key material');
  return adapter.getPublicKeyFromEncryptedKey(addr.private_key_encrypted, config.encryptionKey);
}

/** Private key (hex) for an address. WARNING — secret material; only use when explicitly authorized. */
export function getAddressPrivateKey(addr: AddrLite, wallet: WalletLite): string {
  const adapter = getBlockchain(wallet.blockchain);
  if (addr.path_index >= 0) {
    return adapter.derivePrivateKey(wallet.seed_encrypted, addr.path_index, config.encryptionKey);
  }
  if (!addr.private_key_encrypted) throw new Error('Address has no key material');
  return decrypt(addr.private_key_encrypted, config.encryptionKey);
}
