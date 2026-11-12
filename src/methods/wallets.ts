/** Wallets: one per blockchain, holding an HD seed and its addresses. */

import { Type } from '@sinclair/typebox';
import { authenticator } from 'otplib';
import { getDb } from '../db/connection.js';
import { defineMethod, invalid, conflict, notFound, userOf } from './define.js';
import { admitReauth, forgiveReauth } from './auth.js';
import { WalletRef, requireWallet, resolveBlockchain } from './common.js';
import { Wallet, WalletSummary, WalletSettingsFields, toWalletSummary, walletSettings } from './entities.js';
import { createWallet, isValidAddress, getAllBlockchains } from '../wallets/service.js';
import { getBlockchainConfig, isUtxo } from '../shared/blockchains.js';
import { changePrimaryAddress } from '../wallets/primary.js';
import { buildRecoveryFile } from '../wallets/recovery.js';
import { subscribeAddress } from '../workers/watch-worker.js';
import { verifyPassword, generateToken } from '../shared/crypto.js';
import { logEvent } from '../shared/wallet-log.js';
import { changed, publish } from '../events/bus.js';

async function toWallet(w: any) {
  const db = getDb();
  const fixed = await db('addresses').where('wallet_id', w.id).where('is_fixed', true).orderBy('created_at', 'asc')
    .select('id', 'address', 'label', 'enabled');
  const myCoin = getBlockchainConfig(w.blockchain).coinType;
  const others = await db('wallets').where('user_id', w.user_id).whereNot('id', w.id).select('id', 'name', 'blockchain');
  return {
    ...(await toWalletSummary(w)),
    ...walletSettings(w),
    next_index: Number(w.next_index || 0),
    fixed_addresses: (fixed as any[]).map((a) => ({ id: a.id, address: a.address, label: a.label ?? null, enabled: !!a.enabled })),
    clone_targets: (others as any[])
      .filter((o) => getBlockchainConfig(o.blockchain).coinType === myCoin)
      .map((o) => ({ id: o.id, name: o.name || o.blockchain, blockchain: o.blockchain })),
  };
}

export const walletsList = defineMethod({
  name: 'wallets.list',
  summary: 'All wallets with their primary address and counters',
  access: 'view',
  input: Type.Object({}),
  output: Type.Array(WalletSummary),
  async handler(ctx) {
    const rows = await getDb()('wallets').where('user_id', userOf(ctx)).orderBy('id', 'asc');
    return Promise.all((rows as any[]).map(toWalletSummary));
  },
});

/**
 * Creating a wallet is two steps, so that nothing exists before the owner has written the phrase
 * down: `wallets.draft` makes the phrase and keeps it (encrypted) for half an hour; `wallets.create`
 * turns a confirmed draft into the wallet and starts the paid watching of its first address. A page
 * left halfway creates nothing.
 */
const DRAFT_TTL_MS = 30 * 60_000;
const draftKey = (id: string) => `wallet_draft_${id}`;

async function assertNoWallet(userId: number, blockchain: string): Promise<void> {
  if (await getDb()('wallets').where('user_id', userId).where('blockchain', blockchain).first()) {
    throw conflict('wallet_exists', `There is already a ${blockchain} wallet`);
  }
}

