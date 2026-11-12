/** Addresses of a wallet and their balances. */

import { Type } from '@sinclair/typebox';
import { callbackUrlProblem } from '../shared/callback-url.js';
import { getDb } from '../db/connection.js';
import { defineMethod, invalid, notFound, conflict, upstream, PageQuery, Paged, paging, pageOf, Nullable, userOf } from './define.js';
import { WalletRef, requireWallet, requireAddress, resolveAddressString, resolveToken, countOf } from './common.js';
import { Address, toAddresses } from './entities.js';
import { createOrGetAddress, MAX_TAG, type CreateAddressError } from '../wallets/create-address.js';
import { getAddressPublicKey, getAddressPrivateKey } from '../wallets/service.js';
import { refreshBalance, refreshOldestBalances, BALANCE_ROUND_MAX, BALANCE_ROUND_MS, sumDecimalStrings, sumTokenRaws } from '../wallets/balance.js';
import { subscribeAddress, unsubscribeAddress, renewAddressWatch } from '../workers/watch-worker.js';
import { config } from '../config.js';
import { getBlockchainConfig, isUtxo } from '../shared/blockchains.js';
import { formatTokenAmount } from '../wallets/service.js';
import { logEvent } from '../shared/wallet-log.js';
import { findAddress } from '../shared/db-helpers.js';
import { changed } from '../events/bus.js';

const CREATE_ERRORS: Record<CreateAddressError, string> = {
  invalid_private_key: 'Invalid private key',
  duplicate_address: 'Address already exists in this wallet',
  invalid_forward: 'Invalid forward address',
  invalid_fee: 'Invalid fee source address',
  fee_not_in_wallet: 'Fee source address not found in this wallet',
  no_forwarding: 'Destination tags instead of temporary addresses: nothing is forwarded, so no forward or fee overrides',
  tag_or_address: 'Either a destination tag (`tag`, `tag_address`) or a new fixed address (`is_fixed`, `private_key`), not both',
  tag_address_invalid: 'Not an enabled fixed address of this wallet',
  tag_not_supported: 'This blockchain has no destination tags',
  invalid_tag: `A destination tag is a whole number from 1 to ${MAX_TAG}`,
  tag_taken: 'This destination tag is already issued in this wallet',
  address_not_supported: 'Not an address of this wallet: addresses without a private key here are not supported',
};

export const addressesList = defineMethod({
  name: 'addresses.list',
  summary: 'Addresses of a wallet: newest temporary first, fixed at the end',
  access: 'view',
  input: Type.Object({
    ...WalletRef,
    ...PageQuery,
    search: Type.Optional(Type.String({ description: 'Substring of the address or label' })),
    fixed: Type.Optional(Type.Boolean({ description: 'Only fixed (true) or only temporary (false)' })),
  }),
  output: Paged(Address),
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const { page, perPage, offset } = paging(input);
    let q = getDb()('addresses').where('wallet_id', w.id);
    const s = (input.search || '').trim();
    if (s) {
      q = q.where(function () {
        this.where('address', 'like', `%${s}%`).orWhere('label', 'like', `%${s}%`);
        if (/^\d{1,10}$/.test(s)) this.orWhere('tag', Number(s));
      });
    }
    if (input.fixed !== undefined) q = q.where('is_fixed', input.fixed);
    const total = await countOf(q);
    const rows = await q.clone().orderBy('is_fixed', 'asc').orderBy('created_at', 'desc').limit(perPage).offset(offset);
    return pageOf(await toAddresses(w, rows as any[]), total, page, perPage);
  },
});

