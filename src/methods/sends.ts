/** Sends: create, list, and the operator's actions on a stuck or failed one. */

import { Type } from '@sinclair/typebox';
import { callbackUrlProblem } from '../shared/callback-url.js';
import { getDb } from '../db/connection.js';
import {
  defineMethod, MethodError, invalid, notFound, conflict, PageQuery, Paged, paging, pageOf, Nullable, userOf, type ErrorKind,
} from './define.js';
import { WalletRef, requireWallet, requireAddress, resolveAddressString, resolveToken, countOf } from './common.js';
import { Send, toSend } from './entities.js';
import { config } from '../config.js';
import { isValidAddress, getVerifyThresholdMs } from '../wallets/service.js';
import { forwardRecipient, insertSigned, verifyRow } from '../shared/db-helpers.js';
import { SendStatus, SEND_IN_FLIGHT, SEND_BROADCAST, sendNotYetInBlock } from '../shared/status.js';
import { getBlockchain, usesDestinationTags, usesSendComment, isUtxo } from '../shared/blockchains.js';
import { getLatestBaseFee, getLatestFeeRate } from '../workers/fee-poller.js';
import { verifySendManual, cancelPendingDependents, recheckSend, pushSend, speedUpIncoming, PushError } from '../workers/send-worker.js';
import { classifyTx, verifySendTx, scheduleVerify } from '../workers/tx-processor.js';
import { logEvent } from '../shared/wallet-log.js';
import { changed, counters } from '../events/bus.js';

/**
 * Add to rows what explains why a send is standing still: what it waits for,
 * whether its gas price is below the network's, whether it is held back by a
 * full mempool. Computed on the fly — network price and queue change by themselves.
 * A separate query over all unconfirmed sends of the wallet: the blocking one
 * may be on another page.
 */
async function annotateStuck(rows: any[], wallet: any): Promise<void> {
  if (!rows.length) return;
  const adapter = getBlockchain(wallet.blockchain);
  if (adapter.config.replaceByFee) {
    for (const row of rows) row.pushable = SEND_BROADCAST.includes(row.status) && !!row.txid;
    return;
  }
  if (!adapter.bumpFees) return;

  const unconfirmed = await getDb()('sends').where('wallet_id', wallet.id).whereIn('status', SEND_IN_FLIGHT)
    .select('id', 'from_address', 'nonce');
  const byAddress = new Map<string, { count: number; first: { id: number; nonce: number } | null }>();
  for (const row of unconfirmed as any[]) {
    const key = String(row.from_address || '').toLowerCase();
    const entry = byAddress.get(key) || { count: 0, first: null };
    entry.count += 1;
    if (row.nonce != null && (!entry.first || row.nonce < entry.first.nonce)) entry.first = { id: row.id, nonce: row.nonce };
    byAddress.set(key, entry);
  }

  let networkGasPrice: bigint | null = null;
  const rawRate = getLatestBaseFee(wallet.blockchain) ?? getLatestFeeRate(wallet.blockchain);
  const decimals = adapter.config.gasPriceDecimals;
  if (rawRate && decimals != null) {
    try { networkGasPrice = adapter.parseUnits(rawRate, decimals); } catch { networkGasPrice = null; }
  }
  const limit = adapter.config.mempoolLimit;

  for (const row of rows) {
    const key = String(row.from_address || '').toLowerCase();
    const entry = byAddress.get(key);
    const broadcast = SEND_BROADCAST.includes(row.status);
    row.held = row.status === SendStatus.Pending && !!limit && !!entry && entry.count >= limit;
    if (row.held && entry) row.held_count = entry.count;
    if (broadcast && row.nonce != null && entry?.first && entry.first.id !== row.id && entry.first.nonce < row.nonce) {
      row.blocked_by = entry.first.id;
    }
    if (broadcast && row.gas_price && networkGasPrice != null) {
      try {
        row.underpriced = BigInt(row.gas_price) < networkGasPrice;
        row.network_gas_price = networkGasPrice.toString();
      } catch { /* junk in the field — no marker */ }
    }
    row.pushable = broadcast && !!row.txid && row.nonce != null && !!row.gas_price && !row.blocked_by;
  }
}

