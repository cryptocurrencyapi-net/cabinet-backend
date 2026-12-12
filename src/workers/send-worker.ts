import { getDb } from '../db/connection.js';
import { changed, countersLater } from '../events/bus.js';
import { getNativeSymbol, derivePrivateKey, signHashes, getAddressPublicKey } from '../wallets/service.js';
import {
  corePrepareTransaction, coreSendPreparedTransaction, coreGetTx, coreBusyFor, CoreBusyError, CoreApiError, coreSpeedUpTransaction,
  coreDelegate, coreUndelegate, coreGetDelegation, isRetryableNotSent, shortfallFromRefusal, explainRefusal,
  type PreparedSignatures,
} from '../shared/core-api.js';
import { notifySend, verifySendTx, enqueueVerify, markSendConfirming } from './tx-processor.js';
import { applyNativeBalance, refreshAddresses, refreshBalance, sumDecimalStrings } from '../wallets/balance.js';
import { rentEnergy, isTransientEnergyError, BELOW_MINIMUM_ORDER } from '../shared/energy.js';
import { delegatableSun, trxToSun, sunToTrx, SUN } from '../shared/stake.js';
import { getHookUrl } from './watch-worker.js';
import { watchTxid } from '../shared/watch-api.js';
import { decrypt } from '../shared/crypto.js';
import { config } from '../config.js';
import { logEvent } from '../shared/wallet-log.js';
import { countPendingSends, insertSigned, verifyRow, findToken, findAddress } from '../shared/db-helpers.js';
import { getBlockchain, normalizeAddress, type FeeTopupStep, type TxFees } from '../shared/blockchains.js';
import { formatUnits, parseUnits } from '../shared/units.js';
import { SendStatus, SEND_IN_FLIGHT, SEND_BROADCAST, sendNotYetInBlock } from '../shared/status.js';

const POLL_INTERVAL = 5000;
const CHECK_WINDOW_MS = 30000;
const CHECK_BATCH = 20;
const CANDIDATE_BATCH = 20;

export function isSweepSend(send: any): boolean {
  return send?.amount === '*' || !!send?.is_sweep;
}

const GROUP_SUB: Record<string, number> = {
  'fee-topup': 1, 'energy-rent': 1, 'energy-delegate': 1, 'fee-return': 2, 'energy-reclaim': 2,
};
function groupKey(parentId: number, type: string): string {
  return String(parentId).padStart(10, '0') + '-' + (GROUP_SUB[type] ?? 0);
}

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let lastMempoolCheck = 0;

/** Per-send lock: prevents concurrent verify on the same send */
const verifyingIds = new Set<number>();

const heldLogged = new Set<string>();

function addressKey(blockchain: string, address: string): string {
  return `${blockchain}:${String(address || '').toLowerCase()}`;
}

