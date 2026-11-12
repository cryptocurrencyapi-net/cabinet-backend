import { randomInt } from 'crypto';
import { getDb } from '../db/connection.js';
import { deriveAddress, importPrivateKey, isValidAddress } from './service.js';
import { changePrimaryAddress } from './primary.js';
import { logEvent } from '../shared/wallet-log.js';
import { changed, counters } from '../events/bus.js';
import { addressBadgeText, findAddress, isUniqueViolation } from '../shared/db-helpers.js';
import { subscribeAddress, FIXED_TTL } from '../workers/watch-worker.js';
import { usesDestinationTags, normalizeAddress } from '../shared/blockchains.js';

interface WalletRow {
  id: number;
  user_id: number;
  blockchain: string;
  seed_encrypted: string;
  next_index: number;
  primary_address_id: number | null;
}

interface AddrRow {
  id: number;
  wallet_id: number;
  path_index: number;
  address: string;
  label: string | null;
  is_fixed: boolean | number;
  enabled: boolean | number;
  private_key_encrypted: string | null;
  fee_address: string | null;
  forward_address: string | null;
  callback_url: string | null;
  unique_id: string | null;
  tag?: number | string | null;
  created_at: number;
}

export interface CreateAddressOpts {
  label?: string | null;
  uniqId?: string | null;
  privateKey?: string | null;
  isFixed?: boolean;
  isPrimary?: boolean;
  feeAddress?: string | null;
  forwardAddress?: string | null;
  /** '-' = explicitly disable IPN for this address */
  callbackUrl?: string | null;
  /**
   * Never restore an existing row by uniqId/label (`addresses.clone`): the label travels with the
   * clone, but another address of the target wallet may use the same value as its key. The key is
   * stored only if it is still free there.
   */
  noReuse?: boolean;
  tag?: number | null;
  tagAddress?: string | null;
  watchTtlSeconds?: number | null;
  forceNew?: boolean;
  existingAddress?: string | null;
}

export type CreateAddressError =
  | 'invalid_private_key'
  | 'duplicate_address'
  | 'invalid_forward'
  | 'invalid_fee'
  | 'fee_not_in_wallet'
  | 'no_forwarding'
  | 'tag_or_address'
  | 'tag_address_invalid'
  | 'tag_not_supported'
  | 'invalid_tag'
  | 'tag_taken'
  | 'address_not_supported';

export const MAX_TAG = 4294967295;
const RANDOM_TAG_MAX = 999999;

export type CreateAddressResult =
  | { ok: true; addr: AddrRow; created: boolean }
  | { ok: false; error: CreateAddressError };

function trimOrNull(v: string | null | undefined): string | null {
  if (v == null) return null;
  const t = v.trim();
  return t === '' ? null : t;
}

export async function validateOverrides(
  blockchain: string,
  walletId: number,
  selfAddress: string | null,
  feeAddr: string | null,
  fwdAddr: string | null,
): Promise<CreateAddressError | null> {
  if (fwdAddr && !isValidAddress(blockchain, fwdAddr)) return 'invalid_forward';
  if (feeAddr) {
    if (!isValidAddress(blockchain, feeAddr)) return 'invalid_fee';
    if (selfAddress && feeAddr.toLowerCase() === selfAddress.toLowerCase()) return 'invalid_fee';
    if (!(await findAddress(walletId, feeAddr))) return 'fee_not_in_wallet';
  }
  return null;
}

/**
 * Single source of truth for creating (or restoring by uniqID/label) an address in a wallet.
 * Used by UI POST /wallets/:id/addresses and the external API `/api/{net}/.give`.
 *
 * Idempotency: when `uniqId` (or `label` if uniqId is absent) matches an existing address
 * in the wallet, returns it and updates mutable fields. Otherwise creates a new HD-derived
 * (or imported via privateKey) address.
 *
 * Side effects: increments wallets.next_index for HD derivation, writes a history log,
 * broadcasts a `tableReload: 'addresses'` over WebSocket so live tables refresh.
 */
