import { getDb } from '../db/connection.js';
import { config } from '../config.js';
import { watchAddress, unwatchAddress } from '../shared/watch-api.js';
import { getSettings } from '../shared/db-helpers.js';
import { logEvent } from '../shared/wallet-log.js';

const DEFAULT_TTL = 86400;          // 24h — overridable in admin settings, temporary addresses only
export const FIXED_TTL = 365 * 86400;      // a year — fixed addresses, including the primary

/** Configured TTL in seconds; falls back to 24h when unset or nonsensical. */
export async function getWatchTtl(): Promise<number> {
  const row = await getDb()('settings').where('key', 'watch_ttl_seconds').first();
  const ttl = parseInt(row?.value || '', 10);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_TTL;
}

export async function watchTtlOf(addr: { is_fixed?: unknown; watch_ttl_seconds?: unknown }): Promise<number> {
  if (addr.is_fixed) return FIXED_TTL;
  return Math.max(Number(addr.watch_ttl_seconds) || 0, await getWatchTtl());
}

export async function getHookUrl(): Promise<string | null> {
  const s = await getSettings(['callback_base_url', 'hook_secret']);
  const base = s.callback_base_url.replace(/\/+$/, '');
  if (!base || !s.hook_secret) return null;
  return `${base}/hook/${s.hook_secret}`;
}

/**
 * Register a single address immediately, without waiting for the next pass —
 * used right after an address is created so a deposit can't slip through the gap.
 * Fire-and-forget: a failure is only written to the history.
 */
export async function subscribeAddress(addressId: number): Promise<void> {
  // Subscriptions are paid. A read-only instance (a copy of a live database)
  // must never create them: the live cabinet owns the watchlist.
  if (config.workers !== 'all') return;
  await renewAddressWatch(addressId).catch(() => {});
}

export async function renewAddressWatch(addressId: number): Promise<void> {
  const db = getDb();
  const addr = await db('addresses')
    .join('wallets', 'addresses.wallet_id', 'wallets.id')
    .where('addresses.id', addressId)
    .select('addresses.id', 'addresses.address', 'addresses.enabled', 'addresses.is_fixed', 'addresses.watch_ttl_seconds', 'wallets.blockchain')
    .first();
  if (!addr || !(addr as any).enabled) return;

  const hookUrl = await getHookUrl();
  const ttl = await watchTtlOf(addr as any);

  try {
    const id = await watchAddress((addr as any).blockchain, (addr as any).address, hookUrl, ttl);
    await db('addresses').where('id', addressId).update({
      watch_id: id,
      watch_expires_at: Date.now() + ttl * 1000,
    });
  } catch (err: any) {
    logEvent(0, 0, 'addr', (addr as any).address, `Watchlist subscribe failed: ${(addr as any).blockchain}`, err?.message || String(err), true);
    throw err;
  }
}

/** Drop the subscription for an address that was disabled. */
export async function unsubscribeAddress(addressId: number): Promise<void> {
  if (config.workers !== 'all') return;
  const db = getDb();
  const addr = await db('addresses')
    .join('wallets', 'addresses.wallet_id', 'wallets.id')
    .where('addresses.id', addressId)
    .select('addresses.id', 'addresses.address', 'addresses.watch_id', 'wallets.blockchain')
    .first();
  if (!addr || !(addr as any).watch_id) return;

  try {
    await unwatchAddress((addr as any).blockchain, (addr as any).watch_id);
  } catch (err: any) {
    logEvent(0, 0, 'addr', (addr as any).address, `Watchlist unsubscribe failed: ${(addr as any).blockchain}`, err?.message || String(err), true);
  }
  await db('addresses').where('id', addressId).update({ watch_id: null, watch_expires_at: null });
}