export const addressesCreate = defineMethod({
  name: 'addresses.create',
  summary: 'Create an address, or return the existing one with the same unique id',
  description: 'Without `private_key` the next HD address of the wallet seed is derived; with it the key is imported. '
    + 'If `unique_id` (or, when absent, `label`) matches an existing address, that address is returned and its '
    + 'overrides are updated — safe to repeat. The address is subscribed for watching right away. '
    + 'On a blockchain with destination tags (`meta.blockchains[].destination_tags`, XRP) there are no temporary '
    + 'addresses: without `is_fixed`/`is_primary`/`private_key` this issues a destination tag on a fixed address '
    + '(`tag_address`, default — the primary): a random one up to 999999, or `tag`; `label`, `unique_id`, '
    + '`callback_url` apply. With them it creates a fixed address; the key to import is a seed `s…` or `sEd…`.',
  access: 'full',
  input: Type.Object({
    ...WalletRef,
    label: Type.Optional(Nullable(Type.String({ maxLength: 255 }))),
    unique_id: Type.Optional(Nullable(Type.String({ maxLength: 255, description: 'Idempotency key; defaults to `label`' }))),
    is_fixed: Type.Optional(Type.Boolean({ description: 'Fixed addresses keep funds; temporary ones forward deposits away' })),
    is_primary: Type.Optional(Type.Boolean({ description: 'Make it primary (implies fixed)' })),
    private_key: Type.Optional(Nullable(Type.String({ description: 'Import this key instead of deriving' }))),
    fee_address: Type.Optional(Nullable(Type.String())),
    forward_address: Type.Optional(Nullable(Type.String())),
    callback_url: Type.Optional(Nullable(Type.String({ description: 'Webhook URL for this address; `-` — no notifications' }))),
    reveal_private_key: Type.Optional(Type.Boolean({ description: 'Return the private key — only when the account allows it (`api_expose_private_key`)' })),
    tag: Type.Optional(Nullable(Type.Integer({ minimum: 1, maximum: MAX_TAG, description: 'Destination tags only: this tag instead of a random one' }))),
    tag_address: Type.Optional(Nullable(Type.String({ description: 'Destination tags only: the enabled fixed address to put the tag on; default — the primary' }))),
    watch_ttl_seconds: Type.Optional(Nullable(Type.Integer({ minimum: 1, description: 'Temporary address: watch it this long (never shorter than the cabinet setting, at most a year); a deposit starts the term again' }))),
    force_new: Type.Optional(Type.Boolean({ description: 'Create a new address even if `unique_id` (or `label`) is taken: the key moves to the new one, the old address keeps working' })),
    existing_address: Type.Optional(Nullable(Type.String({ description: 'Return this address of the wallet and update its overrides instead of creating one' }))),
  }),
  output: Type.Object({
    address: Address,
    created: Type.Boolean({ description: 'false — an existing address was returned' }),
    public_key: Type.String(),
    private_key: Nullable(Type.String({ description: 'Only with `reveal_private_key` and the account option on' })),
  }),
  errors: { ...CREATE_ERRORS, token_not_found: '`token` given and not in the wallet', invalid_callback_url: 'Not an http(s) URL, or an internal address' },
  emits: ['resource.changed:addresses', 'wallet.counters'],
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const badCallback = callbackUrlProblem(input.callback_url);
    if (badCallback) throw invalid('invalid_callback_url', badCallback);
    const result = await createOrGetAddress(w, {
      label: input.label ?? null,
      uniqId: input.unique_id ?? null,
      privateKey: input.private_key ?? null,
      isFixed: !!input.is_fixed,
      isPrimary: !!input.is_primary,
      feeAddress: input.fee_address ?? null,
      forwardAddress: input.forward_address ?? null,
      callbackUrl: input.callback_url ?? null,
      tag: input.tag ?? null,
      tagAddress: input.tag_address ?? null,
      watchTtlSeconds: input.watch_ttl_seconds ?? null,
      forceNew: !!input.force_new,
      existingAddress: input.existing_address ?? null,
    });
    if (!result.ok) throw invalid(result.error, CREATE_ERRORS[result.error]);

    let privateKey: string | null = null;
    if (input.reveal_private_key && result.addr.tag == null) {
      const user = await getDb()('users').where('id', userOf(ctx)).first();
      if (user?.api_expose_private_key) privateKey = getAddressPrivateKey(result.addr, w);
    }
    const fresh = await getDb()('wallets').where('id', w.id).first();
    const [dto] = await toAddresses(fresh, [result.addr]);
    const keyRow = result.addr.tag != null ? (await findAddress(w.id, result.addr.address)) || result.addr : result.addr;
    return { address: dto, created: result.created, public_key: getAddressPublicKey(keyRow, w), private_key: privateKey };
  },
});