async function heldAddresses(): Promise<Set<string>> {
  const db = getDb();
  const rows = await db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .whereIn('sends.status', SEND_IN_FLIGHT)
    .select('wallets.blockchain as blockchain', 'sends.from_address as from_address');

  const counts = new Map<string, number>();
  for (const r of rows as any[]) {
    const key = addressKey(r.blockchain, r.from_address);
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const held = new Set<string>();
  for (const [key, count] of counts) {
    const blockchain = key.slice(0, key.indexOf(':'));
    let limit: number | undefined;
    try { limit = getBlockchain(blockchain).config.mempoolLimit; } catch { limit = undefined; }
    if (limit && count >= limit) held.add(key);
  }
  for (const key of [...heldLogged]) if (!held.has(key)) heldLogged.delete(key);
  return held;
}

/** Notify wallet: reload table + update badge (always forced — status transitions are important) */
function notifySends(walletId: number): void {
  changed(walletId, 'sends', true);
  countersLater(walletId, 'sends');
}

/**
 * Cancel everything queued behind a send that will never run.
 *
 * A dependent left Pending waits on a parent that is dead: it shows as
 * "Waiting" forever and keeps the pending badge lit with work nobody is doing.
 * Walks the whole chain, because a dependent can have dependents of its own
 * (topup → forward → fee-return), and re-checks the status on write so a send
 * the worker has already claimed is left alone.
 */
export async function cancelPendingDependents(
  walletId: number,
  rootId: number,
  reason: (parentId: number) => string,
): Promise<number[]> {
  const db = getDb();
  const cancelled: number[] = [];
  const chain = [rootId];
  for (let i = 0; i < chain.length; i++) {
    const parent = chain[i];
    const children = await db('sends')
      .where('wallet_id', walletId).where('depends_on', parent).where('status', SendStatus.Pending).select('id', 'type');
    for (const child of children as any[]) {
      if (child.type === 'energy-reclaim') {
        await db('sends').where('id', child.id).where('status', SendStatus.Pending)
          .update({ depends_on: null, updated_at: Date.now() });
        continue;
      }
      const ok = await db('sends').where('id', child.id).where('status', SendStatus.Pending).update({
        status: SendStatus.Cancelled, error: reason(parent), depends_on: null, updated_at: Date.now(),
      });
      if (ok) { cancelled.push(child.id); chain.push(child.id); }
    }
  }
  return cancelled;
}

/** Reason text for a dependent cancelled because its parent failed. */
const parentFailed = (parentId: number) => `cancelled: parent send #${parentId} failed`;

function subscribeSendTxid(send: any, blockchain: string, txid: string): void {
  (async () => {
    await watchTxid(blockchain, txid, await getHookUrl());
  })().catch((err: any) => {
    logEvent(send.user_id, send.wallet_id, 'tx', txid, `Watch txid failed: ${blockchain}`, err?.message || String(err), true);
  });
}

export async function startSendWorker() {
  try {
    await recoverInterruptedSends();
  } catch (err: any) {
    console.error(`send worker: recovery of interrupted sends failed: ${err?.message || err}`);
  }
  timer = setInterval(tick, POLL_INTERVAL);
}

/** What a send is told when a restart caught it between being claimed and the hash on its row. */
const INTERRUPTED_SEND_ERROR = 'Interrupted by a restart while sending: the transaction may have reached the network. '
  + 'Check whether the recipient received it before retrying';
/** ...and when the signatures left and no answer came back. */
const NO_ANSWER_ERROR = 'No answer after the signatures were sent: the transaction may have reached the network. '
  + 'Check whether the recipient received it before retrying';

/**
 * After the signatures left: did the service say what became of the transaction? A coded refusal is
 * its answer, nothing was sent. No answer at all (a timeout, a broken connection, a proxy's error
 * page) or the service's own breakdown (`internal_error`) is not one: the transaction may be out.
 * Nor is `broadcast_unknown` that came without the hash to look it up by: it says the transaction
 * may be out, in so many words.
 */
function outcomeUnknown(err: unknown): boolean {
  if (err instanceof CoreBusyError) return false; // not executed, the service says so
  return !(err instanceof CoreApiError) || err.code === 'internal_error' || err.code === 'broadcast_unknown';
}

/**
 * Recovery after a crash. A send in `Sending` is between "claimed" and the hash on its row: the
 * process died somewhere in the middle, and only the network knows whether the transaction left.
 * Back to Pending would build and send a second one. `Error` would say it failed, which nobody
 * knows either, and invite a retry. So it becomes `Unknown` with the reason: a person checks the
 * recipient address for the transfer, then retries or cancels. Dependent sends keep waiting.
 */
async function recoverInterruptedSends(): Promise<void> {
  const db = getDb();
  const stuck = await db('sends').where('status', SendStatus.Sending)
    .select('id', 'user_id', 'wallet_id', 'from_address') as any[];
  if (!stuck.length) return;
  await db('sends').whereIn('id', stuck.map((s) => s.id)).where('status', SendStatus.Sending)
    .update({ status: SendStatus.Unknown, error: INTERRUPTED_SEND_ERROR, updated_at: Date.now() });
  for (const s of stuck) {
    logEvent(s.user_id, s.wallet_id, 'addr', s.from_address, `Send #${s.id} interrupted by a restart`, INTERRUPTED_SEND_ERROR, true);
    notifySends(s.wallet_id);
  }
}

export function stopSendWorker() {
  if (timer) { clearInterval(timer); timer = null; }
}

const IDLE_RELOAD_INTERVAL = 60000;

async function tick() {
  if (busy) return;
  busy = true;
  try {
    await processPending();
    await checkSentTxs();
    await refreshStuckTables();
    await reclaimHungDelegations();
  } catch (err: any) {
    logEvent(0, 0, 'other', '', 'Send worker tick error', err?.message || String(err), true);
  } finally {
    busy = false;
  }
}

async function refreshStuckTables(): Promise<void> {
  const now = Date.now();
  if (now - lastMempoolCheck < IDLE_RELOAD_INTERVAL) return;
  lastMempoolCheck = now;

  const db = getDb();
  const rows = await db('sends').whereIn('status', SEND_BROADCAST).distinct('wallet_id');
  for (const row of rows as any[]) changed(row.wallet_id, 'sends');
}

export async function processPending(): Promise<void> {
  const db = getDb();

  const now = Date.now();
  const ready = () => db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('sends.status', SendStatus.Pending)
    .whereNull('sends.depends_on')
    .where(function () {
      this.whereNull('sends.execute_after').orWhere('sends.execute_after', '<=', now);
    }) as any;
  const heads = await ready()
    .groupBy('wallets.blockchain', db.raw('LOWER(sends.from_address)'))
    .select(db.raw('MIN(sends.id) as id'), 'wallets.blockchain as blockchain', db.raw('LOWER(sends.from_address) as from_address'))
    .orderBy('id', 'asc') as any[];
  if (!heads.length) return;

  const held = await heldAddresses();
  const ids: number[] = [];
  let free = 0;
  for (const h of heads) {
    const key = addressKey(h.blockchain, h.from_address);
    if (held.has(key)) {
      if (!heldLogged.has(key)) ids.push(h.id);
    } else if (free < CANDIDATE_BATCH) {
      free += 1;
      ids.push(h.id);
    }
  }
  if (!ids.length) return;

  const candidates = await db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .whereIn('sends.id', ids)
    .orderBy('sends.id', 'asc')
    .select('sends.*', 'wallets.blockchain as blockchain');
  for (const c of candidates as any[]) {
    const key = addressKey(c.blockchain, c.from_address);
    if (held.has(key)) {
      heldLogged.add(key);
      const limit = getBlockchain(c.blockchain).config.mempoolLimit;
      logEvent(c.user_id, c.wallet_id, 'addr', c.from_address,
        `Send #${c.id} held`,
        `${limit} unconfirmed already in mempool from this address — waiting for them to clear`);
      notifySends(c.wallet_id);
      continue;
    }
    await processSend(c);
  }
}

function isDustSweep(send: any): boolean {
  return send.type === 'fee-return' || (send.type === 'forward' && !send.token_contract && isSweepSend(send));
}

async function cancelDustSweep(send: any, detail: string): Promise<void> {
  await getDb()('sends').where('id', send.id).update({
    status: SendStatus.Cancelled,
    error: `cancelled: leftover below fee (${detail})`,
    updated_at: Date.now(),
  });
  logEvent(send.user_id, send.wallet_id, 'addr', send.from_address,
    `${send.type === 'forward' ? 'Forward' : 'Fee return'} #${send.id} cancelled`, `dust: ${detail}`);
  notifySends(send.wallet_id);
}

async function failSend(send: any, blockchain: string, errorMsg: string, logText: string): Promise<void> {
  logEvent(send.user_id, send.wallet_id, 'addr', send.from_address, logText, errorMsg, true);
  await getDb()('sends').where('id', send.id).update({ status: SendStatus.Error, error: errorMsg, updated_at: Date.now() });
  await cancelPendingDependents(send.wallet_id, send.id, parentFailed);
  notifySends(send.wallet_id);
  await notifySend(send, blockchain, 'error', { error: errorMsg }).catch(() => {});
}

async function processSend(send: any): Promise<void> {
  const db = getDb();
  const blockchain: string = send.blockchain;

  if (!verifyRow('sends', send)) {
    await failSend(send, blockchain, 'Invalid signature', `Send #${send.id} rejected`);
    return;
  }

  const claimed = await db('sends').where('id', send.id).where('status', SendStatus.Pending)
    .update({ status: SendStatus.Sending, updated_at: Date.now() });
  if (!claimed) return;
  notifySends(send.wallet_id);

  const stakeStep = send.type === 'energy-delegate' || send.type === 'energy-reclaim';
  let sendDesc = `${send.amount} ${send.token_symbol || getNativeSymbol(blockchain)}${stakeStep ? ' stake' : ''}`
    + (send.dest_tag != null ? ` (tag ${send.dest_tag})` : '');
  let broadcasting = false;
  let sentTxid: string | null = null;

  try {
    const wallet = await db('wallets').where('id', send.wallet_id).first();
    if (!wallet) throw new Error('Wallet not found');

    if (send.type === 'energy-rent') {
      await processEnergyRent(send, wallet);
      return;
    }

    const addr = await db('addresses').where('id', send.address_id).first();
    if (!addr) throw new Error('Address not found');

    const privateKey = privateKeyOf(addr, wallet, blockchain);
    const adapterCfg = getBlockchain(blockchain).config;

    const pool = send.spend_temporary && adapterCfg.utxo ? await spendingPool(send, wallet) : null;

    const feePayer = !stakeStep && isTokenTransfer(send) && getBlockchain(blockchain).config.feePayer
      ? await feeSourceFor(wallet, addr)
      : null;

    let prepRes: any;
    let refused = false;
    try {
      prepRes = stakeStep
        ? await prepareStakeStep(send, blockchain)
        : await corePrepareTransaction(blockchain, await buildPrepareBody(send, wallet, feePayer?.address, pool));
    } catch (err) {
      if (isDustSweep(send) && err instanceof CoreApiError && err.code === 'insufficient_funds') {
        await cancelDustSweep(send, err.message);
        return;
      }
      const shortfall = send.token_contract && !stakeStep ? shortfallFromRefusal(err) : null;
      if (!shortfall) throw err;
      prepRes = shortfall;
      refused = true;
    }
    if (!prepRes) return;

    if (!stakeStep && needsFeeTopup(prepRes)) {
      // Sweeping the leftover is best-effort — if by the time it wakes up there's
      // nothing worth sweeping, silently cancel instead of raising an error webhook.
      if (isDustSweep(send)) {
        await cancelDustSweep(send, describeDeficit(prepRes));
        return;
      }

      const feeSource = await feeSourceFor(wallet, addr);
      const topupEligible = isTokenTransfer(send);
      let planError = '';
      let proceed = false;
      if (topupEligible) {
        const outcome = await createTopupChain(send, wallet, prepRes, feeSource);
        if (outcome.terminalId) {
          await db('sends').where('id', send.id).update({
            status: SendStatus.Pending,
            depends_on: outcome.terminalId,
            used_topup: true,
            error: null,
            updated_at: Date.now(),
          });
          logEvent(send.user_id, send.wallet_id, 'addr', send.from_address,
            `Send #${send.id} parked for fee topup`,
            `terminal send #${outcome.terminalId}, deficit ${describeDeficit(prepRes)}`);
          notifySends(send.wallet_id);
          return;
        }
        planError = outcome.error || '';
        proceed = !!outcome.proceed;
      }

      if (!proceed || refused) {
        await failSend(send, blockchain,
          `Insufficient balance: deficit ${describeDeficit(prepRes)}${planError ? ` — ${planError}` : ''}`,
          `Prepare send #${send.id}: ${sendDesc}`);
        return;
      }
    }

    logEvent(send.user_id, send.wallet_id, 'addr', send.from_address, `Prepare send #${send.id}: ${sendDesc}`,
      `prepared_id=${prepRes.prepared_id}${feePayer ? `, fee paid by ${feePayer.address}` : ''}`
        + (pool ? `, from ${describePool(pool)}` : '')
        + (prepRes.fee_calculation?.fee_rate != null ? `, fee rate ${prepRes.fee_calculation.fee_rate}` : ''));

    if (prepRes.from_balance && !pool) {
      await applyNativeBalance(send.wallet_id, send.address_id, String(prepRes.from_balance));
    }
    if (feePayer && prepRes.fee_payer_balance) {
      await applyNativeBalance(send.wallet_id, feePayer.id, String(prepRes.fee_payer_balance));
    }

    const preparedId = prepRes.prepared_id;
    const hashes = prepRes.hashes as Record<string, string | string[]>;
    const fee = prepRes.effective_fee || null;
    const effectiveAmount = prepRes.effective_amount ? String(prepRes.effective_amount) : null;

    const rejected = getBlockchain(blockchain).checkPrepared?.(prepRes);
    if (rejected) {
      await failSend(send, blockchain, rejected, `Send #${send.id} not broadcast: ${sendDesc}`);
      return;
    }

    const signers = [addr, ...(feePayer ? [feePayer] : []), ...(pool ? [...pool.from, ...pool.additional] : [])];
    const signatures = signPrepared(blockchain, hashes, privateKey, signerKeyLookup(signers, wallet, blockchain));

    broadcasting = true;
    const broadcast = await coreSendPreparedTransaction(blockchain, preparedId, signatures);
    const txHash = broadcast.txid;
    sentTxid = txHash;

    logEvent(send.user_id, send.wallet_id, 'tx', txHash, `Broadcast send #${send.id}: ${sendDesc}`,
      broadcast.unknown ? 'outcome unknown (some nodes did not answer) — checking the network' : 'OK',
      broadcast.unknown);

    const now = Date.now();
    const sentUpdate: any = { status: SendStatus.Sent, txid: txHash, fee, broadcast_at: now, updated_at: now };
    if (effectiveAmount) sentUpdate.effective_amount = effectiveAmount;

    const adapter = getBlockchain(blockchain);
    if (adapter.readTxParams) {
      const { nonce, fees } = adapter.readTxParams(prepRes);
      if (nonce != null) sentUpdate.nonce = nonce;
      if (fees) {
        sentUpdate.gas_price = fees.maxFee;
        sentUpdate.priority_fee = fees.priorityFee;
      }
    }
    const spent = adapterCfg.utxo ? spentAddresses(prepRes, send.from_address) : [];
    if (spent.length) sentUpdate.spent_addresses = JSON.stringify(spent);
    await db('sends').where('id', send.id).update(sentUpdate);
    notifySends(send.wallet_id);
    if (spent.length) refreshAddresses(send.wallet_id, spent, 'Balance after broadcast').catch(() => {});

    // Ask the service to tell us when this tx lands. One-shot — it unsubscribes
    // itself after the hit, and the 24h TTL only matters if the tx never appears.
    subscribeSendTxid(send, blockchain, txHash);

    if (send.type === 'energy-delegate') await scheduleReclaim(send);

    // Service sends (forward, fee top-up and return) are reported too, marked
    // `service`; the format decides whether a broadcast of one is worth a message.
    await notifySend(send, blockchain, 'send.pending', { txid: txHash, fee: fee || '' });

    if (send.type === 'forward' && send.token_contract && !send.used_topup && !feePayer) {
      if (!wallet.auto_return_fee) {
        logEvent(send.user_id, send.wallet_id, 'addr', send.from_address,
          `Fee return skipped for forward #${send.id}`,
          'auto_return_fee disabled in wallet settings');
      } else {
        await scheduleFeeReturn(send, wallet);
      }
    }

  } catch (err: any) {
    const msg = explainRefusal(err) || err?.message || String(err);

    // The broadcast is done and a step after it failed. The transaction is in the network, so the
    // send has not failed; its row gets the hash if it has not got it yet.
    if (sentTxid) {
      await db('sends').where('id', send.id).where('status', SendStatus.Sending)
        .update({ status: SendStatus.Sent, txid: sentTxid, broadcast_at: Date.now(), updated_at: Date.now() });
      logEvent(send.user_id, send.wallet_id, 'tx', sentTxid, `Send #${send.id} is broadcast, a step after it failed`, msg, true);
      notifySends(send.wallet_id);
      return;
    }

    const inputsTaken = err instanceof CoreApiError && err.code === 'inputs_conflict';
    if (err instanceof CoreBusyError || isRetryableNotSent(err) || inputsTaken) {
      const wait = err instanceof CoreBusyError ? err.retryAfter : NOT_SENT_RETRY_MS;
      const fresh = await db('sends').where('id', send.id).first();
      if (fresh && !fresh.txid) {
        await db('sends').where('id', send.id).update({
          status: SendStatus.Pending, execute_after: Date.now() + wait, updated_at: Date.now(),
        });
        logEvent(send.user_id, send.wallet_id, 'addr', send.from_address,
          `Send #${send.id} postponed: ${sendDesc}`, `${msg}, retry in ${Math.ceil(wait / 1000)}s`);
        notifySends(send.wallet_id);
        return;
      }
    }

    // The signatures left and the service did not say what became of them. `Error` would say the
    // send failed and invite a retry that pays twice. It becomes Unknown: nothing is cancelled, no
    // failure is reported; a person checks the recipient address for the transfer, then retries or cancels.
    if (broadcasting && outcomeUnknown(err)) {
      await db('sends').where('id', send.id).where('status', SendStatus.Sending)
        .update({ status: SendStatus.Unknown, error: `${NO_ANSWER_ERROR} (${msg})`.slice(0, 500), updated_at: Date.now() });
      logEvent(send.user_id, send.wallet_id, 'addr', send.from_address, `Broadcast outcome unknown #${send.id}: ${sendDesc}`, msg, true);
      notifySends(send.wallet_id);
      return;
    }

    await failSend(send, blockchain, msg, `${broadcasting ? 'Broadcast' : 'Prepare'} failed #${send.id}: ${sendDesc}`);
  }
}

const NOT_SENT_RETRY_MS = 15_000;

const ENERGY_RETRY_MS = 60_000;
const ENERGY_PENDING_MS = 20_000;
const ENERGY_MAX_ORDERS = 5;

async function countQueuedTokenSends(walletId: number, address: string): Promise<number> {
  const row = await getDb()('sends')
    .where('wallet_id', walletId)
    .where('from_address', address)
    .whereNotNull('token_contract')
    .whereIn('status', [SendStatus.Pending, SendStatus.Sending])
    .count({ c: '*' })
    .first() as any;
  return Number(row?.c || 0);
}

async function postponeStep(send: any, note: string, delay: number): Promise<void> {
  const now = Date.now();
  await getDb()('sends').where('id', send.id).update({
    status: SendStatus.Pending, execute_after: now + delay, error: note, updated_at: now,
  });
  if (note !== send.error) {
    const label = send.type === 'energy-reclaim' ? 'Energy reclaim' : 'Energy rent';
    logEvent(send.user_id, send.wallet_id, 'addr', send.to_address,
      `${label} #${send.id} postponed`, `${note}, retry in ${Math.round(delay / 1000)}s`);
  }
  notifySends(send.wallet_id);
}

async function processEnergyRent(send: any, wallet: any): Promise<void> {
  const db = getDb();

  const needed = parseInt(send.amount, 10);
  if (!isFinite(needed) || needed <= 0) throw new Error(`bad energy amount: ${send.amount}`);
  const queued = await countQueuedTokenSends(send.wallet_id, send.to_address);
  const minForOne = Math.ceil(needed / Math.max(1, queued));

  const attempt = send.check_attempts || 0;
  const ref = attempt ? `send-${send.id}-${attempt}` : `send-${send.id}`;

  let result;
  try {
    result = await rentEnergy(wallet.blockchain, send.to_address, needed, minForOne, ref);
  } catch (err: any) {
    if (isTransientEnergyError(err) && !(err instanceof CoreBusyError)) {
      await postponeStep(send, err.message, ENERGY_RETRY_MS);
      return;
    }
    if (err instanceof CoreApiError && err.code === BELOW_MINIMUM_ORDER) {
      await releaseStep(send, `${err.message}, replanning`);
      return;
    }
    throw err;
  }

  const { order, energy } = result;
  const now = Date.now();
  if (order.status === 'active') {
    await db('sends').where('id', send.id).update({
      status: SendStatus.Confirmed,
      amount: String(energy),
      effective_amount: String(order.filled_energy ?? energy),
      fee: order.cost != null ? String(order.cost) : null,
      txid: order.txid || null,
      error: null,
      broadcast_at: now,
      updated_at: now,
    });
    await db('sends').where('depends_on', send.id).update({ depends_on: null });
    logEvent(send.user_id, send.wallet_id, 'addr', send.to_address,
      `Energy rented for send #${send.id}`,
      `order #${order.id}: ${energy} energy for ${queued} queued send(s), ${order.cost} credits`
        + (order.expires_at ? `, until ${new Date(order.expires_at * 1000).toISOString()}` : ''));
    notifySends(send.wallet_id);
    if (order.txid) fillRentBlock(send, wallet.blockchain, order.txid).catch(() => {});
    return;
  }
  if (order.status === 'pending') {
    await postponeStep(send, `energy order #${order.id} pending`, ENERGY_PENDING_MS);
    return;
  }
  if (order.status === 'failed') {
    if (attempt + 1 >= ENERGY_MAX_ORDERS) {
      throw new Error(`energy order #${order.id} failed, ${ENERGY_MAX_ORDERS} orders tried`);
    }
    await db('sends').where('id', send.id).update({ check_attempts: attempt + 1 });
    await postponeStep(send,
      `energy order #${order.id} failed (${order.refunded ?? 0} credits refunded), reordering`, ENERGY_RETRY_MS);
    return;
  }
  await db('sends').where('id', send.id).update({ check_attempts: attempt + 1 });
  throw new Error(`energy order #${order.id} stuck at the supplier (${order.cost} credits charged) — retry later`);
}

const RENT_BLOCK_READS = 3;
const RENT_BLOCK_PAUSE_MS = 5_000;

export async function fillRentBlock(
  send: { id: number; wallet_id: number }, blockchain: string, txid: string, pauseMs = RENT_BLOCK_PAUSE_MS,
): Promise<void> {
  for (let i = 0; i < RENT_BLOCK_READS; i++) {
    if (i) await new Promise((r) => setTimeout(r, pauseMs));
    const block = await coreGetTx(blockchain, txid).then((t) => t.blockNumber, () => null);
    if (block != null) {
      await getDb()('sends').where('id', send.id).update({ block_number: block });
      notifySends(send.wallet_id);
      return;
    }
  }
}

const RECLAIM_RETRY_MS = 60_000;

async function prepareStakeStep(send: any, blockchain: string): Promise<any | null> {
  const sun = trxToSun(send.amount);
  const body = {
    owner_address: send.from_address, receiver_address: send.to_address, amount: sunToTrx(sun), resource: 'energy' as const,
  };

  if (send.type === 'energy-delegate') {
    const free = await delegatableSun(blockchain, send.from_address, send.id);
    if (free < sun) {
      await releaseStep(send, `stake taken meanwhile (${Math.floor(free / SUN)} TRX free), replanning`);
      return null;
    }
    return { ...await coreDelegate(blockchain, body), effective_amount: send.amount };
  }

  if (await countQueuedTokenSends(send.wallet_id, send.to_address) > 0) {
    await postponeStep(send, 'waits for queued token sends of the address', RECLAIM_RETRY_MS);
    return null;
  }
  const delegated = await coreGetDelegation(blockchain, send.from_address, send.to_address);
  if (delegated == null) {
    await postponeStep(send, 'delegation could not be read from the chain', RECLAIM_RETRY_MS);
    return null;
  }
  const onChain = trxToSun(delegated);
  if (!(onChain > 0)) {
    const now = Date.now();
    await getDb()('sends').where('id', send.id).update({
      status: SendStatus.Confirmed, effective_amount: '0', error: null, updated_at: now,
    });
    logEvent(send.user_id, send.wallet_id, 'addr', send.to_address,
      `Energy reclaim #${send.id} closed`, 'nothing delegated on chain — the stake is already back with the owner');
    notifySends(send.wallet_id);
    return null;
  }
  const amount = sunToTrx(Math.min(sun, onChain));
  return { ...await coreUndelegate(blockchain, { ...body, amount }), effective_amount: amount };
}

async function releaseStep(send: any, note: string): Promise<void> {
  const db = getDb();
  const now = Date.now();
  await db('sends').where('id', send.id).update({ status: SendStatus.Cancelled, error: `cancelled: ${note}`, updated_at: now });
  await db('sends').where('depends_on', send.id).where('status', SendStatus.Pending).update({ depends_on: null, updated_at: now });
  const label = send.type === 'energy-rent' ? 'Energy rent' : 'Energy delegation';
  logEvent(send.user_id, send.wallet_id, 'addr', send.to_address, `${label} #${send.id} cancelled`, note);
  notifySends(send.wallet_id);
}

function groupParentId(groupId: string | null): number | null {
  const id = parseInt(String(groupId || '').slice(0, 10), 10);
  return id > 0 ? id : null;
}

async function scheduleReclaim(delegate: any): Promise<void> {
  const parentId = groupParentId(delegate.group_id);
  const parent = parentId ? await getDb()('sends').where('id', parentId).first() : null;
  const waitFor = parent && sendNotYetInBlock(parent.status) ? parent.id : null;

  const id = await insertSigned('sends', systemSendRow(delegate, delegate.wallet_id, {
    address_id: delegate.address_id,
    from_address: delegate.from_address,
    to_address: delegate.to_address,
    amount: delegate.amount,
    token_contract: null,
    token_symbol: null,
    type: 'energy-reclaim',
    depends_on: waitFor,
    group_id: parentId ? groupKey(parentId, 'energy-reclaim') : delegate.group_id,
  }));
  logEvent(delegate.user_id, delegate.wallet_id, 'addr', delegate.to_address,
    `Energy reclaim #${id} scheduled`,
    `${delegate.amount} TRX stake back to ${delegate.from_address}${waitFor ? `, waits for send #${waitFor}` : ''}`);
}

const RECLAIM_SWEEP_INTERVAL = 5 * 60_000;
const RECLAIM_HUNG_MS = 60 * 60_000;
const RECLAIM_MAX_ATTEMPTS = 5;
const RECLAIM_WINDOW_MS = 7 * 24 * 3600_000;

let lastReclaimSweep = 0;

const RECLAIM_LIVE: readonly number[] = [
  SendStatus.Pending, SendStatus.Sending, SendStatus.Sent, SendStatus.Unknown, SendStatus.Mempool,
  SendStatus.Confirming, SendStatus.Verifying, SendStatus.Confirmed,
];
const DELEGATE_ON_CHAIN: readonly number[] = [SendStatus.Confirming, SendStatus.Verifying, SendStatus.Confirmed];

async function reclaimHungDelegations(): Promise<void> {
  const now = Date.now();
  if (now - lastReclaimSweep < RECLAIM_SWEEP_INTERVAL) return;
  lastReclaimSweep = now;

  const rows = await getDb()('sends')
    .whereIn('type', ['energy-delegate', 'energy-reclaim'])
    .where('created_at', '>', now - RECLAIM_WINDOW_MS)
    .orderBy('id', 'asc')
    .select('*');

  const groups = new Map<string, any[]>();
  for (const r of rows as any[]) {
    const key = `${r.wallet_id}:${groupParentId(r.group_id) ?? `#${r.id}`}:${r.from_address}:${r.to_address}`;
    const list = groups.get(key);
    if (list) list.push(r); else groups.set(key, [r]);
  }

  for (const list of groups.values()) {
    const delegates = list.filter((r) => r.type === 'energy-delegate' && DELEGATE_ON_CHAIN.includes(r.status));
    if (!delegates.length) continue;
    const reclaims = list.filter((r) => r.type === 'energy-reclaim');
    const delegated = delegates.reduce((s, r) => s + trxToSun(r.amount), 0);
    const returned = reclaims.filter((r) => RECLAIM_LIVE.includes(r.status)).reduce((s, r) => s + trxToSun(r.amount), 0);
    const outstanding = delegated - returned;
    if (outstanding <= 0) continue;
    if (now - Math.max(...list.map((r) => r.updated_at || 0)) < RECLAIM_HUNG_MS) continue;
    if (reclaims.filter((r) => !RECLAIM_LIVE.includes(r.status)).length >= RECLAIM_MAX_ATTEMPTS) continue;

    const d = delegates[0];
    const parentId = groupParentId(d.group_id);
    const id = await insertSigned('sends', systemSendRow(d, d.wallet_id, {
      address_id: d.address_id,
      from_address: d.from_address,
      to_address: d.to_address,
      amount: String(outstanding / SUN),
      token_contract: null,
      token_symbol: null,
      type: 'energy-reclaim',
      depends_on: null,
      group_id: parentId ? groupKey(parentId, 'energy-reclaim') : d.group_id,
    }));
    logEvent(d.user_id, d.wallet_id, 'addr', d.to_address,
      `Energy reclaim #${id} scheduled`, `hung delegation: ${outstanding / SUN} TRX stake not returned for over an hour`);
    notifySends(d.wallet_id);
  }
}

function systemSendRow(parent: any, walletId: number, fields: Record<string, unknown>): Record<string, unknown> {
  const now = Date.now();
  return {
    user_id: parent.user_id,
    wallet_id: walletId,
    status: SendStatus.Pending,
    execute_after: null,
    created_at: now,
    updated_at: now,
    ...fields,
  };
}

/**
 * Queue a native sweep back to the forward's recipient after a successful
 * token forward broadcast. Always creates the record with `amount='*'`;
 * the worker re-runs `prepareTransaction` at execute time (after the forward
 * hits 1 confirmation and `depends_on` is cleared) and either sweeps the
 * actual leftover or silently cancels this record if the leftover can't
 * cover its own fee (see the fee-return branch in processSend).
 */
async function scheduleFeeReturn(forwardSend: any, wallet: any): Promise<void> {
  const id = await insertSigned('sends', systemSendRow(forwardSend, wallet.id, {
    address_id: forwardSend.address_id,
    from_address: forwardSend.from_address,
    to_address: forwardSend.to_address,
    amount: '*',
    is_sweep: true,
    token_contract: null,
    token_symbol: null,
    type: 'fee-return',
    depends_on: forwardSend.id,
    group_id: groupKey(forwardSend.id, 'fee-return'),
  }));
  logEvent(forwardSend.user_id, wallet.id, 'addr', forwardSend.from_address,
    `Fee return scheduled #${id}`,
    `waits for forward #${forwardSend.id}`);
  notifySends(wallet.id);
}

function isTokenTransfer(send: any): boolean {
  return !!send.token_contract && (send.type === 'forward' || send.type === 'manual' || !send.type);
}

async function feeSourceFor(wallet: any, addr: any): Promise<any | null> {
  const source = addr.fee_address
    ? await findAddress(wallet.id, addr.fee_address)
    : (wallet.primary_address_id ? await getDb()('addresses').where('id', wallet.primary_address_id).first() : null);
  return source && source.id !== addr.id ? source : null;
}

function privateKeyOf(addr: any, wallet: any, blockchain: string): string {
  return addr.private_key_encrypted
    ? decrypt(addr.private_key_encrypted, config.encryptionKey)
    : derivePrivateKey(blockchain, wallet.seed_encrypted, addr.path_index);
}

function signerKeyLookup(rows: any[], wallet: any, blockchain: string): (address: string) => string | null {
  const byAddress = new Map<string, any>();
  for (const row of rows) byAddress.set(normalizeAddress(blockchain, row.address).toLowerCase(), row);
  const keys = new Map<string, string>();
  return (address: string) => {
    const k = normalizeAddress(blockchain, address).toLowerCase();
    const row = byAddress.get(k);
    if (!row) return null;
    if (!keys.has(k)) keys.set(k, privateKeyOf(row, wallet, blockchain));
    return keys.get(k)!;
  };
}

function signPrepared(
  blockchain: string, hashes: Record<string, string | string[]>, senderKey: string, keyOf: (address: string) => string | null,
): PreparedSignatures {
  const adapter = getBlockchain(blockchain);
  if (adapter.signInputs) return adapter.signInputs(hashes as Record<string, string>, keyOf) as PreparedSignatures;
  const signatures: PreparedSignatures = {};
  for (const [hash, signers] of Object.entries(hashes)) {
    if (!Array.isArray(signers)) {
      Object.assign(signatures, signHashes(blockchain, senderKey, { [hash]: signers }));
      continue;
    }
    const bySigner: Record<string, string> = {};
    for (const signer of signers) {
      const key = keyOf(signer);
      if (!key) throw new Error(`The service asks for a signature of ${signer}, which is neither the sender nor the fee payer`);
      bySigner[signer] = signHashes(blockchain, key, { [hash]: signer })[hash] as string;
    }
    signatures[hash] = bySigner;
  }
  return signatures;
}

interface SpendingPool { from: any[]; additional: any[]; change: any; }

const POOL_LIMIT = 50;

async function spendingPool(send: any, wallet: any): Promise<SpendingPool> {
  const db = getDb();
  const change = await db('addresses').where('id', send.address_id).first();
  if (!change) throw new Error('Address not found');
  const rows = await db('addresses').where('wallet_id', wallet.id).whereNull('tag')
    .orderByRaw('COALESCE(balance_updated_at, 0) ASC').orderBy('id', 'asc') as any[];
  const balance = (r: any) => parseFloat(r.balance_native || '0') || 0;
  const temps = rows.filter((r) => !r.is_fixed && balance(r) > 0);
  const fixed = rows.filter((r) => r.is_fixed && r.enabled)
    .sort((a, b) => (a.id === change.id ? -1 : b.id === change.id ? 1 : a.id - b.id));
  if (isSweepSend(send)) {
    const all = [...temps, ...fixed.filter((r) => r.id === change.id || balance(r) > 0)];
    return { from: all.slice(0, POOL_LIMIT), additional: [], change };
  }
  if (!temps.length) return { from: fixed.slice(0, POOL_LIMIT), additional: [], change };
  return { from: temps.slice(0, POOL_LIMIT), additional: fixed.slice(0, POOL_LIMIT), change };
}

function describePool(pool: SpendingPool): string {
  const temps = pool.from.filter((r) => !r.is_fixed).length;
  const fixed = pool.from.length - temps + pool.additional.length;
  return `${temps} temporary + ${fixed} fixed addresses, change to ${pool.change.address}`;
}

function spentAddresses(prepRes: any, fallback: string): string[] {
  const amounts = prepRes?.transaction?.from_amounts;
  const list = amounts && typeof amounts === 'object' ? Object.keys(amounts) : [];
  return list.length ? list : [fallback];
}

function needsFeeTopup(prepRes: any): boolean {
  if (parseFloat(prepRes?.balance_deficit || '0') > 0) return true;
  if (parseFloat(prepRes?.min_balance_deficit || '0') > 0) return true;
  if ((prepRes?.energy_deficit || 0) > 0) return true;
  if (prepRes?.from_activated === false) return true;
  if (prepRes?.fee_calculation?.energy_estimated === false) return true;
  return false;
}

function describeDeficit(prepRes: any): string {
  const parts: string[] = [];
  if (prepRes?.balance_deficit) parts.push(`balance=${prepRes.balance_deficit}`);
  if (prepRes?.min_balance_deficit && prepRes.min_balance_deficit !== prepRes.balance_deficit) parts.push(`min=${prepRes.min_balance_deficit}`);
  if (prepRes?.energy_deficit) parts.push(`energy=${prepRes.energy_deficit}`);
  if (prepRes?.from_activated === false) parts.push('not_activated');
  if (prepRes?.fee_calculation?.energy_estimated === false) parts.push('no_energy_estimate');
  return parts.join(' ') || '0';
}

const STEP_UNIT: Record<string, string> = { 'energy-rent': ' energy', 'energy-delegate': ' TRX stake' };

async function feeSourceShortfall(wallet: any, feeAddr: any | null, steps: FeeTopupStep[]): Promise<string> {
  const amounts = steps.filter((s) => s.type === 'fee-topup').map((s) => s.amount);
  if (!amounts.length || !feeAddr) return '';
  try {
    const { formatted: balance } = await refreshBalance(wallet, feeAddr, null, 'Fee source balance');
    const need = sumDecimalStrings(amounts);
    if (parseUnits(balance, 18) >= parseUnits(need, 18)) return '';
    const symbol = getNativeSymbol(wallet.blockchain);
    return `fee source ${feeAddr.address} holds ${balance} ${symbol}, ${need} ${symbol} needed for the topup`;
  } catch {
    return '';
  }
}

async function createTopupChain(
  parentSend: any, wallet: any, prepRes: any, feeAddr: any | null,
): Promise<{ terminalId: number | null; error?: string; proceed?: boolean }> {
  const adapter = getBlockchain(wallet.blockchain);
  if (typeof adapter.buildFeeTopupPlan !== 'function') {
    logEvent(parentSend.user_id, wallet.id, 'addr', parentSend.from_address, `Fee topup skipped for send #${parentSend.id}`, `adapter ${wallet.blockchain} has no buildFeeTopupPlan`, true);
    return { terminalId: null, error: 'fee topup not supported for this chain' };
  }

  const plan = await adapter.buildFeeTopupPlan({
    prepareResponse: prepRes,
    feeSource: feeAddr ? feeAddr.address : null,
    toAddress: parentSend.from_address,
    toBalance: prepRes.from_balance != null ? String(prepRes.from_balance) : '0',
    queuedTokenSends: await countQueuedTokenSends(wallet.id, parentSend.from_address),
    energyOnly: !!wallet.energy_only,
    blockchain: wallet.blockchain,
  });
  if (plan.error) {
    logEvent(parentSend.user_id, wallet.id, 'addr', parentSend.from_address,
      `Fee topup impossible for send #${parentSend.id}`, plan.error, true);
    return { terminalId: null, error: plan.error };
  }
  if (!plan.steps.length) {
    logEvent(parentSend.user_id, wallet.id, 'addr', parentSend.from_address,
      `No fee topup for send #${parentSend.id}`, plan.note || 'nothing to bring, sending as is');
    return { terminalId: null, proceed: true };
  }

  const shortfall = await feeSourceShortfall(wallet, feeAddr, plan.steps);
  if (shortfall) {
    logEvent(parentSend.user_id, wallet.id, 'addr', parentSend.from_address,
      `Fee topup impossible for send #${parentSend.id}`, shortfall, true);
    return { terminalId: null, error: shortfall };
  }

  let previousId: number | null = null;
  for (const step of plan.steps) {
    const id = await insertSigned('sends', systemSendRow(parentSend, wallet.id, {
      address_id: feeAddr ? feeAddr.id : parentSend.address_id,
      from_address: step.from,
      to_address: step.to,
      amount: step.amount,
      token_contract: step.token_contract,
      token_symbol: step.token_symbol,
      type: step.type,
      depends_on: previousId,
      group_id: groupKey(parentSend.id, step.type),
    }));
    logEvent(parentSend.user_id, wallet.id, 'addr', step.from,
      `Fee topup send #${id} created`,
      `${step.type} ${step.amount}${STEP_UNIT[step.type] ?? ''} → ${step.to} (for send #${parentSend.id})`);
    previousId = id;
  }

  const sentNative = plan.steps.some((s) => s.type === 'fee-topup');
  const shouldReturn = sentNative && (
    parentSend.type === 'manual' ||
    (parentSend.type === 'forward' && wallet.auto_return_fee));

  if (shouldReturn) {
    const existingReturn = await getDb()('sends')
      .where('wallet_id', wallet.id)
      .where('address_id', parentSend.address_id)
      .where('type', 'fee-return')
      .where('status', SendStatus.Pending)
      .first();

    if (!existingReturn) {
      // Manual sends sweep back to fee source; forwards sweep to the forward's
      // recipient (fee source or forward_address).
      const returnTo = parentSend.type === 'manual' ? feeAddr.address : parentSend.to_address;

      const feeReturnId = await insertSigned('sends', systemSendRow(parentSend, wallet.id, {
        address_id: parentSend.address_id,
        from_address: parentSend.from_address,
        to_address: returnTo,
        amount: '*',
        is_sweep: true,
        token_contract: null,
        token_symbol: null,
        type: 'fee-return',
        depends_on: parentSend.id,
        group_id: groupKey(parentSend.id, 'fee-return'),
      }));
      logEvent(parentSend.user_id, wallet.id, 'addr', parentSend.from_address,
        `Fee return scheduled #${feeReturnId}`,
        `waits for send #${parentSend.id} → ${returnTo}`);
    }
  }

  return { terminalId: previousId };
}

/**
 * Build the prepareTransaction request body. For token transfers Core handles
 * calldata encoding; we pass `decimals` so `effective_amount` comes back in
 * human units.
 */
export async function buildPrepareBody(send: any, wallet: any, feePayer?: string, pool?: SpendingPool | null): Promise<Record<string, any>> {
  const body: Record<string, any> = {
    from: send.from_address,
    to: send.to_address,
    amount: isSweepSend(send) ? 'max' : send.amount,
  };
  if (getBlockchain(wallet.blockchain).config.utxo) {
    body.fee_rate = send.type === 'forward' ? (wallet.forward_fee_level || 'slow') : (wallet.send_fee_level || 'normal');
    // One confirmation, the same as `coreGetBalance` counts: the balance shown is what can be spent.
    // Named, because left out it is the chain's `default_confirmations`.
    body.confirmations = 1;
    if (pool) {
      body.from = pool.from.map((a) => a.address);
      if (pool.additional.length) body.additional_from = pool.additional.map((a) => a.address);
      body.change_address = pool.change.address;
      if (!isSweepSend(send)) body.limit_inputs = true;
    }
  }
  if (getBlockchain(wallet.blockchain).config.prepareWithPublicKey) {
    const addr = await getDb()('addresses').where('id', send.address_id).first();
    if (!addr) throw new Error('Address not found');
    body.public_key = getAddressPublicKey(addr, wallet);
  }
  if (feePayer) body.fee_payer = feePayer;
  if (send.dest_tag != null) body.tag = String(send.dest_tag);
  if (send.comment) body.comment = send.comment;
  if (!send.token_contract) return body;

  const token = await findToken(send.wallet_id, send.token_contract);
  if (!token) throw new Error(`Token ${send.token_contract} not found`);
  body.contract = token.contract;
  body.decimals = token.decimals;
  if (wallet.blockchain === 'ton' && send.type === 'forward') body.ton_excess_to = send.to_address;
  return body;
}

async function checkSentTxs(): Promise<void> {
  const db = getDb();

  if (coreBusyFor() > 0) return;

  const now = Date.now();
  const pending = await db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('sends.status', SendStatus.Sent)
    .whereNotNull('sends.txid')
    .orderBy('sends.broadcast_at', 'asc')
    .limit(CHECK_BATCH)
    .select('sends.*', 'wallets.blockchain');

  for (const send of pending) {
    if (verifyingIds.has(send.id)) continue;

    const since = now - (send.broadcast_at || send.updated_at || now);
    if (since > CHECK_WINDOW_MS) {
      await db('sends').where('id', send.id).where('status', SendStatus.Sent).where('txid', send.txid).update({
        status: SendStatus.Unknown,
        error: `Not found in network within ${Math.round(CHECK_WINDOW_MS / 1000)}s`,
        updated_at: Date.now(),
      });
      notifySends(send.wallet_id);
      continue;
    }

    const attempt = (send.check_attempts || 0) + 1;
    await db('sends').where('id', send.id).update({ check_attempts: attempt });

    try {
      const info = await coreGetTx(send.blockchain, send.txid);
      logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Check tx status',
        `confirmations=${info.confirmations} (${Math.round(since / 1000)}s)`);

      if (info.confirmations === -2) continue;

      const upd: any = { status: SendStatus.Mempool, error: null, updated_at: Date.now() };
      if (info.txHash) upd.txid = info.txHash;
      const updated = await db('sends').where('id', send.id).where('status', SendStatus.Sent).where('txid', send.txid).update(upd);
      notifySends(send.wallet_id);
      if (!updated) continue;
      if (info.txHash) {
        logEvent(send.user_id, send.wallet_id, 'tx', info.txHash, `Send #${send.id}: transaction hash`,
          `message ${send.txid} processed by transaction ${info.txHash}`);
      }

      if (info.confirmations > 0) {
        const fresh = await db('sends').where('id', send.id).first();
        if (fresh) await markSendConfirming(fresh, send.blockchain, { blockNumber: info.blockNumber, actualFee: info.fee });
      } else if (info.confirmations === -1) {
        const fresh = verifyingIds.has(send.id) ? null : await db('sends').where('id', send.id).first();
        if (fresh) {
          verifyingIds.add(send.id);
          enqueueVerify(async () => {
            try {
              await verifySendTx(fresh, send.blockchain);
            } finally {
              verifyingIds.delete(send.id);
            }
          });
        }
      }
    } catch (err: any) {
      const msg = err?.message || String(err);

      if (err instanceof CoreBusyError) {
        await db('sends').where('id', send.id).update({ check_attempts: send.check_attempts || 0 });
        logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Check tx status',
          `${msg}, retry in ${Math.ceil(err.retryAfter / 1000)}s`);
        return;
      }

      logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Check tx status', msg, true);
    }
  }
}

