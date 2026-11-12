/** Notification deliveries, channels, and the wallet history. */

import { Type } from '@sinclair/typebox';
import { getDb } from '../db/connection.js';
import { defineMethod, invalid, notFound, PageQuery, Paged, paging, pageOf, Nullable, userOf } from './define.js';
import { WalletRef, requireWallet, countOf } from './common.js';
import { Delivery, HistoryEntry, toHistory } from './entities.js';
import { countPendingNotifications } from '../shared/db-helpers.js';
import { WebhookStatus } from '../shared/status.js';
import { changed, counters, DOMAIN_EVENTS, type DomainEvent } from '../events/bus.js';
import { allTransports, allFormats, getTransport, getFormat, channelSettingsSchema, secretFieldsOf, checkFlatSettings } from '../notify/registry.js';
import { parseChannel, dispatch } from '../notify/index.js';
import { getNativeSymbol } from '../wallets/service.js';
import { config } from '../config.js';

function assertDelivers(): void {
  if (config.workers !== 'all') throw invalid('read_only_instance', 'This backend instance does not deliver notifications (WORKERS is not "all")');
}

// --- Deliveries -------------------------------------------------------------

function toDelivery(r: any, names: Map<number, string>) {
  let ev: unknown = null;
  try { ev = JSON.parse(r.payload); } catch { ev = r.payload; }
  return {
    id: r.id, wallet_id: r.wallet_id, channel_id: r.channel_id ?? null,
    channel_name: r.channel_id ? (names.get(r.channel_id) ?? null) : 'Merchant webhook (before channels)',
    event: r.event ?? null, destination: r.url, status: r.status, attempts: Number(r.attempts || 0),
    event_data: ev, request_body: r.request_body ?? (r.channel_id ? null : r.payload),
    response_code: r.response_code ?? null, response_body: r.response_body ?? null,
    next_retry_at: r.next_retry_at ? Number(r.next_retry_at) : null,
    created_at: Number(r.created_at), completed_at: r.completed_at ? Number(r.completed_at) : null,
  };
}

export const notificationsList = defineMethod({
  name: 'notifications.list',
  summary: 'Notification deliveries of a wallet, newest first, all channels',
  access: 'view',
  input: Type.Object({
    ...WalletRef, ...PageQuery,
    status: Type.Optional(Type.String({ description: 'pending | sending | done | failed' })),
    txid: Type.Optional(Type.String({ description: 'Substring searched in the event data' })),
    channel_id: Type.Optional(Type.Integer()),
  }),
  output: Paged(Delivery, { pending: Type.Integer({ description: 'Waiting for delivery' }) }),
  async handler(ctx, input) {
    const db = getDb();
    const w = await requireWallet(ctx, input);
    const { page, perPage, offset } = paging(input);
    let q = db('webhook_queue').where('wallet_id', w.id);
    if (input.status) q = q.where('status', input.status);
    if (input.channel_id) q = q.where('channel_id', input.channel_id);
    const t = (input.txid || '').trim();
    if (t) q = q.where('payload', 'like', `%${t}%`);
    const total = await countOf(q);
    const rows = await q.clone().orderBy('id', 'desc').limit(perPage).offset(offset) as any[];
    const names = new Map<number, string>((await db('channels').select('id', 'name') as any[]).map((c) => [c.id, c.name]));
    return { ...pageOf(rows.map((r) => toDelivery(r, names)), total, page, perPage), pending: await countPendingNotifications(w.id) };
  },
});

export const notificationsResend = defineMethod({
  name: 'notifications.resend',
  summary: 'Deliver a failed notification again (rendered anew by the channel format)',
  access: 'full',
  input: Type.Object({ ...WalletRef, notification_id: Type.Integer() }),
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: { not_failed: 'Only a failed delivery can be resent', read_only_instance: 'WORKERS is not "all": this instance delivers nothing' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const db = getDb();
    await resendRow(await db('webhook_queue').where('id', input.notification_id).where('wallet_id', w.id).first());
    return { ok: true as const };
  },
});

