import {
  coreGetEnergyOffer, coreOrderEnergy, CoreApiError, CoreBusyError,
  type EnergyOffer, type EnergyOrder,
} from './core-api.js';

const MAX_COST_BUFFER = 1.10;

const TRANSIENT_CODES = new Set([
  'not_enough_energy', 'energy_unavailable', 'invalid_energy', 'price_unavailable', 'price_changed',
]);

export const BELOW_MINIMUM_ORDER = 'below_minimum_order';

export function isTransientEnergyError(err: unknown): boolean {
  if (err instanceof CoreBusyError) return true;
  return err instanceof CoreApiError && TRANSIENT_CODES.has(err.code);
}

export function belowMinimumOrder(needed: number, offer: EnergyOffer): boolean {
  return needed < offer.min_energy;
}

const RENT_BUFFER = 1.01;

export function sizeEnergyOrder(needed: number, minForOne: number, offer: EnergyOffer): number | null {
  if (belowMinimumOrder(needed, offer)) return null;
  const want = Math.min(Math.ceil(needed * RENT_BUFFER), offer.max_energy);
  return want < minForOne ? null : want;
}

export interface RentCheck {
  ok: boolean;
  belowMin: boolean;
  reason: string;
}

export async function canRentEnergy(blockchain: string, needed: number, minForOne: number): Promise<RentCheck> {
  try {
    const offer = await coreGetEnergyOffer(blockchain);
    if (belowMinimumOrder(needed, offer)) {
      return { ok: false, belowMin: true, reason: `${needed} energy is below the minimum order of ${offer.min_energy}` };
    }
    if (sizeEnergyOrder(needed, minForOne, offer) != null) return { ok: true, belowMin: false, reason: '' };
    return { ok: false, belowMin: false, reason: `market fills up to ${offer.max_energy} energy, need ${minForOne}` };
  } catch (err: any) {
    return { ok: false, belowMin: false, reason: err?.message || String(err) };
  }
}

export interface RentResult {
  order: EnergyOrder;
  energy: number;
}

export async function rentEnergy(
  blockchain: string,
  address: string,
  needed: number,
  minForOne: number,
  ref: string,
): Promise<RentResult> {
  const offer = await coreGetEnergyOffer(blockchain);
  if (belowMinimumOrder(needed, offer)) {
    throw new CoreApiError(BELOW_MINIMUM_ORDER, { need: needed, min_energy: offer.min_energy });
  }
  const energy = sizeEnergyOrder(needed, minForOne, offer);
  if (energy == null) throw new CoreApiError('not_enough_energy', { max_energy: offer.max_energy, need: minForOne });

  const quote = await coreGetEnergyOffer(blockchain, energy);
  const max_cost = Math.ceil(quote.cost * MAX_COST_BUFFER);
  const order = await coreOrderEnergy(blockchain, { address, energy, ref, max_cost });
  return { order, energy };
}