export async function recheckSend(sendId: number): Promise<boolean> {
  const db = getDb();
  const send = await db('sends').where('id', sendId).where('status', SendStatus.Unknown).first();
  if (!send) return false;

  await db('sends').where('id', sendId).update({ check_attempts: 0, updated_at: Date.now() });
  notifySends(send.wallet_id);
  await verifySendManual(sendId);
  return true;
}

export const PUSH_THRESHOLD_MS = 5 * 60 * 1000;

function describeFees(fees: TxFees): string {
  const gwei = (wei: string) => `${formatUnits(wei, 9)} Gwei`;
  return fees.priorityFee == null
    ? `gas ${gwei(fees.maxFee)} (legacy)`
    : `max ${gwei(fees.maxFee)} tip ${gwei(fees.priorityFee)}`;
}

export class PushError extends Error {
  readonly status: number;
  readonly extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PushError';
    this.status = status;
    this.extra = extra;
  }
}

async function unconfirmedSiblings(send: any, blockchain: string): Promise<any[]> {
  const db = getDb();
  return db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('wallets.blockchain', blockchain)
    .whereRaw('LOWER(sends.from_address) = ?', [String(send.from_address).toLowerCase()])
    .whereIn('sends.status', SEND_BROADCAST)
    .select('sends.id', 'sends.nonce');
}

