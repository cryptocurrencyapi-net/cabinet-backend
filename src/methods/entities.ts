/**
 * Entities as the outside world sees them — schemas and the functions that
 * build them from database rows.
 *
 * A database row is never returned as is: `wallets` carries `seed_encrypted`,
 * `addresses` carries `private_key_encrypted`, `sends` a row signature. Every
 * method builds its result through these functions, and `defineMethod` cleans
 * the result against the schema on top of that.
 *
 * Conventions: snake_case names, times in Unix milliseconds, amounts as
 * decimal strings in human units, no formatting for display.
 */

import { Type, type Static } from '@sinclair/typebox';
import { Nullable } from './define.js';
import { getDb } from '../db/connection.js';
import { SendStatus, DepositStatus } from '../shared/status.js';
import { formatTokenAmount } from '../wallets/service.js';
import { countPendingDeposits, countPendingSends, countPendingNotifications, countAddressConversion } from '../shared/db-helpers.js';

const bool = (v: unknown) => !!v;
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));

export const SEND_STATUS_NAME: Record<number, string> = Object.fromEntries(
  Object.entries(SendStatus).map(([k, v]) => [v, k]),
);
export const DEPOSIT_STATUS_NAME: Record<number, string> = Object.fromEntries(
  Object.entries(DepositStatus).map(([k, v]) => [v, k]),
);

// --- Wallet -----------------------------------------------------------------

export const Counters = Type.Object({
  deposits: Type.Integer({ description: 'Deposits still maturing' }),
  sends: Type.Integer({ description: 'Sends not yet confirmed' }),
  notifications: Type.Integer({ description: 'Notifications waiting for delivery' }),
  addresses_paid: Type.Integer({ description: 'Temporary addresses created in the last 24 h that received a deposit' }),
  addresses_total: Type.Integer({ description: 'Temporary addresses created in the last 24 h' }),
}, { description: 'Tab counters of a wallet' });

export const WalletSummary = Type.Object({
  id: Type.Integer(),
  blockchain: Type.String({ description: 'Blockchain id, see `meta.blockchains`' }),
  name: Type.String(),
  primary_address_id: Nullable(Type.Integer()),
  primary_address: Nullable(Type.String()),
  counters: Counters,
  created_at: Type.Integer(),
});

const FeeLevel = (description: string) =>
  Type.Union([Type.Literal('slow'), Type.Literal('normal'), Type.Literal('fast')], { description });

export const WalletSettingsFields = {
  forward_address: Nullable(Type.String({ description: 'Where deposits on temporary addresses are forwarded; null — to the primary address' })),
  forwarding_delay: Type.Integer({ minimum: 0, description: 'Minutes to wait before forwarding' }),
  auto_return_fee: Type.Boolean({ description: 'After a token forward, send the native coin left on the temporary address (unused gas) on to the forward recipient' }),
  energy_only: Type.Boolean({ description: 'Tron: never burn TRX for energy, rent it instead' }),
  primary_switch_mode: Type.String({ description: 'Reserved: how the primary address rotates. Only `none` is implemented' }),
  min_deposit_native: Type.String({ description: 'Native deposits below this amount are ignored (human units)' }),
  min_forward_native: Type.String({ description: 'Native balances below this amount are not forwarded (human units)' }),
  payout_mode: Type.Union([Type.Literal('forward'), Type.Literal('temporary')], {
    description: 'UTXO networks: `forward` — deposits on temporary addresses are forwarded to the primary one, as on other '
      + 'networks; `temporary` — nothing is forwarded, and a send without a named sender spends the temporary addresses first, '
      + 'then the fixed ones, with the change to the primary address. Other networks: always `forward`',
  }),
  send_fee_level: FeeLevel('UTXO networks: the fee rate level of sends (`getFeeRate`)'),
  forward_fee_level: FeeLevel('UTXO networks: the fee rate level of forwards'),
};

