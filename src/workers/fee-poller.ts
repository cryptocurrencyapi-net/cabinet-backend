import { getDb } from '../db/connection.js';
import { emit } from '../events/bus.js';
import { coreGetFeeRate } from '../shared/core-api.js';
import { getAllBlockchains, getBlockchainConfig } from '../shared/blockchains.js';
import { formatUnits } from '../shared/units.js';

const POLL_INTERVAL = 60000;
const CLEANUP_INTERVAL = 3600000;

let timer: ReturnType<typeof setInterval> | null = null;
let lastCleanup = 0;
let busy = false;

/** Last known fee rate per blockchain (raw string, for page load) */
const latestFeeRate = new Map<string, string>();

export function getLatestFeeRate(blockchain: string): string | null {
  return latestFeeRate.get(blockchain) ?? null;
}

/** Last known base fee of the next block (EIP-1559), Gwei; null when the chain has none. */
const latestBaseFee = new Map<string, string>();

export function getLatestBaseFee(blockchain: string): string | null {
  return latestBaseFee.get(blockchain) ?? null;
}

export function startFeePoller() {
  if (timer) return;
  timer = setInterval(pollAll, POLL_INTERVAL);
  pollAll();
}

export function stopFeePoller() {
  if (timer) { clearInterval(timer); timer = null; }
}

async function pollAll() {
  if (busy) return;
  busy = true;
  try {
    await pollFees();
  } finally {
    busy = false;
  }
}

async function pollFees() {
  const db = getDb();
  const minute = Math.floor(Date.now() / 60000) * 60000;

  for (const blockchain of getAllBlockchains()) {
    const cfg = getBlockchainConfig(blockchain);
    if (!cfg.feeInfo) continue;

    try {
      const { rate: raw, nextBaseFee } = await coreGetFeeRate(blockchain, cfg.feeInfo.method);
      if (nextBaseFee) latestBaseFee.set(blockchain, nextBaseFee);
      else latestBaseFee.delete(blockchain);
      latestFeeRate.set(blockchain, raw);

      await db('fee_rate_stats').insert({ blockchain, minute, fee_rate: raw })
        .onConflict(['blockchain', 'minute']).merge({ fee_rate: raw });

      emit({ type: 'chain.fee', blockchain, fee_rate: formatUnits(raw, cfg.feeInfo.decimals) });
    } catch { /* Core unavailable */ }
  }

  // Periodic cleanup
  const now = Date.now();
  if (now - lastCleanup > CLEANUP_INTERVAL) {
    lastCleanup = now;
    try {
      await db('fee_rate_stats').where('minute', '<', now - 24 * 3600_000).delete();
    } catch {}
  }
}

