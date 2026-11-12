/**
 * Notifications: domain event → channels → delivery queue.
 *
 * A channel is a configured transport (`webhook`, `email`, a plugin's) with a
 * format (`ccapi`, `json`, `text`, a plugin's), a list of events and an
 * optional list of wallets. The queue keeps the **event itself**, not a ready
 * body: the format renders it on every attempt (`delivery.ts`), so a fixed
 * format applies to resends too.
 */

import { getDb } from '../db/connection.js';
import { onDomainEvent, changed, counters, type DomainEvent } from '../events/bus.js';
import { insertSigned } from '../shared/db-helpers.js';
import { logEvent } from '../shared/wallet-log.js';
import { WebhookStatus } from '../shared/status.js';
import { getFormat, getTransport } from './registry.js';

import './formats/ccapi.js';
import './formats/json.js';
import './formats/text.js';
import './transports/webhook.js';
import './transports/email.js';

export interface ChannelRow {
  id: number;
  name: string;
  transport: string;
  format: string;
  settings: Record<string, any>;
  events: string[];
  wallet_ids: number[] | null;
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

export function parseChannel(r: any): ChannelRow {
  const json = <T>(v: unknown, d: T): T => { try { return v ? JSON.parse(String(v)) : d; } catch { return d; } };
  return {
    id: r.id,
    name: r.name,
    transport: r.transport,
    format: r.format,
    settings: json(r.settings, {}),
    events: json(r.events, []),
    wallet_ids: json(r.wallet_ids, null),
    enabled: !!r.enabled,
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

function refOf(e: DomainEvent): { source: 'tx' | 'addr' | 'other'; ref: string } {
  if (e.txid) return { source: 'tx', ref: e.txid };
  const a = e.event.startsWith('deposit.') ? e.to : e.from;
  if (a) return { source: 'addr', ref: a };
  return { source: 'other', ref: '' };
}

/**
 * Queue an event for every channel that wants it. `onlyChannel` — for the
 * channel "test" button: that channel only, ignoring its event list.
 */
export async function dispatch(e: DomainEvent, onlyChannel?: number): Promise<number> {
  const db = getDb();
  let q = db('channels');
  q = onlyChannel ? q.where('id', onlyChannel) : q.where('enabled', true);
  const channels = (await q).map(parseChannel);
  const { source, ref } = refOf(e);
  let queued = 0;

  for (const ch of channels) {
    if (!onlyChannel) {
      if (!ch.events.includes(e.event)) continue;
      // The wallet list filters wallet events; account events (no wallet: security.*) go to every
      // channel that asked for them.
      if (ch.wallet_ids && e.wallet_id && !ch.wallet_ids.includes(e.wallet_id)) continue;
    }
    const format = getFormat(ch.format);
    const transport = getTransport(ch.transport);
    if (!format || !transport) {
      logEvent(e.user_id, e.wallet_id, source, ref, `Notification not queued (${e.event})`,
        `channel "${ch.name}": unknown ${!format ? `format ${ch.format}` : `transport ${ch.transport}`}`, true);
      continue;
    }
    if (!onlyChannel && format.select && !format.select(e)) continue;

    const destination = transport.destination(ch.settings, e);
    if (!destination) {
      logEvent(e.user_id, e.wallet_id, source, ref, `Notification skipped (${e.event})`,
        e.callback_url === '-' ? `channel "${ch.name}": address opted out` : `channel "${ch.name}": no destination configured`, true);
      continue;
    }

    await insertSigned('webhook_queue', {
      user_id: e.user_id,
      wallet_id: e.wallet_id,
      url: destination,
      payload: JSON.stringify(e),
      status: WebhookStatus.Pending,
      attempts: 0,
      channel_id: ch.id,
      event: e.event,
      created_at: Date.now(),
    });
    queued += 1;
    logEvent(e.user_id, e.wallet_id, source, ref, `Notification queued (${e.event})`, `${ch.name} → ${destination}`);
  }

  if (queued && e.wallet_id) {
    changed(e.wallet_id, 'notifications', true);
    await counters(e.wallet_id, 'notifications');
  }
  // Say so in History when a money event reached nobody: "why was there no
  // callback?" is the first question after a missing payment.
  if (!queued && !onlyChannel && e.wallet_id && !e.event.startsWith('security.')) {
    logEvent(e.user_id, e.wallet_id, source, ref, `Notification not sent (${e.event})`, 'no enabled channel takes this event');
  }
  return queued;
}

let started = false;

/** Subscribe the dispatcher to domain events (once). */
export function startNotifications(): void {
  if (started) return;
  started = true;
  onDomainEvent((e) => dispatch(e));
}