export const Wallet = Type.Object({
  ...WalletSummary.properties,
  ...WalletSettingsFields,
  next_index: Type.Integer({ description: 'Next HD derivation index' }),
  fixed_addresses: Type.Array(Type.Object({
    id: Type.Integer(), address: Type.String(), label: Nullable(Type.String()), enabled: Type.Boolean(),
  }), { description: 'Fixed addresses — the candidates for primary and fee source' }),
  clone_targets: Type.Array(Type.Object({
    id: Type.Integer(), name: Type.String(), blockchain: Type.String(),
  }), { description: 'Other wallets with the same address format: an address can be cloned into them' }),
});

export async function walletCounters(walletId: number): Promise<Static<typeof Counters>> {
  const conv = await countAddressConversion(walletId);
  return {
    deposits: await countPendingDeposits(walletId),
    sends: await countPendingSends(walletId),
    notifications: await countPendingNotifications(walletId),
    addresses_paid: conv.paid,
    addresses_total: conv.total,
  };
}

export async function toWalletSummary(w: any): Promise<Static<typeof WalletSummary>> {
  const primary = w.primary_address_id
    ? await getDb()('addresses').where('id', w.primary_address_id).first()
    : null;
  return {
    id: w.id,
    blockchain: w.blockchain,
    name: w.name || w.blockchain,
    primary_address_id: w.primary_address_id ?? null,
    primary_address: primary?.address ?? null,
    counters: await walletCounters(w.id),
    created_at: Number(w.created_at),
  };
}

export function walletSettings(w: any) {
  return {
    forward_address: w.forward_address || null,
    forwarding_delay: Number(w.forwarding_delay || 0),
    auto_return_fee: bool(w.auto_return_fee),
    energy_only: bool(w.energy_only),
    primary_switch_mode: w.primary_switch_mode || 'none',
    min_deposit_native: w.min_deposit_native || '0',
    min_forward_native: w.min_forward_native || '0',
    payout_mode: w.payout_mode === 'temporary' ? 'temporary' as const : 'forward' as const,
    send_fee_level: feeLevel(w.send_fee_level, 'normal'),
    forward_fee_level: feeLevel(w.forward_fee_level, 'slow'),
  };
}

function feeLevel(v: unknown, fallback: 'slow' | 'normal' | 'fast'): 'slow' | 'normal' | 'fast' {
  return v === 'slow' || v === 'normal' || v === 'fast' ? v : fallback;
}

// --- Address ----------------------------------------------------------------

export const Address = Type.Object({
  id: Type.Integer(),
  wallet_id: Type.Integer(),
  address: Type.String(),
  tag: Nullable(Type.Integer({ description: 'Destination tag on the wallet address (XRP); null — the address itself' })),
  label: Nullable(Type.String()),
  unique_id: Nullable(Type.String({ description: 'Idempotency key: creating with the same one returns this address' })),
  path_index: Type.Integer({ description: 'HD derivation index; -1 — imported by private key' }),
  imported: Type.Boolean(),
  is_fixed: Type.Boolean({ description: 'Fixed addresses keep funds; temporary ones forward deposits away' }),
  is_primary: Type.Boolean(),
  enabled: Type.Boolean({ description: 'Watched for deposits. Only fixed addresses can be disabled' }),
  fee_address: Nullable(Type.String({ description: 'Override: where the fee for forwarding a token comes from' })),
  forward_address: Nullable(Type.String({ description: 'Override: where deposits are forwarded' })),
  callback_url: Nullable(Type.String({ description: 'Override: webhook URL for this address; `-` — no notifications' })),
  balance_native: Nullable(Type.String({ description: 'Last known native balance (human units), read from the network' })),
  balance_updated_at: Nullable(Type.Integer()),
  token_balances: Type.Record(Type.String(), Type.String(), { description: 'Last known token balances, contract → amount' }),
  shown_token_contract: Nullable(Type.String({ description: 'Token the interface shows in the address row' })),
  last_txid: Nullable(Type.String()),
  last_amount: Nullable(Type.String()),
  last_token_symbol: Nullable(Type.String()),
  last_deposit_at: Nullable(Type.Integer()),
  watch_expires_at: Nullable(Type.Integer({ description: 'When the service stops watching this address' })),
  created_at: Type.Integer(),
});