export const addressesUpdate = defineMethod({
  name: 'addresses.update',
  summary: 'Enable/disable a fixed address, or choose which token the interface shows for it',
  access: 'full',
  input: Type.Object({
    ...WalletRef,
    address_id: Type.Integer(),
    enabled: Type.Optional(Type.Boolean({ description: 'Only fixed addresses. A disabled address is not watched' })),
    shown_token_contract: Type.Optional(Nullable(Type.String({ description: 'Token contract; null — the first token' }))),
  }),
  output: Address,
  errors: { not_fixed: 'Only fixed addresses can be disabled', token_not_found: 'No such token in the wallet' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const a = await requireAddress(w, input.address_id);
    const db = getDb();
    if (input.enabled !== undefined && !!input.enabled !== !!a.enabled) {
      if (!a.is_fixed) throw invalid('not_fixed', 'Only fixed addresses can be disabled');
      await db('addresses').where('id', a.id).update({ enabled: input.enabled });
      (input.enabled ? subscribeAddress(a.id) : unsubscribeAddress(a.id)).catch(() => {});
      logEvent(w.user_id, w.id, 'addr', a.address, input.enabled ? 'Address enabled' : 'Address disabled');
    }
    if (input.shown_token_contract !== undefined) {
      const t = input.shown_token_contract ? await resolveToken(w, input.shown_token_contract) : null;
      await db('addresses').where('id', a.id).update({ shown_token_id: t ? t.id : null });
    }
    changed(w.id, 'addresses');
    const [dto] = await toAddresses(w, [await db('addresses').where('id', a.id).first()]);
    return dto;
  },
});

export const addressesClone = defineMethod({
  name: 'addresses.clone',
  summary: 'Import the same key into another wallet with the same address format',
  description: 'The same key gives the same address on all EVM networks. The label and role (fixed) travel; '
    + 'fee/forward overrides stay — they point to addresses of this wallet.',
  access: 'owner',
  input: Type.Object({ ...WalletRef, address_id: Type.Integer(), target_blockchain: Type.String() }),
  output: Type.Object({ address: Address, wallet_id: Type.Integer(), created: Type.Boolean() }),
  errors: { wallet_not_found: 'No wallet for the target blockchain', incompatible: 'Different address format: the clone would not match' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const a = await requireAddress(w, input.address_id);
    const target = await requireWallet(ctx, { blockchain: input.target_blockchain });
    if (target.id === w.id) throw invalid('same_wallet', 'Choose another wallet');
    if (getBlockchainConfig(target.blockchain).coinType !== getBlockchainConfig(w.blockchain).coinType) {
      throw invalid('incompatible', `${target.blockchain} uses a different address format — the clone would not match`);
    }
    // The same key may already be there: the same address, nothing to create.
    const same = await getDb()('addresses').where('wallet_id', target.id).whereRaw('LOWER(address) = ?', [a.address.toLowerCase()]).first();
    if (same) {
      const [dto] = await toAddresses(target, [same]);
      return { address: dto, wallet_id: target.id, created: false };
    }
    const result = await createOrGetAddress(target, {
      label: a.label, uniqId: a.unique_id, privateKey: getAddressPrivateKey(a, w), isFixed: !!a.is_fixed,
      callbackUrl: a.callback_url, noReuse: true,
    });
    let addr: any;
    let created = true;
    if (!result.ok) {
      if (result.error !== 'duplicate_address') throw invalid(result.error, CREATE_ERRORS[result.error]);
      addr = await getDb()('addresses').where('wallet_id', target.id).whereRaw('LOWER(address) = ?', [a.address.toLowerCase()]).first();
      created = false;
    } else {
      addr = result.addr;
      created = result.created;
      logEvent(w.user_id, w.id, 'addr', a.address, `Address cloned to ${target.blockchain}`, `wallet #${target.id}`);
    }
    const [dto] = await toAddresses(target, [addr]);
    return { address: dto, wallet_id: target.id, created };
  },
});

export const addressesRefreshBalance = defineMethod({
  name: 'addresses.refreshBalance',
  summary: 'Read the balance of an address from the network now',
  description: 'Updates the cached balance and sends `address.balance` to open interfaces.',
  access: 'view',
  input: Type.Object({ ...WalletRef, address_id: Type.Integer(), contract: Type.Optional(Nullable(Type.String({ description: 'Token contract; empty — native' }))) }),
  output: Type.Object({ balance: Type.String() }),
  errors: { upstream_error: 'The network did not answer; `balance` in the error is the last known one' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const a = await requireAddress(w, input.address_id);
    const t = input.contract ? await resolveToken(w, input.contract) : null;
    try {
      const { formatted } = await refreshBalance(w, a, t);
      return { balance: formatted };
    } catch (err: any) {
      throw upstream('upstream_error', err?.message || String(err), { balance: t ? null : (a.balance_native ?? null) });
    }
  },
});

