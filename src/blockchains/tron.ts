import { ethers } from 'ethers';
import { encrypt, decrypt } from '../shared/crypto.js';
import {
  BlockchainAdapter, BlockchainConfig, FeeTopupPlan, FeeTopupStep, registerBlockchain,
} from '../shared/blockchains.js';
import { canRentEnergy } from '../shared/energy.js';
import { planDelegation, type DelegationPlan } from '../shared/stake.js';
import { formatUnits, parseUnits } from '../shared/units.js';

const FEE_TOPUP_BUFFER = 1.10;

const ACTIVATION_TRX = 0.1;

const TRON_PREFIX = 0x41;
const TRON_DECIMALS = 6;

function base58Check(payload: ethers.BytesLike): string {
  const checksum = ethers.getBytes(ethers.sha256(ethers.sha256(payload))).slice(0, 4);
  return ethers.encodeBase58(ethers.concat([payload, checksum]));
}

function toTronAddress(evmAddress: string): string {
  return base58Check(ethers.concat([new Uint8Array([TRON_PREFIX]), ethers.getBytes(evmAddress)]));
}

function isValidTronAddress(address: string): boolean {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return false;
  let raw: Uint8Array;
  try {
    raw = ethers.getBytes(ethers.toBeHex(ethers.decodeBase58(address), 25));
  } catch {
    return false;
  }
  if (raw[0] !== TRON_PREFIX) return false;
  const expected = ethers.getBytes(ethers.sha256(ethers.sha256(raw.slice(0, 21)))).slice(0, 4);
  return expected.every((b, i) => b === raw[21 + i]);
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '0'));
  return isFinite(n) ? n : 0;
};

const fmtTrx = (amount: number): string =>
  amount.toFixed(TRON_DECIMALS).replace(/0+$/, '').replace(/\.$/, '');

function buffered(need: number, toBalance: string): number {
  const have = num(toBalance);
  return Math.max(0, (need + have) * FEE_TOPUP_BUFFER - have);
}

