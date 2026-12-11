/**
 * Client for the service's watchlist API.
 *
 * Same host and same credentials as the rest of the Core API — `settings.proxy_url`
 * plus `settings.core_api_key` in the `X-API-Token` header. The token needs the
 * `watchlist.subscriptions.manage` permission; without it the service answers 403.
 *
 * Subscriptions are idempotent per (client_id, anchor): the cabinet is a single
 * client, so re-subscribing the same address extends the existing row and returns
 * the same id rather than creating a second one.
 */

import { corePostRaw } from './core-api.js';

function fail(method: string, res: { status: number; data: any }): never {
  const code = res.data?.error || `HTTP ${res.status}`;
  const values = res.data?.values ? ` ${JSON.stringify(res.data.values)}` : '';
  throw new Error(`${method}: ${code}${values}`);
}

/**
 * Watch an address for incoming funds. Fires on every credit until the TTL runs
 * out; spends from the address are never reported. `ttlSeconds` is mandatory
 * server-side — never pass 0, the service treats it literally and the
 * subscription dies immediately.
 */
export async function watchAddress(blockchain: string, address: string, url: string | null, ttlSeconds: number): Promise<number> {
  const body: Record<string, unknown> = { address, ttl_seconds: ttlSeconds };
  if (url) body.url = url;
  const res = await corePostRaw(blockchain, 'watchAddress', body);
  if (!res.ok) fail('watchAddress', res);
  return Number(res.data?.id);
}

/**
 * Watch a single transaction. One-shot: the service removes the subscription
 * itself once the hit has been queued. TTL (default 86400 s server-side) is only
 * insurance for a txid that never lands.
 */
export async function watchTxid(blockchain: string, txid: string, url: string | null): Promise<number> {
  const body: Record<string, unknown> = { txid };
  if (url) body.url = url;
  const res = await corePostRaw(blockchain, 'watchTransaction', body);
  if (!res.ok) fail('watchTransaction', res);
  return Number(res.data?.id);
}

/**
 * Drop a subscription. `subscription_not_found` (404) is treated as success —
 * the service returns it both for someone else's id and for one that has already
 * expired, and in either case there is nothing left for us to remove.
 */
export async function unwatchAddress(blockchain: string, id: number): Promise<void> {
  const res = await corePostRaw(blockchain, 'unwatchAddress', { id });
  if (res.ok || res.data?.error === 'subscription_not_found') return;
  fail('unwatchAddress', res);
}