export async function createOrGetAddress(
  wallet: WalletRow,
  opts: CreateAddressOpts,
  attempt = 0,
): Promise<CreateAddressResult> {
  const db = getDb();
  const again = (err: unknown) => {
    if (isUniqueViolation(err) && attempt < 2) return createOrGetAddress(wallet, opts, attempt + 1);
    throw err;
  };

  const label = trimOrNull(opts.label ?? null);
  const uniqId = trimOrNull(opts.uniqId ?? null);
  const uniqueValue = uniqId ?? label;
  const feeAddr = trimOrNull(opts.feeAddress ?? null);
  const fwdAddr = trimOrNull(opts.forwardAddress ?? null);
  const callbackUrl = trimOrNull(opts.callbackUrl ?? null);
  const wantPrimary = !!opts.isPrimary;
  const askedFixed = wantPrimary || !!opts.isFixed;
  const tagAddress = trimOrNull(opts.tagAddress ?? null);
  const watchTtl = opts.watchTtlSeconds ? Math.min(opts.watchTtlSeconds, FIXED_TTL) : null;
  const existingAddress = trimOrNull(opts.existingAddress ?? null);
  const noReuse = !!opts.noReuse || !!opts.forceNew;

  const overrides: Record<string, unknown> = {};
  if (label !== null) overrides.label = label;
  if (feeAddr !== null) overrides.fee_address = feeAddr;
  if (fwdAddr !== null) overrides.forward_address = fwdAddr;
  if (callbackUrl !== null) overrides.callback_url = callbackUrl;
  if (watchTtl !== null) overrides.watch_ttl_seconds = watchTtl;

  const restore = async (row: any, extra: Record<string, unknown>, note: string): Promise<CreateAddressResult> => {
    const valErr = await validateOverrides(wallet.blockchain, wallet.id, row.address, feeAddr, fwdAddr);
    if (valErr) return { ok: false, error: valErr };
    const update = { ...overrides, ...extra };
    if (Object.keys(update).length > 0) await db('addresses').where('id', row.id).update(update);
    if (wantPrimary && row.is_fixed && row.enabled) await changePrimaryAddress(wallet.id, { id: row.id });
    logEvent(wallet.user_id, wallet.id, 'addr', row.address, 'Address restored', note);
    subscribeAddress(row.id).catch(() => {});
    changed(wallet.id, 'addresses');
    return { ok: true, addr: await db('addresses').where('id', row.id).first() as AddrRow, created: false };
  };

  const tagChain = usesDestinationTags(wallet.blockchain);
  const wantFixed = askedFixed || tagChain;

  if (existingAddress) {
    if (tagChain && (feeAddr || fwdAddr)) return { ok: false, error: 'no_forwarding' };
    const found = await findAddress(wallet.id, normalizeAddress(wallet.blockchain, existingAddress));
    if (!found) return { ok: false, error: 'address_not_supported' };
    const keyFree = uniqueValue && !found.unique_id
      && !(await db('addresses').where('wallet_id', wallet.id).where('unique_id', uniqueValue).first());
    return restore(found, keyFree ? { unique_id: uniqueValue } : {}, `address=${found.address}`).catch(again);
  }

  if (tagChain) {
    if (feeAddr || fwdAddr) return { ok: false, error: 'no_forwarding' };
    if (!askedFixed && !opts.privateKey?.trim()) {
      return createOrGetTag(wallet, { label, uniqueValue, callbackUrl, tag: opts.tag ?? null, onAddress: tagAddress, noReuse, forceNew: !!opts.forceNew }).catch(again);
    }
    if (opts.tag != null || tagAddress) return { ok: false, error: 'tag_or_address' };
  } else if (opts.tag != null || tagAddress) {
    return { ok: false, error: 'tag_not_supported' };
  }

  // --- Idempotent return path ---
  if (uniqueValue && !noReuse) {
    const existing = await db('addresses')
      .where('wallet_id', wallet.id)
      .where('unique_id', uniqueValue)
      .first();
    if (existing) return restore(existing, {}, `unique_id=${uniqueValue}`);
  }

  // --- Create new ---
  let address: string;
  let pathIndex: number;
  let privateKeyEncrypted: string | null = null;

  if (opts.privateKey && opts.privateKey.trim()) {
    try {
      const r = importPrivateKey(wallet.blockchain, opts.privateKey);
      address = r.address;
      privateKeyEncrypted = r.keyEncrypted;
      pathIndex = -1;
    } catch {
      return { ok: false, error: 'invalid_private_key' };
    }

    const dup = await findAddress(wallet.id, address);
    if (dup) {
      // If idempotency is active, treat as restore. Otherwise refuse — never silently overwrite.
      if (uniqueValue && !noReuse) return restore(dup, { unique_id: uniqueValue }, `unique_id=${uniqueValue} (existing import)`);
      return { ok: false, error: 'duplicate_address' };
    }
  } else {
    pathIndex = await claimNextIndex(wallet);
    address = deriveAddress(wallet.blockchain, wallet.seed_encrypted, pathIndex);
  }

  const valErr = await validateOverrides(wallet.blockchain, wallet.id, address, feeAddr, fwdAddr);
  if (valErr) return { ok: false, error: valErr };

  const keyTaken = !!(noReuse && uniqueValue
    && await db('addresses').where('wallet_id', wallet.id).where('unique_id', uniqueValue).first());

  let insertedId: number;
  try {
    [insertedId] = await db('addresses').insert({
      wallet_id: wallet.id,
      path_index: pathIndex,
      address,
      address_key: address.toLowerCase(),
      label,
      is_fixed: wantFixed,
      enabled: true,
      private_key_encrypted: privateKeyEncrypted,
      fee_address: feeAddr,
      forward_address: fwdAddr,
      callback_url: callbackUrl,
      unique_id: keyTaken ? null : uniqueValue,
      watch_ttl_seconds: watchTtl,
      created_at: Date.now(),
    });
  } catch (err) {
    return again(err);
  }

  if (opts.forceNew && keyTaken) await moveUniqueKey(wallet.id, uniqueValue!, insertedId);

  if (wantPrimary && wantFixed) {
    await changePrimaryAddress(wallet.id, { id: insertedId });
  }

  logEvent(
    wallet.user_id, wallet.id, 'addr', address,
    'Address created',
    privateKeyEncrypted ? 'imported' : `index=${pathIndex}`,
  );
  changed(wallet.id, 'addresses');
  await counters(wallet.id, 'addresses');

  // Register with the service right away — waiting for the renewal pass would
  // leave a window in which a deposit to a fresh address goes unnoticed.
  subscribeAddress(insertedId).catch(() => {});

  const created = await db('addresses').where('id', insertedId).first();
  return { ok: true, addr: created as AddrRow, created: true };
}

