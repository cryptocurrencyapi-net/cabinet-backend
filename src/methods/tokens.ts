/** Tokens a wallet accepts, and their thresholds. */

import { Type } from '@sinclair/typebox';
import { getDb } from '../db/connection.js';
import { defineMethod, invalid, notFound, conflict, upstream } from './define.js';
import { WalletRef, requireWallet } from './common.js';
import { Token, toToken } from './entities.js';
import { coreGetTokenInfo } from '../shared/core-api.js';
import { findToken } from '../shared/db-helpers.js';
import { parseTokenAmount, normalizeTokenContract } from '../wallets/service.js';
import { logEvent } from '../shared/wallet-log.js';
import { changed } from '../events/bus.js';
import { getBlockchainConfig } from '../shared/blockchains.js';

const Amount = Type.String({ pattern: '^\\d+(\\.\\d+)?$', description: 'Human units' });

export function symbolIdOf(symbol: string): string {
  const folded = symbol.toUpperCase()
    .replace(/₮/g, 'T')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9]/g, '');
  return folded || 'TOKEN';
}

function toRaw(blockchain: string, human: string | undefined, decimals: number): string {
  const v = (human || '0').trim() || '0';
  try { return parseTokenAmount(blockchain, v, decimals).toString(); } catch {
    throw invalid('invalid_amount', `Not an amount: ${v}`);
  }
}

export const tokensList = defineMethod({
  name: 'tokens.list',
  summary: 'Tokens of a wallet, in the order they were added',
  access: 'view',
  input: Type.Object(WalletRef),
  output: Type.Array(Token),
  async handler(ctx, input) {
    const w = await requireWallet(ctx, input);
    const rows = await getDb()('tokens').where('wallet_id', w.id).orderBy('created_at', 'asc');
    return (rows as any[]).map((t) => toToken(w.blockchain, t));
  },
});

export const tokensAdd = defineMethod({
  name: 'tokens.add',
  summary: 'Add a token by contract; name, symbol and decimals come from the service',
  access: 'owner',
  input: Type.Object({ ...WalletRef, contract: Type.String({ minLength: 1 }), min_deposit: Type.Optional(Amount), min_forward: Type.Optional(Amount) }),
  output: Token,
  errors: { token_exists: 'Already added', token_info_failed: 'The service did not return token info', tokens_not_supported: 'This blockchain has no tokens in the cabinet' },
  async handler(ctx, input) {
    const db = getDb();
    const w = await requireWallet(ctx, input);
    if (!getBlockchainConfig(w.blockchain).tokenStandard) {
      throw invalid('tokens_not_supported', `${w.blockchain} has no tokens in the cabinet`);
    }
    const contract = normalizeTokenContract(w.blockchain, input.contract);
    const existing = await findToken(w.id, contract);
    if (existing) throw conflict('token_exists', `Token ${existing.symbol_id} already added`);

    let info: any;
    try {
      const data = await coreGetTokenInfo(w.blockchain, contract);
      info = data?.result ?? data;
    } catch (err: any) {
      logEvent(w.user_id, w.id, 'other', contract, 'Token info', err?.message || String(err), true);
      throw upstream('token_info_failed', `Could not fetch token info: ${err?.message || err}`);
    }
    const decimals = parseInt(info?.decimals, 10);
    if (!info?.symbol || !info?.name || isNaN(decimals)) throw upstream('token_info_failed', 'The service returned no token info for this contract');

    const symbol = String(info.symbol).toUpperCase();
    const base = symbolIdOf(symbol);
    const taken = await db('tokens').where('wallet_id', w.id).where('symbol_id', 'like', `${base}%`).pluck('symbol_id');
    let symbolId = base;
    for (let n = 1; taken.includes(symbolId); n++) symbolId = `${base}${n}`;

    const [id] = await db('tokens').insert({
      wallet_id: w.id, symbol_id: symbolId, symbol, name: info.name, contract, decimals,
      min_deposit: toRaw(w.blockchain, input.min_deposit, decimals),
      min_forward: toRaw(w.blockchain, input.min_forward, decimals),
      created_at: Date.now(),
    });
    logEvent(w.user_id, w.id, 'other', contract, 'Token added', `${symbolId} (${info.name}, ${decimals})`);
    changed(w.id, 'tokens');
    return toToken(w.blockchain, await db('tokens').where('id', id).first());
  },
});

export const tokensUpdate = defineMethod({
  name: 'tokens.update',
  summary: 'Change token thresholds',
  access: 'owner',
  input: Type.Object({ ...WalletRef, token_id: Type.Integer(), min_deposit: Type.Optional(Amount), min_forward: Type.Optional(Amount) }),
  output: Token,
  async handler(ctx, input) {
    const db = getDb();
    const w = await requireWallet(ctx, input);
    const t = await db('tokens').where('id', input.token_id).where('wallet_id', w.id).first();
    if (!t) throw notFound('token_not_found', 'Token not found');
    const upd: Record<string, string> = {};
    if (input.min_deposit !== undefined) upd.min_deposit = toRaw(w.blockchain, input.min_deposit, t.decimals);
    if (input.min_forward !== undefined) upd.min_forward = toRaw(w.blockchain, input.min_forward, t.decimals);
    if (Object.keys(upd).length) await db('tokens').where('id', t.id).update(upd);
    changed(w.id, 'tokens');
    return toToken(w.blockchain, await db('tokens').where('id', t.id).first());
  },
});
