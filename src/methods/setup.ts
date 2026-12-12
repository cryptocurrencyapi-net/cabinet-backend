/**
 * Installation — always together with configuration: after `setup.apply` the
 * cabinet has a database, an owner, a working service key and a chosen way of
 * receiving events, and runs without a restart.
 *
 * The same methods back the web wizard (`/v1/setup/*`, with the one-time setup
 * token the backend prints on its first start) and `npm run setup`.
 */

import { Type } from '@sinclair/typebox';
import { writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync } from 'fs';
import { dirname } from 'path';
import { randomBytes } from 'crypto';
import { authenticator } from 'otplib';
import Knex from 'knex';
import { defineMethod, invalid, upstream, conflict, Nullable, MethodError } from './define.js';
import { config, isConfigured, reloadConfig, ENV_PATH, type DbConfig } from '../config.js';
import { createConnection, closeDb, getDb } from '../db/connection.js';
import { migrate } from '../db/migrate.js';
import { hashPassword, generateToken, signaturesEqual } from '../shared/crypto.js';
import { DEFAULT_CORE_URL, coreUrlProblem } from './settings.js';
import { DEFAULT_WEBHOOK_EVENTS } from '../db/migrate.js';
import { MIN_PASSWORD, EMAIL_PATTERN } from './account.js';
import { SESSION_TTL_MS } from './auth.js';
import { callbackUrlProblem } from '../shared/callback-url.js';

// --- Setup token ------------------------------------------------------------

let setupToken: string | null = null;

/** The one-time token of this setup run (created on first call, kept next to the database). */
export function getSetupToken(): string {
  if (setupToken) return setupToken;
  const file = `${dirname(config.db.path)}/setup-token`;
  try { if (existsSync(file)) setupToken = readFileSync(file, 'utf8').trim() || null; } catch { /* make a new one */ }
  if (!setupToken) {
    setupToken = randomBytes(18).toString('base64url');
    try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, setupToken + '\n', { mode: 0o600 }); } catch { /* log only */ }
  }
  return setupToken;
}

export function setupTokenMatches(given: string): boolean {
  return !!given && !isConfigured() && signaturesEqual(given, getSetupToken());
}

/** Called once setup has finished: workers start, routes open. Set by `index.ts`. */
let onInstalled: () => void = () => {};
export function setOnInstalled(fn: () => void): void { onInstalled = fn; }

function assertNotInstalled(): void {
  if (isConfigured()) throw conflict('already_installed', 'The cabinet is already installed');
}

// --- Schemas ----------------------------------------------------------------

const DbInput = Type.Object({
  type: Type.Union([Type.Literal('sqlite'), Type.Literal('mysql')], { default: 'sqlite' }),
  path: Type.Optional(Type.String({ description: 'SQLite file' })),
  host: Type.Optional(Type.String()),
  port: Type.Optional(Type.Integer()),
  name: Type.Optional(Type.String()),
  user: Type.Optional(Type.String()),
  pass: Type.Optional(Type.String()),
});

function dbConfig(d: any): DbConfig {
  return {
    type: d.type === 'mysql' ? 'mysql' : 'sqlite',
    path: (d.path || config.db.path || './data/cabinet.db').trim(),
    host: d.host || 'localhost',
    port: d.port || 3306,
    name: d.name || 'cabinet',
    user: d.user || 'root',
    pass: d.pass || '',
  };
}

async function inspect(db: DbConfig) {
  const knex = createConnection(db);
  try {
    await knex.raw('select 1');
    if (!(await knex.schema.hasTable('settings'))) return { empty: true, schema_version: null as string | null, wallets: 0, owner_email: null as string | null };
    const v = await knex('settings').where('key', 'schema_version').first();
    const wallets = Number((await knex('wallets').count('id as c').first() as any)?.c || 0);
    const owner = await knex('users').orderBy('id', 'asc').first();
    return { empty: false, schema_version: v?.value ?? null, wallets, owner_email: owner?.email ?? null };
  } finally {
    await knex.destroy();
  }
}

/** Write `.env`, keeping keys already there (PORT, HOST, TRUST_PROXY set by the admin). */
function writeEnv(db: DbConfig, encryptionKey: string): void {
  const lines = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, 'utf8').split('\n') : [];
  const values: Record<string, string> = {
    DB_TYPE: db.type, DB_PATH: db.path, DB_HOST: db.host, DB_PORT: String(db.port),
    DB_NAME: db.name, DB_USER: db.user, DB_PASS: db.pass, ENCRYPTION_KEY: encryptionKey,
  };
  const out = lines.filter((l) => l.trim() && !Object.keys(values).some((k) => l.startsWith(`${k}=`)));
  for (const [k, v] of Object.entries(values)) out.push(`${k}=${v}`);
  writeFileSync(ENV_PATH, out.join('\n') + '\n', { mode: 0o600 });
  // `mode` applies only to a new file, and the install guide creates this one with `cp .env.example .env`.
  chmodSync(ENV_PATH, 0o600);
}