async function resendRow(n: any): Promise<void> {
  if (!n) throw notFound('notification_not_found', 'Notification not found');
  if (n.status !== WebhookStatus.Failed) throw invalid('not_failed', 'Only a failed notification can be resent');
  assertDelivers();
  await getDb()('webhook_queue').where('id', n.id).update({
    status: WebhookStatus.Pending, attempts: 0, response_code: null, response_body: null, next_retry_at: null, completed_at: null,
  });
  if (n.wallet_id) {
    changed(n.wallet_id, 'notifications', true);
    await counters(n.wallet_id, 'notifications');
  } else {
    changed(null, 'notifications', true);
  }
}

export const deliveriesList = defineMethod({
  name: 'deliveries.list',
  summary: 'Every delivery of the account, newest first: all wallets, and events without a wallet (security.*)',
  description: 'The wallet list `notifications.list` shows a wallet\'s deliveries; this one also shows account '
    + 'events — sign-ins, 2FA turned off, API keys created — that belong to no wallet. `wallet_id` 0 — those only.',
  access: 'owner',
  input: Type.Object({
    ...PageQuery,
    status: Type.Optional(Type.String({ description: 'pending | sending | done | failed' })),
    channel_id: Type.Optional(Type.Integer()),
    event: Type.Optional(Type.String({ description: 'Event name, e.g. security.login' })),
    wallet_id: Type.Optional(Type.Integer({ description: 'One wallet; 0 — events without a wallet' })),
  }),
  output: Paged(Delivery),
  async handler(ctx, input) {
    const db = getDb();
    const { page, perPage, offset } = paging(input);
    let q = db('webhook_queue').where('user_id', userOf(ctx));
    if (input.wallet_id !== undefined) q = q.where('wallet_id', input.wallet_id);
    if (input.status) q = q.where('status', input.status);
    if (input.channel_id) q = q.where('channel_id', input.channel_id);
    if (input.event) q = q.where('event', input.event);
    const total = await countOf(q);
    const rows = await q.clone().orderBy('id', 'desc').limit(perPage).offset(offset) as any[];
    const names = new Map<number, string>((await db('channels').select('id', 'name') as any[]).map((c) => [c.id, c.name]));
    return pageOf(rows.map((r) => toDelivery(r, names)), total, page, perPage);
  },
});

export const deliveriesResend = defineMethod({
  name: 'deliveries.resend',
  summary: 'Deliver a failed notification again — any, including those without a wallet',
  access: 'owner',
  input: Type.Object({ notification_id: Type.Integer() }),
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: { not_failed: 'Only a failed delivery can be resent', read_only_instance: 'WORKERS is not "all": this instance delivers nothing' },
  async handler(ctx, input) {
    await resendRow(await getDb()('webhook_queue').where('id', input.notification_id).where('user_id', userOf(ctx)).first());
    return { ok: true as const };
  },
});

export const historyList = defineMethod({
  name: 'history.list',
  summary: 'What the cabinet did in a wallet: every action, decision and error, newest first',
  description: 'Kept for 3 days.',
  access: 'view',
  input: Type.Object({
    ...WalletRef, ...PageQuery,
    source: Type.Optional(Type.String({ description: 'addr | tx | other' })),
    search: Type.Optional(Type.String()),
  }),
  output: Paged(HistoryEntry),
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const { page, perPage, offset } = paging(input);
    let q = getDb()('history').where('wallet_id', w.id);
    if (input.source) q = q.where('source', input.source);
    const s = (input.search || '').trim();
    if (s) q = q.where(function () { this.where('ref', 'like', `%${s}%`).orWhere('text', 'like', `%${s}%`).orWhere('result', 'like', `%${s}%`); });
    const total = await countOf(q);
    const rows = await q.clone().orderBy('id', 'desc').limit(perPage).offset(offset);
    return pageOf((rows as any[]).map(toHistory), total, page, perPage);
  },
});

// --- Channels ---------------------------------------------------------------

const Channel = Type.Object({
  id: Type.Integer(),
  name: Type.String(),
  transport: Type.String(),
  format: Type.String(),
  settings: Type.Record(Type.String(), Type.Unknown(), { description: 'Transport and format settings, secrets included (the owner sees them)' }),
  secret_fields: Type.Array(Type.String(), { description: 'Settings to show masked' }),
  events: Type.Array(Type.String()),
  wallet_ids: Nullable(Type.Array(Type.Integer(), { description: 'null — every wallet' })),
  enabled: Type.Boolean(),
  created_at: Type.Integer(),
  updated_at: Type.Integer(),
});

