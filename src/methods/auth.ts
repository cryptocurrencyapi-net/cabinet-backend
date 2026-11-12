/**
 * Signing in, sessions and API keys.
 *
 * Login with 2FA is two calls. The first checks the password and, only then,
 * hands out a `challenge`: a random one-time token kept on the server, alive
 * five minutes, burnt after five wrong codes. The second call exchanges the
 * challenge and a TOTP code for a session. Nothing about the user travels
 * through the client between the two steps.
 *
 * A session token is an opaque random string (`sessions.id`), sent as
 * `Authorization: Bearer`. `single_session` and `session_bind_ip` work as before.
 * The session list shows a hash of the token as the session's id, never the token.
 */

import { createHash } from 'crypto';
import { isIPv6 } from 'net';
import { Type } from '@sinclair/typebox';
import { authenticator } from 'otplib';
import { getDb } from '../db/connection.js';
import { defineMethod, MethodError, invalid, notFound, userOf, Nullable, type Ctx } from './define.js';
import { verifyPassword, generateToken } from '../shared/crypto.js';
import { publish, changed } from '../events/bus.js';
import { upsertSetting } from '../shared/db-helpers.js';

export const SESSION_TTL_MS = 7 * 24 * 3600_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
const CHALLENGE_MAX_FAILS = 5;

// --- Failed login limit -----------------------------------------------------

/**
 * Brute force is slowed down at two levels, both in memory (one process; the
 * counters only need to live as long as an attack).
 *
 * - **Per network:** at most 10 failed attempts (password or 2FA code) in 15
 *   minutes from one IPv4 address or one IPv6 /64 — a single IPv6 host usually
 *   owns a whole /64, so counting addresses would not limit it at all.
 * - **All networks together:** after 30 failures in 15 minutes from anywhere, a
 *   gate lets one attempt through per 1 s, then 2 s, 4 s … up to 60 s as the
 *   failures pile up; the rest get `rate_limited` at once (no request is held
 *   open). The owner is not slowed: networks with an open session or a
 *   successful sign-in in the last 90 days (`login_known_nets`) pass the gate.
 *   Nothing is ever locked completely, so an attacker cannot lock the owner out.
 *
 * An attempt is counted when it starts and forgiven when it succeeds: counting
 * after the password check (~100 ms of argon2) let a burst of parallel requests
 * all pass before the first failure was recorded.
 */
const FAIL_WINDOW_MS = 15 * 60_000;
const FAIL_LIMIT = 10;
const GLOBAL_THRESHOLD = 30;
const GLOBAL_MAX_DELAY_MS = 60_000;
const KNOWN_NETS_KEY = 'login_known_nets';
const KNOWN_NETS_MAX = 20;
const KNOWN_NETS_TTL_MS = 90 * 24 * 3600_000;

const attemptsByNet = new Map<string, number[]>();
let attemptsAll: number[] = [];
let gateOpensAt = 0;

export function canonicalIp(ip: string): string {
  const addr = String(ip || '').split('%')[0].toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  return mapped ? mapped[1] : addr;
}

/**
 * What the limits count by: an IPv4 address, or the /64 network of an IPv6 one
 * (`2001:db8:1:2::/64`). An IPv4-mapped address (`::ffff:1.2.3.4`) is IPv4.
 */
