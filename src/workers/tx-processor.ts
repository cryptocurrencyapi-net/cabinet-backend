import { getDb } from '../db/connection.js';
import { changed, counters, publish, type DomainEventName, type DomainEvent } from '../events/bus.js';
import { getNativeSymbol, formatTokenAmount, getConfirmations, getBlockTime, getVerifyThresholdMs } from '../wallets/service.js';
import { coreGetTx, coreBusyFor, CoreBusyError, CoreTx } from '../shared/core-api.js';
import { refreshAfterEvent, refreshAddresses } from '../wallets/balance.js';
import { logEvent } from '../shared/wallet-log.js';
import { sleep } from '../shared/helpers.js';
import { countPendingDeposits, countPendingSends, addressBadgeText, findToken, forwardRecipient, insertSigned, isUniqueViolation } from '../shared/db-helpers.js';
import { subscribeAddress } from './watch-worker.js';
import { depositDedupKey } from '../shared/crypto.js';
import { SendStatus, DepositStatus, sendAwaitsBlock, sendAmountShown } from '../shared/status.js';
import { usesDestinationTags, parseTag, isUtxo } from '../shared/blockchains.js';
import { normalizeAmount } from '../shared/units.js';

/**
 * Transaction processing driven by watchlist callbacks from the service.
 *
 * The cabinet no longer reads blocks. The service watches our addresses and our
 * outgoing txids and POSTs a hit; `handleAddressHit` / `handleTxidHit` are the
 * entry points, and everything downstream (thresholds, auto-forward, webhooks,
 * final verification) is unchanged from when a block parser fed it.
 *
 * Address hits carry neither the sender nor the fee — only `{address, amounts}`.
 * So the work is split in two: a synchronous DB-only part that durably records
 * the deposit (so the HTTP 200 means "recorded"), and `enrichDeposits`, which
 * makes the single Core round-trip that fills in `from`/`fee` and fires the
 * first-confirmation webhook. Keeping the network call out of the request path
 * matters: the service delivers callbacks strictly sequentially per client, and
 * the cabinet is one client — a slow handler is a global throughput ceiling.
 */

interface AddressHit {
  txid: string;
  height: number;
  reorg: boolean;
  address: string;
  amounts: Record<string, string>;
  ts?: number;
  service?: string | null;
  tag?: string | number | null;
}

export interface HitResult {
  walletId: number;
  inserted: number;
  duplicates: number;
  skipped: string[];
}

interface TxidHit {
  txid: string;
  height: number;
  reorg: boolean;
  parsed: any;
}

const UNKNOWN_RECHECK_INTERVAL = 60000;
const UNKNOWN_MAX_CHECKS = 10;
const UNKNOWN_BATCH = 20;
const lastUnknownSweep = new Map<string, number>();

/** Deposits stuck at Recorded longer than this are re-enriched. */
const ENRICH_RECOVERY_MS = 60000;
const ENRICH_CLAIM_MS = 60000;
/** ...but stop retrying eventually, so one unreadable tx isn't retried forever. */
const ENRICH_GIVEUP_MS = 3600000;

// --- Address hits (incoming funds) ---

const SEND_EVENT: Record<string, { event: DomainEventName; silent?: boolean }> = {
  forward: { event: 'forward.final' },
  'fee-topup': { event: 'fee_topup.final' },
  'fee-return': { event: 'fee_return.final' },
  'energy-rent': { event: 'fee_topup.final', silent: true },
  'energy-delegate': { event: 'fee_topup.final', silent: true },
  'energy-reclaim': { event: 'fee_return.final', silent: true },
  'speed-up': { event: 'send.final', silent: true },
};

export function isServiceSend(type: string | null | undefined): boolean {
  return !!type && type in SEND_EVENT;
}

async function isOwnFixedSender(walletId: number, fromAddress: string | null | undefined): Promise<boolean> {
  if (!fromAddress) return false;
  const row = await getDb()('addresses')
    .where('wallet_id', walletId)
    .whereNull('tag')
    .whereRaw('LOWER(address) = ?', [fromAddress.toLowerCase()])
    .first();
  return !!row?.is_fixed;
}

const ADDRESS_INFO_FIELDS = [
  'addresses.id as address_id', 'addresses.address', 'addresses.label', 'addresses.tag',
  'addresses.is_fixed', 'addresses.watch_ttl_seconds',
  'addresses.forward_address as addr_forward_address',
  'addresses.fee_address as addr_fee_address',
  'addresses.callback_url as addr_callback_url',
  'wallets.id as wallet_id', 'wallets.user_id',
  'wallets.min_deposit_native', 'wallets.min_forward_native',
  'wallets.forward_address', 'wallets.forwarding_delay',
  'wallets.primary_address_id', 'wallets.payout_mode',
];

/**
 * Load an address with everything `scheduleForward` and `notifyDeposit` need —
 * the same joined shape the block parser used to build for every address in the
 * chain, now fetched for one address at a time.
 */
async function loadAddressInfo(blockchain: string, address: string, tag: number | null = null): Promise<any | null> {
  const db = getDb();
  const q = () => db('addresses')
    .join('wallets', 'addresses.wallet_id', 'wallets.id')
    .where('wallets.blockchain', blockchain)
    .whereRaw('LOWER(addresses.address) = ?', [address.toLowerCase()])
    .select(ADDRESS_INFO_FIELDS);
  if (tag != null && usesDestinationTags(blockchain)) {
    const tagged = await q().where('addresses.tag', tag).first();
    if (tagged) return tagged;
  }
  return q().whereNull('addresses.tag').first();
}

async function loadAddressInfoById(addressId: number): Promise<any | null> {
  return getDb()('addresses')
    .join('wallets', 'addresses.wallet_id', 'wallets.id')
    .where('addresses.id', addressId)
    .select(ADDRESS_INFO_FIELDS)
    .first();
}

/**
 * Estimate the block timestamp. The callback carries only the height, and the
 * service exposes no block endpoint, so we walk back from the current head at
 * the chain's nominal block time. Off by seconds, which is all `date` in the
 * customer webhook needs.
 */
async function estimateBlockTs(blockchain: string, height: number): Promise<number> {
  const db = getDb();
  const row = await db('settings').where('key', `chain_head_${blockchain}`).first();
  const head = parseInt(row?.value || '0', 10);
  if (!head || head <= height) return Date.now();
  return Date.now() - (head - height) * getBlockTime(blockchain) * 1000;
}

async function refreshSpent(send: any, reason: string): Promise<void> {
  if (!send.spent_addresses) return;
  let list: string[] = [];
  try { list = JSON.parse(String(send.spent_addresses)); } catch { return; }
  if (Array.isArray(list) && list.length) await refreshAddresses(send.wallet_id, list.map(String), reason, send.address_id);
}

