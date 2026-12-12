import { getDb } from '../db/connection.js';
import { emit } from '../events/bus.js';
import { coreGetRates } from '../shared/core-api.js';

const POLL_INTERVAL = 60000;
const CLEANUP_INTERVAL = 3600000;
const KEEP_MS = 24 * 3600_000;

let timer: ReturnType<typeof setInterval> | null = null;
let lastCleanup = 0;
let busy = false;

const latestRates = new Map<string, string>();
let ratesStale = false;
let ratesCurrency = 'USD';

export function getLatestRate(symbol: string): string | null {
  return latestRates.get(symbol.toUpperCase()) ?? null;
}

export function areRatesStale(): boolean {
  return ratesStale;
}

export function getRatesCurrency(): string {
  return ratesCurrency;
}

export function startRatePoller() {
  if (timer) return;
  timer = setInterval(pollRates, POLL_INTERVAL);
  pollRates();
}

export function stopRatePoller() {
  if (timer) { clearInterval(timer); timer = null; }
}

async function pollRates() {
  if (busy) return;
  busy = true;
  try {
    await readRates();
  } finally {
    busy = false;
  }
}

async function readRates() {
  const db = getDb();
  const minute = Math.floor(Date.now() / 60000) * 60000;

  try {
    const data = await coreGetRates();
    ratesStale = data.stale;
    ratesCurrency = data.currency;

    for (const [symbolRaw, info] of Object.entries(data.rates)) {
      const price = typeof info?.price === 'string' ? info.price : '';
      if (!price) continue;
      const symbol = symbolRaw.toUpperCase();
      latestRates.set(symbol, price);

      await db('rate_stats').insert({ symbol, minute, price })
        .onConflict(['symbol', 'minute']).merge({ price });

      emit({ type: 'rate', symbol, price, stale: ratesStale });
    }

  } catch { }

  const now = Date.now();
  if (now - lastCleanup > CLEANUP_INTERVAL) {
    lastCleanup = now;
    try {
      await db('rate_stats').where('minute', '<', now - KEEP_MS).delete();
    } catch {}
  }
}

