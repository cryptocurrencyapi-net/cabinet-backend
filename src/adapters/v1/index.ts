/**
 * `/v1` — the cabinet's own REST API, for frontends and integrations.
 *
 * A thin layer: every route is one line of the table below — HTTP method, path,
 * the method it calls. Path parameters are named like the method's input
 * fields, so the input is simply path + query (GET/DELETE) or path + body.
 * Request and response schemas, and the OpenAPI document, come from the
 * method definitions; nothing here decides anything.
 *
 * Authentication: `Authorization: Bearer <session token>` (from `auth.login`),
 * or a merchant API key in `CCAPI-Key` for methods with `view`/`full` access.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type, type TSchema, type TObject } from '@sinclair/typebox';
import { methods, MethodError, type Ctx, type Method } from '../../methods/define.js';
import { sessionCtx, apiKeyCtx } from '../../methods/auth.js';
import { anonymousCtx } from '../../methods/define.js';
import { API_VERSION } from '../../methods/meta.js';
import { setupTokenMatches } from '../../methods/setup.js';
import { STATUS_BY_KIND, errorBody, ErrorResponse } from './errors.js';

type Verb = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface RouteDef {
  verb: Verb;
  url: string;
  method: string;
  tag: string;
  status?: number;
  /** Custom reply (file download). */
  reply?: (result: any, reply: FastifyReply) => unknown;
  noStore?: boolean;
}

const R = (verb: Verb, url: string, method: string, tag: string, extra: Partial<RouteDef> = {}): RouteDef =>
  ({ verb, url, method, tag, ...extra });

const W = '/v1/wallets/:wallet_id';