/** Build address DTOs for a page of rows: one query for token balances, one for tokens. */
export async function toAddresses(wallet: any, rows: any[]): Promise<Static<typeof Address>[]> {
  if (rows.length === 0) return [];
  const db = getDb();
  const tokens = await db('tokens').where('wallet_id', wallet.id).orderBy('created_at', 'asc');
  const tokenById = new Map<number, any>(tokens.map((t: any) => [t.id, t]));
  const balances = await db('address_token_balances').whereIn('address_id', rows.map((r) => r.id));
  const byAddr = new Map<number, Record<string, string>>();
  for (const b of balances as any[]) {
    const t = tokenById.get(b.token_id);
    if (!t) continue;
    const m = byAddr.get(b.address_id) || {};
    m[t.contract] = formatTokenAmount(wallet.blockchain, String(b.balance), t.decimals);
    byAddr.set(b.address_id, m);
  }

  return rows.map((a) => {
    const shown = tokenById.get(a.shown_token_id) || tokens[0] || null;
    return {
      id: a.id,
      wallet_id: a.wallet_id,
      address: a.address,
      tag: num(a.tag),
      label: a.label ?? null,
      unique_id: a.unique_id ?? null,
      path_index: Number(a.path_index),
      imported: Number(a.path_index) < 0,
      is_fixed: bool(a.is_fixed),
      is_primary: wallet.primary_address_id === a.id,
      enabled: bool(a.enabled),
      fee_address: a.fee_address ?? null,
      forward_address: a.forward_address ?? null,
      callback_url: a.callback_url ?? null,
      balance_native: a.balance_native ?? null,
      balance_updated_at: num(a.balance_updated_at),
      token_balances: byAddr.get(a.id) || {},
      shown_token_contract: shown ? shown.contract : null,
      last_txid: a.last_txid ?? null,
      last_amount: a.last_amount ?? null,
      last_token_symbol: a.last_token_symbol ?? null,
      last_deposit_at: num(a.last_deposit_at),
      watch_expires_at: num(a.watch_expires_at),
      created_at: Number(a.created_at),
    };
  });
}

// --- Token ------------------------------------------------------------------

export const Token = Type.Object({
  id: Type.Integer(),
  symbol_id: Type.String({ description: 'Symbol unique within the wallet: USDT, USDT1, ...' }),
  symbol: Type.String(),
  name: Type.String(),
  contract: Type.String(),
  decimals: Type.Integer(),
  min_deposit: Type.String({ description: 'Deposits below this are ignored (human units)' }),
  min_forward: Type.String({ description: 'Balances below this are not forwarded (human units)' }),
  created_at: Type.Integer(),
});

export function toToken(blockchain: string, t: any): Static<typeof Token> {
  return {
    id: t.id,
    symbol_id: t.symbol_id,
    symbol: t.symbol,
    name: t.name,
    contract: t.contract,
    decimals: Number(t.decimals),
    // Stored in minimal units (compared as BigInt with raw transfer amounts);
    // outside, everything is in human units.
    min_deposit: formatTokenAmount(blockchain, String(t.min_deposit || '0'), Number(t.decimals)),
    min_forward: formatTokenAmount(blockchain, String(t.min_forward || '0'), Number(t.decimals)),
    created_at: Number(t.created_at),
  };
}

// --- Send -------------------------------------------------------------------

