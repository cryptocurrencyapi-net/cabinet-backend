import { createHmac, createPrivateKey, createPublicKey, sign as edSign } from 'crypto';
import { ethers } from 'ethers';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519_PREFIX_LEN = 12;

export function privateKeyFromSeed(seed: Buffer) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function publicKeyFromSeed(seed: Buffer): Buffer {
  const spki = createPublicKey(privateKeyFromSeed(seed)).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki.subarray(SPKI_ED25519_PREFIX_LEN));
}

export function slip10Ed25519(mnemonic: string, path: number[]): Buffer {
  const bip39Seed = Buffer.from(
    ethers.getBytes(ethers.Mnemonic.fromPhrase(mnemonic).computeSeed()));

  let I = createHmac('sha512', Buffer.from('ed25519 seed', 'utf8')).update(bip39Seed).digest();
  let k = I.subarray(0, 32);
  let c = I.subarray(32);

  for (const level of path) {
    const step = Buffer.alloc(4);
    step.writeUInt32BE((level | 0x80000000) >>> 0);
    I = createHmac('sha512', c).update(Buffer.concat([Buffer.from([0]), k, step])).digest();
    k = I.subarray(0, 32);
    c = I.subarray(32);
  }
  return Buffer.from(k);
}

export function normalizeSeedHex(privateKey: string): Buffer {
  const hex = privateKey.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('invalid ed25519 private key');
  return Buffer.from(hex, 'hex');
}

export function signHex(privateKey: string, messageHex: string): string {
  const key = privateKeyFromSeed(normalizeSeedHex(privateKey));
  return '0x' + edSign(null, Buffer.from(messageHex.replace(/^0x/, ''), 'hex'), key).toString('hex');
}
