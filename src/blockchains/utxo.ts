import { ethers } from 'ethers';
import { encrypt, decrypt } from '../shared/crypto.js';
import { BlockchainAdapter, BlockchainConfig, registerBlockchain } from '../shared/blockchains.js';
import { formatUnits, parseUnits } from '../shared/units.js';

export interface UtxoNetwork {
  name: string;
  title?: string;
  code: string;
  symbol: string;
  confirmations: number;
  blockTime: number;
  coinType: number;
  explorerAddress: string;
  explorerTx: string;
  addressType: 'p2wpkh' | 'p2pkh';
  pubKeyHash: number;
  scriptHash: number;
  wif: number;
  hrp?: string;
  cashAddrPrefix?: string;
  feeUnit: string;
  replaceByFee: boolean;
  cpfp: boolean;
  addressHint: string;
  sendHint: string;
}

// --- hash160, base58check ----------------------------------------------------

export const hash160 = (data: ethers.BytesLike): Uint8Array => ethers.getBytes(ethers.ripemd160(ethers.sha256(data)));

function checksum(payload: Uint8Array): Uint8Array {
  return ethers.getBytes(ethers.sha256(ethers.sha256(payload))).slice(0, 4);
}

export function base58CheckEncode(version: number, payload: Uint8Array): string {
  const body = ethers.concat([new Uint8Array([version]), payload]);
  return ethers.encodeBase58(ethers.concat([body, checksum(ethers.getBytes(body))]));
}

function base58CheckDecode(value: string, length: number): [number, Uint8Array] | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(value)) return null;
  let raw: Uint8Array;
  try {
    raw = ethers.getBytes(ethers.toBeHex(ethers.decodeBase58(value), length));
  } catch {
    return null;
  }
  const body = raw.slice(0, length - 4);
  if (ethers.hexlify(checksum(body)) !== ethers.hexlify(raw.slice(length - 4))) return null;
  if (ethers.encodeBase58(raw) !== value) return null;
  return [body[0], body.slice(1)];
}

// --- bech32 (BIP173, SegWit v0) ----------------------------------------------

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk = (chk ^ BECH32_GEN[i]) >>> 0;
  }
  return chk;
}

const hrpExpand = (hrp: string): number[] =>
  [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data: ArrayLike<number>, from: number, to: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (let i = 0; i < data.length; i++) {
    acc = (acc << from) | data[i];
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
    acc &= (1 << bits) - 1;
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max)) {
    return null;
  }
  return out;
}