async function changeOfOwnSend(walletId: number, txid: string, address: string): Promise<any | null> {
  const rows = await getDb()('sends')
    .where('wallet_id', walletId)
    .whereRaw('LOWER(from_address) = ?', [address.toLowerCase()])
    .where(function () {
      this.where('txid', txid).orWhere('prev_txids', 'like', `%${txid}%`);
    })
    .select('id', 'txid', 'prev_txids');
  return (rows as any[]).find((r) => r.txid === txid || String(r.prev_txids || '').split(',').includes(txid)) || null;
}

/** Native first, then token contracts in a stable order — gives a repeatable `pos`. */
function orderedAssets(amounts: Record<string, string>): string[] {
  const keys = Object.keys(amounts || {});
  const native = keys.filter((k) => k === '_');
  const tokens = keys.filter((k) => k !== '_').sort();
  return [...native, ...tokens];
}

const skippedRefreshes = new Map<string, NodeJS.Timeout>();

function refreshSkippedDeposit(
  info: { wallet_id: number; address_id: number }, assets: { native: boolean; tokenContract?: string | null }, delayMs: number,
): void {
  const key = `${info.address_id}:${assets.tokenContract ?? '_'}`;
  clearTimeout(skippedRefreshes.get(key));
  const timer = setTimeout(() => {
    skippedRefreshes.delete(key);
    refreshAfterEvent(info.wallet_id, info.address_id, assets, 'Balance after skipped deposit').catch(() => {});
  }, delayMs);
  timer.unref();
  skippedRefreshes.set(key, timer);
}

/**
 * Handle a `kind=address` hit: record every credited asset as a deposit.
 * Pure DB work — no network — so the callback can be acknowledged immediately.
 * Idempotent: a repeated hit (reorg re-scan, or the service's enqueue/ack race)
 * finds the existing row and does not create a second one.
 */