async function withConfirmations(rows: any[], wallet: any): Promise<void> {
  const head = parseInt((await getDb()('settings').where('key', `chain_head_${wallet.blockchain}`).first())?.value || '0', 10);
  for (const r of rows) {
    r.confirmations = r.status === SendStatus.Confirming && r.block_number ? Math.max(0, head - r.block_number + 1) : 0;
  }
}

export const sendsList = defineMethod({
  name: 'sends.list',
  summary: 'Sends of a wallet, newest first; a chain of service sends is kept next to the send it serves',
  access: 'view',
  input: Type.Object({
    ...WalletRef, ...PageQuery,
    status: Type.Optional(Type.Integer({ description: 'Status code, see `meta.statuses.send`' })),
    txid: Type.Optional(Type.String({ description: 'Substring of the txid' })),
  }),
  output: Paged(Send),
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const { page, perPage, offset } = paging(input);
    let q = getDb()('sends').where('wallet_id', w.id);
    if (input.status !== undefined) q = q.where('status', input.status);
    const txid = (input.txid || '').trim();
    if (txid) q = q.where('txid', 'like', `%${txid}%`);
    const total = await countOf(q);
    // The send a chain was built for is the first 10 characters of `group_id`.
    const rows = await q.clone()
      .orderByRaw('COALESCE(CAST(SUBSTR(group_id, 1, 10) AS SIGNED INTEGER), id) DESC, id DESC')
      .limit(perPage).offset(offset) as any[];
    await withConfirmations(rows, w);
    await annotateStuck(rows, w);
    return pageOf(rows.map((r) => toSend(r)), total, page, perPage);
  },
});

async function refuseDuplicateUniqueId(userId: number, uniqId: string): Promise<void> {
  const existing = await getDb()('sends').where('user_id', userId).where('unique_id', uniqId).first();
  if (existing) throw conflict('duplicate_unique_id', `A send with unique id ${uniqId} exists (#${existing.id})`, { value: uniqId, id: existing.id });
}

