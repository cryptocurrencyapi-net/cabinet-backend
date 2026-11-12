/**
 * Shared EVM adapter logic.
 * All EVM-compatible chains (Ethereum, Polygon, BSC, Arbitrum, etc.) reuse this.
 */
import { ethers } from 'ethers';
import { encrypt, decrypt } from '../shared/crypto.js';
import { BlockchainAdapter, BlockchainConfig, registerBlockchain } from '../shared/blockchains.js';
import { formatUnits, parseUnits } from '../shared/units.js';

/**
 * Safety margin on top of the estimated fee when topping up a temp address
 * for a pending token forward. Absorbs gas price drift between the moment
 * prepareTransaction is called and the moment the forward actually executes.
 * 1.10 = 10% headroom.
 */
const FEE_TOPUP_BUFFER = 1.10;

const GAS_PRICE_BUMP_NUM = 115n;
const GAS_PRICE_BUMP_DEN = 100n;

const MEMPOOL_LIMIT = 10;

const GAS_PRICE_DECIMALS = 9;

function parseChainBig(value: any): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value !== 'string' || !/^(0[xX][0-9a-fA-F]+|\d+)$/.test(value.trim())) return null;
  try { return BigInt(value.trim()); } catch { return null; }
}

function parseChainInt(value: any): number | null {
  const n = parseChainBig(value);
  return n != null && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}

const bump = (v: bigint): bigint => (v * GAS_PRICE_BUMP_NUM) / GAS_PRICE_BUMP_DEN + 1n;
const maxOf = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** Create an EVM adapter for the given config and register it */
export function registerEvmChain(name: string, cfg: BlockchainConfig): void {
  const hdWallet = (mnemonic: string, index: number) =>
    ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/${cfg.coinType}'/0'/0/${index}`);

  const adapter: BlockchainAdapter = {
    config: { ...cfg, mempoolLimit: MEMPOOL_LIMIT, gasPriceDecimals: GAS_PRICE_DECIMALS },

    createWallet(encryptionKey: string) {
      const mnemonic = ethers.Mnemonic.entropyToPhrase(ethers.randomBytes(16));
      return {
        mnemonic,
        address: hdWallet(mnemonic, 0).address,
        seedEncrypted: encrypt(mnemonic, encryptionKey),
      };
    },

    deriveAddress(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).address;
    },

    derivePrivateKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).privateKey;
    },

    derivePublicKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).publicKey;
    },

    getPublicKeyFromEncryptedKey(keyEncrypted: string, encryptionKey: string): string {
      const privKey = decrypt(keyEncrypted, encryptionKey);
      return new ethers.SigningKey(privKey).compressedPublicKey;
    },

    importPrivateKey(privateKey: string, encryptionKey: string) {
      let key = privateKey.trim();
      if (!key.startsWith('0x')) key = '0x' + key;
      const wallet = new ethers.Wallet(key);
      return {
        address: wallet.address,
        keyEncrypted: encrypt(key, encryptionKey),
      };
    },

    isValidAddress(address: string): boolean {
      return ethers.isAddress(address);
    },

    signHashes(privateKey: string, hashes: Record<string, string>): Record<string, string> {
      const signingKey = new ethers.SigningKey(privateKey);
      const signatures: Record<string, string> = {};
      for (const hash of Object.keys(hashes)) {
        const sig = signingKey.sign(hash);
        signatures[hash] = ethers.Signature.from(sig).serialized;
      }
      return signatures;
    },

    parseUnits,
    formatUnits,

    isValidTxHash(txHash: string): boolean {
      return /^0x[0-9a-fA-F]{64}$/.test(txHash);
    },

    async buildFeeTopupPlan({ prepareResponse, feeSource, toAddress, toBalance }) {
      const deficit = parseFloat(prepareResponse?.balance_deficit || '0');
      if (deficit <= 0) return { steps: [] };
      if (!feeSource) return { steps: [], error: 'no fee source to top up from' };
      // +10% buffer applied to the full required fee, not just the shortfall.
      // On a retry topup the shortfall is small but the total fee may already
      // be close to the existing balance — buffering only the shortfall would
      // leave the effective margin under 10% after each retry. Reconstructing
      // the full fee as (deficit + current_balance) keeps the buffer at 10%
      // of the new fee estimate every time.
      const haveBalance = parseFloat(toBalance || '0');
      const requiredFee = deficit + haveBalance;
      const amount = (requiredFee * FEE_TOPUP_BUFFER - haveBalance)
        .toFixed(18).replace(/0+$/, '').replace(/\.$/, '');
      return {
        steps: [{
          type: 'fee-topup',
          from: feeSource,
          to: toAddress,
          amount,
          token_contract: null,
          token_symbol: null,
        }],
      };
    },

    readTxParams(prepareResponse: any) {
      const tx = prepareResponse?.transaction || {};
      const nonce = parseChainInt(tx.nonce);
      const legacy = Number(tx.type) === 0 || tx.max_fee_per_gas == null;
      const maxFee = parseChainBig(legacy ? tx.gas_price : tx.max_fee_per_gas);
      const tip = legacy ? null : parseChainBig(tx.max_priority_fee_per_gas);
      if (maxFee == null || (!legacy && tip == null)) return { nonce, fees: null };
      return { nonce, fees: { maxFee: maxFee.toString(), priorityFee: tip != null ? tip.toString() : null } };
    },

    bumpFees(previous, current) {
      const prevMax = BigInt(previous.maxFee || '0');
      const prevTip = BigInt(previous.priorityFee ?? previous.maxFee ?? '0');
      const curMax = BigInt(current.maxFee || '0');
      if (current.priorityFee == null) {
        return { maxFee: maxOf(maxOf(bump(prevMax), bump(prevTip)), curMax).toString(), priorityFee: null };
      }
      const tip = maxOf(bump(prevTip), BigInt(current.priorityFee));
      const maxFee = maxOf(maxOf(bump(prevMax), curMax), tip);
      return { maxFee: maxFee.toString(), priorityFee: tip.toString() };
    },

    priceFields(fees): Record<string, string> {
      const gwei = (wei: string) => formatUnits(wei, GAS_PRICE_DECIMALS);
      if (fees.priorityFee == null) return { gas_price: gwei(fees.maxFee) };
      return { max_fee_per_gas: gwei(fees.maxFee), max_priority_fee_per_gas: gwei(fees.priorityFee) };
    },
  };

  registerBlockchain(name, adapter);
}
