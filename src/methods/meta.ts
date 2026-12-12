/** Reference data, chain status and rates. */

import { Type } from '@sinclair/typebox';
import { readFileSync } from 'fs';
import { getDb } from '../db/connection.js';
import { defineMethod, notFound, invalid, upstream, Nullable } from './define.js';
import { coreGetFeeLevels } from '../shared/core-api.js';
import { getAllBlockchains, getBlockchainConfig, getBlockchain } from '../shared/blockchains.js';
import { getVerifyThresholdMs } from '../wallets/service.js';
import { SendStatus, DepositStatus, WebhookStatus } from '../shared/status.js';
import { PUSH_THRESHOLD_MS } from '../workers/send-worker.js';
import { getLatestFeeRate } from '../workers/fee-poller.js';
import { getLatestRate, areRatesStale, getRatesCurrency } from '../workers/rate-poller.js';
import { formatUnits } from '../shared/units.js';
import { DOMAIN_EVENTS } from '../events/bus.js';
import { cutoff24h } from '../shared/helpers.js';
import { resolveBlockchain } from './common.js';

/** Version of the `/v1` API and the event protocol. Major changes break clients. */
export const API_VERSION = '1.0.0';

export const CABINET_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch { return '0.0.0'; }
})();

export const EVENT_DESCRIPTIONS: Record<string, string> = {
  'deposit.confirmed': 'A deposit got its first confirmation',
  'deposit.final': 'A deposit is final (enough confirmations, verified)',
  'send.pending': 'A send was broadcast',
  'send.confirmed': 'A send got its first confirmation',
  'send.final': 'A send is final',
  'forward.final': 'A forward from a temporary address is final',
  'fee_topup.final': 'A fee top-up (gas brought to a temporary address) is final',
  'fee_return.final': 'The unused fee was returned',
  error: 'A send failed',
  test: 'Test message from the channel settings',
  'security.login': 'Someone signed in to the cabinet',
  'security.recovery_exported': 'The recovery file (secret phrase) was exported',
  'security.totp_disabled': 'Two-factor authentication was turned off',
  'security.api_key_created': 'A new API key was created',
};

function blockchainInfo(id: string) {
  const cfg = getBlockchainConfig(id);
  return {
    id,
    name: cfg.title || id.charAt(0).toUpperCase() + id.slice(1),
    code: cfg.code,
    native_symbol: cfg.symbol,
    coin_type: cfg.coinType,
    confirmations: cfg.confirmations,
    block_time: cfg.blockTime,
    address_hint: cfg.addressHint,
    tx_hint: cfg.txHint,
    address_scan: !!cfg.addressScan,
    token_standard: cfg.tokenStandard,
    explorer_address_url: cfg.explorerAddress,
    explorer_tx_url: cfg.explorerTx,
    fee_info: cfg.feeInfo ? { label: cfg.feeInfo.label, unit: cfg.feeInfo.unit } : null,
    verify_threshold_ms: getVerifyThresholdMs(id),
    can_push: !!getBlockchain(id).bumpFees || !!cfg.replaceByFee,
    can_cpfp: !!cfg.cpfp,
    destination_tags: !!cfg.destinationTags,
    send_hint: cfg.sendHint ?? null,
    utxo: !!cfg.utxo,
  };
}

const BlockchainInfo = Type.Object({
  id: Type.String(),
  name: Type.String(),
  code: Type.String({ description: 'Short code, also accepted wherever a blockchain is named' }),
  native_symbol: Type.String(),
  coin_type: Type.Integer({ description: 'BIP-44 coin type; wallets with the same one share address format (clone)' }),
  confirmations: Type.Integer({ description: 'Confirmations until final' }),
  block_time: Type.Number({ description: 'Approximate seconds per block' }),
  address_hint: Type.String({ description: 'What an address looks like, for placeholders' }),
  tx_hint: Type.String({ description: 'What a txid looks like, for placeholders' }),
  address_scan: Type.Boolean({ description: 'An address’s latest incoming transactions can be read from the chain: '
    + '`deposits.manual` works by address alone. Otherwise it needs the txid, and the address only picks the recipient' }),
  token_standard: Type.String(),
  explorer_address_url: Type.String({ description: 'Append an address' }),
  explorer_tx_url: Type.String({ description: 'Append a txid' }),
  fee_info: Nullable(Type.Object({ label: Type.String(), unit: Type.String() }, { description: 'What `fee_rate` in chain status is' })),
  verify_threshold_ms: Type.Integer({ description: 'A send can be verified by hand this long after broadcast' }),
  can_push: Type.Boolean({ description: 'Stuck sends can be replaced with a higher fee' }),
  can_cpfp: Type.Boolean({ description: 'A transaction in the mempool paying this wallet can be sped up with a child (`sends.cpfp`)' }),
  destination_tags: Type.Boolean({ description: 'No temporary addresses: `addresses.create` issues destination tags on the fixed ones '
    + '(without `is_fixed`), deposits are told apart by tag, sends take `tag` (XRP). No forwarding' }),
  send_hint: Nullable(Type.String({ description: 'What the network holds back or requires on a send — shown in the send form' })),
  utxo: Type.Boolean({ description: 'Bitcoin family: the wallet settings `payout_mode`, `send_fee_level` and `forward_fee_level` apply' }),
});