export async function findBlockingSend(send: any, blockchain: string): Promise<number | null> {
  if (send.nonce == null) return null;
  const siblings = await unconfirmedSiblings(send, blockchain);
  let blocker: { id: number; nonce: number } | null = null;
  for (const sib of siblings as any[]) {
    if (sib.id === send.id || sib.nonce == null) continue;
    if (sib.nonce < send.nonce && (!blocker || sib.nonce < blocker.nonce)) blocker = sib;
  }
  return blocker ? blocker.id : null;
}

export interface PushResult {
  txid: string;
  gasPrice: string;
  previousGasPrice: string;
  priorityFee: string | null;
  previousPriorityFee: string | null;
  feeUnit?: string;
}

export async function pushSend(sendId: number): Promise<PushResult> {
  if (verifyingIds.has(sendId)) throw new PushError(409, 'Already in progress');
  verifyingIds.add(sendId);
  try {
    return await runPush(sendId);
  } finally {
    verifyingIds.delete(sendId);
  }
}

/**
 * A push whose signatures left without an answer: the replacement may be in the network under a
 * hash the cabinet does not know. The send is marked Unknown, so that the old hash is not taken
 * for the whole story.
 */
async function pushOutcomeUnknown(send: any, err: any): Promise<never> {
  const msg = err?.message || String(err);
  await getDb()('sends').where('id', send.id).whereIn('status', SEND_BROADCAST)
    .update({ status: SendStatus.Unknown, error: `Push: ${NO_ANSWER_ERROR} (${msg})`.slice(0, 500), updated_at: Date.now() });
  logEvent(send.user_id, send.wallet_id, 'tx', send.txid || '', `Push send #${send.id}: outcome unknown`, msg, true);
  notifySends(send.wallet_id);
  throw new PushError(400, 'No answer after the signatures were sent: the replacement may have reached the network. The send is marked Unknown');
}

