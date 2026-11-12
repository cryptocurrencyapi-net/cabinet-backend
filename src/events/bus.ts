/**
 * Event bus — the one place the rest of the backend reports "something changed".
 *
 * Two kinds of events travel through it, and they are deliberately separate:
 *
 * - **UI events** (`emit`) — what an open interface needs to stay current:
 *   chain status, counters, balances, "this list changed". They go out over
 *   `/v1/events` as plain data. There are no element ids, CSS classes or
 *   formatted numbers in them: how to show a value is the frontend's business.
 *
 * - **Domain events** (`publish`) — facts about money and security: a deposit
 *   reached its final confirmation, a send failed, the recovery file was
 *   exported. Notification channels and plugins listen to these. They carry
 *   neutral data, never the field names of any particular callback format.
 */

import { EventEmitter } from 'events';
import {
  countPendingDeposits, countPendingSends, countPendingNotifications, countAddressConversion,
} from '../shared/db-helpers.js';

// --- UI events --------------------------------------------------------------

/** Lists a client may hold; `resource.changed` tells it which one to re-fetch. */
export type Resource =
  | 'wallets' | 'addresses' | 'tokens' | 'hits' | 'sends' | 'notifications' | 'history'
  | 'logs' | 'channels' | 'api_keys' | 'sessions';

export type UiEvent =
  | { type: 'chain.status'; blockchain: string; head: number; safe: number; processed: number; lag: number }
  | { type: 'chain.fee'; blockchain: string; fee_rate: string }
  | { type: 'rate'; symbol: string; price: string; stale: boolean }
  | {
      type: 'wallet.counters'; wallet_id: number;
      deposits?: number; sends?: number; notifications?: number;
      addresses_paid?: number; addresses_total?: number;
    }
  | { type: 'address.balance'; wallet_id: number; address_id: number; contract: string | null; balance: string }
  | { type: 'resource.changed'; wallet_id?: number; resource: Resource }
  | {
      type: 'notification.updated'; wallet_id: number; id: number; status: string; attempts: number;
      response_code: number | null; response_body: string | null;
    };

type UiListener = (event: UiEvent) => void;
const uiListeners = new Set<UiListener>();

/** Subscribe to UI events. Returns the unsubscribe function. */
export function onUiEvent(listener: UiListener): () => void {
  uiListeners.add(listener);
  return () => uiListeners.delete(listener);
}

export function emit(event: UiEvent): void {
  for (const l of uiListeners) {
    try { l(event); } catch { /* a broken listener must not break the caller */ }
  }
}

/**
 * Throttle for `resource.changed`: a burst of updates (a block with fifty hits)
 * would otherwise make every open tab re-fetch the same list fifty times.
 * `force` bypasses it — used for status transitions the user is waiting on.
 */
const THROTTLE_MS = 3000;
const lastChanged = new Map<string, number>();

export function changed(walletId: number | null | undefined, resource: Resource, force = false): void {
  const key = `${walletId ?? 0}:${resource}`;
  if (!force) {
    const now = Date.now();
    if (now - (lastChanged.get(key) || 0) < THROTTLE_MS) return;
    lastChanged.set(key, now);
  }
  emit(walletId ? { type: 'resource.changed', wallet_id: walletId, resource } : { type: 'resource.changed', resource });
}

export type Counter = 'deposits' | 'sends' | 'notifications' | 'addresses';

/** Recount the named tab counters of a wallet and send them out. */
export async function counters(walletId: number, ...which: Counter[]): Promise<void> {
  if (!walletId) return;
  const ev: Extract<UiEvent, { type: 'wallet.counters' }> = { type: 'wallet.counters', wallet_id: walletId };
  for (const c of which) {
    if (c === 'deposits') ev.deposits = await countPendingDeposits(walletId);
    else if (c === 'sends') ev.sends = await countPendingSends(walletId);
    else if (c === 'notifications') ev.notifications = await countPendingNotifications(walletId);
    else if (c === 'addresses') {
      const { paid, total } = await countAddressConversion(walletId);
      ev.addresses_paid = paid;
      ev.addresses_total = total;
    }
  }
  emit(ev);
}

/** Fire-and-forget form of `counters` for call sites that must not wait. */
export function countersLater(walletId: number, ...which: Counter[]): void {
  counters(walletId, ...which).catch(() => {});
}

// --- Domain events ----------------------------------------------------------

/**
 * Names of domain events. Money events replace the old `wh_*` keys one to one;
 * `security.*` are new and concern only the owner.
 */
export const DOMAIN_EVENTS = [
  'deposit.confirmed', 'deposit.final',
  'send.pending', 'send.confirmed', 'send.final',
  'forward.final', 'fee_topup.final', 'fee_return.final',
  'error', 'test',
  'security.login', 'security.recovery_exported', 'security.totp_disabled', 'security.api_key_created',
] as const;

export type DomainEventName = (typeof DOMAIN_EVENTS)[number];

/**
 * A domain event. Money events fill the transaction fields; security events
 * only `message`. Values are exactly what the cabinet knows — `fee` may be null
 * when the chain did not report it — and no callback format's names appear here.
 */
export interface DomainEvent {
  event: DomainEventName;
  /** When it happened, ms. For deposits — the block time. */
  at: number;
  user_id: number;
  wallet_id: number;
  blockchain: string;
  native_symbol: string;
  /** Per-address callback override for webhook channels (`-` = do not notify). */
  callback_url?: string | null;
  txid?: string;
  from?: string | null;
  to?: string | null;
  amount?: string;
  fee?: string | null;
  asset?: { symbol: string; contract: string } | null;
  label?: string;
  /** Destination tag of the recipient (XRP), as a string; null — none. */
  tag?: string | null;
  /** Transfer index inside the transaction (multi-output chains). */
  pos?: number;
  /** Send id, for send-related events. */
  send_id?: number;
  /** Error text for `error`; human text for security events. */
  error?: string;
  message?: string;
  /** The cabinet's own service transfer (forward, fee top-up/return). */
  service?: boolean;
}

const domain = new EventEmitter();
domain.setMaxListeners(100);

export function publish(event: DomainEvent): Promise<void> {
  const listeners = domain.listeners('event') as ((e: DomainEvent) => unknown)[];
  return Promise.all(listeners.map(async (l) => {
    try { await l(event); } catch { /* listeners log their own failures */ }
  })).then(() => {});
}

/** Listen to all domain events (plugins can filter by `event.event`). */
export function onDomainEvent(listener: (e: DomainEvent) => unknown): () => void {
  domain.on('event', listener);
  return () => domain.off('event', listener);
}
