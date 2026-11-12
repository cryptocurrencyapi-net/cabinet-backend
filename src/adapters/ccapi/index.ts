/**
 * Merchant API in the format of cryptocurrencyapi.net: `/api/{net}/.{method}`.
 *
 * This adapter is an example of what any custom API format looks like: it
 * translates its own parameter names, calls the cabinet's methods, and turns
 * the result and errors into its own response shape. All logic lives in the
 * methods; to offer a different API, write another adapter (or a plugin) the
 * same way.
 *
 * Contract: key in the `CCAPI-Key` header or `key`
 * parameter; parameters from query and body (form or JSON, body wins);
 * `{"result": ...}` on success, `{"error": "<code>", "value": ...}` on failure,
 * always HTTP 200; `balances` returns its object without the wrapper.
 */

import { createHash } from 'crypto';
import { sendAmountShown } from '../../shared/status.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { methods, MethodError, type Ctx } from '../../methods/define.js';
import { apiKeyCtx } from '../../methods/auth.js';
import { resolveBlockchain } from '../../methods/common.js';
import { normalizeTokenContract } from '../../wallets/service.js';
import { usesDestinationTags, usesSendComment, parseTag } from '../../shared/blockchains.js';

type Params = Record<string, unknown>;

class CcapiError extends Error {
  constructor(public code: string, public value?: unknown) { super(code); }
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const bool = (v: unknown): boolean => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = str(v).toLowerCase();
  return s === '1' || s === 'true' || s === 'on' || s === 'yes';
};

const NET_ALIASES: Record<string, string> = { matic: 'polygon' };

const uniqKey = (v: unknown): string => {
  const s = str(v);
  return s.length > 255 ? createHash('sha256').update(s).digest('hex') : s;
};

function watchSeconds(p: Params): number {
  const minutes = (raw: unknown): number => {
    const s = str(raw);
    if (s && !/^\d+$/.test(s)) throw new CcapiError('invalid_period', s);
    return s ? Number(s) : 0;
  };
  return Math.max(minutes(p.period), minutes(p.waitPeriod)) * 60;
}

/** Method error codes → this API's codes (where the names differ). */
const CODE: Record<string, string> = {
  address_not_found: 'address_invalid',
  duplicate_address: 'address_already_exists',
  invalid_forward: 'invalid_forward_address',
  invalid_fee: 'invalid_fee_address',
  fee_not_in_wallet: 'fee_address_not_in_wallet',
  duplicate_unique_id: 'dublicated_uniqid',
  id_or_unique_id_required: 'id_or_uniqid_required',
  forbidden: 'permission_denied',
};

interface CcapiMethod {
  run(ctx: Ctx, blockchain: string, p: Params): Promise<unknown>;
  /** Send the result as the body, without `{result}`. */
  raw?: boolean;
  /** Per-method overrides of error codes. */
  codes?: Record<string, string>;
}

const call = (name: string, ctx: Ctx, input: Params) => methods[name](ctx, input);

