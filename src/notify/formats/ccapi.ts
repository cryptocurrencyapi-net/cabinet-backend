/**
 * IPN in the cryptocurrencyapi.net format — everything the recipient sees, in
 * one file: which events go out, the body, the signatures, the headers and
 * what counts as delivered.
 *
 * To change the callback format, edit this file; to offer another one, copy it
 * into a plugin under a new `id` and choose it in the channel settings. Nothing
 * else in the cabinet knows these field names.
 *
 * The body is what the service's documentation and its sample handler expect.
 * The version field matters most: the sample drops a body without it and still
 * answers 200, so the payment would be lost with nothing to show for it.
 */

import { Type } from '@sinclair/typebox';
import { createHash, createHmac } from 'crypto';
import { defineFormat } from '../registry.js';
import type { DomainEvent } from '../../events/bus.js';

/** `type` field of the IPN by event. */
const TYPE: Record<string, string> = {
  'deposit.confirmed': 'in',
  'deposit.final': 'in',
  'send.pending': 'out',
  'send.confirmed': 'out',
  'send.final': 'out',
  'forward.final': 'forward',
  'fee_topup.final': 'outFee',
  'fee_return.final': 'inFee',
  error: 'error',
  test: 'test',
};

/** Field `cryptocurrencyapi.net`: the format version handlers check first (`< 3` — ignored). */
const IPN_VERSION = 3;

/** `confirmation` field: 0 — broadcast, not in a block yet; 1 — first confirmation; 2 — final. */
function confirmation(e: DomainEvent): number | undefined {
  if (e.event === 'send.pending') return 0;
  if (e.event === 'deposit.confirmed' || e.event === 'send.confirmed') return 1;
  if (e.event.endsWith('.final')) return 2;
  return undefined;
}

/**
 * The cryptocurrencyapi.net signature: sha1 over the values of all other fields
 * in key order, joined by `:`, followed by md5 of the secret.
 */
export function ipnSign(data: Record<string, unknown>, secret: string): string {
  const parts = Object.keys(data)
    .filter((k) => k !== 'sign')
    .sort()
    .map((k) => {
      const v = data[k];
      if (Array.isArray(v)) return 'Array';
      if (v === null || v === undefined) return '';
      if (typeof v === 'boolean') return v ? '1' : '';
      if (typeof v === 'object') return 'Array';
      return String(v);
    });
  parts.push(createHash('md5').update(secret).digest('hex'));
  return createHash('sha1').update(parts.join(':')).digest('hex');
}

/** Event → IPN fields (without `sign`). */
export function ccapiBody(e: DomainEvent): Record<string, unknown> {
  const body: Record<string, unknown> = {
    'cryptocurrencyapi.net': IPN_VERSION,
    chain: e.blockchain,
    currency: e.native_symbol,
    type: TYPE[e.event] || e.event,
    pos: 0,
  };
  const token = e.asset ? (e.asset.symbol || '') : '';
  const tokenContract = e.asset ? (e.asset.contract || '') : '';
  const date = Math.floor(e.at / 1000);

  if (e.event.startsWith('deposit.')) {
    Object.assign(body, {
      txid: e.txid, from: e.from, to: e.to, amount: e.amount, fee: e.fee,
      token, tokenContract, label: e.label || '', pos: e.pos ?? 0,
      confirmation: confirmation(e), date,
    });
    withTag(body, e);
    return body;
  }

  if (e.event === 'test') {
    Object.assign(body, {
      date, from: e.from || '', to: e.to || '', token, tokenContract, amount: e.amount || '',
      fee: e.fee || '', txid: e.txid || '', pos: 0, confirmation: 0, label: e.label || '',
    });
    return body;
  }

  // Sends and their service relatives (forward, fee top-up / return), errors.
  Object.assign(body, {
    id: String(e.send_id), txid: e.txid || '', from: e.from, to: e.to, amount: e.amount, fee: e.fee || '',
    token, tokenContract, label: e.label || '', date,
  });
  if (e.event === 'error') body.error = e.error || '';
  else {
    const c = confirmation(e);
    if (c !== undefined) body.confirmation = c;
  }
  withTag(body, e);
  return body;
}

function withTag(body: Record<string, unknown>, e: DomainEvent): void {
  if (e.tag != null && e.tag !== '') body.tag = e.tag;
}

export default defineFormat({
  id: 'ccapi',
  name: 'cryptocurrencyapi.net IPN',
  description: 'JSON body compatible with cryptocurrencyapi.net: `sign` in the body, optional `X-Webhook-Signature` header.',
  transports: ['webhook'],

  settings: Type.Object({
    callback_secret: Type.Optional(Type.String({
      title: 'Callback secret',
      description: 'Key of the `sign` field. Empty — the newest API key with `full` access (the service has one key; put the key your handler checks here if it is another).',
    })),
  }),
  secret_fields: ['callback_secret'],

  // A move between the cabinet's own addresses (forward, fee top-up and
  // return) is one event with its own type at the final confirmation; `out` on
  // broadcast and on the first confirmation made one forward look like three
  // payouts.
  select: (e) => !(e.service && (e.event === 'send.pending' || e.event === 'send.confirmed'))
    && !e.event.startsWith('security.'),

  render(e, ctx) {
    // Through JSON first, as the old queue did: an undefined field (a deposit
    // whose fee is unknown) disappears before `sign` is computed, not after.
    const data = JSON.parse(JSON.stringify(ccapiBody(e)));
    const signKey = (ctx.settings.callback_secret || '').trim() || ctx.newestApiKey;
    if (signKey) data.sign = ipnSign(data, signKey);
    const body = JSON.stringify(data);

    const headers: Record<string, string> = {};
    // Our own signature, over the FINAL body (`sign` is part of it).
    const secret = (ctx.settings.secret || '').trim();
    if (secret) headers['X-Webhook-Signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

    return { body, contentType: 'application/json', headers };
  },

  /** Only 200 counts: a 2xx with an error page is not an acknowledgement. */
  delivered: (r) => r.code === 200,

  example: {
    event: 'deposit.confirmed', blockchain: 'tron', native_symbol: 'TRX',
    txid: 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f',
    from: 'TXYZabcdefghijkmnopqrstuvwxyz12345', to: 'TAbcdefghijkmnopqrstuvwxyz123456789',
    amount: '25.5', fee: '0', asset: { symbol: 'USDT', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
    label: 'order-42', pos: 0,
  },
});