export const walletsDraft = defineMethod({
  name: 'wallets.draft',
  summary: 'Step 1 of creating a wallet: a new secret phrase',
  description: 'Generates the secret phrase and the first address but creates nothing yet: the draft is kept, '
    + 'encrypted, for 30 minutes. Show the phrase once, let the user confirm they wrote it down, then call '
    + '`wallets.create` with `draft_id`. Leaving without confirming creates nothing — no wallet, no paid watching. '
    + 'A new draft for the same blockchain replaces the previous one. Later the phrase is available only through '
    + '`wallets.exportRecovery`.',
  access: 'owner',
  input: Type.Object({ blockchain: Type.String() }),
  output: Type.Object({
    draft_id: Type.String({ description: 'Pass to `wallets.create` once the phrase is written down' }),
    blockchain: Type.String(),
    address: Type.String({ description: 'The first address (fixed, primary) the wallet will have' }),
    mnemonic: Type.String({ description: 'Secret recovery phrase. Shown once.' }),
    expires_at: Type.Integer(),
  }),
  errors: { network_not_supported: 'Unknown blockchain', wallet_exists: 'There is already a wallet for this blockchain' },
  async handler(ctx, input) {
    const db = getDb();
    const userId = userOf(ctx);
    const blockchain = resolveBlockchain(input.blockchain);
    if (!blockchain || !getAllBlockchains().includes(blockchain)) throw invalid('network_not_supported', `Unsupported blockchain: ${input.blockchain}`);
    await assertNoWallet(userId, blockchain);

    // Expired drafts and an earlier one for this blockchain go: one draft per blockchain at a time.
    const now = Date.now();
    for (const r of await db('settings').where('key', 'like', 'wallet_draft_%') as any[]) {
      let d: any = null;
      try { d = JSON.parse(r.value); } catch { /* unreadable — remove */ }
      if (!d || Number(r.updated_at) < now || (d.user_id === userId && d.blockchain === blockchain)) {
        await db('settings').where('key', r.key).delete();
      }
    }

    const { mnemonic, address, seedEncrypted } = createWallet(blockchain);
    const id = generateToken(16);
    const expires = now + DRAFT_TTL_MS;
    await db('settings').insert({
      key: draftKey(id),
      value: JSON.stringify({ user_id: userId, blockchain, address, seed_encrypted: seedEncrypted }),
      updated_at: expires,
    });
    return { draft_id: id, blockchain, address, mnemonic, expires_at: expires };
  },
});

export const walletsCreate = defineMethod({
  name: 'wallets.create',
  summary: 'Step 2 of creating a wallet: create it from a confirmed draft',
  description: 'Call after the user confirmed the phrase from `wallets.draft` is written down. Creates the wallet '
    + 'and its first address (fixed, primary) and starts watching it (paid). The draft is used once.',
  access: 'owner',
  input: Type.Object({ draft_id: Type.String({ minLength: 1, description: 'From `wallets.draft`' }) }),
  output: Type.Object({ wallet: Wallet }),
  errors: {
    draft_not_found: 'Unknown, used or expired draft (30 minutes) — start again with `wallets.draft`',
    wallet_exists: 'There is already a wallet for this blockchain',
  },
  emits: ['resource.changed:wallets'],
  async handler(ctx, input) {
    const db = getDb();
    const userId = userOf(ctx);
    const key = draftKey(input.draft_id);
    const row = await db('settings').where('key', key).first();
    let draft: { user_id: number; blockchain: string; address: string; seed_encrypted: string } | null = null;
    try { draft = row ? JSON.parse(row.value) : null; } catch { draft = null; }
    if (!row || !draft || draft.user_id !== userId || Number(row.updated_at) < Date.now()) {
      if (row && Number(row.updated_at) < Date.now()) await db('settings').where('key', key).delete();
      throw notFound('draft_not_found', 'The new wallet expired — start again');
    }
    await assertNoWallet(userId, draft.blockchain);
    // One-time: whoever deletes the draft creates the wallet; a second click finds nothing.
    if (!(await db('settings').where('key', key).delete())) throw notFound('draft_not_found', 'The new wallet expired — start again');

    const { blockchain, address } = draft;
    const now = Date.now();
    const [walletId] = await db('wallets').insert({
      user_id: userId,
      blockchain,
      name: blockchain.charAt(0).toUpperCase() + blockchain.slice(1),
      seed_encrypted: draft.seed_encrypted,
      next_index: 1,
      primary_address_id: null,
      created_at: now,
    });
    const [addrId] = await db('addresses').insert({
      wallet_id: walletId, path_index: 0, address, address_key: address.toLowerCase(), label: 'Primary', is_fixed: true, enabled: true, created_at: now,
    });
    await db('wallets').where('id', walletId).update({ primary_address_id: addrId });
    // The primary address takes forwards from temporary ones — watch it like any other.
    subscribeAddress(addrId).catch(() => {});
    logEvent(userId, walletId, 'other', address, 'Wallet created', blockchain);
    changed(null, 'wallets');

    const w = await db('wallets').where('id', walletId).first();
    return { wallet: await toWallet(w) };
  },
});

