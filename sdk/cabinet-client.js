/**
 * cabinet-client — the client of the cabinet backend API.
 *
 * Served by the backend itself at `/v1/sdk/cabinet-client.js` (with types at
 * `/v1/sdk/cabinet-client.d.ts`), so it always matches the backend's protocol.
 * No dependencies; works in browsers and in Node.js >= 22.
 *
 *   import { createClient } from '/v1/sdk/cabinet-client.js';
 *   const cab = createClient({ baseUrl: '' });          // same origin (through your BFF), cookie auth
 *   const events = cab.events.connect();
 *   events.on('chain.status', (e) => render(e));
 *   events.on('stale', ({ all, wallet_id, resource }) => refetch(...));
 *   const page = await cab.request('GET', '/v1/wallets/{wallet_id}/sends', { params: { wallet_id: 2 } });
 *
 * See docs/sdk.md.
 */

export const API_VERSION = '1.0.0';

/** An error answered by the API: `{ error: { code, message, ... } }`. */
export class CabinetError extends Error {
  constructor(status, code, message, details) {
    super(message || code);
    this.name = 'CabinetError';
    this.status = status;
    this.code = code;
    this.details = details || {};
  }
}

function joinUrl(base, path) {
  return String(base || '').replace(/\/+$/, '') + path;
}

function fillPath(path, params) {
  return path.replace(/\{([a-z_]+)\}|:([a-z_]+)/g, (_, a, b) => {
    const key = a || b;
    if (!params || params[key] === undefined) throw new Error(`cabinet-client: missing path parameter ${key}`);
    return encodeURIComponent(String(params[key]));
  });
}

/**
 * @param {object} opts
 * @param {string} [opts.baseUrl]  Backend (or BFF) origin; '' — the current origin.
 * @param {string|(() => string|null)} [opts.token]  Session token. Omit when a BFF keeps it in a cookie.
 * @param {typeof fetch} [opts.fetch]
 * @param {typeof WebSocket} [opts.WebSocket]
 * @param {(err: CabinetError) => void} [opts.onUnauthorized]  Called on every 401.
 */
export function createClient(opts = {}) {
  const baseUrl = opts.baseUrl ?? '';
  const fetchFn = opts.fetch || globalThis.fetch.bind(globalThis);
  const tokenOf = () => (typeof opts.token === 'function' ? opts.token() : opts.token) || null;
  let token = null;

  async function request(method, path, { params, query, body, headers, raw } = {}) {
    let url = joinUrl(baseUrl, fillPath(path, params));
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += (url.includes('?') ? '&' : '?') + s;
    }
    const h = { 'X-Cabinet-Client': 'cabinet-client/' + API_VERSION, ...(headers || {}) };
    const t = token || tokenOf();
    if (t) h.Authorization = `Bearer ${t}`;
    let payload;
    if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }

    const res = await fetchFn(url, { method, headers: h, body: payload, credentials: 'same-origin' });
    if (raw) {
      if (!res.ok) throw await errorOf(res);
      return res;
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const err = toError(res.status, data);
      if (res.status === 401 && opts.onUnauthorized) opts.onUnauthorized(err);
      throw err;
    }
    return data;
  }

  async function errorOf(res) {
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return toError(res.status, data);
  }

  function toError(status, data) {
    const e = data && data.error;
    if (e && typeof e === 'object') {
      const { code, message, ...rest } = e;
      return new CabinetError(status, code || 'error', message || code, rest);
    }
    return new CabinetError(status, 'http_' + status, typeof data === 'string' ? data.slice(0, 200) : `HTTP ${status}`);
  }

  const auth = {
    /** Step 1. Returns `{ totp_required: false, token }` or `{ totp_required: true, challenge }`. */
    async login(email, password) {
      const r = await request('POST', '/v1/auth/login', { body: { email, password } });
      if (r && r.token) token = r.token;
      return r;
    },
    /** Step 2 with 2FA. */
    async loginTotp(challenge, code) {
      const r = await request('POST', '/v1/auth/login/2fa', { body: { challenge, code } });
      if (r && r.token) token = r.token;
      return r;
    },
    async logout() {
      try { await request('POST', '/v1/auth/logout', { body: {} }); } finally { token = null; }
    },
    /** Use a token obtained elsewhere (stored by your app). */
    setToken(t) { token = t || null; },
    getToken() { return token || tokenOf(); },
  };

  const events = {
    /**
     * Open the live event stream. Reconnects by itself (1 s → 30 s with jitter)
     * and emits `stale { all: true }` after every reconnect: events missed
     * while offline are not replayed, so re-fetch what you show.
     */
    connect(connOpts = {}) {
      return new EventStream({
        url: connOpts.url || wsUrl(baseUrl),
        token: () => token || tokenOf(),
        WebSocketImpl: opts.WebSocket || globalThis.WebSocket,
      });
    },
  };

  return { request, auth, events, API_VERSION };
}