export const sendsCreate = defineMethod({
  name: 'sends.create',
  summary: 'Queue a send',
  description: 'The send worker signs and broadcasts it. If the sender lacks gas for a token, the fee is brought from '
    + 'the fee source first (a chain of service sends). `amount: "*"` sends the whole balance.',
  access: 'full',
  input: Type.Object({
    ...WalletRef,
    address_id: Type.Optional(Type.Integer({ description: 'Sender by id' })),
    from: Type.Optional(Type.String({ description: 'Or sender by address; both empty — the primary address' })),
    to: Type.String({ minLength: 1 }),
    amount: Type.String({ minLength: 1, description: 'Human units, or `*` for the whole balance' }),
    token: Type.Optional(Nullable(Type.String({ description: 'Token contract or symbol id; empty — native' }))),
    label: Type.Optional(Nullable(Type.String({ maxLength: 255 }))),
    unique_id: Type.Optional(Nullable(Type.String({ maxLength: 255, description: 'Idempotency key, defaults to `label`; a repeat is refused' }))),
    after: Type.Optional(Type.Integer({ description: 'Wait until this send is in a block' })),
    execute_after: Type.Optional(Type.Integer({ description: 'Not before this time, ms' })),
    callback_url: Type.Optional(Nullable(Type.String({ description: 'Webhook URL for this send; `-` — none; default — the address’s' }))),
    tag: Type.Optional(Nullable(Type.Integer({ minimum: 0, maximum: 4294967295, description: 'Destination tag of the recipient (XRP): exchanges tell their customers apart by it' }))),
    comment: Type.Optional(Nullable(Type.String({ maxLength: 100, description: 'Text comment of the transfer (TON): exchanges tell their customers apart by it' }))),
  }),
  output: Send,
  errors: {
    to_invalid: 'Not a valid address of this blockchain', invalid_amount: 'Not a positive amount or `*`',
    tag_not_supported: 'This blockchain has no destination tags',
    comment_not_supported: 'Transfers on this blockchain carry no text comment',
    address_not_found: 'Sender not in this wallet', token_not_found: 'No such token in the wallet',
    duplicate_unique_id: 'A send with this unique id exists', after_not_found: 'No such send to wait for',
    invalid_callback_url: 'Not an http(s) URL, or an internal address',
  },
  emits: ['resource.changed:sends', 'wallet.counters'],
  async handler(ctx, input) {
    const db = getDb();
    const w = await requireWallet(ctx, input);
    const to = input.to.trim();
    if (!isValidAddress(w.blockchain, to)) throw invalid('to_invalid', 'Invalid address format', { value: to });
    const amount = input.amount.trim();
    if (amount !== '*') {
      const n = parseFloat(amount);
      if (!/^\d+(\.\d+)?$/.test(amount) || !isFinite(n) || n <= 0) throw invalid('invalid_amount', `Not an amount: ${amount}`, { value: amount });
    }
    const tag = input.tag ?? null;
    if (tag != null && !usesDestinationTags(w.blockchain)) throw invalid('tag_not_supported', `${w.blockchain} has no destination tags`, { value: tag });
    const comment = (input.comment || '').trim() || null;
    if (comment && !usesSendComment(w.blockchain)) throw invalid('comment_not_supported', `Transfers on ${w.blockchain} carry no text comment`, { value: comment });
    const fromStr = (input.from || '').trim();
    let addr = input.address_id ? await requireAddress(w, input.address_id) : await resolveAddressString(w, fromStr);
    const spendTemporary = !input.address_id && !fromStr && isUtxo(w.blockchain) && w.payout_mode === 'temporary';
    if (addr.tag != null) addr = await resolveAddressString(w, addr.address);
    const token = await resolveToken(w, input.token);

    const label = (input.label || '').trim() || null;
    const uniqId = (input.unique_id || '').trim() || label;
    if (uniqId) await refuseDuplicateUniqueId(userOf(ctx), uniqId);
    let dependsOn: number | null = null;
    if (input.after) {
      const parent = await db('sends').where('id', input.after).where('user_id', userOf(ctx)).first();
      if (!parent) throw notFound('after_not_found', `No send #${input.after}`, { value: input.after });
      // Dependents are released when the parent reaches Confirming; past that, nothing to wait for.
      if (sendNotYetInBlock(parent.status)) dependsOn = parent.id;
    }
    const cb = (input.callback_url || '').trim();
    const badCallback = callbackUrlProblem(cb);
    if (badCallback) throw invalid('invalid_callback_url', badCallback);
    const now = Date.now();
    let id: number;
    try {
      id = await insertSigned('sends', {
        user_id: userOf(ctx),
        wallet_id: w.id,
        address_id: addr.id,
        from_address: addr.address,
        to_address: to,
        dest_tag: tag,
        comment,
        amount,
        is_sweep: amount === '*',
        spend_temporary: spendTemporary,
        token_contract: token?.contract || null,
        token_symbol: token?.symbol_id || null,
        status: SendStatus.Pending,
        type: 'manual',
        callback_url: cb || addr.callback_url || null,
        label,
        unique_id: uniqId,
        depends_on: dependsOn,
        execute_after: input.execute_after ?? null,
        created_at: now,
        updated_at: now,
      });
    } catch (err) {
      if (uniqId) await refuseDuplicateUniqueId(userOf(ctx), uniqId);
      throw err;
    }
    logEvent(w.user_id, w.id, 'addr', addr.address, `Send #${id} queued`,
      (`${amount} ${token?.symbol_id || ''} → ${to}${tag != null ? ` (tag ${tag})` : ''}${comment ? ` (comment ${comment})` : ''}`
        + (spendTemporary ? ', from the temporary addresses' : '')).replace(/ {2,}/g, ' ').trim());
    changed(w.id, 'sends', true);
    await counters(w.id, 'sends');
    return toSend(await db('sends').where('id', id).first());
  },
});