export const addressesRenewWatch = defineMethod({
  name: 'addresses.renewWatch',
  summary: 'Start watching an address again, or extend the watch',
  description: 'One paid request to the service. The term starts from now: a year for a fixed address, the cabinet setting '
    + '(or the term of the address, if longer) for a temporary one; `watch_expires_at` in the answer is its end. '
    + 'Deposits that arrived while the address was not watched are not picked up by this: record them as a manual deposit.',
  access: 'full',
  input: Type.Object({ ...WalletRef, address_id: Type.Integer() }),
  output: Address,
  errors: {
    address_disabled: 'A disabled address is not watched: enable it, that subscribes it',
    tag_not_supported: 'A destination tag has no watch of its own: renew the address it is on',
    read_only_instance: 'This backend runs with WORKERS other than `all`',
    upstream_error: 'The service refused or did not answer; the term has not changed',
  },
  emits: ['resource.changed:addresses'],
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const a = await requireAddress(w, input.address_id);
    if (a.tag != null) throw invalid('tag_not_supported', 'A destination tag has no watch of its own: renew the address it is on');
    if (!a.enabled) throw invalid('address_disabled', 'A disabled address is not watched: enable it, that subscribes it');
    if (config.workers !== 'all') throw invalid('read_only_instance', 'This backend instance does not create subscriptions (WORKERS is not "all")');
    try {
      await renewAddressWatch(a.id);
    } catch (err: any) {
      throw upstream('upstream_error', err?.message || String(err));
    }
    logEvent(w.user_id, w.id, 'addr', a.address, 'Watch renewed');
    changed(w.id, 'addresses');
    const [dto] = await toAddresses(w, [await getDb()('addresses').where('id', a.id).first()]);
    return dto;
  },
});

export const balancesGet = defineMethod({
  name: 'balances.get',
  summary: 'Balance from the network: one address, or the sum over all fixed addresses',
  description: 'UTXO wallets in payout mode `temporary` keep their money on the temporary addresses too: `*` adds those '
    + 'whose cached balance is not zero.',
  access: 'view',
  input: Type.Object({
    ...WalletRef,
    address: Type.Optional(Type.String({ description: 'Address; empty — the primary one; `*` — sum of all fixed addresses' })),
    token: Type.Optional(Type.String({ description: 'Token contract or symbol id; empty — native' })),
  }),
  output: Type.Object({ balance: Type.String() }),
  errors: {
    address_not_found: 'Not an address of this wallet', token_not_found: 'No such token in the wallet',
    upstream_error: 'The network did not answer',
  },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const t = await resolveToken(w, input.token);
    const from = (input.address || '').trim();
    if (from === '*') {
      let addrs = await getDb()('addresses').where('wallet_id', w.id).where('is_fixed', true) as any[];
      if (!addrs.length) throw notFound('address_not_found', 'The wallet has no fixed addresses', { value: '*' });
      if (isUtxo(w.blockchain) && w.payout_mode === 'temporary') {
        const temps = await getDb()('addresses').where('wallet_id', w.id).where('is_fixed', false).whereNull('tag') as any[];
        addrs = [...addrs, ...temps.filter((a) => (parseFloat(a.balance_native || '0') || 0) > 0)];
      }
      const raws: string[] = [];
      for (const a of addrs) raws.push((await readBalance(w, a, t)).raw);
      return { balance: t ? sumTokenRaws(raws, w.blockchain, t.decimals) : sumDecimalStrings(raws) };
    }
    const a = await resolveAddressString(w, from);
    return { balance: (await readBalance(w, a, t)).formatted };
  },
});

async function readBalance(...args: Parameters<typeof refreshBalance>): ReturnType<typeof refreshBalance> {
  try {
    return await refreshBalance(...args);
  } catch (err: any) {
    throw upstream('upstream_error', err?.message || String(err));
  }
}

const totalsRunning = new Set<number>();