export const walletsGet = defineMethod({
  name: 'wallets.get',
  summary: 'A wallet with its settings, fixed addresses and counters',
  access: 'view',
  input: Type.Object(WalletRef),
  output: Wallet,
  errors: { wallet_not_found: 'No such wallet' },
  async handler(ctx, input) { return toWallet(await requireWallet(ctx, input)); },
});

const SettingsPatch = Type.Object({
  ...WalletRef,
  forward_address: Type.Optional(WalletSettingsFields.forward_address),
  forwarding_delay: Type.Optional(Type.Integer({ minimum: 0, maximum: 10080 })),
  auto_return_fee: Type.Optional(Type.Boolean()),
  energy_only: Type.Optional(Type.Boolean()),
  primary_switch_mode: Type.Optional(Type.String()),
  min_deposit_native: Type.Optional(Type.String({ pattern: '^\\d+(\\.\\d+)?$' })),
  min_forward_native: Type.Optional(Type.String({ pattern: '^\\d+(\\.\\d+)?$' })),
  payout_mode: Type.Optional(WalletSettingsFields.payout_mode),
  send_fee_level: Type.Optional(WalletSettingsFields.send_fee_level),
  forward_fee_level: Type.Optional(WalletSettingsFields.forward_fee_level),
});

function settingText(key: string, value: unknown): string {
  if (key === 'auto_return_fee' || key === 'energy_only') return value ? 'on' : 'off';
  return value == null || value === '' ? '—' : String(value);
}

export const walletsUpdate = defineMethod({
  name: 'wallets.update',
  summary: 'Change wallet settings; send only the fields to change',
  access: 'owner',
  input: SettingsPatch,
  output: Wallet,
  errors: {
    invalid_forward: 'Forward address is not a valid address of this blockchain',
    not_applicable: '`energy_only` on a non-Tron wallet; `payout_mode` or a fee level on a non-UTXO wallet',
  },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const upd: Record<string, unknown> = {};
    if (input.forward_address !== undefined) {
      const fwd = (input.forward_address || '').trim();
      if (fwd && !isValidAddress(w.blockchain, fwd)) throw invalid('invalid_forward', 'Invalid forward address');
      upd.forward_address = fwd || null;
    }
    if (input.forwarding_delay !== undefined) upd.forwarding_delay = input.forwarding_delay;
    if (input.auto_return_fee !== undefined) upd.auto_return_fee = input.auto_return_fee;
    if (input.energy_only !== undefined) {
      if (w.blockchain !== 'tron') throw invalid('not_applicable', 'energy_only applies to Tron wallets only');
      upd.energy_only = input.energy_only;
    }
    if (input.primary_switch_mode !== undefined) upd.primary_switch_mode = input.primary_switch_mode || 'none';
    if (input.min_deposit_native !== undefined) upd.min_deposit_native = input.min_deposit_native || '0';
    if (input.min_forward_native !== undefined) upd.min_forward_native = input.min_forward_native || '0';
    for (const k of ['payout_mode', 'send_fee_level', 'forward_fee_level'] as const) {
      if (input[k] === undefined) continue;
      if (!isUtxo(w.blockchain)) throw invalid('not_applicable', `${k} applies to UTXO wallets only`);
      upd[k] = input[k];
    }
    if (Object.keys(upd).length) await getDb()('wallets').where('id', w.id).update(upd);
    const diff = Object.entries(upd)
      .filter(([k, v]) => settingText(k, (w as any)[k]) !== settingText(k, v))
      .map(([k, v]) => `${k}: ${settingText(k, (w as any)[k])} → ${settingText(k, v)}`);
    if (diff.length) logEvent(w.user_id, w.id, 'other', '', 'Wallet settings changed', diff.join(', '));
    changed(null, 'wallets');
    return toWallet(await getDb()('wallets').where('id', w.id).first());
  },
});

