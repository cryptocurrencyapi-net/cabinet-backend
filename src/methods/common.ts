/** Lookups shared by methods: the caller's wallet, address, token. */

import { Type } from '@sinclair/typebox';
import { getDb } from '../db/connection.js';
import { type Ctx, userOf, notFound, invalid } from './define.js';
import { getAllBlockchains, getBlockchainConfig, normalizeAddress } from '../shared/blockchains.js';
import { normalizeTokenContract } from '../wallets/service.js';

/**
 * A wallet is named either by id or by its blockchain — there is at most one
 * wallet per blockchain. Adapters that address wallets by network (ccapi:
 * `/api/{net}/...`) pass the blockchain, the others the id.
 */
export const WalletRef = {
  wallet_id: Type.Optional(Type.Integer({ description: 'Wallet id' })),
  blockchain: Type.Optional(Type.String({ description: 'Or the wallet’s blockchain (one wallet per blockchain); network aliases are accepted' })),
};

/** Blockchain id from a name, chain code or native symbol (`ethereum`, `eth`, `ETH`). */
export function resolveBlockchain(alias: string): string | null {
  const a = alias.trim().toLowerCase();
  if (!a) return null;
  for (const name of getAllBlockchains()) {
    if (name === a) return name;
    const cfg = getBlockchainConfig(name);
    if (cfg.code.toLowerCase() === a || cfg.symbol.toLowerCase() === a) return name;
  }
  return null;
}

export async function requireWallet(ctx: Ctx, ref: { wallet_id?: number; blockchain?: string }): Promise<any> {
  const db = getDb();
  let q = db('wallets').where('user_id', userOf(ctx));
  if (ref.wallet_id) {
    q = q.where('id', ref.wallet_id);
  } else if (ref.blockchain) {
    const bc = resolveBlockchain(ref.blockchain);
    if (!bc) throw notFound('network_not_supported', `Unknown blockchain: ${ref.blockchain}`);
    q = q.where('blockchain', bc);
  } else {
    throw invalid('wallet_required', 'Name the wallet: wallet_id or blockchain');
  }
  const w = await q.first();
  if (!w) throw notFound('wallet_not_found', 'Wallet not found');
  return w;
}

export async function requireAddress(wallet: any, addressId: number): Promise<any> {
  const a = await getDb()('addresses').where('id', addressId).where('wallet_id', wallet.id).first();
  if (!a) throw notFound('address_not_found', 'Address not found in this wallet');
  return a;
}

/**
 * Address of the wallet by its string: empty — the primary address.
 * Case-insensitive (EVM addresses come checksummed or lower-case). The address
 * itself, never one of its destination tags.
 */
export async function resolveAddressString(wallet: any, address: string): Promise<any> {
  const db = getDb();
  let addr: any = null;
  if (!address) {
    if (wallet.primary_address_id) addr = await db('addresses').where('id', wallet.primary_address_id).first();
    if (!addr) throw notFound('address_not_found', 'The wallet has no primary address');
  } else {
    const canonical = normalizeAddress(wallet.blockchain, address);
    addr = await db('addresses').where('wallet_id', wallet.id).whereNull('tag').whereRaw('LOWER(address) = ?', [canonical.toLowerCase()]).first();
    if (!addr) throw notFound('address_not_found', `Address not found in this wallet: ${address}`, { value: address });
  }
  return addr;
}

/**
 * Token of the wallet by contract or by `symbol_id` (case-insensitive).
 * Empty — null (native coin).
 */
export async function resolveToken(wallet: any, ref: string | null | undefined): Promise<any | null> {
  const v = (ref || '').trim();
  if (!v) return null;
  const db = getDb();
  const contract = normalizeTokenContract(wallet.blockchain, v);
  const t = await db('tokens').where('wallet_id', wallet.id)
    .where(function () {
      this.whereRaw('LOWER(contract) = ?', [contract.toLowerCase()]).orWhereRaw('LOWER(symbol_id) = ?', [v.toLowerCase()]);
    })
    .first();
  if (!t) throw notFound('token_not_found', `Token not found in this wallet: ${v}`, { value: v });
  return t;
}

export async function countOf(q: any): Promise<number> {
  const row = await q.clone().clearSelect().clearOrder().count('* as count').first();
  return Number((row as any)?.count || 0);
}

/** The single owner of this cabinet. */
export async function ownerUser(): Promise<any | null> {
  return (await getDb()('users').orderBy('id', 'asc').first()) || null;
}
