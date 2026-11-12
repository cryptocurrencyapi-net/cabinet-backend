/**
 * `GET /v1/events` — WebSocket with UI events (see `bus.ts`).
 *
 * One-way: the server sends, the client only authenticates. One connection per
 * tab; there is a single user, so every wallet's events come through and the
 * client filters by `wallet_id`.
 *
 * Authentication: `Authorization: Bearer <session token>` on the upgrade (how a
 * server-side proxy connects), or — for a browser, which cannot set headers on
 * a WebSocket — the first message `{"type": "auth", "token": "..."}` within 5 s.
 * Close codes: 4001 — invalid token, or the session has ended since (logout,
 * revoked, expired; checked at once on logout / revoke, otherwise every
 * minute), 4008 — no auth in time.
 *
 * On connect the server says `hello` with the API version; then `ping` every
 * 25 s (an application message: a protocol ping frame is invisible to browser
 * JS). Events missed while disconnected are not replayed — reconnect and re-fetch.
 */

import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { onUiEvent, type UiEvent } from './bus.js';
import { sessionCtx, onSessionsEnded, liveSessions } from '../methods/auth.js';
import type { Ctx } from '../methods/define.js';
import { API_VERSION } from '../methods/meta.js';

const AUTH_TIMEOUT_MS = 5000;
const PING_MS = 25_000;
const RECHECK_MS = 60_000;

/** Open sockets and the session token each was authenticated with. */
const clients = new Map<WebSocket, string>();

function send(ws: WebSocket, data: object): void {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}

let subscribed = false;
function subscribeOnce(): void {
  if (subscribed) return;
  subscribed = true;
  onUiEvent((e: UiEvent) => { for (const ws of clients.keys()) send(ws, e); });
  setInterval(() => { for (const ws of clients.keys()) send(ws, { type: 'ping', server_time: Date.now() }); }, PING_MS).unref?.();

  const closeEnded = (alive: (token: string) => boolean) => {
    for (const [ws, token] of clients) {
      if (!alive(token)) { clients.delete(ws); ws.close(4001, 'Session ended'); }
    }
  };
  onSessionsEnded((tokens) => { const ended = new Set(tokens); closeEnded((t) => !ended.has(t)); });
  setInterval(() => {
    if (!clients.size) return;
    liveSessions([...new Set(clients.values())])
      .then((live) => closeEnded((t) => live.has(t)))
      .catch(() => { /* the database is busy or gone; try again next time */ });
  }, RECHECK_MS).unref?.();
}

export function eventClientCount(): number {
  return clients.size;
}

export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  subscribeOnce();

  app.get('/v1/events', {
    websocket: true,
    schema: {
      summary: 'WebSocket of live events (see docs/events.md)',
      tags: ['Events'],
      description: 'Upgrade to WebSocket. Authenticate with `Authorization: Bearer` or a first message `{"type":"auth","token":"..."}`.',
    },
  } as any, (socket: WebSocket, req) => {
    const ip = req.ip;
    const ua = String(req.headers['user-agent'] || '');
    let ready = false;

    const accept = (ctx: Ctx) => {
      ready = true;
      if (ctx.actor.kind !== 'owner') { socket.close(4001, 'Invalid session'); return; }
      clients.set(socket, ctx.actor.session_id);
      send(socket, { type: 'hello', api_version: API_VERSION, server_time: Date.now() });
    };
    socket.on('close', () => clients.delete(socket));

    const header = String(req.headers.authorization || '');
    if (header.toLowerCase().startsWith('bearer ')) {
      sessionCtx(header.slice(7).trim(), ip, ua, 'events').then((ctx) => {
        if (ctx) accept(ctx); else socket.close(4001, 'Invalid session');
      }).catch(() => socket.close(4001, 'Invalid session'));
      return;
    }

    const timer = setTimeout(() => { if (!ready) socket.close(4008, 'Authentication timeout'); }, AUTH_TIMEOUT_MS);
    socket.on('message', async (raw: Buffer) => {
      if (ready) return; // one-way channel: nothing else is expected from the client
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { msg = null; }
      if (!msg || msg.type !== 'auth' || typeof msg.token !== 'string') { socket.close(4001, 'Expected auth message'); return; }
      const ctx = await sessionCtx(msg.token, ip, ua, 'events').catch(() => null);
      clearTimeout(timer);
      if (ctx) accept(ctx); else socket.close(4001, 'Invalid session');
    });
  });
}