export async function handleAddressHit(
  blockchain: string, hit: AddressHit, skippedRefreshDelayMs = getVerifyThresholdMs(blockchain),
): Promise<HitResult> {
  const db = getDb();
  const nativeSymbol = getNativeSymbol(blockchain);

  const result: HitResult = { walletId: 0, inserted: 0, duplicates: 0, skipped: [] };

  const tag = parseTag(hit.tag);
  const info = await loadAddressInfo(blockchain, hit.address, tag);
  if (!info) {
    logEvent(0, 0, 'addr', hit.address, `Hit for unknown address (${blockchain})`, hit.txid, true);
    result.skipped.push(`${hit.address}: address not found`);
    return result;
  }

  result.walletId = info.wallet_id;

  if (isUtxo(blockchain)) {
    const own = await changeOfOwnSend(info.wallet_id, hit.txid, info.address);
    if (own) {
      logEvent(info.user_id, info.wallet_id, 'tx', hit.txid, `Change of send #${own.id}`,
        `${hit.amounts?._ ?? '?'} ${nativeSymbol} back to ${info.address} — not a deposit`);
      result.skipped.push(`change of send #${own.id}`);
      return result;
    }
  }

  if (tag != null && info.tag == null) {
    logEvent(info.user_id, info.wallet_id, 'tx', hit.txid, 'Deposit with an unknown tag',
      `tag ${tag} was not issued — recorded on the address itself`, true);
  }

  const blockTs = hit.ts || await estimateBlockTs(blockchain, hit.height);
  const now = Date.now();
  let pos = 0;

  for (const asset of orderedAssets(hit.amounts)) {
    const rawAmount = hit.amounts[asset];
    if (typeof rawAmount !== 'string' || !rawAmount) continue;

    const isNative = asset === '_';
    const currentPos = pos++;

    let tokenContract: string | null = null;
    let tokenSymbol: string | null = null;
    let displayAmount = rawAmount;

    if (isNative) {
      if (hit.service) {
        logEvent(info.user_id, info.wallet_id, 'tx', hit.txid, 'Not a deposit', `${rawAmount} ${nativeSymbol}: ${hit.service}`);
        result.skipped.push(`${rawAmount} ${nativeSymbol} is not a deposit (${hit.service})`);
        refreshSkippedDeposit(info, { native: true }, skippedRefreshDelayMs);
        continue;
      }
      const minNative = info.min_deposit_native || '0';
      if (minNative !== '0') {
        try {
          if (parseFloat(rawAmount) < parseFloat(minNative)) {
            logEvent(info.user_id, info.wallet_id, 'tx', hit.txid, 'Deposit skipped', `${rawAmount} ${nativeSymbol} below min_deposit_native (${minNative})`, true);
            result.skipped.push(`${rawAmount} ${nativeSymbol} below min_deposit_native (${minNative})`);
            refreshSkippedDeposit(info, { native: true }, skippedRefreshDelayMs);
            continue;
          }
        } catch { /* unparseable — let it through rather than lose a deposit */ }
      }
    } else {
      tokenContract = asset;
      const tk = await findToken(info.wallet_id, asset);
      if (!tk) {
        logEvent(info.user_id, info.wallet_id, 'tx', hit.txid, 'Deposit skipped', `unknown token ${asset}`, true);
        result.skipped.push(`unknown token ${asset}`);
        continue;
      }
      tokenSymbol = tk.symbol_id;
      displayAmount = formatTokenAmount(blockchain, rawAmount, tk.decimals);

      if (tk.min_deposit && tk.min_deposit !== '0') {
        try {
          if (BigInt(rawAmount) < BigInt(tk.min_deposit)) {
            const human = formatTokenAmount(blockchain, tk.min_deposit, tk.decimals);
            logEvent(info.user_id, info.wallet_id, 'tx', hit.txid, 'Deposit skipped', `${displayAmount} ${tokenSymbol} below min_deposit (${human})`, true);
            result.skipped.push(`${displayAmount} ${tokenSymbol} below min_deposit (${human})`);
            refreshSkippedDeposit(info, { native: false, tokenContract }, skippedRefreshDelayMs);
            continue;
          }
        } catch { /* unparseable — let it through */ }
      }
    }

    // Dedup: one deposit per (chain, txid, address, asset). With destination
    // tags — per address of the wallet, whatever tag row it went to: the
    // verification may have moved it to the tag the transaction really has.
    const dupQuery = db('deposits')
      .where('blockchain', blockchain)
      .where('txid', hit.txid);
    if (usesDestinationTags(blockchain)) {
      dupQuery.where('wallet_id', info.wallet_id).where('to_address', info.address);
    } else {
      dupQuery.where('address_id', info.address_id);
    }
    if (tokenContract) {
      dupQuery.whereRaw('LOWER(token_contract) = ?', [tokenContract.toLowerCase()]);
    } else {
      dupQuery.whereNull('token_contract');
    }
    const existing = await dupQuery.first();

    if (existing) {
      await handleDuplicateDeposit(existing, blockchain, hit);
      result.duplicates++;
      continue;
    }

    const dedupKey = depositDedupKey(blockchain, hit.txid, info.wallet_id, info.address, tokenContract);
    try {
      await db('deposits').insert({
        user_id: info.user_id,
        wallet_id: info.wallet_id,
        address_id: info.address_id,
        blockchain, txid: hit.txid, pos: currentPos,
        block_number: hit.height, block_ts: blockTs,
        from_address: null, to_address: info.address,
        amount: displayAmount,
        token_contract: tokenContract,
        token_symbol: isNative ? null : tokenSymbol,
        fee: null, label: info.label || '',
        tag,
        status: DepositStatus.Recorded,
        dedup_key: dedupKey,
        created_at: now,
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const twin = await db('deposits').where('dedup_key', dedupKey).first();
      if (twin) await handleDuplicateDeposit(twin, blockchain, hit);
      result.duplicates++;
      continue;
    }
    result.inserted++;

    logEvent(info.user_id, info.wallet_id, 'tx', hit.txid, `Deposit found in block ${hit.height}`,
      `${displayAmount}${tokenSymbol ? ' ' + tokenSymbol : ''}${tag != null ? `, tag ${tag}` : ''}`);
  }

  // One Core round-trip per transaction, not per asset.
  if (result.inserted) enqueueVerify(() => enrichDeposits(blockchain, hit.txid));

  return result;
}

/**
 * A hit we have already recorded. Normally a duplicate delivery — ignore it.
 * After a reorg the transaction may sit at a different height, and a deposit we
 * already called final has to be re-checked: the service never sends a
 * cancellation, so confirming that the tx survived is our job.
 */
async function handleDuplicateDeposit(dep: any, blockchain: string, hit: AddressHit): Promise<void> {
  const db = getDb();

  if (!hit.reorg) {
    logEvent(dep.user_id, dep.wallet_id, 'tx', hit.txid, 'Duplicate hit ignored', `deposit #${dep.id}`);
    return;
  }

  const update: any = {};
  if (dep.block_number !== hit.height) update.block_number = hit.height;

  if (dep.status === DepositStatus.Final) {
    update.status = DepositStatus.Maturing;
    await db('deposits').where('id', dep.id).update(update);
    logEvent(dep.user_id, dep.wallet_id, 'tx', hit.txid, 'Reorg re-check', `deposit #${dep.id} was final, re-verifying`, true);
    const fresh = await db('deposits').where('id', dep.id).first();
    scheduleVerify('deposit', dep.id, () => verifyAndConfirm(fresh, blockchain));
    return;
  }

  if (Object.keys(update).length) {
    await db('deposits').where('id', dep.id).update(update);
    logEvent(dep.user_id, dep.wallet_id, 'tx', hit.txid, 'Reorg re-check', `deposit #${dep.id} moved to block ${hit.height}`);
  }
}

/**
 * Second half of an address hit: one `getTransactionByHash` fills in the sender
 * and the fee for every deposit of this transaction, then the auto-forward and
 * the first-confirmation webhook fire — exactly as they did from the block parser.
 *
 * Re-verifying via Core is also what makes the callback safe to act on: we never
 * credit anything on the strength of the request body alone. The transaction
 * has to pay this address this asset, and the amount is the one it really paid.
 */
export async function enrichDeposits(blockchain: string, txid: string): Promise<void> {
  const db = getDb();
  const nativeSymbol = getNativeSymbol(blockchain);
  const now = Date.now();

  const unclaimed = (q: any) => q.where((b: any) => b.whereNull('enriching_at').orWhere('enriching_at', '<', now - ENRICH_CLAIM_MS));
  const candidates = await unclaimed(db('deposits')
    .where('blockchain', blockchain)
    .where('txid', txid)
    .where('status', DepositStatus.Recorded));
  const pending: any[] = [];
  for (const dep of candidates) {
    const claimed = await unclaimed(db('deposits').where('id', dep.id).where('status', DepositStatus.Recorded)).update({ enriching_at: now });
    if (claimed) pending.push(dep);
  }
  if (!pending.length) return;
  const ids = pending.map((d: any) => d.id);

  let info: CoreTx | null = null;
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      info = await coreGetTx(blockchain, txid);
      break;
    } catch (err: any) {
      lastError = err?.message || String(err);
      if (attempt === 0) await sleep(1000);
    }
  }

  if (!info) {
    await db('deposits').whereIn('id', ids).update({ enriching_at: null });
    logEvent(pending[0].user_id, pending[0].wallet_id, 'tx', txid, 'Deposit enrich failed', lastError, true);
    return;
  }

  const parsed = info.parsed || {};

  if (info.confirmations === -1) {
    await db('deposits').whereIn('id', ids).update({ status: DepositStatus.Dropped, enriching_at: null });
    logEvent(pending[0].user_id, pending[0].wallet_id, 'tx', txid, 'Deposit dropped', 'transaction reverted', true);
    changed(pending[0].wallet_id, 'hits', true);
    return;
  }

  // The service does not show the transaction (yet): nothing proves this deposit and nothing
  // refutes it, since one of its nodes may have a shorter history than another. The claim stays,
  // so the maturity tick asks again once a minute for `ENRICH_GIVEUP_MS`. No notification goes
  // out on the word of the callback alone.
  if (!parsed.amounts || typeof parsed.amounts !== 'object') {
    logEvent(pending[0].user_id, pending[0].wallet_id, 'tx', txid, 'Deposit not verified',
      `the service does not show this transaction (confirmations ${info.confirmations})`, true);
    return;
  }

  const fee = typeof info.fee === 'string' ? info.fee : '0';
  const affectedWallets = new Set<number>();
  const renewed = new Set<number>();

  for (const dep of pending) {
    const asset = dep.token_contract || '_';
    affectedWallets.add(dep.wallet_id);

    const actual = await creditedAmount(dep, blockchain, parsed);
    if (actual == null) {
      await db('deposits').where('id', dep.id).where('status', DepositStatus.Recorded).update({ status: DepositStatus.Dropped, enriching_at: null });
      logEvent(dep.user_id, dep.wallet_id, 'tx', txid, 'Deposit dropped',
        `the transaction pays ${dep.to_address} nothing of this asset`, true);
      continue;
    }
    // Equal numbers may be written differently (`2.50`, `2.5`). What cannot be read is rewritten.
    if (actual !== dep.amount && (!normalizeAmount(actual) || normalizeAmount(actual) !== normalizeAmount(dep.amount))) {
      await db('deposits').where('id', dep.id).update({ amount: actual });
      logEvent(dep.user_id, dep.wallet_id, 'tx', txid, 'Deposit amount corrected',
        `the hit said ${dep.amount}, the transaction has ${actual}`, true);
      dep.amount = actual;
    }

    const fromAddress = deriveSender(parsed, asset);

    if (usesDestinationTags(blockchain)) await settleTag(dep, blockchain, parsed);

    const info2 = await loadAddressInfoById(dep.address_id);
    if (info2) {
      const ownFixedSender = await isOwnFixedSender(dep.wallet_id, fromAddress);

      const keepOnTemporary = isUtxo(blockchain) && info2.payout_mode === 'temporary';
      if (!info2.is_fixed && !ownFixedSender && !usesDestinationTags(blockchain) && !keepOnTemporary) {
        if (dep.token_contract) {
          const tk = await findToken(dep.wallet_id, dep.token_contract);
          if (tk) {
            const rawAmount = rawAmountFor(parsed, asset, dep.to_address);
            if (rawAmount) {
              await scheduleForward(info2, dep.to_address, rawAmount, blockchain, nativeSymbol, {
                id: tk.id, contract: tk.contract, symbol: tk.symbol_id,
                decimals: tk.decimals, minForward: tk.min_forward || '0',
              });
            }
          }
        } else {
          await scheduleForward(info2, dep.to_address, dep.amount, blockchain, nativeSymbol, null);
        }
      }

      if (!dep.notified_confirmed_at) {
        if (info2.watch_ttl_seconds && !info2.is_fixed && !renewed.has(dep.address_id)) {
          renewed.add(dep.address_id);
          subscribeAddress(dep.address_id).catch(() => {});
        }
        if (!ownFixedSender) {
          await notifyDeposit('deposit.confirmed', { ...info2, callback_url: info2.addr_callback_url }, blockchain, {
            txid, from: fromAddress, to: dep.to_address, amount: dep.amount, fee,
            token_contract: dep.token_contract, token_symbol: dep.token_symbol,
            label: dep.label, pos: dep.pos, block_ts: dep.block_ts, tag: dep.tag,
          });
        }
        await db('deposits').where('id', dep.id).update({ notified_confirmed_at: Date.now() });
      }
    }

    await db('deposits').where('id', dep.id).where('status', DepositStatus.Recorded).update({
      from_address: fromAddress,
      fee,
      status: DepositStatus.FirstSent,
      enriching_at: null,
    });
  }

  for (const wid of affectedWallets) {
    changed(wid, 'hits');
    await counters(wid, 'deposits');
  }
}