export const ROUTES: RouteDef[] = [
  R('GET', '/v1/setup', 'setup.status', 'Setup'),
  R('POST', '/v1/setup/check-database', 'setup.checkDatabase', 'Setup'),
  R('POST', '/v1/setup/check-core', 'setup.checkCore', 'Setup'),
  R('POST', '/v1/setup/check-callback', 'setup.checkCallback', 'Setup'),
  R('POST', '/v1/setup/install', 'setup.apply', 'Setup', { noStore: true }),

  R('POST', '/v1/auth/login', 'auth.login', 'Auth'),
  R('POST', '/v1/auth/login/2fa', 'auth.loginTotp', 'Auth'),
  R('POST', '/v1/auth/logout', 'auth.logout', 'Auth'),

  R('GET', '/v1/meta', 'meta.get', 'Reference'),
  R('GET', '/v1/chains/:blockchain/status', 'chains.status', 'Reference'),
  R('GET', '/v1/chains/:blockchain/lag-stats', 'chains.lagStats', 'Reference'),
  R('GET', '/v1/chains/:blockchain/fee-stats', 'chains.feeStats', 'Reference'),
  R('GET', '/v1/chains/:blockchain/fee-levels', 'chains.feeLevels', 'Reference'),
  R('GET', '/v1/rates/:symbol', 'rates.get', 'Reference'),
  R('GET', '/v1/rates/:symbol/stats', 'rates.stats', 'Reference'),

  R('GET', '/v1/account', 'account.get', 'Account'),
  R('PATCH', '/v1/account', 'account.update', 'Account'),
  R('PUT', '/v1/account/password', 'account.changePassword', 'Account'),
  R('POST', '/v1/account/2fa/setup', 'account.totpSetup', 'Account'),
  R('POST', '/v1/account/2fa/enable', 'account.totpEnable', 'Account'),
  R('POST', '/v1/account/2fa/disable', 'account.totpDisable', 'Account'),
  R('GET', '/v1/account/sessions', 'sessions.list', 'Account'),
  R('POST', '/v1/account/sessions/revoke-others', 'sessions.revokeOthers', 'Account'),
  R('DELETE', '/v1/account/sessions/:session_id', 'sessions.revoke', 'Account'),
  R('GET', '/v1/api-keys', 'apiKeys.list', 'Account', { noStore: true }),
  R('POST', '/v1/api-keys', 'apiKeys.create', 'Account', { status: 201, noStore: true }),
  R('DELETE', '/v1/api-keys/:id', 'apiKeys.delete', 'Account'),

  R('GET', '/v1/settings', 'settings.get', 'Settings', { noStore: true }),
  R('PATCH', '/v1/settings', 'settings.update', 'Settings'),
  R('GET', '/v1/settings/credits', 'settings.credits', 'Settings'),
  R('GET', '/v1/logs', 'logs.list', 'Settings'),

  R('GET', '/v1/transports', 'channels.transports', 'Notifications'),
  R('GET', '/v1/channels', 'channels.list', 'Notifications'),
  R('POST', '/v1/channels', 'channels.create', 'Notifications', { status: 201 }),
  R('PATCH', '/v1/channels/:id', 'channels.update', 'Notifications'),
  R('DELETE', '/v1/channels/:id', 'channels.delete', 'Notifications'),
  R('POST', '/v1/channels/:id/test', 'channels.test', 'Notifications'),
  R('GET', '/v1/deliveries', 'deliveries.list', 'Notifications', { noStore: true }),
  R('POST', '/v1/deliveries/:notification_id/resend', 'deliveries.resend', 'Notifications'),

  R('GET', '/v1/wallets', 'wallets.list', 'Wallets'),
  R('POST', '/v1/wallets/draft', 'wallets.draft', 'Wallets', { noStore: true }),
  R('POST', '/v1/wallets', 'wallets.create', 'Wallets', { status: 201 }),
  R('GET', W, 'wallets.get', 'Wallets'),
  R('PATCH', W, 'wallets.update', 'Wallets'),
  R('PUT', `${W}/primary`, 'wallets.setPrimary', 'Wallets'),
  R('POST', `${W}/recovery`, 'wallets.exportRecovery', 'Wallets', {
    noStore: true,
    reply: (r, reply) => reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${r.filename}"`)
      .send(r.content),
  }),

  R('GET', `${W}/addresses`, 'addresses.list', 'Addresses'),
  R('POST', `${W}/addresses`, 'addresses.create', 'Addresses', { status: 201 }),
  R('PATCH', `${W}/addresses/:address_id`, 'addresses.update', 'Addresses'),
  R('POST', `${W}/addresses/:address_id/clone`, 'addresses.clone', 'Addresses'),
  R('POST', `${W}/addresses/:address_id/balance/refresh`, 'addresses.refreshBalance', 'Addresses'),
  R('POST', `${W}/addresses/:address_id/watch/renew`, 'addresses.renewWatch', 'Addresses'),
  R('GET', `${W}/balance`, 'balances.get', 'Addresses'),
  R('GET', `${W}/balance/total`, 'balances.total', 'Addresses'),
  R('GET', `${W}/balances`, 'balances.list', 'Addresses'),

  R('GET', `${W}/tokens`, 'tokens.list', 'Tokens'),
  R('POST', `${W}/tokens`, 'tokens.add', 'Tokens', { status: 201 }),
  R('PATCH', `${W}/tokens/:token_id`, 'tokens.update', 'Tokens'),

  R('GET', `${W}/hits`, 'hits.list', 'Deposits'),
  R('POST', `${W}/deposits/:deposit_id/verify`, 'deposits.verify', 'Deposits'),
  R('POST', `${W}/deposits/manual`, 'deposits.manual', 'Deposits'),

  R('GET', `${W}/sends`, 'sends.list', 'Sends'),
  R('POST', `${W}/sends`, 'sends.create', 'Sends', { status: 201 }),
  R('POST', `${W}/sends/cpfp`, 'sends.cpfp', 'Sends', { status: 201 }),
  R('GET', `${W}/sends/find`, 'sends.find', 'Sends'),
  R('GET', `${W}/sends/forward-target`, 'sends.forwardTarget', 'Sends'),
  ...(['verify', 'recheck', 'unblock', 'cancel', 'push', 'retry'] as const).map((a) =>
    R('POST', `${W}/sends/:send_id/${a}`, `sends.${a}`, 'Sends')),

  R('GET', `${W}/notifications`, 'notifications.list', 'Notifications'),
  R('POST', `${W}/notifications/:notification_id/resend`, 'notifications.resend', 'Notifications'),
  R('GET', `${W}/history`, 'history.list', 'History'),
];

function pathParams(url: string): string[] {
  return [...url.matchAll(/:([a-z_]+)/g)].map((m) => m[1]);
}

