import { getDb } from '../db/connection.js';
import { coreGetAccountResource, coreGetCanDelegatedMaxSize } from './core-api.js';
import { SendStatus } from './status.js';

export const SUN = 1_000_000;

const STAKE_BUFFER = 1.05;

const NOT_ON_CHAIN = [SendStatus.Pending, SendStatus.Sending, SendStatus.Sent, SendStatus.Unknown, SendStatus.Mempool];

export function trxToSun(trx: string): number {
  return Math.round(parseFloat(trx) * SUN);
}

function sunForEnergy(energy: number, limit: number, weight: number): number {
  return Math.max(1, Math.ceil(energy * weight / limit * STAKE_BUFFER)) * SUN;
}

async function reservedSun(owner: string, exceptId?: number): Promise<number> {
  const q = getDb()('sends')
    .where('type', 'energy-delegate')
    .where('from_address', owner)
    .whereIn('status', NOT_ON_CHAIN);
  if (exceptId) q.whereNot('id', exceptId);
  const rows = await q.select('amount');
  return rows.reduce((sum: number, r: any) => sum + trxToSun(r.amount), 0);
}

export async function delegatableSun(blockchain: string, owner: string, exceptId?: number): Promise<number> {
  const max = await coreGetCanDelegatedMaxSize(blockchain, owner);
  return Math.max(0, max - await reservedSun(owner, exceptId));
}

export interface DelegationPlan {
  trx: string;
  energy: number;
}

export async function planDelegation(
  blockchain: string, owner: string, needed: number, minForOne: number,
): Promise<DelegationPlan | null> {
  try {
    const free = await delegatableSun(blockchain, owner);
    if (free < SUN) return null;

    const res = await coreGetAccountResource(blockchain, owner);
    const limit = Number(res.total_energy_limit);
    const weight = Number(res.total_energy_weight);
    if (!(limit > 0) || !(weight > 0)) return null;

    let sun = sunForEnergy(needed, limit, weight);
    if (sun > free) {
      if (sunForEnergy(minForOne, limit, weight) > free) return null;
      sun = Math.floor(free / SUN) * SUN;
    }
    return { trx: String(sun / SUN), energy: Math.floor(sun * limit / (weight * SUN)) };
  } catch {
    return null;
  }
}
