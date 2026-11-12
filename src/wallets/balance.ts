import { ethers } from 'ethers';
import { getDb } from '../db/connection.js';
import { coreGetBalance, coreGetTokenBalance, CoreBusyError } from '../shared/core-api.js';
import { upsertTokenBalance, findToken, findAddress } from '../shared/db-helpers.js';
import { normalizeAddress } from '../shared/blockchains.js';
import { emit } from '../events/bus.js';
import { formatTokenAmount } from './service.js';
import { logEvent } from '../shared/wallet-log.js';

interface AddrRow { id: number; wallet_id?: number; address: string; balance_native?: string | null; tag?: number | string | null; }

async function balanceRowOf(walletId: number, addr: AddrRow): Promise<AddrRow> {
  if (addr.tag == null) return addr;
  const base = await getDb()('addresses').where('wallet_id', walletId).where('address', addr.address).whereNull('tag').first();
  return base || addr;
}
interface WalletRow { id: number; user_id: number; blockchain: string; }
interface TokenRow { id: number; symbol_id: string; contract: string; decimals: number; }

export async function applyNativeBalance(walletId: number, addressId: number, balance: string): Promise<void> {
  await getDb()('addresses').where('id', addressId).update({
    balance_native: balance,
    balance_updated_at: Date.now(),
  });
  emit({ type: 'address.balance', wallet_id: walletId, address_id: addressId, contract: null, balance });
}

export async function applyTokenBalance(walletId: number, addressId: number, token: TokenRow, raw: string, blockchain: string): Promise<string> {
  await upsertTokenBalance(addressId, token.id, raw);
  const formatted = formatTokenAmount(blockchain, raw, token.decimals);
  emit({ type: 'address.balance', wallet_id: walletId, address_id: addressId, contract: token.contract, balance: formatted });
  return formatted;
}

export async function refreshBalance(
  wallet: WalletRow,
  addr: AddrRow,
  token: TokenRow | null,
  reason = 'Balance check',
): Promise<{ formatted: string; raw: string }> {
  const label = token ? `${reason} (${token.symbol_id})` : reason;
  addr = await balanceRowOf(wallet.id, addr);
  try {
    if (!token) {
      const balance = String(await coreGetBalance(wallet.blockchain, addr.address));
      await applyNativeBalance(wallet.id, addr.id, balance);
      logEvent(wallet.user_id, wallet.id, 'addr', addr.address, label, balance);
      return { formatted: balance, raw: balance };
    }
    const raw = await coreGetTokenBalance(wallet.blockchain, addr.address, token.contract);
    const formatted = await applyTokenBalance(wallet.id, addr.id, token, raw, wallet.blockchain);
    logEvent(wallet.user_id, wallet.id, 'addr', addr.address, label, formatted);
    return { formatted, raw };
  } catch (err: any) {
    logEvent(wallet.user_id, wallet.id, 'addr', addr.address, label, err?.message || String(err), true);
    throw err;
  }
}

export async function refreshAfterEvent(
  walletId: number,
  addressId: number,
  assets: { native: boolean; tokenContract?: string | null },
  reason: string,
): Promise<void> {
  const db = getDb();
  const wallet = await db('wallets').where('id', walletId).first();
  const addr = await db('addresses').where('id', addressId).first();
  if (!wallet || !addr) return;

  if (assets.native) {
    await refreshBalance(wallet, addr, null, reason).catch(() => {});
  }
  if (assets.tokenContract) {
    const token = await findToken(walletId, assets.tokenContract);
    if (token) await refreshBalance(wallet, addr, token, reason).catch(() => {});
  }
}

export async function refreshAddresses(walletId: number, addresses: string[], reason: string, skipId?: number): Promise<void> {
  const db = getDb();
  const wallet = await db('wallets').where('id', walletId).first();
  if (!wallet) return;
  const seen = new Set<number>();
  for (const address of addresses) {
    const addr = await findAddress(walletId, normalizeAddress(wallet.blockchain, address));
    if (!addr || addr.id === skipId || seen.has(addr.id)) continue;
    seen.add(addr.id);
    await refreshBalance(wallet, addr, null, reason).catch(() => {});
  }
}

export const BALANCE_ROUND_MS = 10_000;
export const BALANCE_ROUND_MAX = 200;

export async function refreshOldestBalances(
  wallet: WalletRow, limit = BALANCE_ROUND_MAX, budgetMs = BALANCE_ROUND_MS,
): Promise<{ read: number; failed: number; paused: boolean }> {
  const started = Date.now();
  const rows = await getDb()('addresses').where('wallet_id', wallet.id).whereNull('tag')
    .orderByRaw('COALESCE(balance_updated_at, 0) ASC').orderBy('id', 'asc').limit(limit) as any[];
  let read = 0;
  let failed = 0;
  for (const a of rows) {
    if (Date.now() - started >= budgetMs) break;
    try {
      await applyNativeBalance(wallet.id, a.id, String(await coreGetBalance(wallet.blockchain, a.address)));
      read += 1;
    } catch (err) {
      if (err instanceof CoreBusyError) return { read, failed, paused: true };
      failed += 1;
    }
  }
  return { read, failed, paused: false };
}

/**
 * Sum of decimal-formatted balance strings (used for native sums via from=*).
 * Internally scales to 18 decimals via BigInt — safe up to ~1e59 wei equivalent.
 * Trailing zeros and dot are stripped to match Core's `0` style instead of `0.0`.
 */
export function sumDecimalStrings(values: string[]): string {
  let total = 0n;
  for (const v of values) {
    if (!v) continue;
    total += ethers.parseUnits(v, 18);
  }
  const s = ethers.formatUnits(total, 18);
  const stripped = s.replace(/\.?0+$/, '');
  return stripped || '0';
}

/** Sum of raw token amounts, then formatted with the chain's adapter + decimals. */
export function sumTokenRaws(rawValues: string[], blockchain: string, decimals: number): string {
  let total = 0n;
  for (const v of rawValues) {
    if (!v) continue;
    total += BigInt(v);
  }
  return formatTokenAmount(blockchain, total.toString(), decimals);
}
