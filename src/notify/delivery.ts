/**
 * Delivery worker: takes queued notifications and hands them to transports.
 *
 * Order is strict **per channel**: the oldest unfinished row of a channel
 * blocks the ones behind it, so a merchant never gets "final" before
 * "first confirmation". Channels do not wait for each other — a dead mail
 * server must not hold up the merchant's webhooks.
 *
 * The body is rendered on every attempt from the queued event. A row without
 * a channel comes from before channels existed: its payload is a ready ccapi
 * body, sent the old way (signed with the newest API key and the account's
 * webhook secret).
 */

import { getDb } from '../db/connection.js';
import { changed, counters, emit } from '../events/bus.js';
import { verifyRow } from '../shared/db-helpers.js';
import { logEvent } from '../shared/wallet-log.js';
import { WebhookStatus, WEBHOOK_ACTIVE } from '../shared/status.js';
import { getFormat, getTransport, type Message, type DeliveryResult } from './registry.js';
import { parseChannel } from './index.js';
import { ipnSign } from './formats/ccapi.js';
import { createHmac } from 'crypto';

const TICK_INTERVAL = 2000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export function startDeliveryWorker(): void {
  if (timer) return;
  timer = setInterval(tick, TICK_INTERVAL);
}

export function stopDeliveryWorker(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

export async function newestApiKey(userId: number): Promise<string> {
  const q = () => getDb()('api_keys').where('user_id', userId).orderBy('created_at', 'desc').orderBy('id', 'desc');
  const k = (await q().where('permissions', 'full').first()) || (await q().first());
  return k?.key || '';
}

/**
 * Lanes with a delivery in flight: a channel's next row waits for its current one, other channels
 * do not wait at all (rows from before channels share the lane `legacy`).
 */
const busy = new Set<string>();

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    // One head row per channel (legacy rows without a channel form one group).
    const heads = await getDb()('webhook_queue')
      .whereIn('status', WEBHOOK_ACTIVE)
      .groupBy('channel_id')
      .select('channel_id')
      .min('id as id');
    const now = Date.now();
    for (const h of heads as any[]) {
      const lane = h.channel_id == null ? 'legacy' : String(h.channel_id);
      if (busy.has(lane)) continue;
      busy.add(lane);
      // Not awaited: a slow SMTP server or a hanging webhook holds only its own channel.
      void deliverHead(Number(h.id), now).finally(() => busy.delete(lane));
    }
  } catch (err: any) {
    logEvent(0, 0, 'other', '', 'Delivery worker error', err?.message || String(err), true);
  }
  running = false;
}

async function deliverHead(id: number, now: number): Promise<void> {
  try {
    const row = await getDb()('webhook_queue').where('id', id).first();
    if (!row) return;
    if (row.next_retry_at && Number(row.next_retry_at) > now) return;
    await deliverRow(row);
  } catch (err: any) {
    logEvent(0, 0, 'other', '', 'Delivery worker error', err?.message || String(err), true);
  }
}

/** Render and send one row; returns the new status. Exported for "send now" tests. */
export async function deliverRow(row: any): Promise<string> {
  const db = getDb();

  // A row the cabinet did not sign does not leave: someone else wrote it.
  if (!verifyRow('webhook_queue', row)) {
    logEvent(row.user_id, row.wallet_id, 'other', '', `Notification #${row.id} invalid signature`, '', true);
    await finish(row, WebhookStatus.Failed, row.attempts, null, 'Invalid signature');
    return WebhookStatus.Failed;
  }

  const attempts = Number(row.attempts || 0) + 1;
  await db('webhook_queue').where('id', row.id).update({ status: WebhookStatus.Sending, attempts });

  let message: Message;
  let send: (m: Message) => Promise<DeliveryResult>;
  let accepted: (r: DeliveryResult) => boolean;
  let maxAttempts: number;
  let delayMs: number;

  if (row.channel_id) {
    const chRow = await db('channels').where('id', row.channel_id).first();
    const ch = chRow ? parseChannel(chRow) : null;
    const transport = ch ? getTransport(ch.transport) : undefined;
    const format = ch ? getFormat(ch.format) : undefined;
    if (!ch || !transport || !format) {
      await finish(row, WebhookStatus.Failed, attempts, null, !ch ? 'Channel deleted' : 'Channel transport or format is not available');
      return WebhookStatus.Failed;
    }
    let event: any;
    try { event = JSON.parse(row.payload); } catch { event = null; }
    if (!event) {
      await finish(row, WebhookStatus.Failed, attempts, null, 'Unreadable event');
      return WebhookStatus.Failed;
    }
    try {
      message = format.render(event, { settings: ch.settings, newestApiKey: await newestApiKey(row.user_id) });
    } catch (err: any) {
      await finish(row, WebhookStatus.Failed, attempts, null, `Format error: ${err?.message || err}`);
      return WebhookStatus.Failed;
    }
    send = (m) => transport.deliver(ch.settings, row.url, m);
    accepted = format.delivered || ((r) => r.ok);
    maxAttempts = transport.retry.max_attempts;
    delayMs = transport.retry.delay_ms;
  } else {
    // Legacy row: ready ccapi body.
    const user = await db('users').where('id', row.user_id).first();
    let body: string = row.payload;
    const key = await newestApiKey(row.user_id);
    if (key) {
      try {
        const data = JSON.parse(row.payload);
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          data.sign = ipnSign(data, key);
          body = JSON.stringify(data);
        }
      } catch { /* send as stored */ }
    }
    const headers: Record<string, string> = {};
    if (user?.webhook_secret) {
      headers['X-Webhook-Signature'] = `sha256=${createHmac('sha256', user.webhook_secret).update(body).digest('hex')}`;
    }
    message = { body, contentType: 'application/json', headers };
    const webhook = getTransport('webhook')!;
    send = (m) => webhook.deliver({ url: row.url }, row.url, m);
    accepted = (r) => r.code === 200;
    maxAttempts = 3;
    delayMs = 10_000;
  }

  await db('webhook_queue').where('id', row.id).update({
    request_body: message.body.slice(0, 65_535),
    request_headers: JSON.stringify(message.headers || {}),
  });

  const result = await send(message);
  const ok = accepted(result);
  let status: string;
  if (ok) status = WebhookStatus.Done;
  else if (attempts >= maxAttempts || !result.retry) status = WebhookStatus.Failed;
  else status = WebhookStatus.Sending;

  if (status === WebhookStatus.Sending) {
    await db('webhook_queue').where('id', row.id).update({
      response_code: result.code, response_body: result.response, next_retry_at: Date.now() + delayMs,
    });
    await announce(row, status, attempts, result.code, result.response);
  } else {
    await finish(row, status, attempts, result.code, result.response);
  }
  return status;
}

async function finish(row: any, status: string, attempts: number, code: number | null, response: string | null): Promise<void> {
  await getDb()('webhook_queue').where('id', row.id).update({
    status, attempts, response_code: code, response_body: response, completed_at: Date.now(), next_retry_at: null,
  });
  await announce(row, status, attempts, code, response);
}

async function announce(row: any, status: string, attempts: number, code: number | null, response: string | null): Promise<void> {
  emit({ type: 'notification.updated', wallet_id: row.wallet_id || 0, id: row.id, status, attempts, response_code: code, response_body: response });
  // Account events (no wallet) have no tab counters; their list is `deliveries.list`.
  if (!row.wallet_id) { if (status !== WebhookStatus.Sending) changed(null, 'notifications'); return; }
  await counters(row.wallet_id, 'notifications');
  if (status !== WebhookStatus.Sending) changed(row.wallet_id, 'notifications');
}
