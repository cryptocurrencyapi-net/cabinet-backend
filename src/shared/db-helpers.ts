import { getDb } from '../db/connection.js';
import { cutoff24h } from './helpers.js';
import { signRow, signaturesEqual } from './crypto.js';
import { config } from '../config.js';
import { DEPOSIT_PENDING, SendStatus, WEBHOOK_ACTIVE } from './status.js';

export function isUniqueViolation(err: any): boolean {
  const code = String(err?.code || '');
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'ER_DUP_ENTRY' || code === '23505';
}

/** Upsert a key/value into the settings table */
export async function upsertSetting(key: string, value: string): Promise<void> {
  const db = getDb();
  await db('settings')
    .insert({ key, value, updated_at: Date.now() })
    .onConflict('key')
    .merge();
}

export async function getSettings(keys: string[]): Promise<Record<string, string>> {
  const rows = await getDb()('settings').whereIn('key', keys);
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = '';
  for (const r of rows as any[]) out[r.key] = r.value || '';
  return out;
}

/** Upsert a token balance for an address (raw units). */
export async function upsertTokenBalance(addressId: number, tokenId: number, balance: string): Promise<void> {
  await getDb()('address_token_balances')
    .insert({ address_id: addressId, token_id: tokenId, balance, updated_at: Date.now() })
    .onConflict(['address_id', 'token_id'])
    .merge();
}

export async function findToken(walletId: number, contract: string): Promise<any | null> {
  const row = await getDb()('tokens')
    .where('wallet_id', walletId)
    .whereRaw('LOWER(contract) = ?', [contract.toLowerCase()])
    .first();
  return row || null;
}

export async function findAddress(walletId: number, address: string): Promise<any | null> {
  const row = await getDb()('addresses')
    .where('wallet_id', walletId)
    .whereNull('tag')
    .whereRaw('LOWER(address) = ?', [address.toLowerCase()])
    .first();
  return row || null;
}

export async function forwardRecipient(own: string | null, walletForward: string | null, primaryId: number | null): Promise<string | null> {
  if (own || walletForward) return own || walletForward;
  if (!primaryId) return null;
  const primary = await getDb()('addresses').where('id', primaryId).first();
  return primary?.address ?? null;
}

export const SEND_SIGNED_FIELDS = [
  'wallet_id', 'address_id', 'from_address', 'to_address', 'amount', 'token_contract', 'dest_tag', 'comment', 'spend_temporary', 'is_sweep', 'type',
] as const;
export const WEBHOOK_SIGNED_FIELDS = ['user_id', 'wallet_id', 'url', 'payload', 'channel_id'] as const;

type SignedTable = 'sends' | 'webhook_queue';
const SIGNED_FIELDS: Record<SignedTable, readonly string[]> = {
  sends: SEND_SIGNED_FIELDS,
  webhook_queue: WEBHOOK_SIGNED_FIELDS,
};

const FLAG_FIELDS = new Set(['spend_temporary', 'is_sweep']);
const COLUMN_DEFAULTS: Record<string, unknown> = { type: 'manual' };

function signedValue(field: string, row: Record<string, unknown>): unknown {
  const v = row[field];
  if (FLAG_FIELDS.has(field)) return v === true || Number(v) === 1 ? 1 : 0;
  if (v === undefined && field in COLUMN_DEFAULTS) return COLUMN_DEFAULTS[field];
  return v;
}

function rowSignature(table: SignedTable, id: number, row: Record<string, unknown>): string {
  return signRow(table, id, SIGNED_FIELDS[table].map((f) => signedValue(f, row)), config.encryptionKey);
}

export async function insertSigned(table: SignedTable, row: Record<string, unknown>): Promise<number> {
  return getDb().transaction(async (trx) => {
    const [id] = await trx(table).insert(row);
    await trx(table).where('id', id).update({ signature: rowSignature(table, id, row) });
    return id as number;
  });
}

export function verifyRow(table: SignedTable, row: Record<string, unknown> & { id: number; signature?: string | null }): boolean {
  return signaturesEqual(row.signature, rowSignature(table, row.id, row));
}

export async function countPendingDeposits(walletId: number): Promise<number> {
  const row = await getDb()('deposits')
    .where('wallet_id', walletId)
    .whereIn('status', DEPOSIT_PENDING)
    .count('id as count')
    .first();
  return Number((row as any).count);
}

export async function countPendingSends(walletId: number): Promise<number> {
  const row = await getDb()('sends')
    .where('wallet_id', walletId)
    .where('status', '<', SendStatus.Confirmed)
    .count('id as count')
    .first();
  return Number((row as any).count);
}

export async function countPendingNotifications(walletId: number): Promise<number> {
  const row = await getDb()('webhook_queue')
    .where('wallet_id', walletId)
    .whereIn('status', WEBHOOK_ACTIVE)
    .count('id as count')
    .first();
  return Number((row as any).count);
}

export async function countAddressConversion(walletId: number): Promise<{ paid: number; total: number }> {
  const rows = await getDb()('addresses')
    .where('wallet_id', walletId)
    .where('is_fixed', false)
    .where('created_at', '>=', cutoff24h())
    .select('last_deposit_at');

  return {
    paid: rows.filter((r: any) => r.last_deposit_at).length,
    total: rows.length,
  };
}

export async function addressBadgeText(walletId: number): Promise<string> {
  const { paid, total } = await countAddressConversion(walletId);
  return total ? `${paid} / ${total}` : '';
}
