import { getDb } from '../db/connection.js';
import { getChainCode } from '../wallets/service.js';
import { formatUnits, parseUnits } from './units.js';
import { isUtxo } from './blockchains.js';

const DEFAULT_TIMEOUT = 5000;

let cachedSettings: { baseUrl: string; apiKey: string } | null = null;
let cachedAt = 0;
const CACHE_TTL = 30000;

async function getSettings(): Promise<{ baseUrl: string; apiKey: string }> {
  const now = Date.now();
  if (cachedSettings && now - cachedAt < CACHE_TTL) return cachedSettings;

  const db = getDb();
  const rows = await db('settings').whereIn('key', ['proxy_url', 'core_api_key']).then(
    (r) => Object.fromEntries(r.map((row: any) => [row.key, row.value]))
  );
  if (!rows.proxy_url || !rows.core_api_key) throw new Error('Proxy not configured');

  cachedSettings = {
    baseUrl: rows.proxy_url.replace(/\/+$/, ''),
    apiKey: rows.core_api_key,
  };
  cachedAt = now;
  return cachedSettings;
}

export function invalidateCoreSettings(): void {
  cachedSettings = null;
  cachedAt = 0;
}

export async function isCoreConfigured(): Promise<boolean> {
  try {
    await getSettings();
    return true;
  } catch {
    return false;
  }
}

interface CoreResponse { ok: boolean; status: number; headers: Headers; text: string }

