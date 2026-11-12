/** Hits (what the watching service reported) and deposits. */

import { Type } from '@sinclair/typebox';
import { getDb } from '../db/connection.js';
import { defineMethod, invalid, notFound, upstream, PageQuery, Paged, paging, pageOf } from './define.js';
import { WalletRef, requireWallet, resolveToken, countOf } from './common.js';
import { Hit, DEPOSIT_STATUS_NAME, SEND_STATUS_NAME } from './entities.js';
import { DepositStatus, SendStatus, sendAmountShown } from '../shared/status.js';
import { getBlockchainConfig } from '../shared/blockchains.js';
import { manualDeposit } from '../wallets/manual-deposit.js';
import { verifyAndConfirm, scheduleVerify } from '../workers/tx-processor.js';
import { logEvent } from '../shared/wallet-log.js';
import { changed } from '../events/bus.js';

export const hitsList = defineMethod({
  name: 'hits.list',
  summary: 'What the watching service reported, newest first, with the deposits and sends it led to',
  description: 'One row — one notification from the service (callback or poll). Hits about addresses not in this '
    + 'cabinet (`wallet_id` 0) are included: they explain why the service called and no money appeared.',
  access: 'view',
  input: Type.Object({
    ...WalletRef, ...PageQuery,
    kind: Type.Optional(Type.String({ description: 'address | txid | other' })),
    txid: Type.Optional(Type.String({ description: 'Substring of the txid' })),
  }),
  output: Paged(Hit),
  async handler(ctx, input) {
    const db = getDb();
    const w = await requireWallet(ctx, input);
    const { page, perPage, offset } = paging(input);
    let q = db('hooks').where('blockchain', w.blockchain).where(function () { this.where('wallet_id', w.id).orWhere('wallet_id', 0); });
    if (input.kind) q = q.where('kind', input.kind);
    const txid = (input.txid || '').trim();
    if (txid) q = q.where('txid', 'like', `%${txid}%`);
    const total = await countOf(q);
    const rows = await q.clone().orderBy('id', 'desc').limit(perPage).offset(offset) as any[];

    const txids = [...new Set(rows.map((r) => r.txid).filter(Boolean))] as string[];
    const deposits = txids.length ? await db('deposits').where('wallet_id', w.id).whereIn('txid', txids) as any[] : [];
    const sends = txids.length ? await db('sends').where('wallet_id', w.id).whereIn('txid', txids) as any[] : [];
    const head = parseInt((await db('settings').where('key', `chain_head_${w.blockchain}`).first())?.value || '0', 10);

    return pageOf(rows.map((r) => {
      const s = sends.find((x) => x.txid === r.txid);
      return {
        id: r.id, wallet_id: r.wallet_id, blockchain: r.blockchain, kind: r.kind, source: r.source,
        txid: r.txid ?? null, height: r.height ?? null, address: r.address ?? null,
        tag: r.tag == null ? null : Number(r.tag), reorg: !!r.reorg,
        note: r.note ?? null, created_at: Number(r.created_at),
        deposits: deposits
          .filter((d) => d.txid === r.txid && (!r.address || String(d.to_address || '').toLowerCase() === String(r.address).toLowerCase()))
          .map((d) => ({
            id: d.id, amount: String(d.amount), token_symbol: d.token_symbol ?? null, status: Number(d.status),
            status_name: DEPOSIT_STATUS_NAME[Number(d.status)] || String(d.status),
            confirmations: d.status === DepositStatus.FirstSent && d.block_number ? Math.max(0, head - d.block_number + 1) : 0,
          })),
        send: s ? {
          id: s.id, status: Number(s.status), status_name: SEND_STATUS_NAME[Number(s.status)] || String(s.status),
          amount: String(sendAmountShown(s)), token_symbol: s.token_symbol ?? null, to_address: s.to_address,
          confirmations: Number(s.status) === SendStatus.Confirming && s.block_number ? Math.max(0, head - Number(s.block_number) + 1) : 0,
        } : null,
      };
    }), total, page, perPage);
  },
});