async function runPush(sendId: number): Promise<PushResult> {
  const db = getDb();

  const send = await db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('sends.id', sendId)
    .select('sends.*', 'wallets.blockchain')
    .first();
  if (!send) throw new PushError(404, 'Not found');
  if (!verifyRow('sends', send)) throw new PushError(409, `Send #${send.id} does not match its signature: it will not be sent`);

  const blockchain = send.blockchain;
  const adapter = getBlockchain(blockchain);
  if (adapter.config.replaceByFee) return runSpeedUp(send, blockchain);
  if (!adapter.bumpFees || !adapter.readTxParams || !adapter.priceFields) {
    throw new PushError(400, `Re-broadcast is not supported on ${blockchain}`);
  }
  if (!SEND_BROADCAST.includes(send.status)) {
    throw new PushError(409, 'Only a broadcast, unconfirmed send can be pushed');
  }
  if (!send.txid || send.nonce == null || !send.gas_price) {
    throw new PushError(400, 'This send has no recorded transaction number — push is only available for sends broadcast after the update');
  }

  const elapsed = Date.now() - Number(send.broadcast_at || send.updated_at || send.created_at || 0);
  if (elapsed < PUSH_THRESHOLD_MS) {
    throw new PushError(425, 'Too early — a stuck transaction is normal for a few minutes', {
      available_in_ms: PUSH_THRESHOLD_MS - elapsed,
    });
  }

  const blockedBy = await findBlockingSend(send, blockchain);
  if (blockedBy) {
    throw new PushError(409, `Push #${blockedBy} first — it holds the lower transaction number`, { blocked_by: blockedBy });
  }

  const wallet = await db('wallets').where('id', send.wallet_id).first();
  if (!wallet) throw new PushError(404, 'Not found');
  const addr = await db('addresses').where('id', send.address_id).first();
  if (!addr) throw new PushError(404, 'Not found');

  const privateKey = addr.private_key_encrypted
    ? decrypt(addr.private_key_encrypted, config.encryptionKey)
    : derivePrivateKey(blockchain, wallet.seed_encrypted, addr.path_index);

  const baseBody = await buildPrepareBody(send, wallet);
  const oldTxid = send.txid as string;
  const previous: TxFees = {
    maxFee: String(send.gas_price),
    priorityFee: send.priority_fee != null ? String(send.priority_fee) : null,
  };

  try {
    const probe = await corePrepareTransaction(blockchain, { ...baseBody, nonce: send.nonce });
    const current = adapter.readTxParams(probe).fees;
    if (!current) throw new PushError(502, 'Could not read the current gas price from the service');

    const target = adapter.bumpFees(previous, current);

    const prepRes = await corePrepareTransaction(blockchain, {
      ...baseBody, nonce: send.nonce, ...adapter.priceFields(target),
    });
    const built = adapter.readTxParams(prepRes).fees ?? target;

    if (needsFeeTopup(prepRes)) {
      throw new PushError(400, `Not enough native to re-price: deficit ${describeDeficit(prepRes)}`);
    }

    const fee = prepRes.effective_fee || null;
    const effectiveAmount = prepRes.effective_amount ? String(prepRes.effective_amount) : null;

    logEvent(send.user_id, send.wallet_id, 'addr', send.from_address,
      `Push send #${send.id}`,
      `nonce ${send.nonce}, ${describeFees(previous)} → ${describeFees(built)}, prepared_id=${prepRes.prepared_id}`);

    const signatures = signHashes(blockchain, privateKey, prepRes.hashes as Record<string, string>);
    const broadcast = await coreSendPreparedTransaction(blockchain, prepRes.prepared_id, signatures)
      .catch((err) => (outcomeUnknown(err) ? pushOutcomeUnknown(send, err) : Promise.reject(err)));
    const txHash = broadcast.txid;
    if (broadcast.unknown) {
      logEvent(send.user_id, send.wallet_id, 'tx', txHash, `Push send #${send.id}: outcome unknown`,
        'some nodes did not answer — checking the network', true);
    }

    const prevTxids = [...String(send.prev_txids || '').split(',').filter(Boolean), oldTxid].join(',');
    await db('sends').where('id', send.id).update({ prev_txids: prevTxids });

    const now = Date.now();
    const upd: any = {
      status: SendStatus.Sent, txid: txHash, fee,
      gas_price: built.maxFee, priority_fee: built.priorityFee,
      prev_txids: prevTxids, broadcast_at: now, updated_at: now,
      check_attempts: 0, error: null,
      push_count: Number(send.push_count || 0) + 1,
    };
    if (effectiveAmount) upd.effective_amount = effectiveAmount;

    const applied = await db('sends').where('id', send.id)
      .whereIn('status', SEND_BROADCAST).where('txid', oldTxid).update(upd);
    if (!applied) {
      await db('sends').where('id', send.id).update({ prev_txids: `${prevTxids},${txHash}` });
      logEvent(send.user_id, send.wallet_id, 'tx', txHash,
        `Push send #${send.id} landed late`,
        'the original confirmed while pushing; replacement will be rejected by the network as nonce too low', true);
      notifySends(send.wallet_id);
      throw new PushError(409, 'The original transaction confirmed while pushing');
    }

    logEvent(send.user_id, send.wallet_id, 'tx', txHash,
      `Push send #${send.id}: re-broadcast`, `replaces ${oldTxid}`);
    notifySends(send.wallet_id);
    subscribeSendTxid(send, blockchain, txHash);

    return {
      txid: txHash,
      gasPrice: built.maxFee, previousGasPrice: previous.maxFee,
      priorityFee: built.priorityFee, previousPriorityFee: previous.priorityFee,
    };
  } catch (err: any) {
    if (err instanceof PushError) throw err;
    if (err instanceof CoreBusyError) {
      throw new PushError(503, 'The service asked to wait', { retry_after_ms: err.retryAfter });
    }
    if (err instanceof CoreApiError) {
      const reason = err.reason.toLowerCase();
      if (reason.includes('nonce too low') || reason.includes('already known')) {
        throw new PushError(409, 'The original transaction is already in a block — press Check');
      }
      throw new PushError(400, explainRefusal(err) || err.message);
    }
    throw new PushError(400, err?.message || String(err));
  }
}

