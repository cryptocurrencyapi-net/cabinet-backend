/**
 * The neutral event as JSON — for new integrations that do not need
 * cryptocurrencyapi.net compatibility. The body is the domain event itself
 * (see `DomainEvent` in `events/bus.ts`, documented in docs/notifications.md),
 * signed with `X-Webhook-Signature: sha256=<hmac of the body>` when the channel
 * has a secret. Any 2xx response counts as delivered.
 */

import { createHmac } from 'crypto';
import { defineFormat } from '../registry.js';

export default defineFormat({
  id: 'json',
  name: 'JSON event',
  description: 'The event as is: `{"event": "deposit.final", "txid": ..., "amount": ..., ...}`',
  transports: ['webhook'],

  render(e, ctx) {
    const { user_id: _u, callback_url: _c, ...rest } = e;
    const body = JSON.stringify(rest);
    const headers: Record<string, string> = { 'X-Cabinet-Event': e.event };
    const secret = (ctx.settings.secret || '').trim();
    if (secret) headers['X-Webhook-Signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    return { body, contentType: 'application/json', headers };
  },

  delivered: (r) => r.code !== null && r.code >= 200 && r.code < 300,

  example: {
    event: 'deposit.final', blockchain: 'tron', native_symbol: 'TRX', wallet_id: 2,
    txid: 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f',
    from: 'TXYZabcdefghijkmnopqrstuvwxyz12345', to: 'TAbcdefghijkmnopqrstuvwxyz123456789',
    amount: '25.5', fee: '0', asset: { symbol: 'USDT', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
    label: 'order-42', pos: 0,
  },
});