function toChannel(r: any) {
  const c = parseChannel(r);
  return { ...c, secret_fields: secretFieldsOf(getTransport(c.transport), getFormat(c.format)) };
}

export const transportsList = defineMethod({
  name: 'channels.transports',
  summary: 'Available transports and formats, with their settings schemas (to build the channel form)',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Object({
    transports: Type.Array(Type.Object({
      id: Type.String(), name: Type.String(), description: Nullable(Type.String()),
      formats: Type.Array(Type.String()), settings_schema: Type.Unknown(), secret_fields: Type.Array(Type.String()),
    })),
    formats: Type.Array(Type.Object({
      id: Type.String(), name: Type.String(), description: Nullable(Type.String()),
      transports: Type.Array(Type.String()), settings_schema: Nullable(Type.Unknown()), secret_fields: Type.Array(Type.String()),
    })),
    events: Type.Array(Type.String()),
  }),
  async handler() {
    return {
      transports: allTransports().map((t) => ({
        id: t.id, name: t.name, description: t.description ?? null, formats: t.formats,
        settings_schema: t.settings, secret_fields: t.secret_fields || [],
      })),
      formats: allFormats().map((f) => ({
        id: f.id, name: f.name, description: f.description ?? null, transports: f.transports,
        settings_schema: f.settings ?? null, secret_fields: f.secret_fields || [],
      })),
      events: [...DOMAIN_EVENTS],
    };
  },
});

export const channelsList = defineMethod({
  name: 'channels.list',
  summary: 'Notification channels',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Array(Channel),
  async handler() {
    return (await getDb()('channels').orderBy('id', 'asc') as any[]).map(toChannel);
  },
});

function compatible(transportId: string, formatId: string): void {
  const t = getTransport(transportId);
  const f = getFormat(formatId);
  if (!t) throw invalid('unknown_transport', `No transport ${transportId}`);
  if (!f) throw invalid('unknown_format', `No format ${formatId}`);
  const ok = (t.formats.includes(f.id) || t.formats.includes('*')) && (f.transports.includes(t.id) || f.transports.includes('*'));
  if (!ok) throw invalid('incompatible_format', `${f.name} cannot be sent by ${t.name}`);
}

function checkSettings(transportId: string, formatId: string, settings: Record<string, unknown>): Record<string, unknown> {
  const r = checkFlatSettings(channelSettingsSchema(getTransport(transportId)!, getFormat(formatId)), settings);
  if (!r.ok) throw invalid('invalid_settings', `Channel settings: ${r.errors.join('; ')}`);
  const problem = getTransport(transportId)!.validate?.(r.value as any);
  if (problem) throw invalid('invalid_settings', `Channel settings: ${problem}`);
  return r.value;
}

function checkEvents(events: string[]): string[] {
  const bad = events.filter((e) => !(DOMAIN_EVENTS as readonly string[]).includes(e));
  if (bad.length) throw invalid('unknown_event', `Unknown events: ${bad.join(', ')}`);
  return [...new Set(events)];
}

const ChannelInput = {
  name: Type.String({ minLength: 1, maxLength: 100 }),
  transport: Type.String(),
  format: Type.String(),
  settings: Type.Record(Type.String(), Type.Unknown()),
  events: Type.Array(Type.String()),
  wallet_ids: Type.Optional(Nullable(Type.Array(Type.Integer()))),
  enabled: Type.Optional(Type.Boolean({ default: true })),
};

export const channelsCreate = defineMethod({
  name: 'channels.create',
  summary: 'Add a notification channel',
  access: 'owner',
  input: Type.Object(ChannelInput),
  output: Channel,
  errors: { unknown_transport: '', unknown_format: '', incompatible_format: '', invalid_settings: 'Settings do not match the transport/format schema', unknown_event: '' },
  async handler(_ctx, input) {
    compatible(input.transport, input.format);
    const settings = checkSettings(input.transport, input.format, input.settings);
    const now = Date.now();
    const [id] = await getDb()('channels').insert({
      name: input.name.trim(), transport: input.transport, format: input.format,
      settings: JSON.stringify(settings), events: JSON.stringify(checkEvents(input.events)),
      wallet_ids: input.wallet_ids && input.wallet_ids.length ? JSON.stringify(input.wallet_ids) : null,
      enabled: input.enabled !== false, created_at: now, updated_at: now,
    });
    changed(null, 'channels');
    return toChannel(await getDb()('channels').where('id', id).first());
  },
});