async function signWithWalletKeys(prepRes: any, wallet: any, blockchain: string, senderAddressId: number): Promise<PreparedSignatures> {
  const db = getDb();
  const hashes = prepRes.hashes as Record<string, string>;
  const wanted = [...new Set(Object.values(hashes).map((a) => normalizeAddress(blockchain, String(a)).toLowerCase()))];
  const rows = wanted.length
    ? await db('addresses').where('wallet_id', wallet.id).whereNull('tag').whereIn(db.raw('LOWER(address)') as any, wanted)
    : [];
  const addr = await db('addresses').where('id', senderAddressId).first();
  const senderKey = addr ? privateKeyOf(addr, wallet, blockchain) : '';
  return signPrepared(blockchain, hashes, senderKey, signerKeyLookup(rows as any[], wallet, blockchain));
}

async function runSpeedUp(send: any, blockchain: string): Promise<PushResult> {
  const db = getDb();
  if (!SEND_BROADCAST.includes(send.status)) {
    throw new PushError(409, 'Only a broadcast, unconfirmed send can be pushed');
  }
  if (!send.txid) throw new PushError(400, 'This send has no transaction hash');
  const elapsed = Date.now() - Number(send.broadcast_at || send.updated_at || send.created_at || 0);
  if (elapsed < PUSH_THRESHOLD_MS) {
    throw new PushError(425, 'Too early — a stuck transaction is normal for a few minutes', {
      available_in_ms: PUSH_THRESHOLD_MS - elapsed,
    });
  }
  const wallet = await db('wallets').where('id', send.wallet_id).first();
  if (!wallet) throw new PushError(404, 'Not found');

  const oldTxid = send.txid as string;
  const body: Record<string, any> = { txid: oldTxid, fee_rate: 'fast', change_address: send.from_address };
  if (isSweepSend(send)) {
    body.reduce_amount = true;
  } else {
    const fixed = await db('addresses').where('wallet_id', wallet.id).whereNull('tag')
      .where('is_fixed', true).where('enabled', true)
      .orderByRaw('CASE WHEN id = ? THEN 0 ELSE 1 END, id', [wallet.primary_address_id || 0]) as any[];
    const extra = [send.from_address, ...fixed.map((r) => r.address)];
    body.additional_from = [...new Set(extra)].slice(0, POOL_LIMIT);
  }

  try {
    const prepRes = await coreSpeedUpTransaction(blockchain, body);
    const previousRate = prepRes.replaces?.fee_rate != null ? String(prepRes.replaces.fee_rate) : '';
    const newRate = prepRes.fee_calculation?.fee_rate != null ? String(prepRes.fee_calculation.fee_rate) : '';
    const unit = getBlockchain(blockchain).config.feeInfo?.unit || '';
    logEvent(send.user_id, send.wallet_id, 'addr', send.from_address, `Push send #${send.id}`,
      `replace ${oldTxid}, fee rate ${previousRate || '?'} → ${newRate || '?'} ${unit}, prepared_id=${prepRes.prepared_id}`);

    const signatures = await signWithWalletKeys(prepRes, wallet, blockchain, send.address_id);

    const broadcast = await coreSendPreparedTransaction(blockchain, prepRes.prepared_id, signatures)
      .catch((err) => (outcomeUnknown(err) ? pushOutcomeUnknown(send, err) : Promise.reject(err)));
    const txHash = broadcast.txid;
    if (broadcast.unknown) {
      logEvent(send.user_id, send.wallet_id, 'tx', txHash, `Push send #${send.id}: outcome unknown`,
        'some nodes did not answer — checking the network', true);
    }

    const prevTxids = [...String(send.prev_txids || '').split(',').filter(Boolean), oldTxid].join(',');
    await db('sends').where('id', send.id).update({ prev_txids: prevTxids });

    const now = Date.now();
    const upd: any = {
      status: SendStatus.Sent, txid: txHash, fee: prepRes.effective_fee || send.fee || null,
      prev_txids: prevTxids, broadcast_at: now, updated_at: now,
      check_attempts: 0, error: null,
      push_count: Number(send.push_count || 0) + 1,
    };
    const spent = spentAddresses(prepRes, send.from_address);
    const before: string[] = (() => { try { return JSON.parse(send.spent_addresses || '[]'); } catch { return []; } })();
    upd.spent_addresses = JSON.stringify([...new Set([...before, ...spent])]);
    const recipients = Array.isArray(prepRes.recipients) ? prepRes.recipients : [];
    if (isSweepSend(send) && recipients.length) {
      const last = recipients[recipients.length - 1];
      if (last?.amount != null) upd.effective_amount = String(last.amount);
    }

    const applied = await db('sends').where('id', send.id)
      .whereIn('status', SEND_BROADCAST).where('txid', oldTxid).update(upd);
    if (!applied) {
      await db('sends').where('id', send.id).update({ prev_txids: `${prevTxids},${txHash}` });
      logEvent(send.user_id, send.wallet_id, 'tx', txHash,
        `Push send #${send.id} landed late`,
        'the original confirmed while pushing; the replacement spends the same outputs and will be rejected', true);
      notifySends(send.wallet_id);
      throw new PushError(409, 'The original transaction confirmed while pushing');
    }

    logEvent(send.user_id, send.wallet_id, 'tx', txHash, `Push send #${send.id}: re-broadcast`, `replaces ${oldTxid}`);
    notifySends(send.wallet_id);
    subscribeSendTxid(send, blockchain, txHash);
    return {
      txid: txHash, gasPrice: newRate, previousGasPrice: previousRate,
      priorityFee: null, previousPriorityFee: null, feeUnit: unit,
    };
  } catch (err: any) {
    if (err instanceof PushError) throw err;
    if (err instanceof CoreBusyError) {
      throw new PushError(503, 'The service asked to wait', { retry_after_ms: err.retryAfter });
    }
    if (err instanceof CoreApiError) {
      if (err.code === 'transaction_confirmed') {
        throw new PushError(409, 'The original transaction is already in a block — press Check');
      }
      throw new PushError(400, explainRefusal(err) || err.message);
    }
    throw new PushError(400, err?.message || String(err));
  }
}