/** P2WPKH: bech32(hrp, 0, hash160). */
export function bech32Encode(hrp: string, program: Uint8Array): string {
  const data = [0, ...convertBits(program, 8, 5, true)!];
  const mod = bech32Polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...check].map((d) => CHARSET[d]).join('')}`;
}

export function bech32DecodeP2wpkh(address: string, hrp: string): Uint8Array | null {
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) return null;
  const s = address.toLowerCase();
  const sep = s.lastIndexOf('1');
  if (sep < 1 || s.slice(0, sep) !== hrp || s.length - sep - 1 < 7 || s.length > 90) return null;
  const data: number[] = [];
  for (const c of s.slice(sep + 1)) {
    const d = CHARSET.indexOf(c);
    if (d < 0) return null;
    data.push(d);
  }
  if (bech32Polymod([...hrpExpand(hrp), ...data]) !== 1) return null;
  if (data[0] !== 0) return null;
  const program = convertBits(data.slice(1, -6), 5, 8, false);
  return program && program.length === 20 ? new Uint8Array(program) : null;
}

// --- CashAddr (Bitcoin Cash) -------------------------------------------------

const CASHADDR_GEN = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];

function cashAddrPolymod(values: number[]): bigint {
  let c = 1n;
  for (const d of values) {
    const top = c >> 35n;
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
    for (let i = 0; i < 5; i++) if ((top >> BigInt(i)) & 1n) c ^= CASHADDR_GEN[i];
  }
  return c ^ 1n;
}

const prefixExpand = (prefix: string): number[] => [...[...prefix].map((c) => c.charCodeAt(0) & 31), 0];

export function cashAddrEncode(prefix: string, type: 0 | 1, hash: Uint8Array): string {
  const payload = convertBits([type << 3, ...hash], 8, 5, true)!;
  const mod = cashAddrPolymod([...prefixExpand(prefix), ...payload, 0, 0, 0, 0, 0, 0, 0, 0]);
  const check = Array.from({ length: 8 }, (_, i) => Number((mod >> BigInt(5 * (7 - i))) & 31n));
  return `${prefix}:${[...payload, ...check].map((d) => CHARSET[d]).join('')}`;
}

export function cashAddrDecode(address: string, prefix: string): [0 | 1, Uint8Array] | null {
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) return null;
  let s = address.toLowerCase();
  if (s.includes(':')) {
    if (!s.startsWith(`${prefix}:`)) return null;
    s = s.slice(prefix.length + 1);
  }
  const data: number[] = [];
  for (const c of s) {
    const d = CHARSET.indexOf(c);
    if (d < 0) return null;
    data.push(d);
  }
  if (data.length < 9 || cashAddrPolymod([...prefixExpand(prefix), ...data]) !== 0n) return null;
  const payload = convertBits(data.slice(0, -8), 5, 8, false);
  if (!payload || payload.length !== 21 || (payload[0] & 0x07) !== 0) return null;
  const type = payload[0] >> 3;
  if (type > 3) return null;
  return [(type & 1) as 0 | 1, new Uint8Array(payload.slice(1))];
}

export function addressFromPublicKey(net: UtxoNetwork, publicKey: ethers.BytesLike, type = net.addressType): string {
  const h = hash160(publicKey);
  if (type === 'p2wpkh') {
    if (!net.hrp) throw new Error(`${net.name} has no SegWit addresses`);
    return bech32Encode(net.hrp, h);
  }
  return net.cashAddrPrefix ? cashAddrEncode(net.cashAddrPrefix, 0, h) : base58CheckEncode(net.pubKeyHash, h);
}

export function isValidUtxoAddress(net: UtxoNetwork, address: string): boolean {
  const a = address.trim();
  if (net.cashAddrPrefix) return !!cashAddrDecode(a, net.cashAddrPrefix);
  if (net.hrp && bech32DecodeP2wpkh(a, net.hrp)) return true;
  const decoded = base58CheckDecode(a, 25);
  return !!decoded && (decoded[0] === net.pubKeyHash || decoded[0] === net.scriptHash);
}

export function canonicalUtxoAddress(net: UtxoNetwork, address: string): string {
  const a = address.trim();
  if (net.cashAddrPrefix) {
    const d = cashAddrDecode(a, net.cashAddrPrefix);
    return d ? cashAddrEncode(net.cashAddrPrefix, d[0], d[1]) : a;
  }
  if (net.hrp && bech32DecodeP2wpkh(a, net.hrp)) return a.toLowerCase();
  return a;
}

export interface UtxoKey {
  /** `0x` + 64 hex. */
  privateKey: string;
  publicKey: string;
  type: 'p2wpkh' | 'p2pkh';
  address: string;
}

const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

export function parseUtxoKey(net: UtxoNetwork, input: string): UtxoKey {
  let s = input.trim();
  let type = net.addressType;
  const m = /^(p2wpkh|p2pkh|p2wpkh-p2sh):(.+)$/i.exec(s);
  if (m) {
    const t = m[1].toLowerCase();
    if (t === 'p2wpkh-p2sh') throw new Error('p2wpkh-p2sh (nested SegWit, 3…) addresses are not supported: the service cannot spend them');
    if (t === 'p2wpkh' && !net.hrp) throw new Error(`${net.name} has no SegWit addresses: use p2pkh: or no prefix`);
    type = t as 'p2wpkh' | 'p2pkh';
    s = m[2].trim();
  }

  let hex: string;
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(s)) {
    hex = '0x' + s.replace(/^0x/i, '').toLowerCase();
  } else {
    const compressed = base58CheckDecode(s, 38);
    if (!compressed) {
      if (base58CheckDecode(s, 37)) throw new Error('uncompressed WIF keys are not supported: export the key as compressed');
      throw new Error('invalid private key: WIF or 64 hex expected');
    }
    const [version, body] = compressed;
    if (version !== net.wif) throw new Error(`this WIF key is not for ${net.name}`);
    if (body[32] !== 0x01) throw new Error('invalid WIF key');
    hex = ethers.hexlify(body.slice(0, 32));
  }
  const k = BigInt(hex);
  if (k <= 0n || k >= SECP256K1_N) throw new Error('invalid private key');
  const publicKey = new ethers.SigningKey(hex).compressedPublicKey;
  return { privateKey: hex, publicKey, type, address: addressFromPublicKey(net, publicKey, type) };
}

export function exportUtxoKey(net: UtxoNetwork, privateKey: string, type = net.addressType): string {
  const wif = base58CheckEncode(net.wif, ethers.getBytes(ethers.concat([privateKey, '0x01'])));
  return type === 'p2wpkh' ? `p2wpkh:${wif}` : wif;
}

export function derSignature(r: string, s: string): string {
  const int = (hex: string) => {
    let b = [...ethers.getBytes(hex)];
    while (b.length > 1 && b[0] === 0) b = b.slice(1);
    if (b[0] & 0x80) b = [0, ...b];
    return [0x02, b.length, ...b];
  };
  const body = [...int(r), ...int(s)];
  return ethers.hexlify(new Uint8Array([0x30, body.length, ...body])).slice(2);
}

export function signUtxoInputs(
  net: UtxoNetwork, hashes: Record<string, string>, keyFor: (address: string) => string | null,
): Record<string, { signature: string; public_key: string }> {
  const out: Record<string, { signature: string; public_key: string }> = {};
  const keys = new Map<string, UtxoKey>();
  for (const [hash, address] of Object.entries(hashes)) {
    const canonical = canonicalUtxoAddress(net, String(address));
    let key = keys.get(canonical);
    if (!key) {
      const stored = keyFor(canonical);
      if (!stored) throw new Error(`The service asks for a signature of ${address}, which is not an address of this send`);
      const parsed = parseUtxoKey(net, stored);
      const own = [addressFromPublicKey(net, parsed.publicKey, 'p2pkh')];
      if (net.hrp) own.push(addressFromPublicKey(net, parsed.publicKey, 'p2wpkh'));
      if (!own.includes(canonical)) throw new Error(`The key does not match input address ${address}`);
      key = parsed;
      keys.set(canonical, key);
    }
    const sig = new ethers.SigningKey(key.privateKey).sign(hash.startsWith('0x') ? hash : '0x' + hash);
    out[hash] = { signature: derSignature(sig.r, sig.s), public_key: key.publicKey.slice(2) };
  }
  return out;
}

export function utxoPath(net: UtxoNetwork, index: number | 'N'): string {
  return `m/${net.addressType === 'p2wpkh' ? 84 : 44}'/${net.coinType}'/0'/0/${index}`;
}