export const sendsFind = defineMethod({
  name: 'sends.find',
  summary: 'One send by id, unique id or label',
  access: 'view',
  input: Type.Object({
    ...WalletRef,
    id: Type.Optional(Type.Integer()),
    unique_id: Type.Optional(Type.String()),
    label: Type.Optional(Type.String()),
  }),
  output: Send,
  errors: { id_or_unique_id_required: 'Name the send', send_not_found: 'No such send' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    let q = getDb()('sends').where('wallet_id', w.id);
    if (input.id) q = q.where('id', input.id);
    else if (input.unique_id) q = q.where('unique_id', input.unique_id.trim());
    else if (input.label) q = q.where('label', input.label.trim()).orderBy('id', 'desc');
    else throw invalid('id_or_unique_id_required', 'Give id, unique_id or label');
    const s = await q.first();
    if (!s) throw notFound('send_not_found', 'Send not found');
    await withConfirmations([s], w);
    return toSend(s);
  },
});

export const sendsForwardTarget = defineMethod({
  name: 'sends.forwardTarget',
  summary: 'Where a forward from this address goes when no recipient is named',
  description: 'The same rule as the automatic forward: the forward address of the address, of the wallet, then the primary address. '
    + '`to` is null when that is the sender itself.',
  access: 'view',
  input: Type.Object({ ...WalletRef, from: Type.Optional(Type.String({ description: 'Sender; empty — the primary address' })) }),
  output: Type.Object({ from: Type.String(), to: Nullable(Type.String()) }),
  errors: { address_not_found: 'Sender not in this wallet' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const addr = await resolveAddressString(w, (input.from || '').trim());
    const to = await forwardRecipient(addr.forward_address, w.forward_address, w.primary_address_id);
    return { from: addr.address, to: to && to.toLowerCase() !== addr.address.toLowerCase() ? to : null };
  },
});

const SendRef = Type.Object({ ...WalletRef, send_id: Type.Integer() });

async function sendOf(ctx: any, input: { wallet_id?: number; blockchain?: string; send_id: number }) {
  const w = await requireWallet(ctx, input);
  const s = await getDb()('sends').where('id', input.send_id).where('wallet_id', w.id).first();
  if (!s) throw notFound('send_not_found', 'Send not found');
  return { w, s };
}

async function assertTxGone(w: any, s: any, action: 'retry' | 'cancel'): Promise<void> {
  if (!s.txid) return;
  const hashes = [s.txid, ...String(s.prev_txids || '').split(',').filter((h: string) => h && h !== s.txid)];
  for (const txid of hashes) {
    const { verdict, retryAfter, error } = await classifyTx(w.blockchain, txid);
    if (retryAfter || verdict === 'unknown') {
      throw new MethodError('service_busy', `The network could not be asked about ${txid}${error ? ` (${error})` : ''} — try again later`,
        { kind: 'unavailable', extra: retryAfter ? { retry_after_ms: retryAfter } : {} });
    }
    if (verdict === 'confirmed' || verdict === 'mempool') {
      const where = verdict === 'confirmed' ? 'in a block' : 'in the mempool';
      await getDb()('sends').where('id', s.id).whereIn('status', [SendStatus.Error, SendStatus.Unknown])
        .update({ status: SendStatus.Mempool, error: null, check_attempts: 0, updated_at: Date.now() });
      scheduleVerify('send', s.id, () => verifySendTx(s, w.blockchain));
      logEvent(w.user_id, w.id, 'tx', txid, `Send #${s.id}: ${action} refused`, `the transaction is ${where} — checking it instead`, true);
      changed(w.id, 'sends', true);
      throw conflict('tx_in_network', `Transaction ${txid} of send #${s.id} is ${where}: nothing to ${action} — the send is being checked instead`);
    }
  }
}