const CPFP_REFUSALS: Record<string, string> = {
  transaction_confirmed: 'The transaction is already in a block: there is nothing to speed up',
  transaction_not_found: 'No such transaction in the mempool',
  fee_rate_reached: 'The transaction already pays the fast fee rate: a child would not speed it up',
  output_not_found: 'The transaction has no output to this address that can be spent',
};

async function largestOwnCredit(wallet: any, parsed: any): Promise<any | null> {
  const native = parsed?.amounts?._;
  if (!native || typeof native !== 'object') return null;
  const credits = Object.entries(native as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string' && v.startsWith('+'))
    .map(([address, v]) => ({ key: address.toLowerCase(), amount: parseUnits((v as string).slice(1), 18) }));
  if (!credits.length) return null;
  const rows = await getDb()('addresses').where('wallet_id', wallet.id).whereNull('tag')
    .whereIn(getDb().raw('LOWER(address)') as any, credits.map((c) => c.key)) as any[];
  const amountOf = (row: any) => credits.find((c) => c.key === row.address.toLowerCase())!.amount;
  return rows.sort((a, b) => (amountOf(a) < amountOf(b) ? 1 : -1))[0] ?? null;
}

export async function speedUpIncoming(wallet: any, txid: string): Promise<any> {
  const db = getDb();
  const blockchain: string = wallet.blockchain;
  const parentTxid = txid.trim().toLowerCase();
  const running = await db('sends').where('wallet_id', wallet.id).where('type', 'speed-up')
    .where('comment', parentTxid).whereIn('status', SEND_IN_FLIGHT).first();
  if (running) throw new PushError(400, `Send #${running.id} is already speeding this transaction up`);

  let prepRes: any;
  let broadcast: { txid: string; unknown?: boolean };
  let addr: any;
  try {
    const parent = await coreGetTx(blockchain, parentTxid);
    if (parent.confirmations === -2) throw new PushError(400, CPFP_REFUSALS.transaction_not_found);
    if (parent.confirmations !== 0) throw new PushError(400, CPFP_REFUSALS.transaction_confirmed);
    addr = await largestOwnCredit(wallet, parent.parsed);
    if (!addr) throw new PushError(400, 'None of the recipients of this transaction is an address of this wallet');

    const fixed = await db('addresses').where('wallet_id', wallet.id).whereNull('tag')
      .where('is_fixed', true).where('enabled', true)
      .orderByRaw('CASE WHEN id = ? THEN 0 ELSE 1 END, id', [wallet.primary_address_id || 0]) as any[];
    prepRes = await coreSpeedUpTransaction(blockchain, {
      txid: parentTxid, from: addr.address, fee_rate: 'fast',
      additional_from: [...new Set([addr.address, ...fixed.map((r) => r.address)])].slice(0, POOL_LIMIT),
    });
    const signatures = await signWithWalletKeys(prepRes, wallet, blockchain, addr.id);
    broadcast = await coreSendPreparedTransaction(blockchain, prepRes.prepared_id, signatures);
  } catch (err: any) {
    if (err instanceof PushError) throw err;
    if (err instanceof CoreBusyError) throw new PushError(503, 'The service asked to wait', { retry_after_ms: err.retryAfter });
    if (err instanceof CoreApiError) throw new PushError(400, CPFP_REFUSALS[err.code] || explainRefusal(err) || err.message);
    throw new PushError(400, err?.message || String(err));
  }

  const now = Date.now();
  const spent = spentAddresses(prepRes, addr.address);
  const recipients = Array.isArray(prepRes.recipients) ? prepRes.recipients : [];
  const received = recipients[recipients.length - 1]?.amount;
  const id = await insertSigned('sends', systemSendRow({ user_id: wallet.user_id }, wallet.id, {
    address_id: addr.id, from_address: addr.address, to_address: addr.address,
    amount: '*', is_sweep: true, token_contract: null, token_symbol: null,
    type: 'speed-up', comment: parentTxid,
    status: SendStatus.Sent, txid: broadcast.txid, fee: prepRes.effective_fee || null,
    effective_amount: received != null ? String(received) : null,
    spent_addresses: JSON.stringify(spent), broadcast_at: now,
  }));
  const unit = getBlockchain(blockchain).config.feeInfo?.unit || '';
  logEvent(wallet.user_id, wallet.id, 'tx', broadcast.txid, `Speed up #${id}`,
    `child of ${parentTxid}, fee rate ${prepRes.parent?.fee_rate ?? '?'} → ${prepRes.fee_calculation?.fee_rate ?? '?'} ${unit}`
      + (broadcast.unknown ? '; outcome unknown (some nodes did not answer) — checking the network' : ''),
    !!broadcast.unknown);
  const row = await db('sends').where('id', id).first();
  notifySends(wallet.id);
  refreshAddresses(wallet.id, spent, 'Balance after broadcast').catch(() => {});
  subscribeSendTxid(row, blockchain, broadcast.txid);
  return row;
}

/** Manual check for a single send (called from route). Returns false if already verifying. */
export async function verifySendManual(sendId: number): Promise<boolean> {
  if (verifyingIds.has(sendId)) return false;
  verifyingIds.add(sendId);

  const db = getDb();
  const send = await db('sends')
    .join('wallets', 'sends.wallet_id', 'wallets.id')
    .where('sends.id', sendId)
    .whereIn('sends.status', SEND_IN_FLIGHT)
    .select('sends.*', 'wallets.blockchain')
    .first();

  // No hash on the row (the outcome of its broadcast is unknown): there is nothing to ask the network about.
  if (!send || !send.txid) { verifyingIds.delete(sendId); return false; }

  enqueueVerify(async () => {
    try {
      let inMempool = send.status === SendStatus.Mempool;
      if (!inMempool) {
        // For Sending/Sent/Unknown — check if tx appeared in network
        const { confirmations } = await coreGetTx(send.blockchain, send.txid);
        logEvent(send.user_id, send.wallet_id, 'tx', send.txid, 'Manual tx check', `confirmations=${confirmations}`);
        if (confirmations !== -2) {
          const upd: any = { status: SendStatus.Mempool, error: null, check_attempts: 0, updated_at: Date.now() };
          inMempool = !!(await db('sends').where('id', send.id)
            .whereIn('status', [SendStatus.Sending, SendStatus.Sent, SendStatus.Unknown]).update(upd));
        }
        notifySends(send.wallet_id);
      }
      if (inMempool) {
        await verifySendTx(send, send.blockchain);
      }
    } finally {
      verifyingIds.delete(sendId);
    }
  });
  return true;
}