function wsUrl(baseUrl) {
  if (baseUrl) return baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + '/v1/events';
  const loc = globalThis.location;
  if (!loc) throw new Error('cabinet-client: baseUrl is required outside a browser');
  return (loc.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + loc.host + '/v1/events';
}

const MIN_DELAY = 1000;
const MAX_DELAY = 30_000;
const DEAD_AFTER = 60_000;

/** Events of `resource.changed` → which lists of the interface are stale. */
class EventStream {
  constructor({ url, token, WebSocketImpl }) {
    this.url = url;
    this.tokenOf = token;
    this.WS = WebSocketImpl;
    this.listeners = new Map();
    this.state = 'connecting';
    this.delay = MIN_DELAY;
    this.closed = false;
    this.everOpened = false;
    this._open();
  }

  /** Subscribe; `type` — an event type, or `*`, `stale`, `state`, `version_mismatch`. Returns unsubscribe. */
  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type)?.delete(fn);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.watchdog);
    try { this.ws?.close(1000); } catch { /* already closed */ }
    this._state('closed');
  }

  _emit(type, data) {
    for (const fn of this.listeners.get(type) || []) { try { fn(data); } catch (e) { console.error(e); } }
    if (type !== 'state' && type !== 'stale' && type !== 'version_mismatch') {
      for (const fn of this.listeners.get('*') || []) { try { fn(data); } catch (e) { console.error(e); } }
    }
  }

  _state(s) {
    if (this.state === s) return;
    this.state = s;
    this._emit('state', s);
  }

  _open() {
    if (this.closed) return;
    let ws;
    try {
      ws = new this.WS(this.url);
    } catch {
      this._retry();
      return;
    }
    this.ws = ws;
    this.lastSeen = Date.now();

    ws.onopen = () => {
      const t = this.tokenOf();
      // Through a BFF the cookie authenticates the upgrade; directly, the token goes first.
      if (t) ws.send(JSON.stringify({ type: 'auth', token: t }));
    };
    ws.onmessage = (m) => {
      this.lastSeen = Date.now();
      let e;
      try { e = JSON.parse(typeof m.data === 'string' ? m.data : String(m.data)); } catch { return; }
      if (!e || typeof e.type !== 'string') return;
      if (e.type === 'hello') {
        this.delay = MIN_DELAY;
        this._state('open');
        if (String(e.api_version).split('.')[0] !== API_VERSION.split('.')[0]) {
          this._emit('version_mismatch', { server: e.api_version, client: API_VERSION });
        }
        // After a reconnect anything may have changed while we were away.
        if (this.everOpened) this._emit('stale', { all: true });
        this.everOpened = true;
        return;
      }
      if (e.type === 'ping') return;
      if (e.type === 'resource.changed') this._emit('stale', { all: false, wallet_id: e.wallet_id ?? null, resource: e.resource });
      this._emit(e.type, e);
    };
    ws.onclose = (ev) => {
      clearInterval(this.watchdog);
      if (this.closed) return;
      if (ev && ev.code === 4001) this._emit('unauthorized', { code: ev.code, reason: ev.reason });
      this._retry();
    };
    ws.onerror = () => { /* onclose follows */ };

    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastSeen > DEAD_AFTER) { try { ws.close(); } catch { /* ignore */ } }
    }, 10_000);
  }

  _retry() {
    if (this.closed) return;
    this._state('reconnecting');
    const wait = Math.min(MAX_DELAY, this.delay) * (0.75 + Math.random() * 0.5);
    this.delay = Math.min(MAX_DELAY, this.delay * 2);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._open(), wait);
  }
}