async function moveUniqueKey(walletId: number, value: string, toId: number): Promise<void> {
  await getDb().transaction(async (trx) => {
    await trx('addresses').where('wallet_id', walletId).where('unique_id', value).update({ unique_id: null });
    await trx('addresses').where('id', toId).update({ unique_id: value });
  });
}

async function claimNextIndex(wallet: WalletRow): Promise<number> {
  const db = getDb();
  let index = Number(wallet.next_index);
  for (;;) {
    const claimed = await db('wallets').where('id', wallet.id).where('next_index', index).update({ next_index: index + 1 });
    if (claimed) {
      wallet.next_index = index + 1;
      return index;
    }
    const fresh = await db('wallets').where('id', wallet.id).first('next_index');
    if (!fresh) throw new Error(`Wallet #${wallet.id} not found`);
    index = Number(fresh.next_index);
  }
}

async function createOrGetTag(
  wallet: WalletRow,
  o: { label: string | null; uniqueValue: string | null; callbackUrl: string | null; tag: number | null; onAddress: string | null; noReuse: boolean; forceNew: boolean },
): Promise<CreateAddressResult> {
  const db = getDb();
  if (o.tag != null && !(Number.isInteger(o.tag) && o.tag >= 1 && o.tag <= MAX_TAG)) return { ok: false, error: 'invalid_tag' };

  if (o.uniqueValue && !o.noReuse) {
    const existing = await db('addresses').where('wallet_id', wallet.id).where('unique_id', o.uniqueValue).first();
    if (existing) {
      const update: Record<string, unknown> = {};
      if (o.label !== null) update.label = o.label;
      if (o.callbackUrl !== null) update.callback_url = o.callbackUrl;
      if (Object.keys(update).length) await db('addresses').where('id', existing.id).update(update);
      logEvent(wallet.user_id, wallet.id, 'addr', existing.address, 'Tag restored', `tag=${existing.tag}, unique_id=${o.uniqueValue}`);
      changed(wallet.id, 'addresses');
      return { ok: true, addr: await db('addresses').where('id', existing.id).first(), created: false };
    }
  }

  let base: any;
  if (o.onAddress) {
    base = await findAddress(wallet.id, o.onAddress);
    if (!base || !base.is_fixed || !base.enabled) return { ok: false, error: 'tag_address_invalid' };
  } else {
    base = wallet.primary_address_id ? await db('addresses').where('id', wallet.primary_address_id).first() : null;
    if (!base) throw new Error('The wallet has no primary address to issue tags on');
  }

  const keyTaken = !!(o.noReuse && o.uniqueValue
    && await db('addresses').where('wallet_id', wallet.id).where('unique_id', o.uniqueValue).first());

  const row = {
    wallet_id: wallet.id, path_index: base.path_index, address: base.address, label: o.label,
    is_fixed: false, enabled: true, callback_url: o.callbackUrl, unique_id: keyTaken ? null : o.uniqueValue, created_at: Date.now(),
  };
  const taken = async (tag: number) => !!(await db('addresses').where('wallet_id', wallet.id).where('tag', tag).first());

  let insertedId: number | null = null;
  if (o.tag != null) {
    if (await taken(o.tag)) return { ok: false, error: 'tag_taken' };
    try {
      [insertedId] = await db('addresses').insert({ ...row, tag: o.tag });
    } catch (err) {
      if (await taken(o.tag)) return { ok: false, error: 'tag_taken' };
      throw err;
    }
  } else {
    for (let attempt = 0; attempt < 20 && insertedId == null; attempt++) {
      const tag = randomInt(1, RANDOM_TAG_MAX + 1);
      if (await taken(tag)) continue;
      try {
        [insertedId] = await db('addresses').insert({ ...row, tag });
      } catch (err) {
        if (!(await taken(tag))) throw err;
      }
    }
    if (insertedId == null) return { ok: false, error: 'tag_taken' };
  }

  if (o.forceNew && keyTaken) await moveUniqueKey(wallet.id, o.uniqueValue!, insertedId!);

  const created = await db('addresses').where('id', insertedId).first();
  logEvent(wallet.user_id, wallet.id, 'addr', base.address, 'Tag created', `tag=${created.tag}`);
  changed(wallet.id, 'addresses');
  await counters(wallet.id, 'addresses');
  return { ok: true, addr: created, created: true };
}
