import { corePollWebhooks, coreBusyFor, isCoreConfigured } from '../shared/core-api.js';
import { processNotification } from '../hooks/process.js';
import { getHookUrl } from './watch-worker.js';
import { logEvent } from '../shared/wallet-log.js';

const INTERVAL_WITH_HOOKS = 60_000;
const INTERVAL_LOCAL = 10_000;
const BATCH_LIMIT = 100;

let timer: ReturnType<typeof setTimeout> | null = null;
let busy = false;
let stopped = true;
let lastError = '';

export function startPollWorker(): void {
  if (!stopped) return;
  stopped = false;
  schedule(INTERVAL_LOCAL);
}

export function stopPollWorker(): void {
  stopped = true;
  if (timer) { clearTimeout(timer); timer = null; }
}

function schedule(delay: number): void {
  if (stopped) return;
  timer = setTimeout(tick, delay);
}

async function tick(): Promise<void> {
  timer = null;
  if (busy) return;
  busy = true;
  let interval = INTERVAL_LOCAL;
  try {
    interval = (await getHookUrl()) ? INTERVAL_WITH_HOOKS : INTERVAL_LOCAL;
    if (coreBusyFor() === 0 && await isCoreConfigured()) {
      await drain();
      if (lastError) {
        logEvent(0, 0, 'other', '', 'Poll webhooks', 'recovered');
        lastError = '';
      }
    }
  } catch (err: any) {
    const msg = err?.message || String(err);
    if (msg !== lastError) {
      lastError = msg;
      logEvent(0, 0, 'other', '', 'Poll webhooks', msg, true);
    }
  } finally {
    busy = false;
    schedule(interval);
  }
}

async function drain(): Promise<void> {
  let next = false;
  let total = 0;
  for (;;) {
    const updates = await corePollWebhooks(next, BATCH_LIMIT);
    if (!updates.length) break;
    for (const u of updates) {
      await processNotification(u.data, 'poll');
    }
    total += updates.length;
    next = true;
  }
  if (total) logEvent(0, 0, 'other', '', 'Poll webhooks', `${total} notification(s) fetched`);
}