const BcInput = Type.Object({ blockchain: Type.String({ description: 'Blockchain id, code or native symbol' }) });

function bc(alias: string): string {
  const id = resolveBlockchain(alias);
  if (!id) throw notFound('network_not_supported', `Unknown blockchain: ${alias}`);
  return id;
}

export const metaGet = defineMethod({
  name: 'meta.get',
  summary: 'Reference data: blockchains, status codes, event names, limits',
  description: 'Everything a client needs to interpret other responses. Changes only with a new cabinet version.',
  access: 'view',
  input: Type.Object({}),
  output: Type.Object({
    api_version: Type.String(),
    version: Type.String({ description: 'Cabinet version' }),
    blockchains: Type.Array(BlockchainInfo),
    statuses: Type.Object({
      send: Type.Record(Type.String(), Type.Integer(), { description: 'Send status name → code' }),
      deposit: Type.Record(Type.String(), Type.Integer(), { description: 'Deposit status name → code' }),
      delivery: Type.Array(Type.String(), { description: 'Notification delivery statuses' }),
    }),
    events: Type.Array(Type.Object({ name: Type.String(), description: Type.String() }), { description: 'Domain events a notification channel can subscribe to' }),
    push_threshold_ms: Type.Integer({ description: 'A broadcast send can be pushed this long after broadcast' }),
    rates_currency: Type.String({ description: 'Currency of `rates.get` prices' }),
    per_page_max: Type.Integer(),
  }),
  async handler() {
    return {
      api_version: API_VERSION,
      version: CABINET_VERSION,
      blockchains: getAllBlockchains().map(blockchainInfo),
      statuses: { send: { ...SendStatus }, deposit: { ...DepositStatus }, delivery: Object.values(WebhookStatus) },
      events: DOMAIN_EVENTS.map((name) => ({ name, description: EVENT_DESCRIPTIONS[name] || name })),
      push_threshold_ms: PUSH_THRESHOLD_MS,
      rates_currency: getRatesCurrency(),
      per_page_max: 100,
    };
  },
});

export const chainFeeLevels = defineMethod({
  name: 'chains.feeLevels',
  summary: 'Fee rate levels of a UTXO network, from the service now',
  description: 'The rates `getFeeRate` gives for a block within about an hour (`slow`), 30 minutes (`normal`) and 10 minutes '
    + '(`fast`), in `unit`. The wallet settings `send_fee_level` and `forward_fee_level` name one of them.',
  access: 'view',
  input: BcInput,
  output: Type.Object({
    slow: Type.String(), normal: Type.String(), fast: Type.String(),
    unit: Type.String({ description: '`sat/vB`, `litoshi/vB`, `sat/B`, `koinu/B` or `duff/B`' }),
  }),
  errors: { not_applicable: 'Not a UTXO network', upstream_error: 'The service did not answer' },
  async handler(_ctx, input) {
    const id = bc(input.blockchain);
    const cfg = getBlockchainConfig(id);
    if (!cfg.utxo) throw invalid('not_applicable', `${id} has no fee rate levels`);
    try {
      return { ...await coreGetFeeLevels(id), unit: cfg.feeInfo?.unit ?? '' };
    } catch (err: any) {
      throw upstream('upstream_error', err?.message || String(err));
    }
  },
});

