/** The owner's account: password, 2FA, session options, API keys. */

import { Type } from '@sinclair/typebox';
import { authenticator } from 'otplib';
import { getDb } from '../db/connection.js';
import { defineMethod, invalid, notFound, userOf, Nullable } from './define.js';
import { admitReauth, forgiveReauth } from './auth.js';
import { verifyPassword, hashPassword, generateToken } from '../shared/crypto.js';
import { publish, changed } from '../events/bus.js';

export const MIN_PASSWORD = 8;

export const EMAIL_PATTERN = '^[^@\\s]+@[^@\\s]+$';

const Account = Type.Object({
  email: Type.String(),
  totp_enabled: Type.Boolean(),
  session_bind_ip: Type.Boolean({ description: 'A session works only from the IP it was created on' }),
  single_session: Type.Boolean({ description: 'Signing in ends all other sessions' }),
  api_expose_private_key: Type.Boolean({ description: 'Merchant API `give` returns the private key of the address' }),
});

async function me(ctx: any) {
  const u = await getDb()('users').where('id', userOf(ctx)).first();
  if (!u) throw notFound('user_not_found');
  return u;
}

function toAccount(u: any) {
  return {
    email: u.email,
    totp_enabled: !!u.totp_enabled,
    session_bind_ip: !!u.session_bind_ip,
    single_session: !!u.single_session,
    api_expose_private_key: !!u.api_expose_private_key,
  };
}

export const accountGet = defineMethod({
  name: 'account.get',
  summary: 'The owner account',
  access: 'owner',
  input: Type.Object({}),
  output: Account,
  async handler(ctx) { return toAccount(await me(ctx)); },
});

export const accountUpdate = defineMethod({
  name: 'account.update',
  summary: 'Change account options; send only the fields to change',
  access: 'owner',
  input: Type.Object({
    email: Type.Optional(Type.String({ minLength: 3, pattern: EMAIL_PATTERN })),
    session_bind_ip: Type.Optional(Type.Boolean()),
    single_session: Type.Optional(Type.Boolean()),
    api_expose_private_key: Type.Optional(Type.Boolean()),
  }),
  output: Account,
  async handler(ctx, input) {
    const u = await me(ctx);
    const upd: Record<string, unknown> = { updated_at: Date.now() };
    if (input.email !== undefined) upd.email = input.email.trim();
    if (input.session_bind_ip !== undefined) upd.session_bind_ip = input.session_bind_ip;
    if (input.single_session !== undefined) upd.single_session = input.single_session;
    if (input.api_expose_private_key !== undefined) upd.api_expose_private_key = input.api_expose_private_key;
    await getDb()('users').where('id', u.id).update(upd);
    return toAccount(await me(ctx));
  },
});

export const changePassword = defineMethod({
  name: 'account.changePassword',
  summary: 'Change the password',
  access: 'owner',
  input: Type.Object({
    current_password: Type.String({ minLength: 1 }),
    new_password: Type.String({ minLength: MIN_PASSWORD, description: `At least ${MIN_PASSWORD} characters` }),
  }),
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: { invalid_password: 'Current password is wrong', rate_limited: 'Too many wrong attempts: `retry_after_ms`' },
  async handler(ctx, input) {
    const u = await me(ctx);
    const attempt = admitReauth(u.id);
    if (!(await verifyPassword(u.password_hash, input.current_password))) throw invalid('invalid_password', 'Current password is incorrect');
    forgiveReauth(attempt);
    await getDb()('users').where('id', u.id).update({ password_hash: await hashPassword(input.new_password), updated_at: Date.now() });
    return { ok: true as const };
  },
});

export const totpSetup = defineMethod({
  name: 'account.totpSetup',
  summary: 'Start enabling 2FA: a new secret for the authenticator app',
  description: 'Nothing is saved. Show `otpauth_url` as a QR code, then call `account.totpEnable` with the secret and a code.',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Object({ secret: Type.String(), otpauth_url: Type.String() }),
  async handler(ctx) {
    const u = await me(ctx);
    const secret = authenticator.generateSecret();
    return { secret, otpauth_url: authenticator.keyuri(u.email, 'Cabinet', secret) };
  },
});