/** Split a method's input schema into the path, query and body parts of a route. */
function routeSchema(def: Method['def'], route: RouteDef) {
  const props = (def.input as TObject).properties || {};
  const inPath = pathParams(route.url);
  const rest = Object.keys(props).filter((k) => !inPath.includes(k));
  // A wallet named by path: `blockchain` makes no sense next to it.
  const visible = inPath.includes('wallet_id') ? rest.filter((k) => k !== 'blockchain') : rest;
  const params = inPath.length ? Type.Object(Object.fromEntries(inPath.map((n) => [n, (props[n] && (props[n] as any).type === 'integer') ? Type.Integer() : Type.String()]))) : undefined;
  const required = new Set(((def.input as any).required || []) as string[]);
  const fields = Object.fromEntries(visible.map((k) => [k, props[k]]));
  const part = Object.keys(fields).length
    ? Type.Object(fields, { additionalProperties: true }) : undefined;
  if (part) (part as any).required = visible.filter((k) => required.has(k));

  const errors = Object.entries(def.errors || {}).map(([c, d]) => `- \`${c}\`${d ? ` — ${d}` : ''}`).join('\n');
  const description = [
    def.description || '',
    `**Method:** \`${def.name}\` · **Access:** \`${def.access}\``,
    errors ? `**Errors:**\n${errors}` : '',
  ].filter(Boolean).join('\n\n');

  const okStatus = route.status || 200;
  const response: Record<number | string, unknown> = { '4xx': ErrorResponse, '5xx': ErrorResponse };
  if (!route.reply) response[okStatus] = def.output;
  else response[okStatus] = { type: 'string', description: 'text/plain file' };

  return {
    operationId: def.name.replace('.', '_'),
    summary: def.summary,
    description,
    tags: [route.tag],
    ...(def.access === 'public' ? { security: [] } : {}),
    ...(params ? { params } : {}),
    ...(part ? (route.verb === 'GET' || route.verb === 'DELETE' ? { querystring: part } : { body: part }) : {}),
    response,
  };
}

/** Context of a `/v1` request: session token, API key, or nobody. */
export async function ctxOf(req: FastifyRequest, via = 'v1'): Promise<Ctx> {
  const ua = String(req.headers['user-agent'] || '');
  const setup = req.headers['x-setup-token'];
  if (typeof setup === 'string' && setup) {
    if (setupTokenMatches(setup)) return { actor: { kind: 'setup' }, ip: req.ip, user_agent: ua, via };
    throw new MethodError('setup_token_invalid', 'Wrong setup token, or the cabinet is already installed', { kind: 'unauthorized' });
  }
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const c = await sessionCtx(auth.slice(7).trim(), req.ip, ua, via);
    if (c) return c;
    throw new MethodError('unauthorized', 'Session expired or invalid — sign in again', { kind: 'unauthorized' });
  }
  const key = req.headers['ccapi-key'];
  if (typeof key === 'string' && key) return apiKeyCtx(key, req.ip, ua, via);
  return anonymousCtx(req.ip, ua, via);
}

export function sendMethodError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof MethodError) {
    return reply.status(STATUS_BY_KIND[err.kind] || 400).send(errorBody(err.code, err.message, err.extra));
  }
  reply.log.error(err);
  return reply.status(500).send(errorBody('internal_error', 'Internal error'));
}

export async function v1Routes(app: FastifyInstance): Promise<void> {
  app.get('/v1/health', {
    schema: {
      summary: 'Liveness and API version', tags: ['Reference'], security: [],
      response: { 200: Type.Object({ ok: Type.Boolean(), api_version: Type.String(), setup_required: Type.Boolean() }) },
    },
  }, async () => ({ ok: true, api_version: API_VERSION, setup_required: false }));

  for (const route of ROUTES) {
    const m = methods[route.method];
    if (!m) throw new Error(`Route ${route.verb} ${route.url}: no method ${route.method}`);
    app.route({
      method: route.verb,
      url: route.url,
      schema: routeSchema(m.def, route) as any,
      handler: async (req, reply) => {
        try {
          const ctx = await ctxOf(req);
          const input = {
            ...((route.verb === 'GET' || route.verb === 'DELETE') ? (req.query as object) : (req.body as object || {})),
            ...(req.params as object),
          };
          const result = await m(ctx, input);
          if (route.noStore) reply.header('Cache-Control', 'no-store');
          if (route.reply) return route.reply(result, reply);
          return reply.status(route.status || 200).send(result);
        } catch (err) {
          return sendMethodError(reply, err);
        }
      },
    });
  }
}
