import { createHash, randomBytes } from 'crypto';
import { ethers } from 'ethers';
import { encrypt, decrypt } from '../shared/crypto.js';
import { BlockchainAdapter, BlockchainConfig, registerBlockchain } from '../shared/blockchains.js';
import { formatUnits, parseUnits } from '../shared/units.js';
import { publicKeyFromSeed, slip10Ed25519, normalizeSeedHex, signHex } from '../shared/ed25519.js';

const FEE_TOPUP_BUFFER = 1.10;
const TON_DECIMALS = 9;

const SUBWALLET_ID = 698_983_191;

const WALLET_V4R2_CODE_HASH = Buffer.from(
  'feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0', 'hex');
const WALLET_V4R2_CODE_DEPTH = 7;

interface CellRef {
  hash: Buffer;
  depth: number;
}

function cell(bits: string, refs: CellRef[] = []): CellRef {
  const padded = bits.length % 8 ? bits + '1' + '0'.repeat(7 - (bits.length % 8)) : bits;
  const data = Buffer.from((padded.match(/.{8}/g) || []).map((b) => parseInt(b, 2)));
  const head = Buffer.from([refs.length, Math.ceil(bits.length / 8) + Math.floor(bits.length / 8)]);

  const depths = Buffer.concat(refs.map((r) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(r.depth);
    return b;
  }));

  return {
    hash: createHash('sha256')
      .update(Buffer.concat([head, data, depths, ...refs.map((r) => r.hash)]))
      .digest(),
    depth: refs.length ? 1 + Math.max(...refs.map((r) => r.depth)) : 0,
  };
}

const uintBits = (v: number, width: number) => v.toString(2).padStart(width, '0');
const bytesBits = (b: Buffer) => [...b].map((x) => x.toString(2).padStart(8, '0')).join('');

export function walletAddress(publicKey: Buffer): string {
  const data = cell(
    uintBits(0, 32) + uintBits(SUBWALLET_ID, 32) + bytesBits(publicKey) + '0',
  );
  const stateInit = cell('00110', [
    { hash: WALLET_V4R2_CODE_HASH, depth: WALLET_V4R2_CODE_DEPTH },
    data,
  ]);
  return `0:${stateInit.hash.toString('hex')}`;
}

function crc16Ccitt(data: Buffer): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function toUserFriendly(raw: string, bounceable = false): string {
  const [wc, hex] = raw.split(':');
  const body = Buffer.concat([
    Buffer.from([bounceable ? 0x11 : 0x51, Number(wc) < 0 ? 256 + Number(wc) : Number(wc)]),
    Buffer.from(hex, 'hex'),
  ]);
  const crc = Buffer.alloc(2);
  crc.writeUInt16BE(crc16Ccitt(body));
  return Buffer.concat([body, crc]).toString('base64url');
}

export function fromUserFriendly(address: string): string | null {
  let buf: Buffer;
  try {
    buf = Buffer.from(address, 'base64url');
  } catch {
    return null;
  }
  if (buf.length !== 36) return null;
  const body = buf.subarray(0, 34);
  if (buf.readUInt16BE(34) !== crc16Ccitt(body)) return null;

  if ((body[0] & 0x3f) !== 0x11) return null;
  const wc = body[1] === 0xff ? -1 : body[1];
  return `${wc}:${body.subarray(2).toString('hex')}`;
}

function seedForIndex(mnemonic: string, index: number): Buffer {
  return slip10Ed25519(mnemonic, [44, 607, 0, 0, index]);
}

export function register() {
  const cfg: BlockchainConfig = {
    code: 'ton',
    symbol: 'TON',
    confirmations: 85,
    blockTime: 0.4,
    explorerAddress: 'https://tonviewer.com/',
    explorerTx: 'https://tonviewer.com/transaction/',
    coinType: 607,
    addressRegex: /^[EU]Q[A-Za-z0-9_-]{46}$/,
    addressHint: 'UQ... / EQ...',
    txHint: '64 hex',
    tokenStandard: 'Jetton',
    derivationPath: "m/44'/607'/0'/0'/N'",
    prepareWithPublicKey: true,
    sendComment: true,
  };

  const adapter: BlockchainAdapter = {
    config: cfg,

    createWallet(encryptionKey: string) {
      const mnemonic = ethers.Mnemonic.entropyToPhrase(randomBytes(16));
      const seed = seedForIndex(mnemonic, 0);
      return {
        mnemonic,
        address: toUserFriendly(walletAddress(publicKeyFromSeed(seed))),
        seedEncrypted: encrypt(mnemonic, encryptionKey),
      };
    },

    deriveAddress(seedEncrypted: string, index: number, encryptionKey: string): string {
      const seed = seedForIndex(decrypt(seedEncrypted, encryptionKey), index);
      return toUserFriendly(walletAddress(publicKeyFromSeed(seed)));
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
      const seed = normalizeSeedHex(privateKey);
      return {
        address: toUserFriendly(walletAddress(publicKeyFromSeed(seed))),
        keyEncrypted: encrypt('0x' + seed.toString('hex'), encryptionKey),
      };
    },

    isValidAddress(address: string): boolean {
      const raw = address.trim();
      if (/^-?\d+:[0-9a-fA-F]{64}$/.test(raw)) return true;
      return fromUserFriendly(raw) !== null;
    },

    signHashes(privateKey: string, hashes: Record<string, string>): Record<string, string> {
      const signatures: Record<string, string> = {};
      for (const hash of Object.keys(hashes)) signatures[hash] = signHex(privateKey, hash);
      return signatures;
    },

    parseUnits,
    formatUnits,

    normalizeContract(contract: string): string {
      const v = contract.trim();
      const raw = /^-?\d+:[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : fromUserFriendly(v);
      return raw ? toUserFriendly(raw, true) : v;
    },

    isValidTxHash(txHash: string): boolean {
      return /^[0-9a-fA-F]{64}$/.test(txHash);
    },

    async buildFeeTopupPlan({ prepareResponse, feeSource, toAddress, toBalance }) {
      const deficit = parseFloat(prepareResponse?.balance_deficit || '0');
      if (deficit <= 0) return { steps: [] };
      if (!feeSource) return { steps: [], error: 'no fee source to top up from' };
      const haveBalance = parseFloat(toBalance || '0');
      const amount = ((deficit + haveBalance) * FEE_TOPUP_BUFFER - haveBalance)
        .toFixed(TON_DECIMALS).replace(/0+$/, '').replace(/\.$/, '');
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
  };

  registerBlockchain('ton', adapter);
}