export const sendsVerify = defineMethod({
  name: 'sends.verify',
  summary: 'Ask the network about a broadcast send now',
  description: 'Allowed `meta.blockchains[].verify_threshold_ms` after broadcast — before that the network is still confirming naturally.',
  access: 'full',
  input: SendRef,
  output: Type.Object({ started: Type.Boolean({ description: 'false — a check is already running' }) }),
  errors: { too_early: 'Wait `available_in_ms`', not_in_flight: 'The send is not waiting for the network' },
  async handler(ctx, input) {
    const { w, s } = await sendOf(ctx, input);
    if (!SEND_IN_FLIGHT.includes(s.status)) throw invalid('not_in_flight', 'The send is not waiting for the network');
    const threshold = getVerifyThresholdMs(w.blockchain);
    const elapsed = Date.now() - Number(s.broadcast_at ?? s.updated_at ?? s.created_at ?? 0);
    if (elapsed < threshold) {
      throw new MethodError('too_early', 'Too early — the network is still confirming naturally', {
        kind: 'too_early', extra: { available_in_ms: threshold - elapsed },
      });
    }
    return { started: await verifySendManual(s.id) };
  },
});

export const sendsRecheck = defineMethod({
  name: 'sends.recheck',
  summary: 'Start checking a send in Unknown again',
  access: 'full',
  input: SendRef,
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: { not_unknown: 'Only a send in Unknown can be re-checked' },
  async handler(ctx, input) {
    const { w, s } = await sendOf(ctx, input);
    if (s.status !== SendStatus.Unknown) throw invalid('not_unknown', 'Only a send in Unknown can be re-checked');
    await recheckSend(s.id);
    logEvent(w.user_id, w.id, 'tx', s.txid || '', `Send #${s.id} re-check`,
      s.txid ? 'attempts reset' : 'no transaction hash: there is nothing to ask the network about', !s.txid);
    return { ok: true as const };
  },
});

export const sendsUnblock = defineMethod({
  name: 'sends.unblock',
  summary: 'Stop a queued send from waiting for its dependency',
  access: 'full',
  input: SendRef,
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: { not_waiting: 'The send is not waiting on a dependency' },
  async handler(ctx, input) {
    const { w, s } = await sendOf(ctx, input);
    if (s.status !== SendStatus.Pending || !s.depends_on) throw invalid('not_waiting', 'Send is not waiting on a dependency');
    await getDb()('sends').where('id', s.id).update({ depends_on: null, updated_at: Date.now() });
    logEvent(w.user_id, w.id, 'addr', s.from_address, `Dependency cleared for send #${s.id}`, `was waiting on #${s.depends_on}`);
    changed(w.id, 'sends', true);
    return { ok: true as const };
  },
});

export const sendsCancel = defineMethod({
  name: 'sends.cancel',
  summary: 'Cancel a queued send, or dismiss a failed or lost one',
  description: 'Queued (Pending) — nothing was signed yet, so it can still be called off; sends waiting on it go too. '
    + 'Failed (Error) or lost (Unknown) — the network is asked about the old transaction first: one that is in a block or in the '
    + 'mempool is taken up and checked instead (`tx_in_network`); otherwise the red status is cleared, the hash stays on the row. '
    + 'Anything in flight cannot be cancelled.',
  access: 'full',
  input: SendRef,
  output: Type.Object({ cancelled: Type.Integer({ description: 'This send plus its dependents' }) }),
  errors: {
    not_cancellable: 'Only a queued, failed or lost send', already_started: 'The worker took it a moment ago',
    tx_in_network: 'The old transaction is in the network: the send is being checked instead', service_busy: 'The network could not be asked — try later',
  },
  async handler(ctx, input) {
    const { w, s } = await sendOf(ctx, input);
    if (![SendStatus.Pending, SendStatus.Error, SendStatus.Unknown].includes(s.status)) throw invalid('not_cancellable', 'Only a queued, failed or lost send can be cancelled');
    await assertTxGone(w, s, 'cancel');
    const upd: Record<string, unknown> = { status: SendStatus.Cancelled, depends_on: null, updated_at: Date.now() };
    // A failed send's `error` explains what happened — keep it.
    if (s.status === SendStatus.Pending) upd.error = 'cancelled by user';
    // Guarded by status: the worker claims sends by moving them Pending → Sending.
    const claimed = await getDb()('sends').where('id', s.id).whereIn('status', [SendStatus.Pending, SendStatus.Error, SendStatus.Unknown]).update(upd);
    if (!claimed) throw conflict('already_started', 'Send already started');
    const dependents = await cancelPendingDependents(w.id, s.id, (p) => `cancelled: send #${p} cancelled`);
    logEvent(w.user_id, w.id, 'addr', s.from_address, `Send #${s.id} cancelled`, dependents.length ? `with ${dependents.length} dependent(s)` : '');
    changed(w.id, 'sends', true);
    await counters(w.id, 'sends');
    return { cancelled: dependents.length + 1 };
  },
});

