import { randomBytes } from 'crypto';
import { ethers } from 'ethers';
import { encrypt, decrypt } from '../shared/crypto.js';
import { BlockchainAdapter, BlockchainConfig, registerBlockchain } from '../shared/blockchains.js';
import { formatUnits, parseUnits } from '../shared/units.js';
import { publicKeyFromSeed, slip10Ed25519, normalizeSeedHex, signHex } from '../shared/ed25519.js';

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

function seedForIndex(mnemonic: string, index: number): Buffer {
  return slip10Ed25519(mnemonic, [44, 501, index, 0]);
}

export function toBase58(bytes: Uint8Array): string {
  return ethers.encodeBase58(bytes);
}

export function fromBase58(value: string, length: number): Buffer | null {
  if (!BASE58.test(value)) return null;
  try {
    const bytes = Buffer.from(ethers.getBytes(ethers.toBeHex(ethers.decodeBase58(value), length)));
    return toBase58(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

function addressFromSeed(seed: Buffer): string {
  return toBase58(publicKeyFromSeed(seed));
}

export function seedFromPrivateKey(privateKey: string): Buffer {
  const key = privateKey.trim().replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(key)) return Buffer.from(key, 'hex');

  const pair = /^[0-9a-fA-F]{128}$/.test(key) ? Buffer.from(key, 'hex') : fromBase58(key, 64);
  if (!pair) throw new Error('invalid Solana private key: hex seed, hex or base58 keypair expected');
  const seed = pair.subarray(0, 32);
  if (!publicKeyFromSeed(seed).equals(pair.subarray(32))) {
    throw new Error('invalid Solana private key: public half does not match the seed');
  }
  return Buffer.from(seed);
}

export function register() {
  const cfg: BlockchainConfig = {
    code: 'sol',
    symbol: 'SOL',
    confirmations: 32,
    blockTime: 0.2,
    explorerAddress: 'https://solscan.io/account/',
    explorerTx: 'https://solscan.io/tx/',
    coinType: 501,
    addressRegex: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
    addressHint: 'Base58, 32–44 chars',
    txHint: 'Base58 signature',
    tokenStandard: 'SPL',
    derivationPath: "m/44'/501'/N'/0'",
    feePayer: true,
  };

  const adapter: BlockchainAdapter = {
    config: cfg,

    createWallet(encryptionKey: string) {
      const mnemonic = ethers.Mnemonic.entropyToPhrase(randomBytes(16));
      return {
        mnemonic,
        address: addressFromSeed(seedForIndex(mnemonic, 0)),
        seedEncrypted: encrypt(mnemonic, encryptionKey),
      };
    },

    deriveAddress(seedEncrypted: string, index: number, encryptionKey: string): string {
      return addressFromSeed(seedForIndex(decrypt(seedEncrypted, encryptionKey), index));
    },

    derivePrivateKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return '0x' + seedForIndex(decrypt(seedEncrypted, encryptionKey), index).toString('hex');
    },

    derivePublicKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      const seed = seedForIndex(decrypt(seedEncrypted, encryptionKey), index);
      return '0x' + publicKeyFromSeed(seed).toString('hex');
    },

    getPublicKeyFromEncryptedKey(keyEncrypted: string, encryptionKey: string): string {
      return '0x' + publicKeyFromSeed(
        normalizeSeedHex(decrypt(keyEncrypted, encryptionKey))).toString('hex');
    },

    importPrivateKey(privateKey: string, encryptionKey: string) {
      const seed = seedFromPrivateKey(privateKey);
      return {
        address: addressFromSeed(seed),
        keyEncrypted: encrypt('0x' + seed.toString('hex'), encryptionKey),
      };
    },

    isValidAddress(address: string): boolean {
      return fromBase58(address.trim(), 32) !== null;
    },

    signHashes(privateKey: string, hashes: Record<string, string>): Record<string, string> {
      const signatures: Record<string, string> = {};
      for (const message of Object.keys(hashes)) signatures[message] = signHex(privateKey, message);
      return signatures;
    },

    parseUnits,
    formatUnits,

    isValidTxHash(txHash: string): boolean {
      return /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(txHash) && fromBase58(txHash, 64) !== null;
    },

    async buildFeeTopupPlan({ prepareResponse }) {
      return {
        steps: [],
        error: `not enough SOL for the fee on the sender itself (deficit ${prepareResponse?.balance_deficit ?? '?'} SOL)`,
      };
    },
  };

  registerBlockchain('solana', adapter);
}