export const walletsSetPrimary = defineMethod({
  name: 'wallets.setPrimary',
  summary: 'Make a fixed, enabled address the primary one',
  description: 'The primary address is the default sender and the default forward target. Name the address by id or by its string.',
  access: 'full',
  input: Type.Object({
    ...WalletRef,
    address_id: Type.Optional(Type.Integer()),
    address: Type.Optional(Type.String()),
  }),
  output: Type.Object({ ok: Type.Literal(true), primary_address: Type.String() }),
  errors: { address_invalid: 'Not a fixed, enabled address of this wallet' },
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const locator = input.address_id ? { id: input.address_id } : { address: (input.address || '').trim() };
    if (!('id' in locator) && !locator.address) throw invalid('address_invalid', 'Name the address: address_id or address');
    const ok = await changePrimaryAddress(w.id, locator);
    if (!ok) throw invalid('address_invalid', 'Only a fixed, enabled address of this wallet can be primary', { value: input.address ?? input.address_id });
    const fresh = await getDb()('wallets').where('id', w.id).first();
    const addr = await getDb()('addresses').where('id', fresh.primary_address_id).first();
    changed(w.id, 'addresses');
    changed(null, 'wallets');
    return { ok: true as const, primary_address: addr.address };
  },
});

export const walletsExportRecovery = defineMethod({
  name: 'wallets.exportRecovery',
  summary: 'Export the recovery file: secret phrase and derivation paths',
  description: 'This is the whole wallet. Requires the password, and the 2FA code when 2FA is on. '
    + 'Every export, and every refused attempt, is written to the wallet history; a successful export also raises '
    + '`security.recovery_exported`.',
  access: 'owner',
  input: Type.Object({
    ...WalletRef,
    password: Type.String({ minLength: 1 }),
    totp_code: Type.Optional(Type.String()),
  }),
  output: Type.Object({ filename: Type.String(), content: Type.String({ description: 'Plain text file' }) }),
  errors: { invalid_password: 'Wrong password', invalid_totp: 'Wrong or missing 2FA code', rate_limited: 'Too many wrong attempts: `retry_after_ms`' },
  emits: ['security.recovery_exported'],
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const user = await getDb()('users').where('id', userOf(ctx)).first();
    const attempt = admitReauth(user.id);
    if (!(await verifyPassword(user.password_hash, input.password))) {
      logEvent(user.id, w.id, 'other', '', 'Recovery export refused', 'wrong password', true);
      throw invalid('invalid_password', 'Password is incorrect');
    }
    if (user.totp_enabled && !authenticator.verify({ token: (input.totp_code || '').trim(), secret: user.totp_secret })) {
      logEvent(user.id, w.id, 'other', '', 'Recovery export refused', 'wrong 2FA code', true);
      throw invalid('invalid_totp', 'Two-factor code is incorrect');
    }
    forgiveReauth(attempt);
    const now = Date.now();
    const file = await buildRecoveryFile(w, now);
    logEvent(user.id, w.id, 'other', '', 'Recovery file exported', 'secret recovery phrase and derivation paths');
    await publish({
      event: 'security.recovery_exported', at: now, user_id: user.id, wallet_id: w.id, blockchain: w.blockchain,
      native_symbol: getBlockchainConfig(w.blockchain).symbol,
      message: `The recovery file of the ${w.blockchain} wallet was exported from ${ctx.ip}`,
    });
    return { filename: file.filename, content: file.body };
  },
});

