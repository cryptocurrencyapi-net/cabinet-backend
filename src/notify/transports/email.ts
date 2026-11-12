/** E-mail over SMTP. The format gives the subject and the text. */

import { Type } from '@sinclair/typebox';
import nodemailer from 'nodemailer';
import { defineTransport } from '../registry.js';

export default defineTransport({
  id: 'email',
  name: 'E-mail (SMTP)',
  settings: Type.Object({
    host: Type.String({ title: 'SMTP host' }),
    port: Type.Integer({ title: 'Port', default: 587, description: '465 — TLS from the start; 587 / 25 — STARTTLS' }),
    user: Type.Optional(Type.String({ title: 'User' })),
    pass: Type.Optional(Type.String({ title: 'Password' })),
    from: Type.String({ title: 'From', description: 'Sender address' }),
    to: Type.String({ title: 'To', description: 'Recipient(s), comma-separated' }),
  }),
  secret_fields: ['pass'],
  formats: ['text'],
  retry: { max_attempts: 5, delay_ms: 60_000 },

  destination(settings) {
    return (settings.to || '').trim();
  },

  async deliver(settings, to, message) {
    const port = Number(settings.port) || 587;
    try {
      const transporter = nodemailer.createTransport({
        host: settings.host,
        port,
        secure: port === 465,
        auth: settings.user ? { user: settings.user, pass: settings.pass || '' } : undefined,
        connectionTimeout: 10_000,
      });
      const info = await transporter.sendMail({
        from: settings.from,
        to,
        subject: message.subject || 'Cabinet notification',
        text: message.body,
      });
      return { ok: true, code: 250, response: String(info.response || 'sent').slice(0, 1024), retry: false };
    } catch (err: any) {
      const code = typeof err?.responseCode === 'number' ? err.responseCode : null;
      // 5xx from the server is permanent (bad address, auth); the rest may pass later.
      return { ok: false, code, response: String(err?.message || err).slice(0, 1024), retry: !(code && code >= 500) };
    }
  },
});
