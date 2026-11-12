/**
 * Schema migrations — Knex's own mechanism, with migrations defined in code.
 *
 * `001_base` creates the base schema (`schema_version = 4`) on an empty
 * database. Every later change is a migration of its own.
 *
 * Before applying anything to an existing SQLite file, a copy is made next to
 * it: the file holds the encrypted wallet seeds.
 */

import type { Knex } from 'knex';
import { copyFileSync, existsSync } from 'fs';
import { createSchema } from './schema.js';
import { DepositStatus } from '../shared/status.js';
import { depositDedupKey } from '../shared/crypto.js';
import type { DbConfig } from '../config.js';

export const SCHEMA_VERSION = 10;

/** Old `wh_*` keys → domain event names. */
export const LEGACY_EVENT_KEYS: Record<string, string> = {
  wh_error: 'error',
  wh_deposit_1conf: 'deposit.confirmed',
  wh_deposit_final: 'deposit.final',
  wh_fee_final: 'fee_topup.final',
  wh_forward_final: 'forward.final',
  wh_fee_return_final: 'fee_return.final',
  wh_send_pending: 'send.pending',
  wh_send_1conf: 'send.confirmed',
  wh_send_final: 'send.final',
};

/** Events a new merchant webhook channel listens to — what a new wallet had on. */
export const DEFAULT_WEBHOOK_EVENTS = [
  'deposit.confirmed', 'deposit.final', 'send.pending', 'send.confirmed', 'send.final',
  'forward.final', 'fee_topup.final', 'fee_return.final',
];

interface Migration {
  name: string;
  up(knex: Knex): Promise<void>;
}