export const channelsUpdate = defineMethod({
  name: 'channels.update',
  summary: 'Change a channel; send only the fields to change (`settings` is merged)',
  access: 'owner',
  input: Type.Object({
    id: Type.Integer(),
    name: Type.Optional(ChannelInput.name),
    format: Type.Optional(Type.String()),
    settings: Type.Optional(ChannelInput.settings),
    events: Type.Optional(ChannelInput.events),
    wallet_ids: Type.Optional(Nullable(Type.Array(Type.Integer()))),
    enabled: Type.Optional(Type.Boolean()),
  }),
  output: Channel,
  async handler(_ctx, input) {
    const db = getDb();
    const row = await db('channels').where('id', input.id).first();
    if (!row) throw notFound('channel_not_found', 'Channel not found');
    const cur = parseChannel(row);
    const format = input.format ?? cur.format;
    compatible(cur.transport, format);
    const upd: Record<string, unknown> = { updated_at: Date.now() };
    if (input.name !== undefined) upd.name = input.name.trim();
    if (input.format !== undefined || input.settings !== undefined) {
      upd.format = format;
      upd.settings = JSON.stringify(checkSettings(cur.transport, format, { ...cur.settings, ...(input.settings || {}) }));
    }
    if (input.events !== undefined) upd.events = JSON.stringify(checkEvents(input.events));
    if (input.wallet_ids !== undefined) upd.wallet_ids = input.wallet_ids && input.wallet_ids.length ? JSON.stringify(input.wallet_ids) : null;
    if (input.enabled !== undefined) upd.enabled = input.enabled;
    await db('channels').where('id', cur.id).update(upd);
    changed(null, 'channels');
    return toChannel(await db('channels').where('id', cur.id).first());
  },
});

export const channelsDelete = defineMethod({
  name: 'channels.delete',
  summary: 'Delete a channel (its queued deliveries fail)',
  access: 'owner',
  input: Type.Object({ id: Type.Integer() }),
  output: Type.Object({ ok: Type.Literal(true) }),
  async handler(_ctx, input) {
    const n = await getDb()('channels').where('id', input.id).delete();
    if (!n) throw notFound('channel_not_found', 'Channel not found');
    changed(null, 'channels');
    return { ok: true as const };
  },
});

export const channelsTest = defineMethod({
  name: 'channels.test',
  summary: 'Send a test message through a channel (the format’s example, event `test`)',
  description: 'Queued like any notification: watch it in Notifications of the wallet.',
  access: 'owner',
  input: Type.Object({ id: Type.Integer(), wallet_id: Type.Optional(Type.Integer({ description: 'Wallet to attribute the test to; default — the first one' })) }),
  output: Type.Object({ queued: Type.Integer() }),
  errors: { read_only_instance: 'WORKERS is not "all": this instance delivers nothing' },
  async handler(ctx, input) {
    const db = getDb();
    const row = await db('channels').where('id', input.id).first();
    if (!row) throw notFound('channel_not_found', 'Channel not found');
    const ch = parseChannel(row);
    assertDelivers();
    const w = input.wallet_id ? await requireWallet(ctx, { wallet_id: input.wallet_id })
      : await db('wallets').where('user_id', userOf(ctx)).orderBy('id', 'asc').first();
    const example = getFormat(ch.format)?.example || {};
    const ev: DomainEvent = {
      blockchain: w?.blockchain || 'tron', native_symbol: w ? getNativeSymbol(w.blockchain) : 'TRX',
      ...example,
      event: 'test', at: Date.now(), user_id: userOf(ctx), wallet_id: w?.id || 0,
      label: `Test #${Math.floor(Math.random() * 1000)}`, callback_url: null,
    } as DomainEvent;
    return { queued: await dispatch(ev, ch.id) };
  },
});