async function settleTag(dep: any, blockchain: string, parsed: any): Promise<void> {
  const actual = parseTag(parsed?.tag);
  if (actual === parseTag(dep.tag)) return;
  const info = await loadAddressInfo(blockchain, dep.to_address, actual);
  if (!info || info.wallet_id !== dep.wallet_id) return;
  const update = { tag: actual, address_id: info.address_id, label: info.label || '' };
  await getDb()('deposits').where('id', dep.id).update(update);
  logEvent(dep.user_id, dep.wallet_id, 'tx', dep.txid, 'Deposit tag corrected',
    `the hit said ${dep.tag ?? 'no tag'}, the transaction has ${actual ?? 'no tag'}`, true);
  Object.assign(dep, update);
}

/**
 * Who sent this asset. `parsed.from` is the canonical answer but the service
 * omits it when more than one address decreased, so fall back to the single
 * negative delta for the asset in question.
 */
function deriveSender(parsed: any, asset: string): string {
  const movements = parsed?.amounts?.[asset];
  if (movements && typeof movements === 'object') {
    for (const [addr, val] of Object.entries(movements)) {
      if (typeof val === 'string' && val.startsWith('-')) return addr;
    }
  }
  return typeof parsed?.from === 'string' ? parsed.from : '';
}

/** Signed raw delta for (asset, address) from `parsed`, without the sign. */
function rawAmountFor(parsed: any, asset: string, address: string): string | null {
  const amounts = parsed?.amounts;
  if (!amounts || typeof amounts !== 'object') return null;
  const assetKey = Object.keys(amounts).find((k) => k.toLowerCase() === asset.toLowerCase());
  const movements = assetKey === undefined ? null : amounts[assetKey];
  if (!movements || typeof movements !== 'object') return null;
  const key = Object.keys(movements).find((k) => k.toLowerCase() === address.toLowerCase());
  if (!key) return null;
  const val = movements[key];
  if (typeof val !== 'string' || !val.startsWith('+')) return null;
  return val.slice(1);
}

/**
 * What the transaction really paid this deposit's address, written like `deposits.amount`.
 * `null` — it paid nothing of this asset there. A callback only says where to look: whoever
 * knows its URL could send any address and amount together with a real txid.
 */
async function creditedAmount(dep: any, blockchain: string, parsed: any): Promise<string | null> {
  const credit = rawAmountFor(parsed, dep.token_contract || '_', dep.to_address);
  if (credit == null || !dep.token_contract) return credit;
  const token = await findToken(dep.wallet_id, dep.token_contract);
  return token ? formatTokenAmount(blockchain, credit, token.decimals) : null;
}

// --- Txid hits (our own outgoing transactions) ---

/**
 * Handle a `kind=txid` hit: one of our sends landed in a block. `parsed` carries
 * the whole transaction, so the actual fee and — for `amount: '*'` sends — the
 * actual amount come straight from it.
 */
export async function handleTxidHit(blockchain: string, hit: TxidHit): Promise<{ walletId: number; note: string }> {
  const db = getDb();

  const awaiting = (q: any) => q.where((b: any) =>
    b.where('sends.status', '<', SendStatus.Confirming).orWhereIn('sends.status', [SendStatus.Error, SendStatus.Cancelled]));
  let send = await awaiting(db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('wallets.blockchain', blockchain)
    .where('sends.txid', hit.txid))
    .select('sends.*')
    .first();

  if (!send) {
    send = await awaiting(db('sends')
      .join('wallets', 'sends.wallet_id', 'wallets.id')
      .where('wallets.blockchain', blockchain)
      .whereNotNull('sends.prev_txids')
      .where('sends.prev_txids', 'like', `%${hit.txid}%`))
      .select('sends.*')
      .first();
    if (send) {
      const displaced = [...String(send.prev_txids || '').split(',').filter((h: string) => h && h !== hit.txid), send.txid]
        .filter(Boolean).join(',');
      await db('sends').where('id', send.id).update({ txid: hit.txid, prev_txids: displaced, updated_at: Date.now() });
      logEvent(send.user_id, send.wallet_id, 'tx', hit.txid, `Send #${send.id}: replaced tx won`,
        `pushed replacement ${send.txid} lost the race, adopting the mined hash`);
      send.prev_txids = displaced;
      send.txid = hit.txid;
    }
  }

  if (!send) {
    const twice = await db('sends')
      .join('wallets', 'sends.wallet_id', 'wallets.id')
      .where('wallets.blockchain', blockchain)
      .whereNotNull('sends.prev_txids')
      .where('sends.prev_txids', 'like', `%${hit.txid}%`)
      .whereNot('sends.txid', hit.txid)
      .whereIn('sends.status', [SendStatus.Confirming, SendStatus.Verifying, SendStatus.Confirmed])
      .select('sends.*')
      .first();
    if (twice && !hit.reorg) {
      const msg = `Two transactions of send #${twice.id} confirmed: ${twice.txid} and ${hit.txid} — the payment went out twice`;
      logEvent(twice.user_id, twice.wallet_id, 'tx', hit.txid, `Send #${twice.id}: second transaction confirmed`, msg, true);
      await notifySend(twice, blockchain, 'error', { txid: hit.txid, error: msg });
      changed(twice.wallet_id, 'sends', true);
      return { walletId: twice.wallet_id, note: `send #${twice.id}: second transaction confirmed` };
    }
    logEvent(0, 0, 'tx', hit.txid, `Txid hit ignored (${blockchain})`, 'no send awaiting confirmation');
    return { walletId: 0, note: 'no send awaiting confirmation' };
  }
  if (send.status === SendStatus.Error || send.status === SendStatus.Cancelled) {
    logEvent(send.user_id, send.wallet_id, 'tx', hit.txid, `Send #${send.id}: transaction of a ${send.status === SendStatus.Error ? 'failed' : 'cancelled'} send is in a block`,
      'the network is right — taking it through Confirming', true);
  }

  const parsed = hit.parsed || {};
  const actualFee = typeof parsed.fee === 'string' ? parsed.fee : null;

  let actualAmount: string | null = null;
  if (send.amount === '*' || send.is_sweep) {
    const raw = rawAmountFor(parsed, send.token_contract || '_', send.to_address);
    if (raw) {
      actualAmount = raw;
      if (send.token_contract) {
        const token = await findToken(send.wallet_id, send.token_contract);
        if (token) actualAmount = formatTokenAmount(blockchain, raw, token.decimals);
      }
    }
  }

  await markSendConfirming(send, blockchain, { blockNumber: hit.height, actualFee, actualAmount });

  return { walletId: send.wallet_id, note: `send #${send.id} → Confirming` };
}

