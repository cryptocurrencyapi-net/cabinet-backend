/**
 * Methods — every operation of the cabinet, defined once.
 *
 * A method is a plain async function with a description attached: who may call
 * it, what goes in, what comes out, which errors it raises. API adapters
 * (`adapters/v1`, `adapters/ccapi`, plugins) only translate their own request
 * into a method call and the result into their own response; none of them
 * touches the database or decides anything.
 *
 * The function checks access and validates its input itself, so an adapter
 * that forgets to do so cannot bypass either. Its result is cleaned against
 * the output schema: a field the schema does not list never leaves the method,
 * whichever adapter or plugin called it.
 */

import { Type, type TSchema, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

// --- Who is calling ---------------------------------------------------------

export type Actor =
  | { kind: 'owner'; user_id: number; session_id: string }
  | { kind: 'api_key'; user_id: number; key_id: number; permissions: 'view' | 'full' }
  | { kind: 'setup' }
  | { kind: 'system' }
  | { kind: 'anonymous' };

export interface Ctx {
  actor: Actor;
  ip: string;
  user_agent: string;
  /** Which adapter made the call: `v1`, `ccapi`, a plugin name, `cli`. */
  via: string;
}

export function anonymousCtx(ip = '', userAgent = '', via = 'v1'): Ctx {
  return { actor: { kind: 'anonymous' }, ip, user_agent: userAgent, via };
}

export function systemCtx(via = 'system'): Ctx {
  return { actor: { kind: 'system' }, ip: '', user_agent: '', via };
}

/** The user a call acts for. Methods with access other than `public`/`setup` always have one. */
export function userOf(ctx: Ctx): number {
  const a = ctx.actor;
  if (a.kind === 'owner' || a.kind === 'api_key') return a.user_id;
  throw new MethodError('unauthorized', 'Not authenticated', { kind: 'unauthorized' });
}

// --- Errors -----------------------------------------------------------------

/**
 * Error class of a method error — neutral, not HTTP. Adapters translate it
 * (v1: `not_found` → 404 and so on).
 */
export type ErrorKind =
  | 'invalid' | 'unauthorized' | 'forbidden' | 'not_found' | 'conflict'
  | 'too_early' | 'rate_limited' | 'upstream' | 'unavailable';

export class MethodError extends Error {
  code: string;
  kind: ErrorKind;
  /** Extra fields the caller may use (`available_in_ms`, `retry_after_ms`, `details`, ...). */
  extra: Record<string, unknown>;

  constructor(code: string, message?: string, opts: { kind?: ErrorKind; extra?: Record<string, unknown> } = {}) {
    super(message || code);
    this.name = 'MethodError';
    this.code = code;
    this.kind = opts.kind || 'invalid';
    this.extra = opts.extra || {};
  }
}

export const invalid = (code: string, message?: string, extra?: Record<string, unknown>) =>
  new MethodError(code, message, { kind: 'invalid', extra });
export const notFound = (code: string, message?: string, extra?: Record<string, unknown>) =>
  new MethodError(code, message, { kind: 'not_found', extra });
export const conflict = (code: string, message?: string, extra?: Record<string, unknown>) =>
  new MethodError(code, message, { kind: 'conflict', extra });
export const upstream = (code: string, message?: string, extra?: Record<string, unknown>) =>
  new MethodError(code, message, { kind: 'upstream', extra });

// --- Access -----------------------------------------------------------------

/**
 * - `public` — anyone (login, health).
 * - `setup`  — only while the cabinet is not installed, with the setup token.
 * - `owner`  — the owner's session: account, keys, settings, channels, recovery.
 * - `full`   — the owner, or an API key with `full` permission.
 * - `view`   — the owner, or any API key.
 */
export type Access = 'public' | 'setup' | 'owner' | 'full' | 'view';

function checkAccess(access: Access, ctx: Ctx): void {
  const a = ctx.actor;
  if (a.kind === 'system') return;
  if (access === 'public') return;
  if (access === 'setup') {
    if (a.kind === 'setup') return;
    throw new MethodError('setup_token_required', 'This call is available only during setup, with the setup token', { kind: 'unauthorized' });
  }
  if (a.kind === 'anonymous' || a.kind === 'setup') {
    throw new MethodError('unauthorized', 'Not authenticated', { kind: 'unauthorized' });
  }
  if (a.kind === 'owner') return;
  // API key
  if (access === 'owner') throw new MethodError('forbidden', 'Only the owner can do this, not an API key', { kind: 'forbidden' });
  if (access === 'full' && a.permissions !== 'full') {
    throw new MethodError('permission_denied', 'This API key has view permission only', { kind: 'forbidden' });
  }
}

// --- Definition -------------------------------------------------------------

export interface MethodDef<I extends TSchema, O extends TSchema> {
  name: string;
  summary: string;
  description?: string;
  access: Access;
  input: I;
  output: O;
  /** Error code → when it happens. For documentation; generic codes are implied. */
  errors?: Record<string, string>;
  /** UI / domain events the method may emit, for documentation. */
  emits?: string[];
  handler(ctx: Ctx, input: Static<I>): Promise<Static<O>>;
}

export type Method<I extends TSchema = TSchema, O extends TSchema = TSchema> =
  ((ctx: Ctx, input?: Partial<Static<I>> | Record<string, unknown>) => Promise<Static<O>>) & { def: MethodDef<I, O> };

/** Every defined method by name (`addresses.create`). */
export const methods: Record<string, Method<any, any>> = {};

export function defineMethod<I extends TSchema, O extends TSchema>(def: MethodDef<I, O>): Method<I, O> {
  if (methods[def.name]) throw new Error(`Method ${def.name} defined twice`);

  const fn = (async (ctx: Ctx, rawInput?: unknown) => {
    checkAccess(def.access, ctx);

    let input: any = Value.Clone(rawInput ?? {});
    input = Value.Default(def.input, input);
    input = Value.Convert(def.input, input);
    if (!Value.Check(def.input, input)) {
      const details = [...Value.Errors(def.input, input)].slice(0, 10)
        .map((e) => ({ field: e.path.replace(/^\//, '').replace(/\//g, '.'), message: e.message }));
      throw new MethodError('validation_error', `Invalid input: ${details.map((d) => `${d.field || '(body)'} — ${d.message}`).join('; ')}`, {
        kind: 'invalid', extra: { details },
      });
    }

    const result = await def.handler(ctx, input);
    // Whitelist: whatever the handler built, only schema fields go out.
    return result === undefined || result === null ? result : Value.Clean(def.output, Value.Clone(result));
  }) as Method<I, O>;

  fn.def = def;
  methods[def.name] = fn as Method<any, any>;
  return fn;
}

// --- Shared schema pieces ---------------------------------------------------

export const Ok = Type.Object({ ok: Type.Literal(true) });

export const PageQuery = {
  page: Type.Optional(Type.Integer({ minimum: 1, default: 1, description: 'Page number, from 1' })),
  per_page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20, description: 'Rows per page, up to 100' })),
};

export function Paged<T extends TSchema>(row: T, extra: Record<string, TSchema> = {}) {
  return Type.Object({
    rows: Type.Array(row),
    total: Type.Integer({ description: 'Rows matching the filters' }),
    page: Type.Integer(),
    total_pages: Type.Integer(),
    ...extra,
  });
}

export function paging(input: { page?: number; per_page?: number }): { page: number; perPage: number; offset: number } {
  const page = Math.max(1, input.page || 1);
  const perPage = Math.min(100, Math.max(1, input.per_page || 20));
  return { page, perPage, offset: (page - 1) * perPage };
}

export function pageOf<T>(rows: T[], total: number, page: number, perPage: number) {
  return { rows, total, page, total_pages: Math.max(1, Math.ceil(total / perPage)) };
}

export const Nullable = <T extends TSchema>(s: T) => Type.Union([s, Type.Null()]);
