/**
 * HTTP POST. Knows nothing about the body: the format renders it, signs it and
 * decides what response counts as delivered.
 *
 * Destination: the per-address/per-send `callback_url` when the event has one
 * (`-` — this address opted out of webhooks), otherwise the channel URL.
 */

import { Type } from '@sinclair/typebox';
import { defineTransport } from '../registry.js';
import { callbackUrlProblem, deliveryProblem } from '../../shared/callback-url.js';

const CONNECT_TIMEOUT = 5000;
const READ_TIMEOUT = 5000;
const MAX_RESPONSE_BODY = 1024;

export default defineTransport({
  id: 'webhook',
  name: 'Webhook (HTTP POST)',
  settings: Type.Object({
    url: Type.String({ title: 'URL', description: 'Where to POST. Addresses and sends with their own callback URL use that instead.' }),
    secret: Type.Optional(Type.String({ title: 'Signature secret', description: 'HMAC key of the `X-Webhook-Signature` header. Empty — no header.' })),
  }),
  secret_fields: ['secret'],
  formats: ['ccapi', 'json', '*'],
  retry: { max_attempts: 3, delay_ms: 5_000 },

  validate: (settings) => callbackUrlProblem(settings.url),

  destination(settings, event) {
    const own = (event.callback_url || '').trim();
    if (own === '-') return '';
    return own || (settings.url || '').trim();
  },

  async deliver(_settings, url, message) {
    const refused = await deliveryProblem(url);
    if (refused) return { ok: false, code: null, response: `Refused: ${refused}`, retry: false };

    let code: number | null = null;
    let response: string | null = null;
    try {
      const controller = new AbortController();
      let timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': message.contentType || 'application/json', ...(message.headers || {}) },
        body: message.body,
        signal: controller.signal,
        redirect: 'manual',
      });
      clearTimeout(timer);

      // The same signal cuts the body too: a server that sends headers and then stalls holds the
      // channel for READ_TIMEOUT, not forever.
      timer = setTimeout(() => controller.abort(), READ_TIMEOUT);
      try {
        response = (await res.text()).slice(0, MAX_RESPONSE_BODY);
      } catch {
        response = 'Read timeout';
      } finally {
        clearTimeout(timer);
      }
      code = res.status;
    } catch (err: any) {
      response = String(err?.message || 'Connection error').slice(0, MAX_RESPONSE_BODY);
    }
    return { ok: code !== null, code, response, retry: true };
  },
});