async function coreCheck(url: string, key: string): Promise<number> {
  const problem = coreUrlProblem(url);
  if (problem) throw new Error(`the URL: ${problem}`);
  const base = url.trim().replace(/\/+$/, '');
  const res = await fetch(`${base}/api/getCredits`, { headers: { 'X-API-Token': key.trim() }, signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || !data || data.error) throw new Error(data?.error ? `${data.error}${data.value ? `: ${data.value}` : ''}` : `HTTP ${res.status}`);
  const credits = Number(data.result?.credits ?? data.result ?? data.credits);
  if (!isFinite(credits)) throw new Error('Unexpected answer from the service');
  return credits;
}

// --- Methods ----------------------------------------------------------------

export const setupStatus = defineMethod({
  name: 'setup.status',
  summary: 'Is the cabinet installed? Defaults for the wizard',
  access: 'public',
  input: Type.Object({}),
  output: Type.Object({
    installed: Type.Boolean(),
    defaults: Type.Object({ db_type: Type.String(), db_path: Type.String(), core_url: Type.String() }),
  }),
  async handler() {
    return { installed: isConfigured(), defaults: { db_type: config.db.type, db_path: config.db.path, core_url: DEFAULT_CORE_URL } };
  },
});

export const setupCheckDatabase = defineMethod({
  name: 'setup.checkDatabase',
  summary: 'Connect to a database and say what is in it',
  description: 'A new install needs an empty database.',
  access: 'setup',
  input: Type.Object({ db: DbInput }),
  output: Type.Object({
    empty: Type.Boolean(), schema_version: Nullable(Type.String()), wallets: Type.Integer(), owner_email: Nullable(Type.String()),
  }),
  errors: { database_unavailable: 'Cannot connect or write' },
  async handler(_ctx, input) {
    assertNotInstalled();
    try { return await inspect(dbConfig(input.db)); } catch (err: any) {
      throw invalid('database_unavailable', `Database: ${err?.message || err}`);
    }
  },
});

export const setupCheckCore = defineMethod({
  name: 'setup.checkCore',
  summary: 'Check the service URL and API key with a free call',
  access: 'setup',
  input: Type.Object({ core_url: Type.String({ minLength: 1 }), core_api_key: Type.String({ minLength: 1 }) }),
  output: Type.Object({ credits: Type.Number() }),
  errors: { core_check_failed: 'The service rejected the key or did not answer' },
  async handler(_ctx, input) {
    assertNotInstalled();
    try { return { credits: await coreCheck(input.core_url, input.core_api_key) }; } catch (err: any) {
      throw upstream('core_check_failed', `The service: ${err?.message || err}`);
    }
  },
});

/** Probe handled by `hooks/routes.ts`: proves a public URL reaches this very process. */
export const PROBE_NONCE = randomBytes(16).toString('hex');

export const setupCheckCallback = defineMethod({
  name: 'setup.checkCallback',
  summary: 'Check that a public URL reaches this backend (for service callbacks)',
  description: 'Requests `<url>/hook/_probe` and expects this process to answer. Must be HTTPS: the callback secret travels in the URL.',
  access: 'setup',
  input: Type.Object({ callback_base_url: Type.String({ minLength: 1 }) }),
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: { not_https: 'Use HTTPS', unreachable: 'The URL does not reach this backend' },
  async handler(_ctx, input) {
    const base = input.callback_base_url.trim().replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) throw invalid('not_https', 'The callback URL must be HTTPS: the secret in it would travel in clear text');
    try {
      const r = await fetch(`${base}/hook/_probe`, { signal: AbortSignal.timeout(8000) });
      const data: any = await r.json().catch(() => null);
      if (data?.nonce !== PROBE_NONCE) throw new Error(r.ok ? 'another server answered' : `HTTP ${r.status}`);
    } catch (err: any) {
      throw invalid('unreachable', `${base} does not reach this backend: ${err?.message || err}`);
    }
    return { ok: true as const };
  },
});

