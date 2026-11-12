import { randomBytes, createCipheriv, createDecipheriv, scryptSync, createHmac, createHash, timingSafeEqual } from 'crypto';
import argon2 from 'argon2';

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2.verify(hash, password);
}

export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

const ALGO = 'aes-256-gcm';
const IV_LEN = 16;
const TAG_LEN = 16;

function deriveKey(secret: string): Buffer {
  return scryptSync(secret, 'cabinet-seed-salt', 32);
}

export function encrypt(plaintext: string, secret: string): string {
  const key = deriveKey(secret);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

export function decrypt(ciphertext: string, secret: string): string {
  const key = deriveKey(secret);
  const buf = Buffer.from(ciphertext, 'base64');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const encrypted = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return decipher.update(encrypted) + decipher.final('utf8');
}

export function signRow(table: string, id: number, fields: unknown[], secret: string): string {
  const data = [id, ...fields].map((v) => (v == null ? '' : String(v))).join('|');
  return createHmac('sha256', `${secret}:${table}`).update(data).digest('hex');
}

export function depositDedupKey(blockchain: string, txid: string, walletId: number, toAddress: string, tokenContract: string | null): string {
  return createHash('sha256').update([blockchain, txid, walletId, toAddress.toLowerCase(), (tokenContract || '').toLowerCase()].join('|')).digest('hex');
}

export function signaturesEqual(a: string | null | undefined, b: string): boolean {
  if (!a) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