const PUSH_CODE: Record<number, [string, ErrorKind]> = {
  400: ['push_failed', 'invalid'],
  404: ['send_not_found', 'not_found'],
  409: ['push_conflict', 'conflict'],
  425: ['too_early', 'too_early'],
  502: ['upstream_error', 'upstream'],
  503: ['service_busy', 'unavailable'],
};

export const sendsPush = defineMethod({
  name: 'sends.push',
  summary: 'Replace a stuck send with the same transaction at a higher fee',
  description: 'Only by hand: the cabinet never raises a price by itself. Same nonce, so only one of the two can confirm. '
    + 'Available `meta.push_threshold_ms` after broadcast, on the send that holds the lowest nonce of its address. '
    + 'UTXO networks with replacement (Bitcoin, Litecoin, Dogecoin): the same inputs at the `fast` fee rate, the extra fee '
    + 'from the change, else from the fixed addresses; a send of the whole balance pays it out of the amount.',
  access: 'full',
  input: SendRef,
  output: Type.Object({
    txid: Type.String(),
    gas_price: Type.String({ description: 'New max fee per gas, wei; UTXO networks — the new fee rate in `fee_info.unit`' }),
    previous_gas_price: Type.String(),
    priority_fee: Nullable(Type.String()),
    previous_priority_fee: Nullable(Type.String()),
  }),
  errors: {
    too_early: 'Wait `available_in_ms`', push_conflict: 'Not pushable now (`blocked_by` — push that one first)',
    push_failed: 'Not supported or not enough native for the new price', service_busy: '`retry_after_ms`',
    read_only_instance: 'This backend runs with WORKERS other than `all`',
    invalid_signature: 'The row was changed outside the cabinet: it is never sent',
  },
  async handler(ctx, input) {
    const { w, s } = await sendOf(ctx, input);
    if (config.workers !== 'all') throw invalid('read_only_instance', 'This backend instance does not broadcast (WORKERS is not "all")');
    if (!verifyRow('sends', s)) throw invalid('invalid_signature', `Send #${s.id} does not match its signature: it will not be sent`);
    try {
      const r = await pushSend(s.id);
      logEvent(w.user_id, w.id, 'tx', r.txid, `Send #${s.id} pushed`,
        r.feeUnit ? `fee rate ${r.previousGasPrice} → ${r.gasPrice} ${r.feeUnit}` : `gas ${r.previousGasPrice} → ${r.gasPrice}`);
      return {
        txid: r.txid, gas_price: r.gasPrice, previous_gas_price: r.previousGasPrice,
        priority_fee: r.priorityFee, previous_priority_fee: r.previousPriorityFee,
      };
    } catch (err: any) {
      if (err instanceof PushError) {
        const [code, kind] = PUSH_CODE[err.status] || ['push_failed', 'invalid'];
        throw new MethodError(code, err.message, { kind, extra: err.extra });
      }
      throw invalid('push_failed', err?.message || String(err));
    }
  },
});