export const Send = Type.Object({
  id: Type.Integer(),
  wallet_id: Type.Integer(),
  address_id: Type.Integer(),
  from_address: Type.String(),
  to_address: Type.String(),
  dest_tag: Nullable(Type.Integer({ description: 'Destination tag of the recipient (XRP)' })),
  comment: Nullable(Type.String({ description: 'Text comment of the transfer (TON); `speed-up` — the txid of the transaction it speeds up' })),
  token_contract: Nullable(Type.String({ description: 'null — native coin' })),
  token_symbol: Nullable(Type.String()),
  amount: Type.String({ description: 'Requested amount; `*` — the whole balance' }),
  effective_amount: Nullable(Type.String({ description: 'What actually left, once known' })),
  is_sweep: Type.Boolean(),
  spend_temporary: Type.Boolean({ description: 'UTXO, payout mode `temporary`: spends the temporary addresses first, then the fixed ones; `from_address` gets the change' }),
  spent_addresses: Type.Array(Type.String(), { description: 'UTXO: the addresses whose outputs the transaction spent, once broadcast' }),
  status: Type.Integer({ description: 'Numeric status, see `meta.statuses.send`' }),
  status_name: Type.String(),
  type: Type.String({ description: 'manual | forward | fee-topup | fee-return | energy-rent | energy-delegate | energy-reclaim | speed-up' }),
  depends_on: Nullable(Type.Integer({ description: 'Waits until this send is in a block' })),
  execute_after: Nullable(Type.Integer({ description: 'Not before this time' })),
  group_id: Nullable(Type.String({ description: 'Chain of service sends built for one send' })),
  callback_url: Nullable(Type.String()),
  label: Nullable(Type.String()),
  unique_id: Nullable(Type.String()),
  txid: Nullable(Type.String()),
  prev_txids: Type.Array(Type.String(), { description: 'Hashes replaced by a push' }),
  nonce: Nullable(Type.Integer()),
  gas_price: Nullable(Type.String({ description: 'Minimal units (wei)' })),
  priority_fee: Nullable(Type.String({ description: 'Minimal units (wei)' })),
  push_count: Type.Integer(),
  block_number: Nullable(Type.Integer()),
  fee: Nullable(Type.String()),
  error: Nullable(Type.String()),
  used_topup: Type.Boolean(),
  broadcast_at: Nullable(Type.Integer()),
  created_at: Type.Integer(),
  updated_at: Nullable(Type.Integer()),
  // computed
  confirmations: Type.Integer({ description: 'While confirming: blocks since inclusion' }),
  held: Type.Boolean({ description: 'Queued, held back: the address has as many unconfirmed transactions as the network allows' }),
  held_count: Nullable(Type.Integer()),
  blocked_by: Nullable(Type.Integer({ description: 'In the mempool behind this send (same address, lower nonce)' })),
  underpriced: Type.Boolean({ description: 'The gas price ceiling is below the minimum the network accepts now, so it cannot be mined yet' }),
  network_gas_price: Nullable(Type.String({ description: 'That minimum (EIP-1559: the base fee of the next block, otherwise the gas price of the network), minimal units' })),
  pushable: Type.Boolean({ description: 'Can be replaced with a higher gas price (`sends.push`)' }),
});

