import { getDb } from '../db/connection.js';
import { coreGetTx, coreGetIncomingTransactions } from '../shared/core-api.js';
import { handleAddressHit } from '../workers/tx-processor.js';
import { logEvent } from '../shared/wallet-log.js';
import { formatTokenAmount } from './service.js';
import { getBlockchainConfig, normalizeAddress } from '../shared/blockchains.js';
import { normalizeAmount } from '../shared/units.js';

const LOOKUP_LIMIT = 50;

export interface ManualDepositInput {
  txid?: string;
  address?: string;
  asset?: string;
  amount?: string;
}

export interface ManualDepositItem {
  txid: string;
  note: string;
  recorded: number;
}

export interface ManualDepositResult {
  found: number;
  recorded: number;
  filtered: number;
  items: ManualDepositItem[];
}

interface TxEntry {
  txid: string;
  height: number | null;
  ts?: number;
  status: unknown;
  amounts: Record<string, Record<string, string>>;
  tag?: string | number | null;
  service?: string | null;
}

function rejectReason(status: unknown): string {
  if (typeof status === 'number') {
    if (status === -2) return 'transaction not found or dropped';
    if (status === -1) return 'transaction reverted';
    if (status === 0) return 'not in a block yet';
    return status > 0 ? '' : `unexpected status ${status}`;
  }
  if (status === 'ok' || status === 'success') return '';
  return `transaction not confirmed (${String(status)})`;
}

function collectCredits(
  amounts: Record<string, Record<string, string>>,
  asset: string,
  known: Set<string> | null,
): Record<string, Record<string, string>> {
  const credits: Record<string, Record<string, string>> = {};
  for (const [assetKey, movements] of Object.entries(amounts || {})) {
    if (!movements || typeof movements !== 'object') continue;
    if (asset === '_' && assetKey !== '_') continue;
    if (asset && asset !== '_' && assetKey.toLowerCase() !== asset.toLowerCase()) continue;
    if (known && !known.has(assetKey.toLowerCase())) continue;

    for (const [addr, val] of Object.entries(movements)) {
      if (typeof val !== 'string' || !val.startsWith('+')) continue;
      const key = addr.toLowerCase();
      if (!credits[key]) credits[key] = {};
      credits[key][assetKey] = val.slice(1);
    }
  }
  return credits;
}

function filterByAmount(
  credits: Record<string, Record<string, string>>,
  blockchain: string,
  want: string,
  decimals: Map<string, number>,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [addr, assets] of Object.entries(credits)) {
    const kept: Record<string, string> = {};
    for (const [assetKey, raw] of Object.entries(assets)) {
      let human = raw;
      if (assetKey !== '_') {
        const d = decimals.get(assetKey.toLowerCase());
        if (d === undefined) continue;
        human = formatTokenAmount(blockchain, raw, d);
      }
      if (normalizeAmount(human) === want) kept[assetKey] = raw;
    }
    if (Object.keys(kept).length) out[addr] = kept;
  }
  return out;
}

export async function manualDeposit(wallet: any, input: ManualDepositInput): Promise<ManualDepositResult> {
  const db = getDb();
  const txid = (input.txid || '').trim();
  const address = normalizeAddress(wallet.blockchain, (input.address || '').trim());
  const asset = (input.asset || '').trim();
  const amount = (input.amount || '').trim();

  let entries: TxEntry[] = [];

  if (address && getBlockchainConfig(wallet.blockchain).addressScan) {
    const list = await coreGetIncomingTransactions(wallet.blockchain, address, {
      contract: asset && asset !== '_' ? asset : undefined,
      limit: LOOKUP_LIMIT,
    });
    entries = list.map((e: any) => ({
      txid: String(e.txid || ''),
      height: e.height != null && e.height !== '' ? Number(e.height) : null,
      ts: e.timestamp ? Number(e.timestamp) * 1000 : undefined,
      status: e.status,
      amounts: e.amounts || {},
      tag: e.tag ?? null,
    })).filter((e: TxEntry) => e.txid);

    if (txid) {
      entries = entries.filter((e) => e.txid.toLowerCase() === txid.toLowerCase());
    }
  }

  if (txid && !entries.length) {
    const info = await coreGetTx(wallet.blockchain, txid);
    entries = [{
      txid,
      height: info.blockNumber,
      status: info.confirmations,
      amounts: info.parsed?.amounts || {},
      tag: info.parsed?.tag ?? null,
      service: info.parsed?.service ?? null,
    }];
  }

  let known: Set<string> | null = null;
  if (!txid) {
    const contracts = await db('tokens').where('wallet_id', wallet.id).pluck('contract');
    known = new Set<string>(['_', ...contracts.map((c: string) => c.toLowerCase())]);
  }

  const decimals = new Map<string, number>();
  if (amount) {
    const rows = await db('tokens').where('wallet_id', wallet.id).select('contract', 'decimals');
    for (const t of rows) decimals.set(String(t.contract).toLowerCase(), t.decimals);
  }
  const want = amount ? normalizeAmount(amount) : '';

  const creditsOf = (entry: TxEntry, knownSet: Set<string> | null) => {
    const credits = collectCredits(entry.amounts, asset, knownSet);
    return amount ? filterByAmount(credits, wallet.blockchain, want, decimals) : credits;
  };

  const result: ManualDepositResult = { found: entries.length, recorded: 0, filtered: 0, items: [] };

  for (const entry of entries) {
    if (known && !Object.keys(creditsOf(entry, known)).length) {
      result.filtered++;
      result.found--;
      continue;
    }

    const item: ManualDepositItem = { txid: entry.txid, note: '', recorded: 0 };
    result.items.push(item);

    const reason = rejectReason(entry.status);
    if (reason) {
      item.note = reason;
      continue;
    }
    if (!entry.height) {
      item.note = 'not in a block yet';
      continue;
    }

    const credits = creditsOf(entry, known);
    const lowered = Object.keys(credits);
    if (!lowered.length) {
      const what = [asset ? 'this asset' : '', amount ? `amount ${amount}` : '']
        .filter(Boolean).join(' / ');
      item.note = what ? `no incoming transfer of ${what}` : 'no incoming transfer';
      continue;
    }

    let rows = await db('addresses')
      .where('wallet_id', wallet.id)
      .whereNull('tag')
      .whereRaw(`LOWER(address) IN (${lowered.map(() => '?').join(',')})`, lowered);
    if (address) {
      rows = rows.filter((r: any) => r.address.toLowerCase() === address.toLowerCase());
    }
    if (!rows.length) {
      item.note = 'no address of this wallet received funds';
      continue;
    }

    const notes: string[] = [];
    for (const row of rows) {
      const hit = await handleAddressHit(wallet.blockchain, {
        txid: entry.txid,
        height: entry.height,
        reorg: false,
        address: row.address,
        amounts: credits[row.address.toLowerCase()],
        ts: entry.ts,
        tag: entry.tag ?? null,
        service: entry.service ?? null,
      });
      item.recorded += hit.inserted;
      if (hit.inserted) notes.push(`recorded ${hit.inserted} deposit(s) on ${row.address}`);
      if (hit.duplicates) notes.push(`already recorded on ${row.address}`);
      notes.push(...hit.skipped);
    }

    result.recorded += item.recorded;
    item.note = notes.join('; ');
  }

  logEvent(
    wallet.user_id, wallet.id, 'tx', txid || address, 'Manual deposit',
    `${result.recorded} recorded of ${result.found} transaction(s)`
      + (result.filtered ? `, ${result.filtered} with unknown assets skipped` : ''),
    result.recorded === 0,
  );

  return result;
}