const MIGRATIONS: Migration[] = [
  {
    name: '001_base',
    async up(knex) {
      if (!(await knex.schema.hasTable('settings'))) {
        await createSchema(knex);
        return;
      }
      const row = await knex('settings').where('key', 'schema_version').first();
      const found = row?.value ? String(row.value) : null;
      if (found !== '4') {
        throw new Error(
          `Database schema is ${found ?? 'unknown'}; expected version 4.`,
        );
      }
    },
  },
  {
    name: '002_channels',
    async up(knex) {
      await knex.schema.createTable('channels', (t) => {
        t.increments('id').primary();
        t.string('name').notNullable();
        t.string('transport', 32).notNullable();      // webhook | email | <plugin>
        t.string('format', 32).notNullable();         // ccapi | json | text | <plugin>
        t.text('settings').notNullable();             // JSON: transport + format settings, secrets included
        t.text('events').notNullable();               // JSON array of domain event names
        t.text('wallet_ids').nullable();              // JSON array; null — every wallet
        t.boolean('enabled').notNullable().defaultTo(true);
        t.bigInteger('created_at').notNullable();
        t.bigInteger('updated_at').notNullable();
      });

      // The delivery queue now serves every channel. A row with `channel_id`
      // holds the neutral event in `payload` and is rendered at each attempt;
      // a row from before this migration has no channel and holds a ready
      // ccapi body.
      await knex.schema.alterTable('webhook_queue', (t) => {
        t.integer('channel_id').unsigned().nullable();
        t.string('event', 48).nullable();
        t.text('request_body').nullable();
        t.text('request_headers').nullable();
      });

      await migrateWebhookSettings(knex);

      await knex('settings').where('key', 'schema_version').update({ value: String(SCHEMA_VERSION), updated_at: Date.now() });
    },
  },
  {
    name: '003_destination_tags',
    async up(knex) {
      await knex.schema.alterTable('addresses', (t) => {
        t.bigInteger('tag').nullable();
        t.unique(['wallet_id', 'tag']);
      });
      await knex.schema.alterTable('deposits', (t) => { t.bigInteger('tag').nullable(); });
      await knex.schema.alterTable('sends', (t) => { t.bigInteger('dest_tag').nullable(); });
      await knex.schema.alterTable('hooks', (t) => { t.bigInteger('tag').nullable(); });
      await knex('settings').where('key', 'schema_version').update({ value: String(SCHEMA_VERSION), updated_at: Date.now() });
    },
  },
  {
    name: '004_utxo',
    async up(knex) {
      await knex.schema.alterTable('wallets', (t) => {
        t.string('payout_mode', 16).notNullable().defaultTo('forward');
        t.string('send_fee_level', 8).notNullable().defaultTo('normal');
        t.string('forward_fee_level', 8).notNullable().defaultTo('slow');
      });
      await knex.schema.alterTable('sends', (t) => {
        t.boolean('spend_temporary').notNullable().defaultTo(false);
        t.text('spent_addresses').nullable();
      });
      await knex('settings').where('key', 'schema_version').update({ value: String(SCHEMA_VERSION), updated_at: Date.now() });
    },
  },
  {
    name: '005_sends_unique_id',
    async up(knex) {
      const dups = await knex('sends').whereNotNull('unique_id')
        .select('user_id', 'unique_id').groupBy('user_id', 'unique_id').havingRaw('count(*) > 1');
      for (const d of dups as any[]) {
        const rows = await knex('sends').where('user_id', d.user_id).where('unique_id', d.unique_id).orderBy('id', 'asc').select('id');
        for (const r of (rows as any[]).slice(1)) {
          await knex('sends').where('id', r.id).update({ unique_id: `${d.unique_id}#${r.id}` });
        }
      }
      await knex.schema.alterTable('sends', (t) => {
        t.dropIndex(['user_id', 'unique_id']);
        t.unique(['user_id', 'unique_id']);
      });
      await knex('settings').where('key', 'schema_version').update({ value: String(SCHEMA_VERSION), updated_at: Date.now() });
    },
  },
  {
    name: '006_deposit_side_effects',
    async up(knex) {
      await knex.schema.alterTable('deposits', (t) => {
        t.bigInteger('enriching_at').nullable();
        t.bigInteger('notified_confirmed_at').nullable();
        t.bigInteger('notified_final_at').nullable();
      });
      await knex('deposits').whereNot('status', DepositStatus.Recorded).update({ notified_confirmed_at: knex.raw('created_at') });
      await knex('deposits').where('status', DepositStatus.Final).update({ notified_final_at: knex.raw('created_at') });
      await knex('settings').where('key', 'schema_version').update({ value: String(SCHEMA_VERSION), updated_at: Date.now() });
    },
  },
  {
    name: '007_unique_keys',
    async up(knex) {
      const dups = await knex('addresses').whereNotNull('unique_id')
        .select('wallet_id', 'unique_id').groupBy('wallet_id', 'unique_id').havingRaw('count(*) > 1');
      for (const d of dups as any[]) {
        const rows = await knex('addresses').where('wallet_id', d.wallet_id).where('unique_id', d.unique_id).orderBy('id', 'asc').select('id');
        for (const r of (rows as any[]).slice(1)) await knex('addresses').where('id', r.id).update({ unique_id: `${d.unique_id}#${r.id}` });
      }
      await knex.schema.alterTable('addresses', (t) => {
        t.dropIndex(['wallet_id', 'unique_id']);
        t.unique(['wallet_id', 'unique_id']);
        t.string('address_key').nullable();
      });
      await knex.schema.alterTable('deposits', (t) => { t.string('dedup_key', 64).nullable(); });

      const seen = new Set<string>();
      for (const a of await knex('addresses').whereNull('tag').orderBy('id', 'asc').select('id', 'wallet_id', 'address') as any[]) {
        const key = String(a.address).toLowerCase();
        if (seen.has(`${a.wallet_id}:${key}`)) continue;
        seen.add(`${a.wallet_id}:${key}`);
        await knex('addresses').where('id', a.id).update({ address_key: key });
      }
      seen.clear();
      for (const d of await knex('deposits').orderBy('id', 'asc').select('id', 'blockchain', 'txid', 'wallet_id', 'to_address', 'token_contract') as any[]) {
        const key = depositDedupKey(d.blockchain, d.txid, d.wallet_id, d.to_address, d.token_contract);
        if (seen.has(key)) continue;
        seen.add(key);
        await knex('deposits').where('id', d.id).update({ dedup_key: key });
      }

      await knex.schema.alterTable('addresses', (t) => { t.unique(['wallet_id', 'address_key']); });
      await knex.schema.alterTable('deposits', (t) => { t.unique(['dedup_key']); });
      await knex('settings').where('key', 'schema_version').update({ value: String(SCHEMA_VERSION), updated_at: Date.now() });
    },
  },
  {
    name: '008_ccapi_compat',
    async up(knex) {
      await knex.schema.alterTable('addresses', (t) => { t.integer('watch_ttl_seconds').nullable(); });
      await knex.schema.alterTable('sends', (t) => { t.string('comment', 100).nullable(); });
      await knex('settings').where('key', 'schema_version').update({ value: String(SCHEMA_VERSION), updated_at: Date.now() });
    },
  },
];