async function coreFetch(url: string, init: RequestInit, timeout: number): Promise<CoreResponse> {
  let phase = 'connect';
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    phase = 'read';
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), timeout);
    const text = await res.text();
    return { ok: res.ok, status: res.status, headers: res.headers, text };
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new Error(`${phase} timeout (${timeout / 1000}s)`);
    // Node's fetch says only "fetch failed"; what failed — ECONNRESET, ENOTFOUND, a TLS error — is in `cause`.
    if (err?.message === 'fetch failed' && err.cause) {
      const c = err.cause;
      const why = c.message && c.code && !String(c.message).includes(c.code) ? `${c.code} ${c.message}` : (c.message || c.code || String(c));
      throw new Error(`fetch failed: ${why}`.slice(0, 200), { cause: c });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export class CoreBusyError extends Error {
  readonly retryAfter: number;
  constructor(status: number, retryAfter: number) {
    super(status === 429 ? 'rate_limited' : 'service_busy');
    this.name = 'CoreBusyError';
    this.retryAfter = retryAfter;
  }
}

export class CoreApiError extends Error {
  readonly code: string;
  readonly values: any;

  constructor(code: string, values?: any) {
    super(values ? `${code}: ${describeValues(values)}` : code);
    this.name = 'CoreApiError';
    this.code = code;
    this.values = values ?? null;
  }

  get reason(): string {
    const r = this.values?.reason;
    return typeof r === 'string' ? r : '';
  }
}

export function explainRefusal(err: unknown): string {
  if (!(err instanceof CoreApiError)) return '';
  if (err.code === 'insufficient_funds' && err.values?.have != null && err.values?.need != null) {
    return `insufficient_funds: the address holds ${err.values.have}, the transfer needs ${err.values.need}`;
  }
  if (err.code === 'destination_tag_required') {
    return 'destination_tag_required: the recipient accepts payments only with a destination tag — '
      + 'ask them for it (exchanges show it next to the address)';
  }
  if (err.code === 'destination_not_activated') {
    const min = err.values?.min_amount;
    return `destination_not_activated: the recipient address does not exist yet, and the payment that creates it `
      + `must be at least ${typeof min === 'string' ? min : 'the base reserve'}`;
  }
  if (err.code === 'broadcast_failed') {
    return 'broadcast_failed: no node of the network got the transaction, nothing was sent — try again';
  }
  if (err.code === 'amount_below_dust') {
    return 'amount_below_dust: the network does not relay an output this small — send more';
  }
  if (err.code === 'too_many_inputs') {
    const max = err.values?.max;
    return `too_many_inputs: the payment needs more than ${typeof max === 'number' ? max : 670} unspent outputs, `
      + 'past the size the network relays — send a smaller amount first';
  }
  return '';
}

function describeValues(values: any): string {
  if (typeof values === 'string') return values;
  if (values && typeof values === 'object') {
    if (typeof values.reason === 'string') return values.reason;
    try { return JSON.stringify(values); } catch { return String(values); }
  }
  return String(values);
}

function unwrap(data: any): any {
  if (data?.error) throw new CoreApiError(String(data.error), data.values);
  return data;
}

const DEFAULT_RETRY_AFTER = 10000;

let busyUntil = 0;

export function coreBusyFor(): number {
  return Math.max(0, busyUntil - Date.now());
}

const MAX_RETRY_AFTER = 10 * 60 * 1000;

function noteBusy(res: CoreResponse): number {
  const header = parseInt(res.headers.get('retry-after') || '', 10);
  const wait = isFinite(header) && header > 0 ? Math.min(header * 1000, MAX_RETRY_AFTER) : DEFAULT_RETRY_AFTER;
  busyUntil = Math.max(busyUntil, Date.now() + wait);
  return wait;
}

function isBusy(res: CoreResponse): boolean {
  if (res.status === 429) return true;
  return res.status === 503 && !!res.headers.get('retry-after');
}

async function readBody(res: CoreResponse): Promise<any> {
  if (isBusy(res)) throw new CoreBusyError(res.status, noteBusy(res));
  let data: any;
  try {
    data = JSON.parse(res.text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200) || 'empty response'}`);
  }
  return unwrap(data);
}

/** Build URL for Core API */
function buildUrl(baseUrl: string, chain: string, path: string, params?: Record<string, string>): string {
  const qs = params ? '?' + new URLSearchParams(params).toString() : '';
  return `${baseUrl}/api/${chain}/${path}${qs}`;
}

/** GET /api/{chain}/{method}?params — parsed JSON, throws on data.error */
export async function coreGet(blockchain: string, method: string, params?: Record<string, string>, timeout = DEFAULT_TIMEOUT): Promise<any> {
  const { baseUrl, apiKey } = await getSettings();
  const url = buildUrl(baseUrl, getChainCode(blockchain), method, params);
  const res = await coreFetch(url, { headers: { 'X-API-Token': apiKey } }, timeout);
  return readBody(res);
}

export async function coreGetGlobal(path: string, params?: Record<string, string>, timeout = DEFAULT_TIMEOUT): Promise<any> {
  const { baseUrl, apiKey } = await getSettings();
  const qs = params ? '?' + new URLSearchParams(params).toString() : '';
  const res = await coreFetch(`${baseUrl}/api/${path}${qs}`, { headers: { 'X-API-Token': apiKey } }, timeout);
  return readBody(res);
}

export async function corePostGlobal(path: string, body: object, timeout = DEFAULT_TIMEOUT): Promise<any> {
  const { baseUrl, apiKey } = await getSettings();
  const res = await coreFetch(`${baseUrl}/api/${path}`, {
    method: 'POST',
    headers: { 'X-API-Token': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, timeout);
  return readBody(res);
}

/** POST /api/{chain}/{method} — parsed JSON, throws on data.error */
export async function corePost(blockchain: string, method: string, body: object, timeout = DEFAULT_TIMEOUT): Promise<any> {
  const { baseUrl, apiKey } = await getSettings();
  const url = buildUrl(baseUrl, getChainCode(blockchain), method);
  const res = await coreFetch(url, {
    method: 'POST',
    headers: { 'X-API-Token': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, timeout);
  return readBody(res);
}

/**
 * POST that never throws on a non-OK response — returns { ok, status, data }.
 * `data` is the parsed JSON body, or `{ error: <raw text> }` when the response
 * isn't JSON at all. Needed for the watchlist API: a chain whose worker isn't
 * running answers 404 with a non-JSON body, which `corePost` would choke on.
 */
export async function corePostRaw(blockchain: string, method: string, body: object, timeout = DEFAULT_TIMEOUT): Promise<{ ok: boolean; status: number; data: any }> {
  const { baseUrl, apiKey } = await getSettings();
  const url = buildUrl(baseUrl, getChainCode(blockchain), method);
  const res = await coreFetch(url, {
    method: 'POST',
    headers: { 'X-API-Token': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, timeout);
  if (isBusy(res)) noteBusy(res);
  const { text } = res;
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text.slice(0, 200) || `HTTP ${res.status}` };
  }
  return { ok: res.ok, status: res.status, data };
}

// --- Convenience methods ---

let utxoBalanceQueue: Promise<unknown> = Promise.resolve();

function inUtxoQueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = utxoBalanceQueue.then(fn, fn);
  utxoBalanceQueue = run.catch(() => {});
  return run;
}

export async function coreGetBalance(blockchain: string, address: string): Promise<string> {
  if (isUtxo(blockchain)) {
    const data = await inUtxoQueue(() => coreGet(blockchain, 'getBalance', { address, confirmations: '1' }));
    return String(data?.balance ?? '0');
  }
  const data = await coreGet(blockchain, 'getBalance', { address });
  return String(data?.balance ?? '0');
}

/** The token balance in the smallest units (`balance_raw`); the service also gives `balance` and `decimals` when it knows them. */
export async function coreGetTokenBalance(blockchain: string, address: string, contract: string): Promise<string> {
  const data = await coreGet(blockchain, 'getTokenBalance', { address, contract });
  return String(data?.balance_raw ?? '0');
}

export interface CoreTx {
  /** -2 not found, -1 failed, 0 in the mempool, 1 and above — confirmations (the block of the transaction counts as 1). */
  confirmations: number;
  blockNumber: number | null;
  fee: string | null;
  parsed: any;
  txHash: string | null;
}

export async function coreGetTx(blockchain: string, txHash: string): Promise<CoreTx> {
  const data = await coreGet(blockchain, 'getTransactionByHash', { txid: txHash });
  if (typeof data?.confirmations !== 'number') throw new Error('No confirmations in response');
  const heightRaw = data.height;
  const parsed = data.parsed || null;
  const feeRaw = parsed?.fee;
  return {
    confirmations: data.confirmations,
    blockNumber: heightRaw != null && heightRaw !== '' ? Number(heightRaw) : null,
    fee: typeof feeRaw === 'string' ? feeRaw : null,
    parsed,
    txHash: typeof data.txid === 'string' && data.txid && data.txid !== txHash ? data.txid : null,
  };
}

export async function coreGetIncomingTransactions(
  blockchain: string,
  address: string,
  opts: { contract?: string; limit?: number; minAmount?: string } = {},
): Promise<any[]> {
  const params: Record<string, string> = { address };
  if (opts.contract) params.contract = opts.contract;
  if (opts.limit) params.limit = String(opts.limit);
  if (opts.minAmount) params.min_amount = opts.minAmount;
  const data = await coreGet(blockchain, 'getIncomingTransactions', params, 15000);
  return Array.isArray(data?.transactions) ? data.transactions : [];
}

export async function coreGetTokenInfo(blockchain: string, contract: string): Promise<any> {
  return coreGet(blockchain, 'getTokenInfo', { contract });
}

export async function corePrepareTransaction(blockchain: string, body: object): Promise<any> {
  return corePost(blockchain, 'prepareTransaction', body, 15000);
}

export interface BroadcastResult {
  txid: string;
  unknown: boolean;
}

export type PreparedSignatures = Record<string, string | Record<string, string>>;

/**
 * How long to wait for the answer to a send. When no node says "accepted", the
 * service sends the same transaction on to other nodes in waves for up to 15 s,
 * and the first UTXO wave alone lasts up to 30 s. Cutting the request short loses
 * its answer: instead of `503 broadcast_failed` (nothing went out, the send goes
 * back to the queue by itself) there is no answer at all, and the send becomes
 * Unknown for a person to decide.
 */
const SEND_TIMEOUT = 45_000;

export async function coreSendPreparedTransaction(blockchain: string, preparedId: string, signatures: PreparedSignatures): Promise<BroadcastResult> {
  let data: any;
  try {
    data = await corePost(blockchain, 'sendPreparedTransaction', { prepared_id: preparedId, signatures }, SEND_TIMEOUT);
  } catch (err) {
    const txid = err instanceof CoreApiError && err.code === 'broadcast_unknown' ? err.values?.txid : null;
    if (typeof txid === 'string' && txid) return { txid, unknown: true };
    throw err;
  }
  if (typeof data?.txid !== 'string' || !data.txid) throw new Error('No transaction hash in response');
  return { txid: data.txid, unknown: false };
}

export function isRetryableNotSent(err: unknown): boolean {
  return err instanceof CoreApiError && (err.code === 'broadcast_failed' || err.code === 'service_unavailable');
}

export function shortfallFromRefusal(err: unknown): { balance_deficit: string; from_balance: string } | null {
  if (!(err instanceof CoreApiError) || err.code !== 'insufficient_funds') return null;
  if (err.values?.address) return null;
  const have = err.values?.have;
  const need = err.values?.need;
  if (typeof have !== 'string' || typeof need !== 'string') return null;
  try {
    const deficit = parseUnits(need, 18) - parseUnits(have, 18);
    if (deficit <= 0n) return null;
    return { balance_deficit: formatUnits(deficit.toString(), 18), from_balance: have };
  } catch {
    return null;
  }
}

export async function coreGetRates(symbols?: string[]): Promise<{
  currency: string; updated_at: number; stale: boolean;
  rates: Record<string, { price: string; name?: string; cmc_id?: number; quoted_at?: number }>;
}> {
  const params = symbols?.length ? { symbols: symbols.join(',') } : undefined;
  const data = await coreGetGlobal('getRates', params);
  return {
    currency: String(data?.currency || 'USD'),
    updated_at: Number(data?.updated_at) || 0,
    stale: !!data?.stale,
    rates: data?.rates && typeof data.rates === 'object' ? data.rates : {},
  };
}

export async function coreGetStatus(blockchain: string): Promise<any> {
  return coreGet(blockchain, 'status');
}

export async function coreGetCredits(): Promise<number> {
  const data = await coreGetGlobal('getCredits');
  return Number(data?.credits ?? 0);
}

export interface PolledUpdate {
  id: number;
  /** When the event happened, Unix seconds. */
  created_at: number;
  data: any;
}

export async function corePollWebhooks(next: boolean, limit: number): Promise<PolledUpdate[]> {
  const data = await corePostGlobal('pollWebhooks', { next, limit }, 15000);
  return Array.isArray(data?.updates) ? data.updates : [];
}

/**
 * The current fee rate (`getFeeRate`, one endpoint for EVM and UTXO networks): the
 * `normal` level in the unit of the network (Gwei, `sat/vB`, …), the one prepare pays
 * by default. On EVM it is a gas price with a margin: the base fee of the next block
 * × 1.25 plus the tip. `nextBaseFee` is that base fee itself (`eip1559.base_fee`,
 * Gwei): below it a transaction does not get into a block. Null where the network
 * has none or it is zero (BSC).
 */
export async function coreGetFeeRate(blockchain: string): Promise<{ rate: string; nextBaseFee: string | null }> {
  const data = await coreGet(blockchain, 'getFeeRate');
  const next = data?.eip1559?.base_fee;
  return {
    rate: String(data?.normal ?? '0'),
    nextBaseFee: next != null && Number(next) > 0 ? String(next) : null,
  };
}

/** The levels of `getFeeRate`: `slow`, `normal`, `fast`. The service does not name the unit — each network has its own (`feeInfo.unit`). */
export async function coreGetFeeLevels(blockchain: string): Promise<{ slow: string; normal: string; fast: string }> {
  const data = await coreGet(blockchain, 'getFeeRate');
  return { slow: String(data?.slow ?? ''), normal: String(data?.normal ?? ''), fast: String(data?.fast ?? '') };
}

export async function coreSpeedUpTransaction(blockchain: string, body: object): Promise<any> {
  return corePost(blockchain, 'speedUpTransaction', body, 15000);
}

export interface EnergyOffer {
  energy: number;
  cost: number;
  min_energy: number;
  max_energy: number;
}

export async function coreGetEnergyPrice(blockchain: string, energy?: number): Promise<EnergyOffer> {
  const params = energy != null ? { energy: String(energy) } : undefined;
  return coreGet(blockchain, 'getEnergyPrice', params);
}

export type EnergyOrderStatus = 'active' | 'pending' | 'failed' | 'stuck';

export interface EnergyOrder {
  id: number;
  status: EnergyOrderStatus;
  address: string;
  energy: number;
  filled_energy: number;
  cost: number;
  refunded: number;
  /** When the energy is taken back, Unix seconds. */
  expires_at: number | null;
  txid: string | null;
}

export async function coreRentEnergy(
  blockchain: string,
  body: { address: string; energy: number; ref: string; max_cost: number },
): Promise<EnergyOrder> {
  return corePost(blockchain, 'rentEnergy', body, 30000);
}

export async function coreGetEnergyOrder(blockchain: string, id: number): Promise<EnergyOrder> {
  return coreGet(blockchain, 'getEnergyOrder', { id: String(id) });
}

/**
 * Resources of a Tron address (`getResources`). The cabinet needs the network weights
 * from here: they turn stake into energy — `energy = TRX × total_energy_limit /
 * total_energy_weight`. The weights move with every block: read them, do not remember.
 */
export interface Resources {
  energy_limit: number;
  energy_used: number;
  total_energy_limit: number;
  total_energy_weight: number;
  activated: boolean;
}

export async function coreGetResources(blockchain: string, address: string): Promise<Resources> {
  return coreGet(blockchain, 'getResources', { address });
}

/**
 * How much stake the owner can still delegate for energy (`getDelegatable`): TRX as a
 * decimal string; what is already delegated or in use the network has subtracted.
 */
export async function coreGetDelegatable(blockchain: string, address: string): Promise<string> {
  const data = await coreGet(blockchain, 'getDelegatable', { address, resource: 'energy' });
  return String(data?.amount ?? '0');
}

/**
 * How much stake the owner keeps delegated to the address for energy
 * (`getDelegations`): TRX as a decimal string. The chain keeps one cumulative record
 * per pair. `null` — the pair could not be asked about: the service leaves such a pair
 * out of the answer rather than reporting zero (zero means "nothing is delegated").
 */
export async function coreGetDelegation(blockchain: string, owner: string, receiver: string): Promise<string | null> {
  const data = await coreGet(blockchain, 'getDelegations', { owner_address: owner, receiver_address: receiver, resource: 'energy' });
  const value = data?.delegations?.[receiver];
  return value == null ? null : String(value);
}

/**
 * Delegating stake and taking it back (`delegate` / `undelegate`). The answer is the
 * same as from `prepareTransaction`: `prepared_id` and `hashes` to sign, then
 * `sendPreparedTransaction`. The node gives the transaction about a minute to live —
 * sign and send at once. The delegation has no lock: it can be taken back at any
 * moment, with the same amount.
 */
export interface StakeTxBody {
  /** Whose stake it is — this address signs. */
  owner_address: string;
  receiver_address: string;
  /** Stake in TRX as a decimal string, not energy. The network does not delegate less than 1 TRX. */
  amount: string;
  resource: 'energy';
}

export async function coreDelegate(blockchain: string, body: StakeTxBody): Promise<any> {
  return corePost(blockchain, 'delegate', body, 15000);
}

export async function coreUndelegate(blockchain: string, body: StakeTxBody): Promise<any> {
  return corePost(blockchain, 'undelegate', body, 15000);
}