export const chainStatus = defineMethod({
  name: 'chains.status',
  summary: 'How far the watching service has got on a blockchain, and its fee rate',
  access: 'view',
  input: BcInput,
  output: Type.Object({
    blockchain: Type.String(),
    head: Type.Integer({ description: 'Latest block of the network' }),
    safe: Type.Integer({ description: 'Head minus the reorg margin: the service scans up to here' }),
    processed: Type.Integer({ description: 'How far the service has scanned' }),
    lag: Type.Integer({ description: 'safe − processed' }),
    fee_rate: Nullable(Type.String({ description: 'Current gas/energy price in `fee_info.unit`' })),
    updated_at: Nullable(Type.Integer()),
  }),
  async handler(_ctx, input) {
    const id = bc(input.blockchain);
    const keys = ['head', 'safe', 'processed', 'lag'].map((k) => `chain_${k}_${id}`);
    const rows = await getDb()('settings').whereIn('key', keys);
    const by = Object.fromEntries((rows as any[]).map((r) => [r.key, r]));
    const n = (k: string) => parseInt(by[`chain_${k}_${id}`]?.value || '0', 10) || 0;

    const cfg = getBlockchainConfig(id);
    let fee: string | null = null;
    if (cfg.feeInfo) {
      let raw = getLatestFeeRate(id);
      if (!raw) {
        const last = await getDb()('fee_rate_stats').where('blockchain', id).orderBy('minute', 'desc').first();
        raw = last?.fee_rate || null;
      }
      if (raw) { try { fee = formatUnits(raw, cfg.feeInfo.decimals); } catch { fee = null; } }
    }
    return {
      blockchain: id, head: n('head'), safe: n('safe'), processed: n('processed'), lag: n('lag'),
      fee_rate: fee,
      updated_at: by[`chain_head_${id}`]?.updated_at ? Number(by[`chain_head_${id}`].updated_at) : null,
    };
  },
});

export const chainLagStats = defineMethod({
  name: 'chains.lagStats',
  summary: 'Worst service lag per minute over the last 24 hours',
  access: 'view',
  input: BcInput,
  output: Type.Array(Type.Object({ minute: Type.Integer(), max_lag: Type.Integer() })),
  async handler(_ctx, input) {
    const rows = await getDb()('service_lag_stats').where('blockchain', bc(input.blockchain))
      .where('minute', '>=', cutoff24h()).orderBy('minute', 'asc');
    return (rows as any[]).map((r) => ({ minute: Number(r.minute), max_lag: Number(r.max_lag) }));
  },
});

export const chainFeeStats = defineMethod({
  name: 'chains.feeStats',
  summary: 'Fee rate per minute over the last 24 hours',
  access: 'view',
  input: BcInput,
  output: Type.Array(Type.Object({ minute: Type.Integer(), fee_rate: Type.String({ description: 'In `fee_info.unit`' }) })),
  async handler(_ctx, input) {
    const id = bc(input.blockchain);
    const decimals = getBlockchainConfig(id).feeInfo?.decimals ?? 0;
    const rows = await getDb()('fee_rate_stats').where('blockchain', id)
      .where('minute', '>=', cutoff24h()).orderBy('minute', 'asc');
    return (rows as any[]).map((r) => {
      let v = String(r.fee_rate);
      try { v = formatUnits(v, decimals); } catch { /* keep raw */ }
      return { minute: Number(r.minute), fee_rate: v };
    });
  },
});

const SymbolInput = Type.Object({ symbol: Type.String({ description: 'Coin symbol: ETH, TRX, POL, ...' }) });

export const rateGet = defineMethod({
  name: 'rates.get',
  summary: 'Current price of a coin',
  access: 'view',
  input: SymbolInput,
  output: Type.Object({
    symbol: Type.String(),
    price: Nullable(Type.String({ description: 'Decimal string, in `currency`' })),
    currency: Type.String(),
    stale: Type.Boolean({ description: 'The service stopped updating prices — do not trust this one' }),
  }),
  async handler(_ctx, input) {
    const symbol = input.symbol.toUpperCase();
    let price = getLatestRate(symbol);
    if (!price) {
      const last = await getDb()('rate_stats').where('symbol', symbol).orderBy('minute', 'desc').first();
      price = last?.price || null;
    }
    return { symbol, price, currency: getRatesCurrency(), stale: areRatesStale() };
  },
});

export const rateStats = defineMethod({
  name: 'rates.stats',
  summary: 'Price per minute over the last 24 hours',
  access: 'view',
  input: SymbolInput,
  output: Type.Array(Type.Object({ minute: Type.Integer(), price: Type.String() })),
  async handler(_ctx, input) {
    const rows = await getDb()('rate_stats').where('symbol', input.symbol.toUpperCase())
      .where('minute', '>=', cutoff24h()).orderBy('minute', 'asc');
    return (rows as any[]).map((r) => ({ minute: Number(r.minute), price: String(r.price) }));
  },
});