// --- Maturity tick ---

/**
 * Advance everything that matures with the chain head rather than with an event.
 * Replaces the block reader's per-batch tail; driven by the chain poller, which
 * already refreshes the head every 5 seconds.
 */
export async function maturityTick(blockchain: string, latestBlock: number): Promise<void> {
  const db = getDb();
  const reqConf = getConfirmations(blockchain);
  const nativeSymbol = getNativeSymbol(blockchain);

  if (!latestBlock) return;
  if (coreBusyFor() > 0) return;

  // 0. Recovery: deposits recorded but never enriched (crash between the two).
  const stale = await db('deposits')
    .where('blockchain', blockchain)
    .where('status', DepositStatus.Recorded)
    .whereBetween('created_at', [Date.now() - ENRICH_GIVEUP_MS, Date.now() - ENRICH_RECOVERY_MS])
    .distinct('txid');
  for (const row of stale) {
    enqueueVerify(() => enrichDeposits(blockchain, (row as any).txid));
  }

  await sweepUnknownDeposits(blockchain);

  // 1. Refresh UI for confirming deposits (count may have advanced)
  const confirmingDeposits = await db('deposits')
    .where('blockchain', blockchain)
    .where('status', DepositStatus.FirstSent)
    .select('wallet_id');
  if (confirmingDeposits.length) {
    const depWallets = new Set(confirmingDeposits.map((d: any) => d.wallet_id));
    for (const wid of depWallets) {
      changed(wid, 'hits');
    }
  }

  // 2. Mature sends: Confirming with enough confirmations → Verifying + verify
  const confirmingSends = await db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('wallets.blockchain', blockchain)
    .where('sends.status', SendStatus.Confirming)
    .select('sends.*');

  if (confirmingSends.length) {
    const toConfirm = confirmingSends.filter((s: any) => latestBlock - s.block_number + 1 >= reqConf);
    if (toConfirm.length) {
      const verifyIds = toConfirm.map((s: any) => s.id);
      await db('sends').whereIn('id', verifyIds).update({ status: SendStatus.Verifying, updated_at: Date.now() });
      for (const s of toConfirm) {
        scheduleVerify('send', s.id, () => verifySendTx(s, blockchain));
      }
    }
    const sendWallets = new Set(confirmingSends.map((s: any) => s.wallet_id));
    for (const wid of sendWallets) {
      changed(wid, 'sends');
    }
  }

  const orphanedSends = await db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('wallets.blockchain', blockchain)
    .where('sends.status', SendStatus.Verifying)
    .select('sends.*');
  for (const s of orphanedSends) {
    if (verificationInFlight('send', s.id)) continue;
    logEvent(s.user_id, s.wallet_id, 'tx', s.txid, `Send #${s.id}: verification lost`, 'checking again', true);
    scheduleVerify('send', s.id, () => verifySendTx(s, blockchain));
  }

  // 3. Mature deposits: FirstSent with block_number<=finalBlock → Maturing + verify
  const finalBlock = latestBlock - reqConf + 1;
  if (finalBlock > 0) {
    const pending = await db('deposits')
      .where('blockchain', blockchain)
      .where('block_number', '<=', finalBlock)
      .where('status', DepositStatus.FirstSent);

    if (pending.length) {
      const ids = pending.map((d: any) => d.id);
      await db('deposits').whereIn('id', ids).update({ status: DepositStatus.Maturing });
      for (const dep of pending) {
        scheduleVerify('deposit', dep.id, () => verifyAndConfirm(dep, blockchain, nativeSymbol));
      }
    }
  }

  const orphanedDeposits = await db('deposits')
    .where('blockchain', blockchain)
    .where('status', DepositStatus.Maturing);
  for (const dep of orphanedDeposits) {
    if (verificationInFlight('deposit', dep.id)) continue;
    logEvent(dep.user_id, dep.wallet_id, 'tx', dep.txid, 'Verify deposit: verification lost', 'checking again', true);
    scheduleVerify('deposit', dep.id, () => verifyAndConfirm(dep, blockchain, nativeSymbol));
  }

  const unreported = await db('deposits')
    .where('blockchain', blockchain)
    .where('status', DepositStatus.Final)
    .whereNull('notified_final_at');
  for (const dep of unreported) {
    if (verificationInFlight('deposit', dep.id)) continue;
    logEvent(dep.user_id, dep.wallet_id, 'tx', dep.txid, 'Deposit final: notification lost', 'sending now', true);
    scheduleVerify('deposit', dep.id, () => finishDeposit(dep, blockchain));
  }
}

async function sweepUnknownDeposits(blockchain: string): Promise<void> {
  const now = Date.now();
  if (now - (lastUnknownSweep.get(blockchain) || 0) < UNKNOWN_RECHECK_INTERVAL) return;
  lastUnknownSweep.set(blockchain, now);

  const rows = await getDb()('deposits')
    .where('blockchain', blockchain)
    .where('status', DepositStatus.Unknown)
    .where('check_attempts', '<', UNKNOWN_MAX_CHECKS)
    .orderBy('id', 'asc')
    .limit(UNKNOWN_BATCH);

  for (const dep of rows) {
    enqueueVerify(() => verifyAndConfirm(dep, blockchain));
  }
}

/**
 * Verify a transaction exists in the network, then send final webhook or mark as unknown/dropped.
 * Exported so the "Check" button route can re-use it.
 */