const CCAPI: Record<string, CcapiMethod> = {
  primary: {
    codes: { wallet_not_found: 'address_invalid', address_invalid: 'address_invalid' },
    async run(ctx, blockchain, p) {
      const address = str(p.address);
      if (!address) throw new CcapiError('address_invalid', address);
      try {
        await call('wallets.setPrimary', ctx, { blockchain, address });
      } catch (err) {
        if (err instanceof MethodError && err.code === 'address_invalid') throw new CcapiError('address_invalid', address);
        throw err;
      }
      return true;
    },
  },

  balance: {
    codes: { wallet_not_found: 'address_invalid' },
    async run(ctx, blockchain, p) {
      const r = await call('balances.get', ctx, { blockchain, address: str(p.from) || str(p.address), token: str(p.token) });
      return r.balance;
    },
  },

  balances: {
    raw: true,
    codes: { wallet_not_found: 'address_invalid' },
    async run(ctx, blockchain, p) {
      const r = await call('balances.list', ctx, { blockchain, address: str(p.from) || str(p.address) });
      return r.balances;
    },
  },

  give: {
    codes: { invalid_tag: 'tag_wrong' },
    async run(ctx, blockchain, p) {
      // `token` is only checked: a new address has no balance to read.
      const token = str(p.token);
      const contract = token ? normalizeTokenContract(blockchain, token).toLowerCase() : '';
      if (token) await call('tokens.list', ctx, { blockchain }).then((list: any[]) => {
        if (!list.some((t) => t.symbol_id.toLowerCase() === token.toLowerCase() || t.contract.toLowerCase() === contract)) {
          throw new CcapiError('token_not_found', token);
        }
      });
      const isPrimary = bool(p.isPrimary);
      if (str(p.publicKey) && !str(p.privateKey)) throw new CcapiError('address_not_supported', str(p.publicKey));
      const existing = str(p.address);
      const forceNew = bool(p.forceGenerate);
      if (usesDestinationTags(blockchain) && !existing && !bool(p.isFixed) && !isPrimary && !str(p.privateKey)) {
        const tagStr = str(p.tag);
        const tag = tagStr ? parseTag(tagStr) : null;
        if (tagStr && !tag) throw new CcapiError('tag_wrong', tagStr);
        const r = await call('addresses.create', ctx, {
          blockchain,
          label: str(p.label) || null,
          unique_id: uniqKey(p.uniqID) || null,
          callback_url: str(p.statusURL) || null,
          tag,
          force_new: forceNew,
        });
        return { address: r.address.address, tag: r.address.tag };
      }
      const r = await call('addresses.create', ctx, {
        blockchain,
        label: str(p.label) || null,
        unique_id: uniqKey(p.uniqID) || null,
        existing_address: existing || null,
        force_new: forceNew,
        watch_ttl_seconds: watchSeconds(p) || null,
        private_key: str(p.privateKey) || null,
        is_fixed: bool(p.isFixed) || isPrimary,
        is_primary: isPrimary,
        fee_address: str(p.from) || null,
        forward_address: str(p.to) || null,
        callback_url: str(p.statusURL) || null,
        reveal_private_key: true,
      });
      return { address: r.address.address, publicKey: r.public_key, privateKey: r.private_key ?? '***' };
    },
  },

  send: {
    async run(ctx, blockchain, p) {
      const to = str(p.to) || str(p.address);
      if (!to) throw new CcapiError('to_required');
      const tagStr = str(p.tag);
      const textTag = !!tagStr && usesSendComment(blockchain);
      if (textTag && tagStr.length > 100) throw new CcapiError('tag_wrong', tagStr);
      const tag = tagStr && !textTag ? parseTag(tagStr) : null;
      if (tagStr && !textTag && tag == null) throw new CcapiError('tag_wrong', tagStr);
      const amount = str(p.amount);
      if (!amount) throw new CcapiError('amount_required');
      const timeStr = str(p.time);
      let executeAfter: number | undefined;
      if (timeStr) {
        const t = parseInt(timeStr, 10);
        if (!isFinite(t) || t <= 0) throw new CcapiError('invalid_time', timeStr);
        executeAfter = t * 1000;
      }
      const afterStr = str(p.after);
      let after: number | undefined;
      if (afterStr) {
        const a = parseInt(afterStr, 10);
        if (!isFinite(a) || a <= 0) throw new CcapiError('invalid_after', afterStr);
        after = a;
      }
      const r = await call('sends.create', ctx, {
        blockchain, from: str(p.from), to, amount, token: str(p.token) || null,
        label: str(p.label) || null, unique_id: uniqKey(p.uniqID) || null,
        after, execute_after: executeAfter, callback_url: str(p.statusURL) || null,
        ...(tag != null ? { tag } : {}),
        ...(textTag ? { comment: tagStr } : {}),
      });
      return String(r.id);
    },
  },

  status: {
    async run(ctx, blockchain, p) {
      const idStr = str(p.id);
      const uniq = uniqKey(p.uniqID);
      const label = str(p.label);
      if (!idStr && !uniq && !label) throw new CcapiError('id_or_uniqid_required');
      let id: number | undefined;
      if (idStr) {
        id = parseInt(idStr, 10);
        if (!isFinite(id) || id <= 0) throw new CcapiError('invalid_id', idStr);
      }
      const s = await call('sends.find', ctx, id ? { blockchain, id } : uniq ? { blockchain, unique_id: uniq } : { blockchain, label });
      return {
        id: String(s.id), from: s.from_address, to: s.to_address, token: s.token_symbol || '',
        amount: sendAmountShown(s), fee: s.fee || '', label: s.label || '', state: String(s.status),
        result: s.error || '', txid: s.txid || '',
        ...(s.dest_tag != null ? { tag: String(s.dest_tag) } : s.comment ? { tag: s.comment } : {}),
      };
    },
  },

  satperbyte: {
    codes: { not_applicable: 'network_not_supported', upstream_error: 'lookup_failed' },
    async run(ctx, blockchain) {
      const r = await call('chains.feeLevels', ctx, { blockchain });
      return Number(r.normal);
    },
  },

  tokens: {
    async run(ctx, blockchain) {
      const list = await call('tokens.list', ctx, { blockchain });
      return Object.fromEntries((list as any[]).map((t) => [t.symbol_id, t.contract]));
    },
  },

  manualconfirm: {
    codes: { upstream_error: 'lookup_failed' },
    async run(ctx, blockchain, p) {
      const txid = str(p.txid);
      const address = str(p.address);
      if (!txid && !address) throw new CcapiError('address_or_txid_required');
      const amount = str(p.amount);
      if (amount && !/^\d+(\.\d+)?$/.test(amount)) throw new CcapiError('invalid_amount', amount);
      const r = await call('deposits.manual', ctx, { blockchain, txid, address, asset: str(p.token), amount: amount || undefined });
      return r.recorded > 0;
    },
  },
};
CCAPI.forward = {
  async run(ctx, blockchain, p) {
    if (str(p.to) || str(p.address)) return CCAPI.send.run(ctx, blockchain, p);
    const { to } = await call('sends.forwardTarget', ctx, { blockchain, from: str(p.from) });
    if (!to) throw new CcapiError('to_required');
    return CCAPI.send.run(ctx, blockchain, { ...p, to });
  },
};