export const balancesTotal = defineMethod({
  name: 'balances.total',
  summary: 'Native balance of the whole wallet: the sum from the cache, after re-reading the longest-unread addresses',
  description: `Every call re-reads from the network the addresses whose balance was read the longest ago (never read — `
    + `first; one at a time on UTXO networks, as the service requires) for up to ${BALANCE_ROUND_MS / 1000} seconds and at `
    + `most \`limit\` of them, then sums the cached balances of all the `
    + 'addresses. Repeated calls go round the whole wallet, however many addresses it has; a deposit or a send re-reads '
    + 'its addresses anyway, so they are fresh. An address the network did not answer for keeps its old time and comes '
    + 'in the next round; when the service asks to wait, the round stops (`paused`).',
  access: 'view',
  input: Type.Object({
    ...WalletRef,
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: BALANCE_ROUND_MAX, description: `At most this many addresses, ${BALANCE_ROUND_MAX} by default` })),
  }),
  output: Type.Object({
    balance: Type.String({ description: 'Sum of the cached native balances of all the addresses, human units' }),
    addresses: Type.Integer({ description: 'How many addresses the wallet has' }),
    funded: Type.Integer({ description: 'How many of them hold coins' }),
    read: Type.Integer({ description: 'How many addresses this call re-read' }),
    failed: Type.Integer({ description: 'How many the network did not answer for — they come in the next round' }),
    paused: Type.Boolean({ description: 'The service asked to wait, the round stopped early' }),
    never_read: Type.Integer({ description: 'Addresses whose balance has never been read — they count as zero' }),
    oldest_read_at: Nullable(Type.Integer({ description: 'The oldest time an address balance was read, ms; null — none read' })),
  }),
  errors: { in_progress: 'A round for this wallet is already running' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    if (totalsRunning.has(w.id)) throw conflict('in_progress', 'The balances of this wallet are being read already');
    totalsRunning.add(w.id);
    let round: { read: number; failed: number; paused: boolean };
    try {
      round = await refreshOldestBalances(w, input.limit ?? BALANCE_ROUND_MAX);
    } finally {
      totalsRunning.delete(w.id);
    }
    const rows = await getDb()('addresses').where('wallet_id', w.id).whereNull('tag')
      .select('balance_native', 'balance_updated_at') as any[];
    const read = rows.filter((a) => a.balance_updated_at != null);
    const balance = sumDecimalStrings(rows.map((a) => a.balance_native || '0'));
    const oldest = read.length ? Math.min(...read.map((a) => Number(a.balance_updated_at))) : null;
    const symbol = getBlockchainConfig(w.blockchain).symbol;
    logEvent(w.user_id, w.id, 'other', '', 'Balance of all addresses',
      `${balance} ${symbol} on ${rows.length} addresses; read ${round.read}`
        + (round.failed ? `, ${round.failed} did not answer` : '') + (round.paused ? ', stopped: the service asked to wait' : ''),
      round.failed > 0 || round.paused);
    return {
      balance,
      addresses: rows.length,
      funded: rows.filter((a) => (parseFloat(a.balance_native || '0') || 0) > 0).length,
      read: round.read,
      failed: round.failed,
      paused: round.paused,
      never_read: rows.length - read.length,
      oldest_read_at: oldest,
    };
  },
});

export const balancesList = defineMethod({
  name: 'balances.list',
  summary: 'Cached balances of an address: native and every token of the wallet (no network request)',
  access: 'view',
  input: Type.Object({ ...WalletRef, address: Type.Optional(Type.String({ description: 'Empty — the primary address' })) }),
  output: Type.Object({
    address: Type.String(),
    balances: Type.Record(Type.String(), Type.String(), { description: 'Native symbol / token symbol id → amount; a token never seen is "0"' }),
  }),
  async handler(ctx, input) {
    const db = getDb();
    const w = await requireWallet(ctx, input);
    const a = await resolveAddressString(w, (input.address || '').trim());
    const out: Record<string, string> = { [getBlockchainConfig(w.blockchain).symbol]: a.balance_native || '0' };
    const tokens = await db('tokens').where('wallet_id', w.id).orderBy('created_at', 'asc');
    if (tokens.length) {
      const rows = await db('address_token_balances').where('address_id', a.id).whereIn('token_id', (tokens as any[]).map((t) => t.id));
      const by = new Map<number, string>((rows as any[]).map((r) => [r.token_id, r.balance]));
      for (const t of tokens as any[]) out[t.symbol_id] = formatTokenAmount(w.blockchain, String(by.get(t.id) || '0'), t.decimals);
    }
    return { address: a.address, balances: out };
  },
});