export async function verifyAndConfirm(dep: any, blockchain: string, nativeSymbol?: string): Promise<void> {
  const db = getDb();
  if (!nativeSymbol) nativeSymbol = getNativeSymbol(blockchain);

  const { verdict, confirmations, error, retryAfter } = await classifyTx(blockchain, dep.txid);

  if (retryAfter) {
    logEvent(dep.user_id, dep.wallet_id, 'tx', dep.txid, 'Verify deposit',
      `${error}, retry in ${Math.ceil(retryAfter / 1000)}s`, true);
    return;
  }

  if (verdict === 'unknown' || verdict === 'mempool') {
    const attempt = (dep.check_attempts || 0) + 1;
    const why = verdict === 'mempool' ? 'back in the mempool' : `unknown: ${error}`;
    logEvent(dep.user_id, dep.wallet_id, 'tx', dep.txid, 'Verify deposit', `${why} (${attempt}/${UNKNOWN_MAX_CHECKS})`, true);
    await db('deposits').where('id', dep.id).update({ status: DepositStatus.Unknown, check_attempts: attempt });
    changed(dep.wallet_id, 'hits', true);
    return;
  }

  if (verdict === 'dropped' || verdict === 'reverted') {
    logEvent(dep.user_id, dep.wallet_id, 'tx', dep.txid, 'Verify deposit', `${verdict} (confirmations=${confirmations})`, true);
    await db('deposits').where('id', dep.id).update({ status: DepositStatus.Dropped });
    changed(dep.wallet_id, 'hits', true);
    return;
  }

  logEvent(dep.user_id, dep.wallet_id, 'tx', dep.txid, 'Verify deposit', 'confirmed');

  const advanced = await db('deposits').where('id', dep.id)
    .whereNot('status', DepositStatus.Final).update({ status: DepositStatus.Final });
  if (advanced) await finishDeposit(dep, blockchain);
  changed(dep.wallet_id, 'hits', true);
  await counters(dep.wallet_id, 'deposits');
}

export async function finishDeposit(dep: any, blockchain: string): Promise<void> {
  const db = getDb();
  const fresh = await db('deposits').where('id', dep.id).first();
  if (!fresh) return;
  if (!fresh.notified_final_at) {
    const wallet = await db('wallets').where('id', fresh.wallet_id).first();
    if (wallet && !(await isOwnFixedSender(fresh.wallet_id, fresh.from_address))) {
      const depAddr = fresh.address_id ? await db('addresses').where('id', fresh.address_id).first() : null;
      await notifyDeposit('deposit.final', { wallet_id: wallet.id, user_id: wallet.user_id, callback_url: depAddr?.callback_url }, blockchain, {
        txid: fresh.txid, from: fresh.from_address, to: fresh.to_address, amount: fresh.amount, fee: fresh.fee,
        token_contract: fresh.token_contract, token_symbol: fresh.token_symbol,
        label: fresh.label, pos: fresh.pos, block_ts: fresh.block_ts, tag: fresh.tag,
      });
    }
    await db('deposits').where('id', fresh.id).update({ notified_final_at: Date.now() });
  }
  await recordDepositFinal(fresh);
}

async function recordDepositFinal(dep: any): Promise<void> {
  const db = getDb();
  try {
    await db('addresses').where('id', dep.address_id).update({
      last_txid: dep.txid,
      last_amount: dep.amount,
      last_token_symbol: dep.token_symbol || null,
      last_deposit_at: dep.block_ts,
    });
    await refreshAfterEvent(dep.wallet_id, dep.address_id,
      { native: !dep.token_contract, tokenContract: dep.token_contract }, 'Balance after deposit');
    await counters(dep.wallet_id, 'addresses');
  } catch (err: any) {
    logEvent(dep.user_id, dep.wallet_id, 'addr', dep.to_address, 'Deposit final', err?.message || String(err), true);
  }
}

/**
 * Schedule or reschedule a forward (native or token) for a temp address.
 * If a pending forward of the same asset already exists — reset execute_after.
 */