export const setupApply = defineMethod({
  name: 'setup.apply',
  summary: 'Install: database, owner, service, events, notifications — in one step',
  description: 'Writes `.env` with a new encryption key, creates the schema, the owner and the settings, starts the '
    + 'workers and returns a session token for the owner.',
  access: 'setup',
  input: Type.Object({
    db: DbInput,
    owner: Type.Object({
      email: Type.String({ minLength: 3, pattern: EMAIL_PATTERN }),
      password: Type.String({ minLength: MIN_PASSWORD }),
      totp_secret: Type.Optional(Type.String()),
      totp_code: Type.Optional(Type.String()),
    }),
    core: Type.Object({
      url: Type.String({ minLength: 1 }),
      api_key: Type.String({ minLength: 1 }),
      signature_secret: Type.Optional(Type.String({ description: 'Key the service signs callbacks with' })),
    }),
    callback_base_url: Type.Optional(Type.String({ description: 'Empty — polling mode' })),
    webhook: Type.Optional(Type.Object({ url: Type.String({ minLength: 1 }), secret: Type.Optional(Type.String()), callback_secret: Type.Optional(Type.String()) })),
    email: Type.Optional(Type.Object({
      host: Type.String(), port: Type.Integer(), user: Type.Optional(Type.String()), pass: Type.Optional(Type.String()),
      from: Type.String(), to: Type.String(),
    })),
  }),
  output: Type.Object({ token: Type.String(), expires_at: Type.Integer() }),
  errors: { database_not_empty: 'The database already has a cabinet: use an empty one', core_check_failed: '', invalid_totp: '', invalid_callback_url: 'The webhook is not an http(s) URL, or is an internal address', install_failed: 'Nothing was written to .env — fix the cause and repeat' },
  async handler(ctx, input) {
    assertNotInstalled();
    const db = dbConfig(input.db);
    const state = await inspect(db).catch((err) => { throw invalid('database_unavailable', `Database: ${err?.message || err}`); });
    // A schema without an owner and wallets is what a failed install leaves behind: install over it.
    if (!state.empty && (state.owner_email || state.wallets)) throw invalid('database_not_empty', 'This database already has a cabinet');
    if (input.owner.totp_secret && !authenticator.verify({ token: (input.owner.totp_code || '').trim(), secret: input.owner.totp_secret })) {
      throw invalid('invalid_totp', 'Invalid 2FA code');
    }
    const badWebhook = callbackUrlProblem(input.webhook?.url);
    if (badWebhook) throw invalid('invalid_callback_url', `Webhook: ${badWebhook}`);
    try { await coreCheck(input.core.url, input.core.api_key); } catch (err: any) {
      throw upstream('core_check_failed', `The service: ${err?.message || err}`);
    }

    // Everything goes into the database first, through its own connection; `.env` is written last.
    // A failure on the way leaves no `.env`: the cabinet stays in setup mode and the wizard can retry.
    const knex = createConnection(db) as Knex.Knex;
    const now = Date.now();
    const token = generateToken(32);
    try {
      await migrate(knex, db);
      await knex.transaction(async (trx) => {
        const [userId] = await trx('users').insert({
          email: input.owner.email.trim(), password_hash: await hashPassword(input.owner.password), role: 'admin',
          email_verified: true, totp_secret: input.owner.totp_secret || null, totp_enabled: !!input.owner.totp_secret,
          created_at: now, updated_at: now,
        });
        const settings: Record<string, string> = {
          installed: 'true',
          proxy_url: input.core.url.trim().replace(/\/+$/, ''),
          core_api_key: input.core.api_key.trim(),
          hook_signature_secret: (input.core.signature_secret || '').trim(),
          callback_base_url: (input.callback_base_url || '').trim().replace(/\/+$/, ''),
        };
        for (const [key, value] of Object.entries(settings)) {
          await trx('settings').insert({ key, value, updated_at: now }).onConflict('key').merge();
        }
        await trx('channels').insert({
          name: 'Merchant webhook', transport: 'webhook', format: 'ccapi',
          settings: JSON.stringify({ url: (input.webhook?.url || '').trim(), secret: input.webhook?.secret || '', callback_secret: input.webhook?.callback_secret || '' }),
          events: JSON.stringify(DEFAULT_WEBHOOK_EVENTS), wallet_ids: null, enabled: true, created_at: now, updated_at: now,
        });
        if (input.email) {
          await trx('channels').insert({
            name: 'E-mail', transport: 'email', format: 'text', settings: JSON.stringify(input.email),
            events: JSON.stringify(['deposit.final', 'send.final', 'error', 'security.login', 'security.recovery_exported', 'security.totp_disabled', 'security.api_key_created']),
            wallet_ids: null, enabled: true, created_at: now, updated_at: now,
          });
        }
        await trx('sessions').insert({ id: token, user_id: userId, ip: ctx.ip, user_agent: (ctx.user_agent || '').slice(0, 255), created_at: now, expires_at: now + SESSION_TTL_MS });
      });
    } catch (err: any) {
      if (err instanceof MethodError) throw err;
      throw invalid('install_failed', `Install failed, nothing was written to .env: ${err?.message || err}`);
    } finally {
      await knex.destroy();
    }

    writeEnv(db, generateToken(32));
    reloadConfig();
    await closeDb();
    onInstalled();
    return { token, expires_at: now + SESSION_TTL_MS };
  },
});