export function register() {
  const cfg: BlockchainConfig = {
    code: 'trx',
    symbol: 'TRX',
    confirmations: 20,
    blockTime: 3,
    explorerAddress: 'https://tronscan.org/#/address/',
    explorerTx: 'https://tronscan.org/#/transaction/',
    coinType: 195,
    addressRegex: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
    addressHint: 'T...',
    txHint: '64 hex, no 0x',
    addressScan: true,
    tokenStandard: 'TRC-20',
  };

  const hdWallet = (mnemonic: string, index: number) =>
    ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/${cfg.coinType}'/0'/0/${index}`);

  const adapter: BlockchainAdapter = {
    config: cfg,

    createWallet(encryptionKey: string) {
      const mnemonic = ethers.Mnemonic.entropyToPhrase(ethers.randomBytes(16));
      return {
        mnemonic,
        address: toTronAddress(hdWallet(mnemonic, 0).address),
        seedEncrypted: encrypt(mnemonic, encryptionKey),
      };
    },

    deriveAddress(seedEncrypted: string, index: number, encryptionKey: string): string {
      return toTronAddress(hdWallet(decrypt(seedEncrypted, encryptionKey), index).address);
    },

    derivePrivateKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).privateKey;
    },

    derivePublicKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).publicKey;
    },

    getPublicKeyFromEncryptedKey(keyEncrypted: string, encryptionKey: string): string {
      return new ethers.SigningKey(decrypt(keyEncrypted, encryptionKey)).compressedPublicKey;
    },

    importPrivateKey(privateKey: string, encryptionKey: string) {
      let key = privateKey.trim();
      if (!key.startsWith('0x')) key = '0x' + key;
      return {
        address: toTronAddress(new ethers.Wallet(key).address),
        keyEncrypted: encrypt(key, encryptionKey),
      };
    },

    isValidAddress: isValidTronAddress,

    signHashes(privateKey: string, hashes: Record<string, string>): Record<string, string> {
      const signingKey = new ethers.SigningKey(privateKey);
      const signatures: Record<string, string> = {};
      for (const hash of Object.keys(hashes)) {
        const sig = signingKey.sign(hash.startsWith('0x') ? hash : '0x' + hash);
        signatures[hash] = ethers.concat([sig.r, sig.s, new Uint8Array([sig.yParity])]);
      }
      return signatures;
    },

    parseUnits,
    formatUnits,

    isValidTxHash(txHash: string): boolean {
      return /^[0-9a-fA-F]{64}$/.test(txHash);
    },

    checkPrepared(p: any): string | null {
      if (p?.transaction?.fee_limit == null) return null;
      const feeLimit = Number(p.transaction.fee_limit);
      const needed = Number(p?.fee_calculation?.energy_needed);
      const price = Number(p?.fee_calculation?.energy_price);
      if (!(needed > 0) || !(price > 0)) return null;
      const need = needed * price;
      if (feeLimit >= need) return null;
      return `fee_limit ${feeLimit} sun is below energy_needed ${needed} × energy_price ${price} = ${need} sun`
        + ' — the call would run out of energy, not sent';
    },

    async buildFeeTopupPlan({
      prepareResponse: p, feeSource, toAddress, toBalance, queuedTokenSends, energyOnly, blockchain,
    }): Promise<FeeTopupPlan> {
      const fc = p?.fee_calculation || {};
      const activated = p?.from_activated !== false;
      const estimated = fc.energy_estimated !== false;

      if (!estimated && activated) {
        return {
          steps: [],
          error: 'token transfer would revert as it stands (energy estimate failed — no token balance on the address?)',
        };
      }

      const energyNeeded = num(fc.energy_needed);
      const energyAvailable = num(fc.energy_available);
      const energyOne = Math.max(num(p?.energy_deficit), energyNeeded - energyAvailable, 0);
      const queued = Math.max(1, Math.floor(num(queuedTokenSends)));
      const energyTotal = Math.max(energyOne, energyNeeded * queued - energyAvailable);

      let trxNeed = activated ? num(p?.min_balance_deficit) : 0;
      let rent = estimated && energyTotal > 0;
      let burnReason = '';
      let delegation: DelegationPlan | null = null;
      if (rent && feeSource) {
        delegation = await planDelegation(blockchain, feeSource, energyTotal, energyOne);
        if (delegation) rent = false;
      }
      if (rent) {
        const can = await canRentEnergy(blockchain, energyTotal, energyOne);
        if (can.belowMin || (!can.ok && !energyOnly)) {
          rent = false;
          burnReason = can.reason;
          trxNeed = Math.max(trxNeed, num(p?.balance_deficit));
        }
      }

      const steps: FeeTopupStep[] = [];
      let trxAmount = trxNeed > 0 ? buffered(trxNeed, toBalance) : 0;
      if (!activated) trxAmount = Math.max(trxAmount, ACTIVATION_TRX);
      if (trxAmount > 0) {
        if (!feeSource) {
          return {
            steps: [],
            error: activated
              ? `${fmtTrx(trxAmount)} TRX needed${burnReason ? ' (energy rent unavailable: ' + burnReason + ')' : ' for bandwidth'}, no fee source to send it from`
              : 'address is not activated and there is no fee source to send TRX from',
          };
        }
        steps.push({
          type: 'fee-topup', from: feeSource, to: toAddress, amount: fmtTrx(trxAmount),
          token_contract: null, token_symbol: null,
        });
      }
      if (delegation && feeSource) {
        steps.push({
          type: 'energy-delegate', from: feeSource, to: toAddress, amount: delegation.trx,
          token_contract: null, token_symbol: null,
        });
      }
      if (rent) {
        steps.push({
          type: 'energy-rent',
          from: feeSource || toAddress,
          to: toAddress,
          amount: String(Math.ceil(energyTotal)),
          token_contract: null,
          token_symbol: null,
        });
      }
      return { steps, note: burnReason ? `energy burned as TRX: ${burnReason}` : undefined };
    },
  };

  registerBlockchain('tron', adapter);
}
