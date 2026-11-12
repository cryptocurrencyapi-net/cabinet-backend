/**
 * XRP Ledger.
 */
import { ethers } from 'ethers';
import { encrypt, decrypt } from '../shared/crypto.js';
import { BlockchainAdapter, BlockchainConfig, registerBlockchain } from '../shared/blockchains.js';
import { formatUnits, parseUnits } from '../shared/units.js';
import { publicKeyFromSeed, signHex } from '../shared/ed25519.js';

const RIPPLE_ALPHABET = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';
const BITCOIN_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const TO_RIPPLE = new Map([...BITCOIN_ALPHABET].map((c, i) => [c, RIPPLE_ALPHABET[i]]));
const TO_BITCOIN = new Map([...RIPPLE_ALPHABET].map((c, i) => [c, BITCOIN_ALPHABET[i]]));

const ACCOUNT_VERSION = 0x00;
const ADDRESS_REGEX = new RegExp(`^r[${RIPPLE_ALPHABET}]{24,34}$`);

function encodeCheck(payload: ethers.BytesLike): string {
  const checksum = ethers.getBytes(ethers.sha256(ethers.sha256(payload))).slice(0, 4);
  return [...ethers.encodeBase58(ethers.concat([payload, checksum]))].map((c) => TO_RIPPLE.get(c)!).join('');
}

export function addressFromPublicKey(publicKey: ethers.BytesLike): string {
  const key = typeof publicKey === 'string' && /^ed[0-9a-f]{64}$/i.test(publicKey) ? '0x' + publicKey : publicKey;
  const accountId = ethers.getBytes(ethers.ripemd160(ethers.sha256(key)));
  return encodeCheck(ethers.concat([new Uint8Array([ACCOUNT_VERSION]), accountId]));
}

function decodeCheck(value: string, length: number): Uint8Array | null {
  if (!value || [...value].some((c) => !TO_BITCOIN.has(c))) return null;
  let raw: Uint8Array;
  try {
    raw = ethers.getBytes(ethers.toBeHex(ethers.decodeBase58([...value].map((c) => TO_BITCOIN.get(c)!).join('')), length));
  } catch {
    return null;
  }
  return encodeCheck(raw.slice(0, length - 4)) === value ? raw : null;
}

const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const ED25519_SEED_PREFIX = [0x01, 0xe1, 0x4b];
const SECP256K1_SEED_VERSION = 0x21;

const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const sha512Half = (data: ethers.BytesLike): string => ethers.sha512(data).slice(0, 66);

function secpScalar(prefix: ethers.BytesLike): bigint {
  for (let i = 0; ; i++) {
    const k = BigInt(sha512Half(ethers.concat([prefix, u32(i)])));
    if (k > 0n && k < SECP256K1_N) return k;
  }
}

function secpKeyFromEntropy(entropy: Uint8Array): string {
  const root = secpScalar(entropy);
  const rootPublic = new ethers.SigningKey(ethers.toBeHex(root, 32)).compressedPublicKey;
  const intermediate = secpScalar(ethers.concat([rootPublic, u32(0)]));
  return ethers.toBeHex((root + intermediate) % SECP256K1_N, 32);
}

export interface RippleKey {
  algorithm: 'secp256k1' | 'ed25519';
  privateKey: string;
  publicKey: string;
  address: string;
}

export function keyFromSeed(seed: string): RippleKey | null {
  const s = seed.trim();
  if (!s.startsWith('s')) return null;
  const ed = decodeCheck(s, 23);
  if (ed && ED25519_SEED_PREFIX.every((b, i) => ed[i] === b)) {
    const secret = Buffer.from(ethers.getBytes(sha512Half(ed.slice(3, 19))));
    const publicKey = 'ED' + publicKeyFromSeed(secret).toString('hex').toUpperCase();
    return { algorithm: 'ed25519', privateKey: 'ED' + secret.toString('hex').toUpperCase(), publicKey, address: addressFromPublicKey(publicKey) };
  }
  const secp = decodeCheck(s, 21);
  if (secp && secp[0] === SECP256K1_SEED_VERSION) {
    const privateKey = secpKeyFromEntropy(secp.slice(1, 17));
    const publicKey = new ethers.SigningKey(privateKey).compressedPublicKey;
    return { algorithm: 'secp256k1', privateKey, publicKey, address: addressFromPublicKey(publicKey) };
  }
  return null;
}