export const totpEnable = defineMethod({
  name: 'account.totpEnable',
  summary: 'Enable 2FA',
  access: 'owner',
  input: Type.Object({ secret: Type.String({ minLength: 16 }), code: Type.String({ minLength: 6, maxLength: 8 }) }),
  output: Account,
  errors: { invalid_totp: 'The code does not match the secret' },
  async handler(ctx, input) {
    const u = await me(ctx);
    if (!authenticator.verify({ token: input.code.trim(), secret: input.secret })) throw invalid('invalid_totp', 'Invalid code, try again');
    await getDb()('users').where('id', u.id).update({ totp_secret: input.secret, totp_enabled: true, updated_at: Date.now() });
    return toAccount(await me(ctx));
  },
});

export const totpDisable = defineMethod({
  name: 'account.totpDisable',
  summary: 'Disable 2FA (password and a current code required)',
  access: 'owner',
  input: Type.Object({ password: Type.String({ minLength: 1 }), code: Type.String({ minLength: 6, maxLength: 8 }) }),
  output: Account,
  errors: { invalid_password: 'Wrong password', invalid_totp: 'Wrong code', rate_limited: 'Too many wrong attempts: `retry_after_ms`' },
  emits: ['security.totp_disabled'],
  async handler(ctx, input) {
    const u = await me(ctx);
    const attempt = admitReauth(u.id);
    if (!(await verifyPassword(u.password_hash, input.password))) throw invalid('invalid_password', 'Incorrect password');
    if (u.totp_enabled && !authenticator.verify({ token: input.code.trim(), secret: u.totp_secret })) throw invalid('invalid_totp', 'Invalid 2FA code');
    forgiveReauth(attempt);
    await getDb()('users').where('id', u.id).update({ totp_secret: null, totp_enabled: false, updated_at: Date.now() });
    await publish({ event: 'security.totp_disabled', at: Date.now(), user_id: u.id, wallet_id: 0, blockchain: '', native_symbol: '', message: `Two-factor authentication was disabled from ${ctx.ip}` });
    return toAccount(await me(ctx));
  },
});

// --- API keys ---------------------------------------------------------------

const ApiKey = Type.Object({
  id: Type.Integer(),
  key: Type.String({ description: 'The key itself; send it as the `CCAPI-Key` header' }),
  permissions: Type.Union([Type.Literal('view'), Type.Literal('full')], { description: 'view — read only; full — also create addresses and sends' }),
  allowed_ips: Nullable(Type.String({ description: 'Comma-separated IPs the key works from; null — any' })),
  created_at: Type.Integer(),
});

const toKey = (k: any) => ({
  id: k.id, key: k.key, permissions: k.permissions === 'full' ? 'full' as const : 'view' as const,
  allowed_ips: k.allowed_ips || null, created_at: Number(k.created_at),
});

export const apiKeysList = defineMethod({
  name: 'apiKeys.list',
  summary: 'Merchant API keys',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Array(ApiKey),
  async handler(ctx) {
    const rows = await getDb()('api_keys').where('user_id', userOf(ctx)).orderBy('created_at', 'desc');
    return (rows as any[]).map(toKey);
  },
});

export const apiKeysCreate = defineMethod({
  name: 'apiKeys.create',
  summary: 'Create a merchant API key',
  access: 'owner',
  input: Type.Object({
    permissions: Type.Union([Type.Literal('view'), Type.Literal('full')], { default: 'view' }),
    allowed_ips: Type.Optional(Nullable(Type.String())),
  }),
  output: ApiKey,
  emits: ['security.api_key_created'],
  async handler(ctx, input) {
    const userId = userOf(ctx);
    const key = `cab_${generateToken(24)}`;
    const allowed = (input.allowed_ips || '').split(',').map((s) => s.trim()).filter(Boolean).join(',') || null;
    const [id] = await getDb()('api_keys').insert({
      user_id: userId, key, permissions: input.permissions, allowed_ips: allowed, created_at: Date.now(),
    });
    changed(null, 'api_keys');
    await publish({
      event: 'security.api_key_created', at: Date.now(), user_id: userId, wallet_id: 0, blockchain: '', native_symbol: '',
      message: `A ${input.permissions} API key ending in …${key.slice(-4)} was created from ${ctx.ip}`,
    });
    return toKey(await getDb()('api_keys').where('id', id).first());
  },
});

export const apiKeysDelete = defineMethod({
  name: 'apiKeys.delete',
  summary: 'Delete a merchant API key',
  access: 'owner',
  input: Type.Object({ id: Type.Integer() }),
  output: Type.Object({ ok: Type.Literal(true) }),
  async handler(ctx, input) {
    const n = await getDb()('api_keys').where('id', input.id).where('user_id', userOf(ctx)).delete();
    if (!n) throw notFound('api_key_not_found', 'API key not found');
    changed(null, 'api_keys');
    return { ok: true as const };
  },
});