export function registerUtxoChain(net: UtxoNetwork): void {
  const cfg: BlockchainConfig = {
    code: net.code,
    title: net.title,
    symbol: net.symbol,
    confirmations: net.confirmations,
    blockTime: net.blockTime,
    explorerAddress: net.explorerAddress,
    explorerTx: net.explorerTx,
    coinType: net.coinType,
    addressRegex: /^[0-9A-Za-z:]{25,90}$/,
    addressHint: net.addressHint,
    txHint: '64 hex, no 0x',
    addressScan: true,
    tokenStandard: '',
    feeInfo: { label: 'Fee rate', unit: net.feeUnit, method: 'getFeeRate', decimals: 0 },
    derivationPath: utxoPath(net, 'N'),
    utxo: true,
    replaceByFee: net.replaceByFee,
    cpfp: net.cpfp,
    sendHint: net.sendHint,
  };

  const hdWallet = (mnemonic: string, index: number) =>
    ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, utxoPath(net, index));

  const adapter: BlockchainAdapter = {
    config: cfg,

    createWallet(encryptionKey: string) {
      const mnemonic = ethers.Mnemonic.entropyToPhrase(ethers.randomBytes(16));
      return {
        mnemonic,
        address: addressFromPublicKey(net, hdWallet(mnemonic, 0).publicKey),
        seedEncrypted: encrypt(mnemonic, encryptionKey),
      };
    },

    deriveAddress(seedEncrypted: string, index: number, encryptionKey: string): string {
      return addressFromPublicKey(net, hdWallet(decrypt(seedEncrypted, encryptionKey), index).publicKey);
    },

    derivePrivateKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return exportUtxoKey(net, hdWallet(decrypt(seedEncrypted, encryptionKey), index).privateKey);
    },

    derivePublicKey(seedEncrypted: string, index: number, encryptionKey: string): string {
      return hdWallet(decrypt(seedEncrypted, encryptionKey), index).publicKey.slice(2);
    },

    getPublicKeyFromEncryptedKey(keyEncrypted: string, encryptionKey: string): string {
      return parseUtxoKey(net, decrypt(keyEncrypted, encryptionKey)).publicKey.slice(2);
    },

    importPrivateKey(privateKey: string, encryptionKey: string) {
      const key = parseUtxoKey(net, privateKey);
      return { address: key.address, keyEncrypted: encrypt(privateKey.trim(), encryptionKey) };
    },

    isValidAddress: (address: string) => isValidUtxoAddress(net, address),

    normalizeAddress: (address: string) => canonicalUtxoAddress(net, address),

    signHashes(privateKey: string, hashes: Record<string, string>) {
      const own = parseUtxoKey(net, privateKey);
      const mine = new Set([addressFromPublicKey(net, own.publicKey, 'p2pkh')]);
      if (net.hrp) mine.add(addressFromPublicKey(net, own.publicKey, 'p2wpkh'));
      return signUtxoInputs(net, hashes, (address) => (mine.has(address) ? privateKey : null));
    },

    signInputs(hashes: Record<string, string>, keyFor: (address: string) => string | null) {
      return signUtxoInputs(net, hashes, keyFor);
    },

    parseUnits,
    formatUnits,

    isValidTxHash(txHash: string): boolean {
      return /^[0-9a-fA-F]{64}$/.test(txHash);
    },

    async buildFeeTopupPlan() {
      return { steps: [], error: `${net.symbol} has no tokens to bring a fee for` };
    },
  };

  registerBlockchain(net.name, adapter);
}