function parseList(v: unknown): string[] {
  if (!v) return [];
  try {
    const list = JSON.parse(String(v));
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

export function toSend(s: any, extra: Record<string, unknown> = {}): Static<typeof Send> {
  return {
    id: s.id,
    wallet_id: s.wallet_id,
    address_id: s.address_id,
    from_address: s.from_address,
    to_address: s.to_address,
    dest_tag: num(s.dest_tag),
    comment: s.comment ?? null,
    token_contract: s.token_contract ?? null,
    token_symbol: s.token_symbol ?? null,
    amount: String(s.amount),
    effective_amount: s.effective_amount ?? null,
    is_sweep: bool(s.is_sweep),
    spend_temporary: bool(s.spend_temporary),
    spent_addresses: parseList(s.spent_addresses),
    status: Number(s.status),
    status_name: SEND_STATUS_NAME[Number(s.status)] || String(s.status),
    type: s.type || 'manual',
    depends_on: num(s.depends_on),
    execute_after: num(s.execute_after),
    group_id: s.group_id ?? null,
    callback_url: s.callback_url ?? null,
    label: s.label ?? null,
    unique_id: s.unique_id ?? null,
    txid: s.txid ?? null,
    prev_txids: s.prev_txids ? String(s.prev_txids).split(',').filter(Boolean) : [],
    nonce: num(s.nonce),
    gas_price: s.gas_price ?? null,
    priority_fee: s.priority_fee ?? null,
    push_count: Number(s.push_count || 0),
    block_number: num(s.block_number),
    fee: s.fee ?? null,
    error: s.error ?? null,
    used_topup: bool(s.used_topup),
    broadcast_at: num(s.broadcast_at),
    created_at: Number(s.created_at),
    updated_at: num(s.updated_at),
    confirmations: Number(s.confirmations || 0),
    held: bool(s.held),
    held_count: num(s.held_count),
    blocked_by: num(s.blocked_by),
    underpriced: bool(s.underpriced),
    network_gas_price: s.network_gas_price ?? null,
    pushable: bool(s.pushable),
    ...extra,
  } as Static<typeof Send>;
}

// --- Hits -------------------------------------------------------------------

export const Hit = Type.Object({
  id: Type.Integer(),
  wallet_id: Type.Integer({ description: '0 — about an address that is not in this cabinet' }),
  blockchain: Type.String(),
  kind: Type.String({ description: 'address — money moved on a watched address; txid — a watched transaction progressed; other' }),
  source: Type.String({ description: 'hook — delivered by callback; poll — fetched by polling' }),
  txid: Nullable(Type.String()),
  height: Nullable(Type.Integer()),
  address: Nullable(Type.String()),
  tag: Nullable(Type.Integer({ description: 'Destination tag the payment carried (XRP)' })),
  reorg: Type.Boolean(),
  note: Nullable(Type.String({ description: 'What the cabinet did with it' })),
  created_at: Type.Integer(),
  deposits: Type.Array(Type.Object({
    id: Type.Integer(),
    amount: Type.String(),
    token_symbol: Nullable(Type.String()),
    status: Type.Integer(),
    status_name: Type.String(),
    confirmations: Type.Integer(),
  })),
  send: Nullable(Type.Object({
    id: Type.Integer(),
    status: Type.Integer(),
    status_name: Type.String(),
    amount: Type.String(),
    token_symbol: Nullable(Type.String()),
    to_address: Type.String(),
    confirmations: Type.Integer({ description: 'While confirming: blocks since inclusion' }),
  })),
});

// --- Notification delivery --------------------------------------------------

export const Delivery = Type.Object({
  id: Type.Integer(),
  wallet_id: Type.Integer(),
  channel_id: Nullable(Type.Integer()),
  channel_name: Nullable(Type.String()),
  event: Nullable(Type.String({ description: 'Domain event name' })),
  destination: Type.String({ description: 'URL, e-mail address or other transport target' }),
  status: Type.String({ description: 'pending | sending | done | failed' }),
  attempts: Type.Integer(),
  event_data: Type.Unknown({ description: 'The event as queued (neutral data)' }),
  request_body: Nullable(Type.String({ description: 'What was sent on the last attempt' })),
  response_code: Nullable(Type.Integer()),
  response_body: Nullable(Type.String()),
  next_retry_at: Nullable(Type.Integer()),
  created_at: Type.Integer(),
  completed_at: Nullable(Type.Integer()),
});

// --- History ----------------------------------------------------------------

export const HistoryEntry = Type.Object({
  id: Type.Integer(),
  wallet_id: Type.Integer(),
  source: Type.String({ description: 'addr | tx | other' }),
  ref: Nullable(Type.String({ description: 'Address or txid the entry is about' })),
  text: Nullable(Type.String()),
  result: Nullable(Type.String()),
  error: Type.Boolean(),
  created_at: Type.Integer(),
});

export function toHistory(h: any): Static<typeof HistoryEntry> {
  const result: string | null = h.result ?? null;
  const isError = !!result && result.startsWith('!');
  return {
    id: h.id,
    wallet_id: h.wallet_id,
    source: h.source,
    ref: h.ref ?? null,
    text: h.text ?? null,
    result: isError ? result!.slice(1) : result,
    error: isError,
    created_at: Number(h.created_at),
  };
}
