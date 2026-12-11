import { getDb } from '../db/connection.js';
import { emit } from '../events/bus.js';
import { coreGetStatus, coreBusyFor } from '../shared/core-api.js';
import { getAllBlockchains } from '../shared/blockchains.js';
import { upsertSetting } from '../shared/db-helpers.js';
import { maturityTick } from './tx-processor.js';

/**
 * Polls the service's sync state and drives everything that matures with the
 * chain head rather than with a callback.
 *
 * `/status` reports `head_block` (network head), `safe_block` (head minus the
 * chain's reorg margin — the ceiling the service scans to), `processed_block`
 * (how far it has actually scanned) and `lag` between the two. The lag is the
 * one number that says whether the service is keeping up, so its per-minute
 * maximum is recorded for the chart.
 */

const POLL_INTERVAL = 5000;
const STATS_CLEANUP_INTERVAL = 3600000;

let timer: ReturnType<typeof setInterval> | null = null;
let lastCleanup = 0;
let busy = false;

/**
 * `false` in read-only mode (`WORKERS=readonly`): chain status is still read and
 * shown, but nothing matures — maturing deposits and sends writes to the
 * database and fires notifications.
 */
let withMaturity = true;

export function startChainPoller(opts: { maturity?: boolean } = {}) {
  if (timer) return;
  withMaturity = opts.maturity !== false;
  timer = setInterval(pollAll, POLL_INTERVAL);
  pollAll();
}

export function stopChainPoller() {
  if (timer) { clearInterval(timer); timer = null; }
}

async function pollAll() {
  if (busy) return;
  if (coreBusyFor() > 0) return;
  busy = true;
  try {
    await pollChains();
  } finally {
    busy = false;
  }
}

async function pollChains() {
  for (const blockchain of getAllBlockchains()) {
    try {
      const data = await coreGetStatus(blockchain);

      const head = data.head_block || 0;
      const safe = data.safe_block || 0;
      // `processed_block` is the watchlist service's field; the older Core calls
      // the same thing `sync_from_block`. Accept either so the cabinet keeps
      // reporting a sane position across the migration.
      const processed = data.processed_block || data.sync_from_block || 0;
      const lag = data.lag_blocks != null ? Number(data.lag_blocks) : Math.max(0, safe - processed);

      await upsertSetting(`chain_head_${blockchain}`, String(head));
      await upsertSetting(`chain_safe_${blockchain}`, String(safe));
      await upsertSetting(`chain_processed_${blockchain}`, String(processed));
      await upsertSetting(`chain_lag_${blockchain}`, String(lag));

      await recordLag(blockchain, lag);

      emit({ type: 'chain.status', blockchain, head, safe, processed, lag });

      // Advance deposits/sends that are waiting on confirmation count.
      if (withMaturity) await maturityTick(blockchain, head);
    } catch { /* service unavailable */ }
  }

  const now = Date.now();
  if (now - lastCleanup > STATS_CLEANUP_INTERVAL) {
    lastCleanup = now;
    try { await cleanupOldStats(); } catch { /* best effort */ }
  }
}

/** Keep the worst lag seen in the current minute — spikes are what matter. */
async function recordLag(blockchain: string, lag: number): Promise<void> {
  const db = getDb();
  const minute = Math.floor(Date.now() / 60000) * 60000;

  const existing = await db('service_lag_stats')
    .where('blockchain', blockchain).where('minute', minute).first();

  if (existing) {
    if (lag > existing.max_lag) {
      await db('service_lag_stats')
        .where('blockchain', blockchain).where('minute', minute)
        .update({ max_lag: lag });
    }
  } else {
    await db('service_lag_stats').insert({ blockchain, minute, max_lag: lag });
  }
}

async function cleanupOldStats() {
  await getDb()('service_lag_stats').where('minute', '<', Date.now() - 24 * 3600_000).delete();
  await getDb()('hooks').where('created_at', '<', Date.now() - 7 * 24 * 3600_000).delete();
}
