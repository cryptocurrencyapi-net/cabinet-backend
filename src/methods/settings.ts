/** Connection to the service (Core), callbacks, and the system log. */

import { Type } from '@sinclair/typebox';
import { getDb } from '../db/connection.js';
import { defineMethod, invalid, upstream, PageQuery, Paged, paging, pageOf, Nullable } from './define.js';
import { getSettings, upsertSetting } from '../shared/db-helpers.js';
import { coreGetCredits, isCoreConfigured, invalidateCoreSettings } from '../shared/core-api.js';
import { HistoryEntry, toHistory } from './entities.js';
import { countOf } from './common.js';

export const DEFAULT_CORE_URL = 'https://api.cryptocurrencyapi.net';

/**
 * The service prepares every transaction the cabinet signs, so its address is as sensitive as the
 * keys: over plain HTTP anyone on the way could answer in its place. `https://` only; `http://` is
 * left for a service on this very machine. Null: the URL is fine.
 */
export function coreUrlProblem(url: string): string | null {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return 'it is not a URL'; }
  if (u.protocol === 'https:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (u.protocol === 'http:' && (host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host))) return null;
  return 'it must start with https:// (http:// is accepted only for a service on this machine)';
}

const Settings = Type.Object({
  core_url: Type.String({ description: 'Base URL of the service API' }),
  core_api_key: Type.String({ description: 'API key of your account at the service' }),
  callback_base_url: Type.String({ description: 'Public URL of this backend for service callbacks; empty — polling mode' }),
  callback_url: Nullable(Type.String({ description: 'Full callback URL the service is given (contains the secret)' })),
  hook_secret: Type.String({ description: 'Secret path segment of the callback URL (generated at install, read-only)' }),
  hook_signature_secret: Type.String({ description: 'Key the service signs callbacks with (from your account settings at the service); empty — signatures not checked' }),
  watch_ttl_seconds: Type.Integer({ description: 'How long the service watches a temporary address' }),
  mode: Type.Union([Type.Literal('callback'), Type.Literal('poll')], { description: 'callback — the service calls us; poll — we ask it every 10 s' }),
  warnings: Type.Array(Type.String()),
});

async function readSettings() {
  const s = await getSettings(['proxy_url', 'core_api_key', 'callback_base_url', 'hook_secret', 'hook_signature_secret', 'watch_ttl_seconds']);
  const base = s.callback_base_url.replace(/\/+$/, '');
  const warnings: string[] = [];
  if (!s.proxy_url || !s.core_api_key) warnings.push('The service is not configured: nothing will be watched or sent.');
  if (base && !s.hook_signature_secret) warnings.push('Callbacks are accepted without a signature check: set the signature key from your service account.');
  if (base && !/^https:\/\//i.test(base)) warnings.push('The callback URL is not HTTPS: the secret in it travels in clear text.');
  if (!base) warnings.push('No callback URL: the cabinet polls the service every 10 seconds instead of receiving callbacks.');
  return {
    core_url: s.proxy_url,
    core_api_key: s.core_api_key,
    callback_base_url: s.callback_base_url,
    callback_url: base && s.hook_secret ? `${base}/hook/${s.hook_secret}` : null,
    hook_secret: s.hook_secret,
    hook_signature_secret: s.hook_signature_secret,
    watch_ttl_seconds: parseInt(s.watch_ttl_seconds || '', 10) || 86400,
    mode: base ? 'callback' as const : 'poll' as const,
    warnings,
  };
}

export const settingsGet = defineMethod({
  name: 'settings.get',
  summary: 'Service connection and callback settings',
  access: 'owner',
  input: Type.Object({}),
  output: Settings,
  async handler() { return readSettings(); },
});

export const settingsUpdate = defineMethod({
  name: 'settings.update',
  summary: 'Change service settings; send only the fields to change',
  access: 'owner',
  input: Type.Object({
    core_url: Type.Optional(Type.String()),
    core_api_key: Type.Optional(Type.String()),
    callback_base_url: Type.Optional(Type.String()),
    hook_signature_secret: Type.Optional(Type.String()),
    watch_ttl_seconds: Type.Optional(Type.Integer({ minimum: 60 })),
  }),
  output: Settings,
  errors: { invalid_core_url: 'The service URL is not https:// (http:// is accepted only for a service on this machine)' },
  async handler(_ctx, input) {
    const badCore = input.core_url?.trim() ? coreUrlProblem(input.core_url) : null;
    if (badCore) throw invalid('invalid_core_url', `Service URL: ${badCore}`);
    if (input.core_url !== undefined) await upsertSetting('proxy_url', input.core_url.trim().replace(/\/+$/, ''));
    if (input.core_api_key !== undefined) await upsertSetting('core_api_key', input.core_api_key.trim());
    if (input.callback_base_url !== undefined) await upsertSetting('callback_base_url', input.callback_base_url.trim().replace(/\/+$/, ''));
    if (input.hook_signature_secret !== undefined) await upsertSetting('hook_signature_secret', input.hook_signature_secret.trim());
    if (input.watch_ttl_seconds !== undefined) await upsertSetting('watch_ttl_seconds', String(input.watch_ttl_seconds));
    if (input.core_url !== undefined || input.core_api_key !== undefined) invalidateCoreSettings();
    return readSettings();
  },
});

export const settingsCredits = defineMethod({
  name: 'settings.credits',
  summary: 'Credits left on your service account',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Object({ credits: Type.Number() }),
  errors: { upstream_error: 'The service did not answer', service_not_configured: 'No service URL or key' },
  async handler() {
    if (!(await isCoreConfigured())) throw upstream('service_not_configured', 'The service is not configured');
    try {
      return { credits: await coreGetCredits() };
    } catch (err: any) {
      throw upstream('upstream_error', `The service did not answer: ${err?.message || err}`);
    }
  },
});

export const logsList = defineMethod({
  name: 'logs.list',
  summary: 'System log: events not tied to a wallet (worker errors, watchlist failures)',
  access: 'owner',
  input: Type.Object({ ...PageQuery, search: Type.Optional(Type.String()) }),
  output: Paged(HistoryEntry),
  async handler(_ctx, input) {
    const { page, perPage, offset } = paging(input);
    let q = getDb()('history').where('wallet_id', 0);
    const s = (input.search || '').trim();
    if (s) q = q.where(function () { this.where('ref', 'like', `%${s}%`).orWhere('text', 'like', `%${s}%`).orWhere('result', 'like', `%${s}%`); });
    const total = await countOf(q);
    const rows = await q.clone().orderBy('id', 'desc').limit(perPage).offset(offset);
    return pageOf((rows as any[]).map(toHistory), total, page, perPage);
  },
});
