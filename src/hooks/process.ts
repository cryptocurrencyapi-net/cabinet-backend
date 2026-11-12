import { getDb } from '../db/connection.js';
import { getBlockchainByCode, parseTag } from '../shared/blockchains.js';
import { handleAddressHit, handleTxidHit } from '../workers/tx-processor.js';
import { changed } from '../events/bus.js';
import { logEvent } from '../shared/wallet-log.js';

export type HitSource = 'hook' | 'poll';

function describeAddressHit(res: { inserted: number; duplicates: number; skipped: string[] }): string {
  const parts: string[] = [];
  if (res.inserted) parts.push(`${res.inserted} deposit(s) recorded`);
  if (res.duplicates) parts.push(`${res.duplicates} already recorded`);
  parts.push(...res.skipped);
  return parts.join('; ') || 'nothing recorded';
}

export async function processNotification(body: any, source: HitSource): Promise<void> {
  const db = getDb();
  const blockchain = getBlockchainByCode(body?.chain);
  const kind = body?.kind === 'address' || body?.kind === 'txid' ? body.kind : 'other';
  // The body is whatever the sender wrote: a number or an object where a string belongs would
  // throw deep inside the handlers. Anything but a string counts as absent.
  const txid = typeof body?.txid === 'string' ? body.txid : '';
  const address = typeof body?.address === 'string' ? body.address : '';

  const [hookId] = await db('hooks').insert({
    wallet_id: 0,
    blockchain: blockchain || String(body?.chain || '?').slice(0, 32),
    kind,
    source,
    txid: txid || null,
    height: Number(body?.height) || null,
    address: address || null,
    tag: parseTag(body?.tag),
    reorg: !!body?.reorg,
    created_at: Date.now(),
  });

  const finish = async (walletId: number, note: string) => {
    await db('hooks').where('id', hookId).update({ wallet_id: walletId, note: note.slice(0, 255) });
    if (walletId) changed(walletId, 'hits');
  };

  if (!blockchain) {
    logEvent(0, 0, 'other', txid, 'Hit for unsupported chain', String(body?.chain), true);
    await finish(0, `unsupported chain ${body?.chain}`);
    return;
  }

  // Repeating such a hit cannot help, so it is recorded and dropped rather than thrown.
  if (kind !== 'other' && (!txid || (kind === 'address' && !address))) {
    logEvent(0, 0, 'other', txid, `Malformed hit (${blockchain}, ${source})`, 'txid or address is not a string', true);
    await finish(0, 'malformed: txid or address is not a string');
    return;
  }

  try {
    if (kind === 'address') {
      const res = await handleAddressHit(blockchain, {
        txid,
        height: Number(body.height) || 0,
        reorg: !!body.reorg,
        address,
        amounts: body.amounts && typeof body.amounts === 'object' && !Array.isArray(body.amounts) ? body.amounts : {},
        tag: body.tag ?? null,
        service: body.service ?? null,
      });
      await finish(res.walletId, describeAddressHit(res));
    } else if (kind === 'txid') {
      const res = await handleTxidHit(blockchain, {
        txid,
        height: Number(body.height) || 0,
        reorg: !!body.reorg,
        parsed: body.parsed && typeof body.parsed === 'object' ? body.parsed : {},
      });
      await finish(res.walletId, res.note);
    } else {
      logEvent(0, 0, 'other', txid, 'Hit with unknown kind', String(body?.kind), true);
      await finish(0, `unknown kind ${body?.kind}`);
    }
  } catch (err: any) {
    const msg = err?.message || String(err);
    logEvent(0, 0, 'tx', txid, `Hit processing failed (${blockchain}, ${source})`, msg, true);
    await finish(0, `error: ${msg}`);
    throw err;
  }
}