export function netKey(ip: string): string {
  const addr = canonicalIp(ip);
  if (!isIPv6(addr)) return addr;
  let s = addr;
  const v4tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4tail) {
    const b = v4tail.slice(1).map(Number);
    s = s.slice(0, -v4tail[0].length) + `${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

function prune(list: number[], now: number): number[] {
  return list.filter((t) => now - t < FAIL_WINDOW_MS);
}

function netAttempts(net: string, now: number): number[] {
  const list = prune(attemptsByNet.get(net) || [], now);
  if (list.length) attemptsByNet.set(net, list); else attemptsByNet.delete(net);
  return list;
}

function limited(message: string, retryMs: number): MethodError {
  return new MethodError('rate_limited', message, { kind: 'rate_limited', extra: { retry_after_ms: Math.max(1000, Math.ceil(retryMs)) } });
}

/** Networks the owner signs in from: open sessions plus the remembered successful sign-ins. */
async function isKnownNet(net: string): Promise<boolean> {
  const db = getDb();
  const ips: string[] = await db('sessions').where('expires_at', '>', Date.now()).pluck('ip');
  if (ips.some((ip) => ip && netKey(ip) === net)) return true;
  const row = await db('settings').where('key', KNOWN_NETS_KEY).first();
  try { return !!JSON.parse(row?.value || '{}')[net]; } catch { return false; }
}

async function rememberKnownNet(ip: string): Promise<void> {
  const db = getDb();
  const now = Date.now();
  const row = await db('settings').where('key', KNOWN_NETS_KEY).first();
  let nets: Record<string, number> = {};
  try { nets = JSON.parse(row?.value || '{}'); } catch { /* start over */ }
  nets[netKey(ip)] = now;
  const kept = Object.entries(nets)
    .filter(([, at]) => now - Number(at) < KNOWN_NETS_TTL_MS)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, KNOWN_NETS_MAX);
  await upsertSetting(KNOWN_NETS_KEY, JSON.stringify(Object.fromEntries(kept)));
}

interface Attempt { net: string; at: number }

/** Let a sign-in attempt in (or throw `rate_limited`) and count it as failed until `forgive`. */
async function admit(ip: string): Promise<Attempt> {
  const now = Date.now();
  const net = netKey(ip);
  const mine = netAttempts(net, now);
  if (mine.length >= FAIL_LIMIT) {
    throw limited('Too many failed attempts, try again later', FAIL_WINDOW_MS - (now - mine[0]));
  }
  attemptsAll = prune(attemptsAll, now);
  const failures = attemptsAll.length;
  if (failures >= GLOBAL_THRESHOLD && !(await isKnownNet(net))) {
    const at = Date.now();
    if (at < gateOpensAt) throw limited('Too many failed sign-in attempts on this cabinet, try again shortly', gateOpensAt - at);
    // Reserve the slot now: parallel requests must not pass through the same opening.
    const delay = Math.min(GLOBAL_MAX_DELAY_MS, 1000 * 2 ** Math.floor((failures - GLOBAL_THRESHOLD) / 10));
    gateOpensAt = at + delay;
  }
  const at = Date.now();
  mine.push(at);
  attemptsByNet.set(net, mine);
  attemptsAll.push(at);
  return { net, at };
}

/** The attempt succeeded: it is not a failure. */
function forgive(a: Attempt): void {
  const list = attemptsByNet.get(a.net);
  const i = list ? list.indexOf(a.at) : -1;
  if (list && i >= 0) { list.splice(i, 1); if (!list.length) attemptsByNet.delete(a.net); }
  const j = attemptsAll.indexOf(a.at);
  if (j >= 0) attemptsAll.splice(j, 1);
}

const reauthAttempts = new Map<number, number[]>();

interface ReauthAttempt { userId: number; at: number }

export function admitReauth(userId: number): ReauthAttempt {
  const at = Date.now();
  const list = prune(reauthAttempts.get(userId) || [], at);
  reauthAttempts.set(userId, list);
  if (list.length >= FAIL_LIMIT) throw limited('Too many wrong attempts, try again later', FAIL_WINDOW_MS - (at - list[0]));
  list.push(at);
  return { userId, at };
}

export function forgiveReauth(a: ReauthAttempt): void {
  const list = reauthAttempts.get(a.userId);
  const i = list ? list.indexOf(a.at) : -1;
  if (list && i >= 0) list.splice(i, 1);
}

/** For tests: forget every counted attempt. */
export function resetLoginLimits(): void {
  reauthAttempts.clear();
  attemptsByNet.clear();
  attemptsAll = [];
  gateOpensAt = 0;
}

let cleanupTimer: ReturnType<typeof setInterval> | null = null;
export function startLoginRateCleanup(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const net of [...attemptsByNet.keys()]) netAttempts(net, now);
    attemptsAll = prune(attemptsAll, now);
    purgeExpiredChallenges().catch(() => {});
    purgeExpiredSessions().catch(() => {});
  }, FAIL_WINDOW_MS);
  cleanupTimer.unref?.();
}

// --- Sessions ---------------------------------------------------------------

async function createSession(user: any, ctx: Ctx): Promise<{ token: string; expires_at: number }> {
  const db = getDb();
  const token = generateToken(32);
  const now = Date.now();
  if (user.single_session) await endSessions(await db('sessions').where('user_id', user.id).pluck('id'));
  await db('sessions').insert({
    id: token,
    user_id: user.id,
    ip: ctx.ip,
    user_agent: (ctx.user_agent || '').slice(0, 255),
    created_at: now,
    expires_at: now + SESSION_TTL_MS,
  });
  changed(null, 'sessions', true);
  await rememberKnownNet(ctx.ip).catch(() => {});
  publish({
    event: 'security.login', at: now, user_id: user.id, wallet_id: 0, blockchain: '', native_symbol: '',
    message: `Signed in from ${ctx.ip || 'unknown address'}${ctx.user_agent ? ` (${ctx.user_agent.slice(0, 120)})` : ''}`,
  }).catch(() => {});
  return { token, expires_at: now + SESSION_TTL_MS };
}

/**
 * Context for a request carrying a session token, or null when the token is
 * unknown, expired, or bound to another IP (then the session is dropped).
 */
export async function sessionCtx(token: string, ip: string, userAgent: string, via: string): Promise<Ctx | null> {
  if (!token) return null;
  const db = getDb();
  const session = await db('sessions').where('id', token).where('expires_at', '>', Date.now()).first();
  if (!session) return null;
  const user = await db('users').where('id', session.user_id).first();
  if (!user) return null;
  if (user.session_bind_ip && session.ip !== ip) {
    await endSessions([token]);
    return null;
  }
  return { actor: { kind: 'owner', user_id: user.id, session_id: token }, ip, user_agent: userAgent, via };
}

// --- Ending sessions --------------------------------------------------------

type EndedListener = (tokens: string[]) => void;
const endedListeners = new Set<EndedListener>();

/**
 * Called with the tokens of sessions this process has just ended (logout,
 * revoke, `single_session`, a foreign IP). `/v1/events` closes their sockets at
 * once; expiry and the console resets are caught by its periodic re-check.
 */
export function onSessionsEnded(listener: EndedListener): () => void {
  endedListeners.add(listener);
  return () => endedListeners.delete(listener);
}

async function endSessions(tokens: string[]): Promise<number> {
  if (!tokens.length) return 0;
  const n = await getDb()('sessions').whereIn('id', tokens).delete();
  for (const l of endedListeners) {
    try { l(tokens); } catch { /* a broken listener must not keep a session alive */ }
  }
  changed(null, 'sessions', true);
  return n;
}

/** Which of these tokens still belong to a valid session. */
export async function liveSessions(tokens: string[]): Promise<Set<string>> {
  if (!tokens.length) return new Set();
  const rows = await getDb()('sessions').whereIn('id', tokens).where('expires_at', '>', Date.now()).pluck('id');
  return new Set(rows as string[]);
}

/** The id a session is shown and revoked by: a hash of the token, so the list never reveals one. */
function publicSessionId(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

/**
 * Context for a request carrying a merchant API key. Throws `key_not_found`
 * or `allowed_ip_required` (with the caller's IP in `value`).
 */
export async function apiKeyCtx(key: string, ip: string, userAgent: string, via: string): Promise<Ctx> {
  if (!key) throw new MethodError('key_required', 'API key required', { kind: 'unauthorized' });
  const row = await getDb()('api_keys').where('key', key).first();
  if (!row) throw new MethodError('key_not_found', 'Unknown API key', { kind: 'unauthorized' });
  const allowed = String(row.allowed_ips || '').split(',').map((s) => canonicalIp(s.trim())).filter(Boolean);
  if (allowed.length && !allowed.includes(canonicalIp(ip))) {
    throw new MethodError('allowed_ip_required', `This key is not allowed from ${ip}`, { kind: 'forbidden', extra: { value: ip } });
  }
  return {
    actor: { kind: 'api_key', user_id: row.user_id, key_id: row.id, permissions: row.permissions === 'full' ? 'full' : 'view' },
    ip, user_agent: userAgent, via,
  };
}

// --- Methods ----------------------------------------------------------------

const SessionToken = Type.Object({
  token: Type.String({ description: 'Session token: send as `Authorization: Bearer <token>`' }),
  expires_at: Type.Integer(),
});

export const login = defineMethod({
  name: 'auth.login',
  summary: 'Sign in with e-mail and password',
  description: 'Without 2FA returns a session token. With 2FA enabled returns `totp_required: true` and a `challenge` — '
    + 'pass it with the code to `auth.loginTotp`. 10 failed attempts (password or code) in 15 minutes from one IPv4 '
    + 'address or IPv6 /64 lock further attempts from it; after 30 failures from all addresses together, networks '
    + 'the owner has not signed in from get one attempt per 1–60 s. Both answer `rate_limited` with `retry_after_ms`.',
  access: 'public',
  input: Type.Object({
    email: Type.String({ minLength: 1 }),
    password: Type.String({ minLength: 1 }),
  }),
  output: Type.Object({
    totp_required: Type.Boolean(),
    token: Type.Optional(Type.String()),
    expires_at: Type.Optional(Type.Integer()),
    challenge: Type.Optional(Type.String({ description: 'One-time, 5 minutes; for `auth.loginTotp`' })),
    challenge_expires_at: Type.Optional(Type.Integer()),
  }),
  errors: { invalid_credentials: 'Wrong e-mail or password', rate_limited: 'Too many failed attempts; `retry_after_ms`' },
  async handler(ctx, input) {
    const attempt = await admit(ctx.ip);
    const user = await getDb()('users').whereRaw('LOWER(email) = ?', [input.email.trim().toLowerCase()]).first();
    if (!user || !(await verifyPassword(user.password_hash, input.password))) {
      throw invalid('invalid_credentials', 'Invalid e-mail or password');
    }
    forgive(attempt);
    if (user.totp_enabled) {
      const challenge = generateToken(32);
      const expires = Date.now() + CHALLENGE_TTL_MS;
      await getDb()('settings').insert({
        key: `login2fa_${challenge}`,
        value: JSON.stringify({ user_id: user.id, fails: 0 }),
        updated_at: expires,
      });
      return { totp_required: true, challenge, challenge_expires_at: expires };
    }
    return { totp_required: false, ...(await createSession(user, ctx)) };
  },
});

export const loginTotp = defineMethod({
  name: 'auth.loginTotp',
  summary: 'Second step of signing in: the 2FA code',
  access: 'public',
  input: Type.Object({
    challenge: Type.String({ minLength: 1, description: 'From `auth.login`' }),
    code: Type.String({ minLength: 6, maxLength: 8, description: 'Current code from the authenticator app' }),
  }),
  output: SessionToken,
  errors: {
    invalid_challenge: 'Unknown, used or expired challenge — sign in again',
    invalid_totp: 'Wrong code (after 5 wrong codes the challenge is burnt)',
    rate_limited: 'Too many failed attempts',
  },
  async handler(ctx, input) {
    const attempt = await admit(ctx.ip);
    const db = getDb();
    const key = `login2fa_${input.challenge}`;
    const row = await db('settings').where('key', key).first();
    if (!row || Number(row.updated_at) < Date.now()) {
      if (row) await db('settings').where('key', key).delete();
      throw invalid('invalid_challenge', 'Sign-in expired, start again');
    }
    let state: { user_id: number; fails: number };
    try { state = JSON.parse(row.value); } catch { state = { user_id: 0, fails: CHALLENGE_MAX_FAILS }; }
    const user = await db('users').where('id', state.user_id).first();

    const ok = !!user?.totp_secret && authenticator.verify({ token: input.code.trim(), secret: user.totp_secret });
    if (!ok) {
      state.fails += 1;
      if (state.fails >= CHALLENGE_MAX_FAILS) await db('settings').where('key', key).delete();
      else await db('settings').where('key', key).update({ value: JSON.stringify(state) });
      throw invalid('invalid_totp', 'Invalid 2FA code');
    }

    // One-time: delete first, then issue — a replay of the same pair finds nothing.
    const deleted = await db('settings').where('key', key).delete();
    if (!deleted) throw invalid('invalid_challenge', 'Sign-in expired, start again');
    forgive(attempt);
    return createSession(user, ctx);
  },
});

export const logout = defineMethod({
  name: 'auth.logout',
  summary: 'End the current session',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Object({ ok: Type.Literal(true) }),
  async handler(ctx) {
    if (ctx.actor.kind === 'owner') await endSessions([ctx.actor.session_id]);
    return { ok: true as const };
  },
});

const Session = Type.Object({
  id: Type.String({ description: 'Id of the session in this list (a hash, not the token)' }),
  current: Type.Boolean({ description: 'The session making this call' }),
  ip: Nullable(Type.String({ description: 'Address the session was opened from' })),
  user_agent: Nullable(Type.String()),
  created_at: Type.Integer(),
  expires_at: Type.Integer(),
});

export const sessionsList = defineMethod({
  name: 'sessions.list',
  summary: 'Open sessions of the owner, newest first',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Array(Session),
  async handler(ctx) {
    const current = ctx.actor.kind === 'owner' ? ctx.actor.session_id : '';
    const rows = await getDb()('sessions').where('user_id', userOf(ctx)).where('expires_at', '>', Date.now()).orderBy('created_at', 'desc');
    return (rows as any[]).map((r) => ({
      id: publicSessionId(r.id),
      current: r.id === current,
      ip: r.ip || null,
      user_agent: r.user_agent || null,
      created_at: Number(r.created_at),
      expires_at: Number(r.expires_at),
    }));
  },
});

export const sessionsRevoke = defineMethod({
  name: 'sessions.revoke',
  summary: 'End a session',
  description: 'Its requests are refused from now on and its `/v1/events` socket closes with 4001. '
    + 'Ending the current session is the same as `auth.logout`.',
  access: 'owner',
  input: Type.Object({ session_id: Type.String({ minLength: 1, description: '`id` from `sessions.list`' }) }),
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: { session_not_found: 'No open session with this id' },
  async handler(ctx, input) {
    const tokens: string[] = await getDb()('sessions').where('user_id', userOf(ctx)).pluck('id');
    const token = tokens.find((t) => publicSessionId(t) === input.session_id);
    if (!token) throw notFound('session_not_found', 'Session not found');
    await endSessions([token]);
    return { ok: true as const };
  },
});

export const sessionsRevokeOthers = defineMethod({
  name: 'sessions.revokeOthers',
  summary: 'End every session except the current one',
  access: 'owner',
  input: Type.Object({}),
  output: Type.Object({ ended: Type.Integer({ description: 'How many sessions were ended' }) }),
  async handler(ctx) {
    const current = ctx.actor.kind === 'owner' ? ctx.actor.session_id : '';
    const tokens: string[] = await getDb()('sessions').where('user_id', userOf(ctx)).whereNot('id', current).pluck('id');
    return { ended: await endSessions(tokens) };
  },
});

/** Sessions past `expires_at` are refused anyway; this only keeps the table small. */
export async function purgeExpiredSessions(): Promise<void> {
  await getDb()('sessions').where('expires_at', '<', Date.now()).delete();
}

/** Remove expired login challenges. */
export async function purgeExpiredChallenges(): Promise<void> {
  await getDb()('settings').where('key', 'like', 'login2fa_%').where('updated_at', '<', Date.now()).delete();
}
