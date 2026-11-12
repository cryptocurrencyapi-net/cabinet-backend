import { ethers } from 'ethers';

export function formatUnits(raw: string, decimals: number): string {
  if (!decimals) return raw;
  const padded = raw.padStart(decimals + 1, '0');
  const intPart = padded.slice(0, padded.length - decimals) || '0';
  const fracPart = padded.slice(padded.length - decimals).replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

export function parseUnits(amount: string, decimals: number): bigint {
  return ethers.parseUnits(amount, decimals);
}

/**
 * One way to write an amount: `1.2300`, `01.23` and `1.23` are the same number. Never compare
 * through a float: a token with 18 decimals loses its tail, and two different transfers look
 * equal. An empty string means the value could not be read.
 */
export function normalizeAmount(v: string): string {
  const s = v.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return '';
  const [int, frac = ''] = s.split('.');
  const i = int.replace(/^0+(?=\d)/, '');
  const f = frac.replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
}