async function scheduleForward(
  info: any, toAddress: string, amount: string,
  blockchain: string, nativeSymbol: string,
  token: { id: number; contract: string; symbol: string; decimals: number; minForward: string } | null,
): Promise<void> {
  const db = getDb();

  // Threshold check
  if (token) {
    const minForwardRaw = token.minForward || '0';
    if (minForwardRaw !== '0') {
      try {
        if (BigInt(amount) < BigInt(minForwardRaw)) {
          const human = formatTokenAmount(blockchain, minForwardRaw, token.decimals);
          logEvent(info.user_id, info.wallet_id, 'tx', '', 'Forward skipped', `${formatTokenAmount(blockchain, amount, token.decimals)} ${token.symbol} below min_forward (${human})`);
          return;
        }
      } catch {}
    }
  } else {
    const minForward = parseFloat(info.min_forward_native || '0');
    const amountFloat = parseFloat(amount);
    if (minForward > 0 && amountFloat < minForward) {
      logEvent(info.user_id, info.wallet_id, 'tx', '', 'Forward skipped', `${amount} ${nativeSymbol} below min_forward_native (${info.min_forward_native})`);
      return;
    }
  }

  const delayMs = Math.max(0, (parseFloat(info.forwarding_delay) || 0)) * 60000;
  const executeAfter = Date.now() + delayMs;

  const toAddr = await forwardRecipient(info.addr_forward_address, info.forward_address, info.primary_address_id);
  if (!toAddr) {
    logEvent(info.user_id, info.wallet_id, 'addr', toAddress, 'Forward skipped', 'no forward_address or primary', true);
    return;
  }

  const contractLower = token ? token.contract.toLowerCase() : null;
  const assetLabel = token ? token.symbol : nativeSymbol;

  // Check if a pending forward for this asset already exists on this address
  const existingQuery = db('sends')
    .where('wallet_id', info.wallet_id)
    .where('address_id', info.address_id)
    .where('type', 'forward')
    .where('status', SendStatus.Pending);
  if (contractLower) {
    existingQuery.whereRaw('LOWER(token_contract) = ?', [contractLower]);
  } else {
    existingQuery.whereNull('token_contract');
  }
  const existing = await existingQuery.first();

  if (existing) {
    // Reset timer (new deposit arrived). If forward was parked on a topup
    // (depends_on set) we leave that dependency alone — it will resolve on its own.
    await db('sends').where('id', existing.id).update({ execute_after: executeAfter, updated_at: Date.now() });
    logEvent(info.user_id, info.wallet_id, 'addr', toAddress, 'Forward rescheduled', `send #${existing.id} (${assetLabel}), delay ${info.forwarding_delay || 0}m`);
  } else {
    const id = await insertSigned('sends', {
      user_id: info.user_id,
      wallet_id: info.wallet_id,
      address_id: info.address_id,
      from_address: toAddress,
      to_address: toAddr,
      amount: '*',
      is_sweep: true,
      token_contract: token ? token.contract : null,
      token_symbol: token ? token.symbol : null,
      status: SendStatus.Pending,
      type: 'forward',
      execute_after: executeAfter,
      callback_url: info.addr_callback_url || null,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    logEvent(info.user_id, info.wallet_id, 'addr', toAddress, 'Forward scheduled', `send #${id} (${assetLabel}), to ${toAddr}, delay ${info.forwarding_delay || 0}m`);
  }

  changed(info.wallet_id, 'sends');
  await counters(info.wallet_id, 'sends');
}

/**
 * Report a deposit to the notification channels. The event carries what the
 * cabinet knows, under neutral names; what the recipient sees is decided by
 * the channel's format (`notify/formats/*`), not here.
 */
async function notifyDeposit(
  event: 'deposit.confirmed' | 'deposit.final',
  info: { wallet_id: number; user_id: number; callback_url?: string | null },
  blockchain: string,
  d: {
    txid: string; from: string | null | undefined; to: string; amount: string; fee: string | null | undefined;
    token_contract: string | null; token_symbol: string | null; label: string | null; pos: number; block_ts: number;
    tag?: number | string | null;
  },
): Promise<void> {
  await publish(buildDepositEvent(event, info, blockchain, getNativeSymbol(blockchain), d));
}

/** The deposit event as published — pure, for tests of formats. */
export function buildDepositEvent(
  event: 'deposit.confirmed' | 'deposit.final',
  info: { wallet_id: number; user_id: number; callback_url?: string | null },
  blockchain: string,
  nativeSymbol: string,
  d: {
    txid: string; from: string | null | undefined; to: string; amount: string; fee: string | null | undefined;
    token_contract: string | null; token_symbol: string | null; label: string | null; pos: number; block_ts: number;
    tag?: number | string | null;
  },
): DomainEvent {
  return {
    event, at: Number(d.block_ts), user_id: info.user_id, wallet_id: info.wallet_id,
    blockchain, native_symbol: nativeSymbol,
    callback_url: info.callback_url ?? null,
    txid: d.txid, from: d.from as string | null, to: d.to, amount: d.amount, fee: d.fee as string | null,
    asset: d.token_contract ? { symbol: d.token_symbol || '', contract: d.token_contract } : null,
    label: d.label || '', pos: d.pos,
    tag: d.tag == null ? null : String(d.tag),
  };
}

/**
 * Report a send event. Fields come from the send row; the caller adds only
 * what differs for this event (broadcast txid, actual fee and amount, error).
 * Service sends (forward, fee top-up and return) are marked `service` — formats
 * decide whether their broadcast and first confirmation are worth a message.
 */
export async function notifySend(
  send: any,
  blockchain: string,
  event: DomainEventName,
  over: { txid?: string; fee?: string | null; amount?: string; error?: string } = {},
): Promise<void> {
  await publish(buildSendEvent(send, blockchain, getNativeSymbol(blockchain), event, over, Date.now()));
}

/** The send event as published — pure, for tests of formats. */
export function buildSendEvent(
  send: any,
  blockchain: string,
  nativeSymbol: string,
  event: DomainEventName,
  over: { txid?: string; fee?: string | null; amount?: string; error?: string },
  at: number,
): DomainEvent {
  return {
    event, at, user_id: send.user_id, wallet_id: send.wallet_id,
    blockchain, native_symbol: nativeSymbol,
    callback_url: send.callback_url ?? null,
    send_id: send.id,
    txid: over.txid ?? (send.txid || ''),
    from: send.from_address, to: send.to_address,
    amount: over.amount ?? sendAmountShown(send),
    fee: over.fee !== undefined ? over.fee : (send.fee || ''),
    asset: send.token_contract ? { symbol: send.token_symbol || '', contract: send.token_contract } : null,
    label: send.label || '',
    tag: send.dest_tag != null ? String(send.dest_tag) : (send.comment || null),
    service: isServiceSend(send.type),
    error: over.error,
  };
}

/**
 * Transition a send to Confirming. Runs all side effects of the natural
 * Sent/Mempool→Confirming step: unblock dependents, send `wh_send_1conf`,
 * notify UI. Called from `handleTxidHit` (when the watchlist reports the tx in a
 * block) and from `verifySendTx` (when manual verify catches a tx that already
 * confirmed in the network but cabinet never saw the Confirming stage).
 *
 * The status guard makes it idempotent: the service may deliver the same txid
 * hit twice (reorg re-scan, or its enqueue/ack race), and a second call must not
 * re-fire the webhook or re-unblock dependents.
 */
export async function markSendConfirming(
  send: any,
  blockchain: string,
  opts: { blockNumber?: number | null; actualFee?: string | null; actualAmount?: string | null } = {},
): Promise<void> {
  const db = getDb();
  const now = Date.now();

  const upd: any = { status: SendStatus.Confirming, error: null, updated_at: now };
  if (opts.blockNumber != null) upd.block_number = opts.blockNumber;
  if (opts.actualFee) upd.fee = opts.actualFee;
  if (opts.actualAmount) upd.effective_amount = opts.actualAmount;

  const advanced = await db('sends').where('id', send.id)
    .where((q) => q.where('status', '<', SendStatus.Confirming).orWhereIn('status', [SendStatus.Error, SendStatus.Cancelled]))
    .update(upd);
  if (!advanced) return;

  await db('sends').where('depends_on', send.id).update({ depends_on: null });

  logEvent(
    send.user_id, send.wallet_id, 'tx', send.txid,
    `Send #${send.id} → Confirming`,
    opts.blockNumber != null ? `block ${opts.blockNumber}` : 'block unknown',
  );

  // For service sends the format decides whether this is worth a message
  // (the ccapi IPN stays silent until the final confirmation).
  await notifySend(send, blockchain, 'send.confirmed', {
    amount: opts.actualAmount || sendAmountShown(send),
    fee: (opts.actualFee || send.fee) || '',
  });

  changed(send.wallet_id, 'sends');
}

/**
 * Transition a send to Confirmed. Runs final-stage side effects: mark DB,
 * fire `wh_send_final` / `wh_forward_final`, re-read the sender's balance,
 * notify UI + badge.
 */
export async function markSendConfirmed(send: any, blockchain: string): Promise<void> {
  const db = getDb();
  const advanced = await db('sends').where('id', send.id).whereNot('status', SendStatus.Confirmed)
    .update({ status: SendStatus.Confirmed, error: null, updated_at: Date.now() });
  if (!advanced) return;

  if (!SEND_EVENT[send.type]?.silent) {
    await notifySend(send, blockchain, SEND_EVENT[send.type]?.event || 'send.final');
  }

  await refreshAfterEvent(send.wallet_id, send.address_id,
    { native: true, tokenContract: send.token_contract }, 'Balance after send');
  await refreshSpent(send, 'Balance after send');

  changed(send.wallet_id, 'sends', true);
  await counters(send.wallet_id, 'sends');
}

/**
 * Fetch tx info with 2 attempts. Returns verdict + full details (block + fee).
 */
type TxVerdict = 'unknown' | 'dropped' | 'reverted' | 'mempool' | 'confirmed';

const NOT_FOUND_ATTEMPTS = 3;

export async function classifyTx(blockchain: string, txid: string): Promise<{
  verdict: TxVerdict;
  confirmations: number | null;
  blockNumber: number | null;
  fee: string | null;
  error: string;
  retryAfter: number;
}> {
  let info: CoreTx | null = null;
  let lastError = '';
  let errors = 0;
  let retryAfter = 0;

  for (let attempt = 0; attempt < NOT_FOUND_ATTEMPTS; attempt++) {
    if (attempt) await sleep(1000);
    try {
      info = await coreGetTx(blockchain, txid);
      if (info.confirmations !== -2) break;
    } catch (err: any) {
      if (err instanceof CoreBusyError) {
        retryAfter = err.retryAfter;
        lastError = err.message;
        break;
      }
      lastError = err?.message || String(err);
      errors++;
    }
  }

  if (retryAfter) return { verdict: 'unknown', confirmations: null, blockNumber: null, fee: null, error: lastError, retryAfter };
  if (info === null) return { verdict: 'unknown', confirmations: null, blockNumber: null, fee: null, error: lastError, retryAfter: 0 };
  const { confirmations, blockNumber, fee } = info;
  if (confirmations === -2) {
    if (errors) return { verdict: 'unknown', confirmations, blockNumber, fee, error: lastError || 'not found on some nodes', retryAfter: 0 };
    return { verdict: 'dropped', confirmations, blockNumber, fee, error: '', retryAfter: 0 };
  }
  if (confirmations === -1) return { verdict: 'reverted', confirmations, blockNumber, fee, error: '', retryAfter: 0 };
  if (confirmations === 0) return { verdict: 'mempool', confirmations, blockNumber, fee, error: '', retryAfter: 0 };
  return { verdict: 'confirmed', confirmations, blockNumber, fee, error: '', retryAfter: 0 };
}

/**
 * Verify a send transaction in the network before marking as confirmed.
 * Called from `maturityTick` after N confirmations (send already Confirming/Verifying)
 * and from manual verify (send may still be in flight). For the manual case, if
 * the tx is already confirmed, we bridge the Confirming stage via
 * `markSendConfirming` so dependents get unblocked and `wh_send_1conf` is sent.
 * A watchlist hit arriving concurrently is harmless — `markSendConfirming` only
 * advances a send whose status is still below Confirming.
 */
export async function verifySendTx(send: any, blockchain: string): Promise<void> {
  const db = getDb();
  const now = Date.now();
  const fresh = await db('sends').where('id', send.id).first();
  if (!fresh) return;
  send = { ...send, ...fresh };
  let { verdict, confirmations, blockNumber, fee, error, retryAfter } = await classifyTx(blockchain, send.txid);

  if (verdict === 'dropped' && send.prev_txids) {
    const previous = String(send.prev_txids).split(',').filter(Boolean);
    for (const oldTxid of previous) {
      const alt = await classifyTx(blockchain, oldTxid);
      if (alt.retryAfter || alt.verdict === 'unknown' || alt.verdict === 'dropped') continue;

      const displaced = [...previous.filter((h) => h !== oldTxid), send.txid].filter(Boolean).join(',');
      await db('sends').where('id', send.id).update({ txid: oldTxid, prev_txids: displaced, updated_at: now });
      logEvent(send.user_id, send.wallet_id, 'tx', oldTxid, `Send #${send.id}: replaced tx won`,
        `${send.txid} is gone, ${oldTxid} is ${alt.verdict}`);
      send.txid = oldTxid;
      send.prev_txids = displaced;
      ({ verdict, confirmations, blockNumber, fee, error, retryAfter } = alt);
      break;
    }
  }

  if (retryAfter) {
    logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Verify send',
      `${error}, retry in ${Math.ceil(retryAfter / 1000)}s`, true);
    if (send.status === SendStatus.Verifying) {
      await db('sends').where('id', send.id).where('status', SendStatus.Verifying)
        .update({ status: SendStatus.Confirming, updated_at: now });
    }
    return;
  }

  if (verdict === 'unknown') {
    const attempt = (send.check_attempts || 0) + 1;
    const reason = error || 'fetch failed';
    if (send.block_number && attempt < UNKNOWN_MAX_CHECKS) {
      logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Verify send',
        `unknown: ${reason} (${attempt}/${UNKNOWN_MAX_CHECKS})`, true);
      await db('sends').where('id', send.id).update({ status: SendStatus.Confirming, check_attempts: attempt, updated_at: now });
    } else {
      logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Verify send', `unknown: ${reason}`, true);
      await db('sends').where('id', send.id).update({
        status: SendStatus.Unknown,
        error: send.block_number ? `Not verified after ${UNKNOWN_MAX_CHECKS} checks` : null,
        updated_at: now,
      });
    }
  } else if (verdict === 'mempool') {
    logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Verify send', 'still in mempool');
    if (send.status === SendStatus.Verifying) {
      await db('sends').where('id', send.id).where('status', SendStatus.Verifying)
        .update({ status: SendStatus.Confirming, updated_at: now });
    }
  } else if (verdict === 'dropped' || verdict === 'reverted') {
    const errorMsg = verdict === 'reverted' ? 'Transaction reverted' : 'Transaction dropped or not found';
    logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Verify send', `${verdict} (confirmations=${confirmations})`, true);
    await db('sends').where('id', send.id).update({ status: SendStatus.Error, error: errorMsg, updated_at: now });
    if (!SEND_EVENT[send.type]?.silent) await notifySend(send, blockchain, 'error', { error: errorMsg });
    await refreshAfterEvent(send.wallet_id, send.address_id,
      { native: true, tokenContract: send.token_contract }, 'Balance after failed send');
    await refreshSpent(send, 'Balance after failed send');
  } else {
    // confirmed — bridge Confirming if it was skipped (manual verify path)
    if (sendAwaitsBlock(send.status)) {
      await markSendConfirming(send, blockchain, { blockNumber, actualFee: fee });
    }
    logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Verify send', 'confirmed');
    await markSendConfirmed(send, blockchain);
    return;
  }

  changed(send.wallet_id, 'sends', true);
  await counters(send.wallet_id, 'sends');
}

// --- Verification scheduler: fire-and-forget, staggered by VERIFY_STAGGER ---
// Successive enqueueVerify calls are launched at least VERIFY_STAGGER ms apart
// to spread Core requests. No in-flight cap and no awaiting completion — each
// fn runs on its own. Errors swallowed (callers log internally where needed).
const VERIFY_STAGGER = 200;
let nextFireAt = 0;

export function enqueueVerify(fn: () => Promise<void>) {
  const now = Date.now();
  const fireAt = Math.max(now + coreBusyFor(), nextFireAt);
  nextFireAt = fireAt + VERIFY_STAGGER;
  setTimeout(() => { fn().catch(() => {}); }, fireAt - now);
}

const inFlight = new Set<string>();

export function verificationInFlight(kind: 'send' | 'deposit', id: number): boolean {
  return inFlight.has(`${kind}:${id}`);
}

export function scheduleVerify(kind: 'send' | 'deposit', id: number, fn: () => Promise<void>): boolean {
  const key = `${kind}:${id}`;
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  enqueueVerify(() => fn().finally(() => { inFlight.delete(key); }));
  return true;
}
