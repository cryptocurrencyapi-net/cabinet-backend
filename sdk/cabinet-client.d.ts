/** Types of cabinet-client. See docs/sdk.md and docs/events.md. */

export declare const API_VERSION: string;

export declare class CabinetError extends Error {
  status: number;
  /** Stable code, e.g. `wallet_not_found`, `validation_error`, `too_early`. */
  code: string;
  /** Extra fields of the error: `details`, `available_in_ms`, `retry_after_ms`, `value`, ... */
  details: Record<string, unknown>;
}

export interface RequestOptions {
  /** Values for `{name}` / `:name` in the path. */
  params?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Return the raw Response (file downloads). */
  raw?: boolean;
}

export type Resource =
  | 'wallets' | 'addresses' | 'tokens' | 'hits' | 'sends' | 'notifications' | 'history'
  | 'logs' | 'channels' | 'api_keys' | 'sessions';

export type CabinetEvent =
  | { type: 'chain.status'; blockchain: string; head: number; safe: number; processed: number; lag: number }
  | { type: 'chain.fee'; blockchain: string; fee_rate: string }
  | { type: 'rate'; symbol: string; price: string; stale: boolean }
  | {
      type: 'wallet.counters'; wallet_id: number;
      deposits?: number; sends?: number; notifications?: number; addresses_paid?: number; addresses_total?: number;
    }
  | { type: 'address.balance'; wallet_id: number; address_id: number; contract: string | null; balance: string }
  | { type: 'resource.changed'; wallet_id?: number; resource: Resource }
  | {
      type: 'notification.updated'; wallet_id: number; id: number; status: string; attempts: number;
      response_code: number | null; response_body: string | null;
    };

export type Stale = { all: true } | { all: false; wallet_id: number | null; resource: Resource };
export type StreamState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface EventStream {
  on<T extends CabinetEvent['type']>(type: T, fn: (e: Extract<CabinetEvent, { type: T }>) => void): () => void;
  on(type: '*', fn: (e: CabinetEvent) => void): () => void;
  on(type: 'stale', fn: (s: Stale) => void): () => void;
  on(type: 'state', fn: (s: StreamState) => void): () => void;
  on(type: 'version_mismatch', fn: (v: { server: string; client: string }) => void): () => void;
  on(type: 'unauthorized', fn: (v: { code: number; reason: string }) => void): () => void;
  readonly state: StreamState;
  close(): void;
}

export interface LoginResult {
  totp_required: boolean;
  token?: string;
  expires_at?: number;
  challenge?: string;
  challenge_expires_at?: number;
}

export interface CabinetClient {
  request<T = any>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, opts?: RequestOptions): Promise<T>;
  auth: {
    login(email: string, password: string): Promise<LoginResult>;
    loginTotp(challenge: string, code: string): Promise<{ token?: string; expires_at: number }>;
    logout(): Promise<void>;
    setToken(token: string | null): void;
    getToken(): string | null;
  };
  events: { connect(opts?: { url?: string }): EventStream };
  API_VERSION: string;
}

export declare function createClient(opts?: {
  /** Backend or BFF origin; '' — the current origin. */
  baseUrl?: string;
  /** Session token, or a getter. Omit when a BFF keeps it in an httpOnly cookie. */
  token?: string | (() => string | null);
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  onUnauthorized?: (err: CabinetError) => void;
}): CabinetClient;