export function isValidRippleAddress(address: string): boolean {
  if (!ADDRESS_REGEX.test(address)) return false;
  let raw: Uint8Array;
  try {
    const btc = [...address].map((c) => TO_BITCOIN.get(c)!).join('');
    raw = ethers.getBytes(ethers.toBeHex(ethers.decodeBase58(btc), 25));
  } catch {
    return false;
  }
  if (raw[0] !== ACCOUNT_VERSION) return false;
  return encodeCheck(raw.slice(0, 21)) === address;
}

export function signRippleHashes(privateKey: string, hashes: Record<string, string>): Record<string, string> {
  const key = keyFromSeed(privateKey)?.privateKey ?? privateKey;
  const signatures: Record<string, string> = {};
  if (/^ed[0-9a-f]{64}$/i.test(key)) {
    for (const message of Object.keys(hashes)) signatures[message] = signHex('0x' + key.slice(2), message);
    return signatures;
  }
  const signingKey = new ethers.SigningKey(key);
  for (const hash of Object.keys(hashes)) {
    const sig = signingKey.sign(hash.startsWith('0x') ? hash : '0x' + hash);
    signatures[hash] = ethers.concat([sig.r, sig.s]);
  }
  return signatures;
}

export function register() {
  const cfg: BlockchainConfig = {
    code: 'xrp',
    symbol: 'XRP',
    confirmations: 1,
    blockTime: 4,
    explorerAddress: 'https://xrpscan.com/account/',
    explorerTx: 'https://xrpscan.com/tx/',
    coinType: 144,
    addressRegex: ADDRESS_REGEX,
    addressHint: 'r...',
    txHint: '64 hex, no 0x',
    tokenStandard: '',
    derivationPath: "m/44'/144'/N'/0/0",
    prepareWithPublicKey: true,
    destinationTags: true,
    sendHint: 'The network keeps 1 XRP of the balance as a reserve; it cannot be sent. '
      + 'The first payment to a new address must be at least 1 XRP. '
      + 'Exchanges need the destination tag they gave you.',
  };

  const hdWallet = (mnemonic: string, index: number) =>
    ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/${cfg.coinType}'/${index}'/0/0`);

  const adapter: BlockchainAdapter = {
    config: cfg,

    createWallet(encryptionKey: string) {
      const mnemonic = ethers.Mnemonic.entropyToPhrase(ethers.randomBytes(16));
      return {
        mnemonic,
        address: addressFromPublicKey(hdWallet(mnemonic, 0).publicKey),
        seedEncrypted: encrypt(mnemonic, encryptionKey),
      };
    },

    deriveAddress(seedEncrypted: string, index: number, encryptionKey: string): string {
      return addressFromPublicKey(hdWallet(decrypt(seedEncrypted, encryptionKey), index).publicKey);
    },

    derivePrivateKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).privateKey;
    },

    derivePublicKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).publicKey;
    },

    getPublicKeyFromEncryptedKey(keyEncrypted: string, encryptionKey: string): string {
      const stored = decrypt(keyEncrypted, encryptionKey);
      return keyFromSeed(stored)?.publicKey ?? new ethers.SigningKey(stored).compressedPublicKey;
    },

    importPrivateKey(privateKey: string, encryptionKey: string) {
      const key = keyFromSeed(privateKey);
      if (!key) throw new Error('invalid XRP seed: s… or sEd… expected');
      return { address: key.address, keyEncrypted: encrypt(privateKey.trim(), encryptionKey) };
    },

    isValidAddress: isValidRippleAddress,

    signHashes: signRippleHashes,

    parseUnits,
    formatUnits,

    isValidTxHash(txHash: string): boolean {
      return /^[0-9a-fA-F]{64}$/.test(txHash);
    },

    async buildFeeTopupPlan() {
      return { steps: [], error: 'XRP has no tokens to bring a fee for' };
    },
  };

  registerBlockchain('ripple', adapter);
}