export const depositsVerify = defineMethod({
  name: 'deposits.verify',
  summary: 'Check a deposit against the network again',
  description: 'Resets the check attempts, so a deposit that ran out of them gets a fresh round. A final deposit is only '
    + 're-checked: its status stays, and the final notification is not sent again.',
  access: 'full',
  input: Type.Object({ ...WalletRef, deposit_id: Type.Integer() }),
  output: Type.Object({ ok: Type.Literal(true) }),
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const db = getDb();
    const dep = await db('deposits').where('id', input.deposit_id).where('wallet_id', w.id).first();
    if (!dep) throw notFound('deposit_not_found', 'Deposit not found');
    if (dep.status !== DepositStatus.Final) {
      await db('deposits').where('id', dep.id).update({ status: DepositStatus.Maturing, check_attempts: 0 });
      changed(w.id, 'hits');
    }
    scheduleVerify('deposit', dep.id, () => verifyAndConfirm({ ...dep, check_attempts: 0 }, w.blockchain)
      .catch((err: any) => { logEvent(w.user_id, w.id, 'tx', dep.txid, 'Verify deposit', err?.message || String(err), true); }));
    return { ok: true as const };
  },
});

export const depositsManual = defineMethod({
  name: 'deposits.manual',
  summary: 'Record a deposit the watcher missed: by txid, or by scanning an address’s latest transactions',
  description: 'Goes through the same path as a caught deposit — thresholds, duplicates, notifications, forwarding — '
    + 'so it is indistinguishable from an automatic one.',
  access: 'full',
  input: Type.Object({
    ...WalletRef,
    txid: Type.Optional(Type.String()),
    address: Type.Optional(Type.String({ description: 'An address of this wallet: where to look, and/or the recipient filter' })),
    asset: Type.Optional(Type.String({ description: 'Token contract or symbol id; the native symbol — native only; empty — any' })),
    amount: Type.Optional(Type.String({ pattern: '^\\d+(\\.\\d+)?$', description: 'Record only transfers of exactly this amount' })),
  }),
  output: Type.Object({
    found: Type.Integer({ description: 'Transactions looked at' }),
    recorded: Type.Integer({ description: 'Deposits recorded' }),
    filtered: Type.Integer({ description: 'Transactions where nothing matched the filters' }),
    items: Type.Array(Type.Object({ txid: Type.String(), note: Type.String(), recorded: Type.Integer() })),
  }),
  errors: {
    address_or_txid_required: 'Give a txid or an address',
    txid_required: 'This network cannot list an address’s transactions: give the txid',
    address_not_found: 'Not an address of this wallet',
    lookup_failed: 'The service could not look it up',
  },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const txid = (input.txid || '').trim();
    const address = (input.address || '').trim();
    if (!txid && !address) throw invalid('address_or_txid_required', 'Address or txid required');
    if (!txid && !getBlockchainConfig(w.blockchain).addressScan) {
      throw invalid('txid_required', 'This network cannot list an address’s transactions: give the txid');
    }
    if (address) {
      const own = await getDb()('addresses').where('wallet_id', w.id).whereNull('tag').whereRaw('LOWER(address) = ?', [address.toLowerCase()]).first();
      if (!own) throw notFound('address_not_found', 'Address not found in this wallet', { value: address });
    }
    let asset = '';
    const a = (input.asset || '').trim();
    if (a) {
      if (a === '_' || a.toLowerCase() === getBlockchainConfig(w.blockchain).symbol.toLowerCase()) asset = '_';
      else asset = (await resolveToken(w, a)).contract;
    }
    try {
      return await manualDeposit(w, { txid, address, asset, amount: (input.amount || '').trim() || undefined });
    } catch (err: any) {
      logEvent(w.user_id, w.id, 'tx', txid || address, 'Manual deposit', err?.message || String(err), true);
      throw upstream('lookup_failed', err?.message || String(err), { value: err?.message || String(err) });
    }
  },
});