function params(req: FastifyRequest): Params {
  const q = req.query && typeof req.query === 'object' ? req.query as Params : {};
  const b = req.body && typeof req.body === 'object' ? req.body as Params : {};
  return { ...q, ...b };
}

function fail(reply: FastifyReply, code: string, value?: unknown) {
  const body: Record<string, unknown> = { error: code };
  if (value !== undefined) body.value = value;
  return reply.type('application/json').send(body);
}

export async function ccapiRoutes(app: FastifyInstance): Promise<void> {
  const echo = async (req: FastifyRequest, reply: FastifyReply) => {
    const p = params(req);
    const headerKey = req.headers['ccapi-key'];
    if (typeof headerKey === 'string' && headerKey && p.key === undefined) p.key = headerKey;
    return reply.type('application/json').send({ result: p, ip: req.ip });
  };
  app.get('/api/echo', { schema: { hide: true } as any }, echo);
  app.post('/api/echo', { schema: { hide: true } as any }, echo);

  const dispatch = async (req: FastifyRequest, reply: FastifyReply) => {
    const p = params(req);
    const header = req.headers['ccapi-key'];
    const key = typeof header === 'string' && header ? header : str(p.key);
    let ctx: Ctx;
    try {
      ctx = await apiKeyCtx(key, req.ip, String(req.headers['user-agent'] || ''), 'ccapi');
    } catch (err) {
      if (err instanceof MethodError) return fail(reply, err.code, err.extra.value);
      throw err;
    }

    const { net, method: raw } = req.params as { net: string; method: string };
    // Methods are addressed as /api/{net}/.{method} — the leading dot is part of the spec.
    if (!raw.startsWith('.')) return fail(reply, 'method_not_found', raw);
    const name = raw.slice(1).toLowerCase();
    const blockchain = resolveBlockchain(NET_ALIASES[net.toLowerCase()] ?? net);
    if (!blockchain) return fail(reply, 'network_not_supported', net);
    const m = CCAPI[name];
    if (!m) return fail(reply, 'method_not_found', name);

    try {
      const result = await m.run(ctx, blockchain, p);
      if (m.raw) return reply.type('application/json').send(result);
      return reply.type('application/json').send({ result });
    } catch (err) {
      if (err instanceof CcapiError) return fail(reply, err.code, err.value);
      if (err instanceof MethodError) {
        const code = m.codes?.[err.code] || CODE[err.code] || err.code;
        return fail(reply, code, err.extra.value);
      }
      req.log.error(err);
      return fail(reply, 'internal_error');
    }
  };

  app.get('/api/:net/:method', { schema: { hide: true } as any }, dispatch);
  app.post('/api/:net/:method', { schema: { hide: true } as any }, dispatch);
}
