/**
 * A message for a person: subject and plain text. Used by e-mail and suits
 * messengers. Service moves between the cabinet's own addresses are reported
 * only at the final confirmation, as in the IPN.
 */

import { defineFormat } from '../registry.js';
import type { DomainEvent } from '../../events/bus.js';

function asset(e: DomainEvent): string {
  return e.asset?.symbol || e.native_symbol || '';
}

const TITLES: Record<string, (e: DomainEvent) => string> = {
  'deposit.confirmed': (e) => `Deposit ${e.amount} ${asset(e)} — 1st confirmation`,
  'deposit.final': (e) => `Deposit ${e.amount} ${asset(e)} received`,
  'send.pending': (e) => `Send #${e.send_id} broadcast: ${e.amount} ${asset(e)}`,
  'send.confirmed': (e) => `Send #${e.send_id} — 1st confirmation`,
  'send.final': (e) => `Send #${e.send_id} confirmed: ${e.amount} ${asset(e)}`,
  'forward.final': (e) => `Forward #${e.send_id} confirmed: ${e.amount} ${asset(e)}`,
  'fee_topup.final': (e) => `Fee top-up #${e.send_id} confirmed`,
  'fee_return.final': (e) => `Fee return #${e.send_id} confirmed`,
  error: (e) => `Send #${e.send_id} failed`,
  test: () => 'Test notification',
  'security.login': () => 'New sign-in to the cabinet',
  'security.recovery_exported': () => 'Recovery file exported',
  'security.totp_disabled': () => 'Two-factor authentication disabled',
  'security.api_key_created': () => 'New API key created',
};

export default defineFormat({
  id: 'text',
  name: 'Plain text',
  description: 'Subject and text for a person (e-mail, messengers).',
  transports: ['email', '*'],

  select: (e) => !(e.service && (e.event === 'send.pending' || e.event === 'send.confirmed')),

  render(e) {
    const subject = `[${e.blockchain || 'cabinet'}] ${(TITLES[e.event] || ((x) => x.event))(e)}`;
    const lines: string[] = [];
    if (e.message) lines.push(e.message, '');
    const row = (k: string, v: unknown) => { if (v !== undefined && v !== null && v !== '') lines.push(`${k.padEnd(9)} ${v}`); };
    row('Network:', e.blockchain);
    row('Amount:', e.amount !== undefined ? `${e.amount} ${asset(e)}` : undefined);
    row('From:', e.from);
    row('To:', e.to);
    row('Tag:', e.tag);
    row('Fee:', e.fee);
    row('Txid:', e.txid);
    row('Label:', e.label);
    row('Error:', e.error);
    row('Time:', new Date(e.at).toISOString());
    return { subject, body: lines.join('\n'), contentType: 'text/plain; charset=utf-8' };
  },

  example: { event: 'deposit.final', blockchain: 'tron', native_symbol: 'TRX', amount: '25.5', asset: { symbol: 'USDT', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' } },
});