export const sendsCpfp = defineMethod({
  name: 'sends.cpfp',
  summary: 'Speed up a transaction in the mempool that pays an address of this wallet',
  description: 'Child pays for parent, on the networks with `can_cpfp`: a new transaction spends what the original pays to the address of '
    + 'this wallet that gets the most, at the `fast` fee rate for the two together, and sends it back to that address. The fee comes out '
    + 'of the incoming amount; when that is short, from confirmed outputs of the address and of the enabled fixed addresses, and what is '
    + 'added ends up on the same address.',
  access: 'full',
  input: Type.Object({ ...WalletRef, txid: Type.String({ minLength: 1, maxLength: 128, description: 'Hash of the transaction in the mempool' }) }),
  output: Send,
  errors: {
    not_supported: 'This network has no child transactions', read_only_instance: 'This backend runs with WORKERS other than `all`',
    cpfp_failed: 'Refused, the reason is in the message: in a block already, no recipient of this wallet, the fee rate already reached, not enough coins',
    service_busy: '`retry_after_ms`',
  },
  emits: ['resource.changed:sends'],
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    if (!getBlockchain(w.blockchain).config.cpfp) throw invalid('not_supported', 'This network has no child transactions');
    if (config.workers !== 'all') throw invalid('read_only_instance', 'This backend instance does not broadcast (WORKERS is not "all")');
    try {
      return toSend(await speedUpIncoming(w, input.txid));
    } catch (err: any) {
      if (err instanceof PushError && err.status === 503) throw new MethodError('service_busy', err.message, { kind: 'unavailable', extra: err.extra });
      if (err instanceof PushError) throw invalid('cpfp_failed', err.message);
      throw err;
    }
  },
});

export const sendsRetry = defineMethod({
  name: 'sends.retry',
  summary: 'Queue a failed or lost send again',
  description: 'A send with a transaction hash is retried only after the network says that transaction is gone: one that is in a '
    + 'block or in the mempool is taken up and checked instead (`tx_in_network`). The old hash moves to `prev_txids`, so a late '
    + 'confirmation of it is still recognised.',
  access: 'full',
  input: SendRef,
  output: Type.Object({ ok: Type.Literal(true) }),
  errors: {
    not_failed: 'Only a failed (Error) or lost (Unknown) send can be retried', invalid_signature: 'The row was changed outside the cabinet: it is never sent',
    tx_in_network: 'The old transaction is in the network: the send is being checked instead', service_busy: 'The network could not be asked — try later',
    already_started: 'The send changed a moment ago', not_retryable: 'A speed-up: start a new one for the transaction',
  },
  async handler(ctx, input) {
    const { w, s } = await sendOf(ctx, input);
    if (s.status !== SendStatus.Error && s.status !== SendStatus.Unknown) throw invalid('not_failed', 'Only a failed or lost send can be retried');
    if (s.type === 'speed-up') throw invalid('not_retryable', 'A speed-up is not repeated from here: start a new one for the transaction');
    // Retry does not touch the signed fields, so a genuine row still verifies. One that does not was
    // written or changed past the cabinet (the worker failed it with "Invalid signature") — signing it
    // anew here would launder it.
    if (!verifyRow('sends', s)) throw invalid('invalid_signature', `Send #${s.id} does not match its signature: it will not be sent`);
    await assertTxGone(w, s, 'retry');
    const prev = [...String(s.prev_txids || '').split(',').filter(Boolean), s.txid].filter(Boolean).join(',') || null;
    const claimed = await getDb()('sends').where('id', s.id).whereIn('status', [SendStatus.Error, SendStatus.Unknown]).update({
      status: SendStatus.Pending, error: null, txid: null, prev_txids: prev, fee: null, block_number: null, check_attempts: 0, updated_at: Date.now(),
    });
    if (!claimed) throw conflict('already_started', 'Send changed a moment ago');
    changed(w.id, 'sends', true);
    await counters(w.id, 'sends');
    return { ok: true as const };
  },
});
