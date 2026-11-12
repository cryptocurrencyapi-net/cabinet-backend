import { getDb } from '../db/connection.js';
import { normalizeAddress } from '../shared/blockchains.js';

/**
 * Change `wallets.primary_address_id` to the address identified by `locator`.
 * The address must belong to `walletId`, be fixed and enabled — otherwise no-op
 * and `false` is returned. Used by both the UI form (`/wallets/:id/primary`)
 * and the external API (`/api/{net}/.primary`).
 */
export async function changePrimaryAddress(
  walletId: number,
  locator: { id: number | string } | { address: string },
): Promise<boolean> {
  const db = getDb();
  let q = db('addresses')
    .where('wallet_id', walletId)
    .where('is_fixed', true)
    .where('enabled', true);

  if ('id' in locator) {
    q = q.where('id', locator.id);
  } else {
    const wallet = await db('wallets').where('id', walletId).first();
    const address = wallet ? normalizeAddress(wallet.blockchain, locator.address) : locator.address;
    q = q.whereRaw('LOWER(address) = ?', [address.toLowerCase()]);
  }

  const addr = await q.first();
  if (!addr) return false;

  await db('wallets').where('id', walletId).update({ primary_address_id: addr.id });
  return true;
}