/**
 * Turn the old webhook settings into channels, so a merchant sees no change.
 *
 * Old rule: URL = address `callback_url` → wallet `webhook_url` → account
 * `webhook_url`; events — per wallet (`webhook_events`); header secret — the
 * account's `webhook_secret`. Wallets that ended up with the same URL and the
 * same events share one channel.
 */
async function migrateWebhookSettings(knex: Knex): Promise<void> {
  const user = await knex('users').orderBy('id', 'asc').first();
  if (!user) return;
  const now = Date.now();

  const wallets = await knex('wallets').orderBy('id', 'asc');
  const groups = new Map<string, { url: string; events: string[]; walletIds: number[] }>();

  for (const w of wallets as any[]) {
    let flags: Record<string, boolean> = {};
    try { flags = JSON.parse(w.webhook_events || '{}'); } catch { /* none */ }
    const events = Object.entries(flags)
      .filter(([k, on]) => !!on && !!LEGACY_EVENT_KEYS[k])
      .map(([k]) => LEGACY_EVENT_KEYS[k])
      .sort();
    const url = (w.webhook_url || user.webhook_url || '').trim();
    if (!url) continue;
    const key = `${url}\n${events.join(',')}`;
    const g = groups.get(key) || { url, events, walletIds: [] as number[] };
    g.walletIds.push(w.id);
    groups.set(key, g);
  }

  if ((wallets as any[]).length === 0 && user.webhook_url) {
    groups.set('', { url: user.webhook_url, events: [...DEFAULT_WEBHOOK_EVENTS].sort(), walletIds: [] });
  }

  const single = groups.size === 1;
  let n = 0;
  for (const g of groups.values()) {
    n += 1;
    await knex('channels').insert({
      name: single ? 'Merchant webhook' : `Merchant webhook ${n}`,
      transport: 'webhook',
      format: 'ccapi',
      settings: JSON.stringify({ url: g.url, secret: user.webhook_secret || '', callback_secret: '' }),
      events: JSON.stringify(g.events),
      wallet_ids: single || g.walletIds.length === 0 ? null : JSON.stringify(g.walletIds),
      enabled: true,
      created_at: now,
      updated_at: now,
    });
  }

  // SMTP settings existed, but nothing ever sent mail. Keep them as a disabled
  // e-mail channel: the owner decides whether and where to receive messages.
  const smtp = Object.fromEntries((await knex('settings').whereIn('key', [
    'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from',
  ])).map((r: any) => [r.key, r.value || '']));
  if (smtp.smtp_host) {
    await knex('channels').insert({
      name: 'E-mail',
      transport: 'email',
      format: 'text',
      settings: JSON.stringify({
        host: smtp.smtp_host, port: parseInt(smtp.smtp_port || '587', 10) || 587,
        user: smtp.smtp_user || '', pass: smtp.smtp_pass || '', from: smtp.smtp_from || '', to: user.email,
      }),
      events: JSON.stringify(['deposit.final', 'send.final', 'error', 'security.login', 'security.recovery_exported', 'security.totp_disabled', 'security.api_key_created']),
      wallet_ids: null,
      enabled: false,
      created_at: now,
      updated_at: now,
    });
  }
}

const source: Knex.MigrationSource<Migration> = {
  async getMigrations() { return MIGRATIONS; },
  getMigrationName(m) { return m.name; },
  async getMigration(m) { return { up: m.up, down: async () => { throw new Error('Downgrades are not supported'); } }; },
};

/** Migrations that would run now. */
export async function pendingMigrations(knex: Knex): Promise<string[]> {
  const [, pending] = await knex.migrate.list({ migrationSource: source });
  return (pending as Migration[]).map((m) => m.name);
}

/**
 * Bring the database to the current schema. Returns the backup path when one
 * was made. Throws on a database that cannot be adopted.
 */
export async function migrate(knex: Knex, db: DbConfig): Promise<{ applied: string[]; backup: string | null }> {
  const pending = await pendingMigrations(knex);
  if (pending.length === 0) return { applied: [], backup: null };

  let backup: string | null = null;
  const hasData = await knex.schema.hasTable('settings');
  if (db.type === 'sqlite' && hasData && existsSync(db.path)) {
    backup = `${db.path}.before-${pending[pending.length - 1]}-${Date.now()}`;
    copyFileSync(db.path, backup);
  }

  await knex.migrate.latest({ migrationSource: source });
  return { applied: pending, backup };
}
