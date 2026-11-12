/**
 * Configuration — everything the backend needs before it can open the database.
 *
 * It lives in `.env` next to the project (written by the installer, §setup).
 * Settings that the owner changes at runtime (Core URL and key, callback base
 * URL, notification channels) are in the database, not here.
 *
 * Without `ENCRYPTION_KEY` the backend has nothing to work with — the key
 * encrypts wallet seeds and signs `sends` / `webhook_queue` rows — so it starts
 * in **setup mode**: only `/v1/health` and `/v1/setup/*` answer.
 */

import dotenv from 'dotenv';
import { existsSync } from 'fs';
import { resolve } from 'path';

export const ENV_PATH = resolve(process.env.CABINET_ENV_FILE || '.env');
dotenv.config({ path: ENV_PATH, quiet: true } as any);

export type WorkersMode = 'all' | 'readonly' | 'none';

export interface DbConfig {
  type: 'sqlite' | 'mysql';
  path: string;
  host: string;
  port: number;
  name: string;
  user: string;
  pass: string;
}

function readConfig() {
  return {
    port: parseInt(process.env.PORT || '3001', 10),
    host: process.env.HOST || '127.0.0.1',

    db: {
      type: (process.env.DB_TYPE || 'sqlite') as 'sqlite' | 'mysql',
      path: process.env.DB_PATH || './data/cabinet.db',
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '3306', 10),
      name: process.env.DB_NAME || 'cabinet',
      user: process.env.DB_USER || 'root',
      pass: process.env.DB_PASS || '',
    } as DbConfig,

    encryptionKey: process.env.ENCRYPTION_KEY || '',

    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),

    /** Origins allowed to call `/v1` from a browser directly. Empty — CORS off. */
    corsOrigins: (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),

    /**
     * Which background workers run.
     * - `all` (default) — everything: pollers, watchlist, sends, notifications.
     * - `readonly` — only what reads: chain status, fee and rate pollers. For a
     *   second instance on a copy of a live database: it must not broadcast
     *   transactions, consume the service's callback queue, subscribe addresses
     *   (paid) or deliver notifications to real merchants.
     * - `none` — nothing in the background.
     */
    workers: parseWorkers(process.env.WORKERS),

    /** Built-in API adapters to mount. `v1` is always on: frontends depend on it. */
    adapters: (process.env.ADAPTERS || 'v1,ccapi').split(',').map((s) => s.trim()).filter(Boolean),

    /** Plugin modules to load at start, comma-separated paths. */
    plugins: (process.env.PLUGINS || '').split(',').map((s) => s.trim()).filter(Boolean),

    /** Let notifications go to internal addresses: development, or a merchant on the local network. */
    allowPrivateCallbacks: process.env.ALLOW_PRIVATE_CALLBACKS === '1',

    /** Serve Swagger UI at `/v1/docs`. */
    apiDocs: process.env.API_DOCS === '1',
  };
}

export const config = readConfig();

/** Re-read `.env` after the installer has written it (setup runs in-process). */
export function reloadConfig(): void {
  dotenv.config({ path: ENV_PATH, override: true, quiet: true } as any);
  Object.assign(config, readConfig());
}

/** The backend has its key and can open its database. */
export function isConfigured(): boolean {
  return existsSync(ENV_PATH) && config.encryptionKey.length > 0;
}

/**
 * `false` (the default) — `req.ip` is the socket address. `true` — take the
 * client from `X-Forwarded-For`, correct only when nothing but trusted proxies
 * can reach the port. Anything else goes to proxy-addr: a comma-separated list
 * of trusted addresses/CIDRs, or names like `loopback`.
 */
function parseTrustProxy(value: string | undefined): boolean | string {
  const v = (value || '').trim();
  if (v === '' || v === '0' || v.toLowerCase() === 'false') return false;
  if (v === '1' || v.toLowerCase() === 'true') return true;
  return v;
}

function parseWorkers(value: string | undefined): WorkersMode {
  const v = (value || 'all').trim().toLowerCase();
  if (v === 'readonly' || v === 'none') return v;
  return 'all';
}
