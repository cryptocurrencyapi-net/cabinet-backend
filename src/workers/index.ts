/**
 * Background workers, started and stopped as one unit.
 *
 * `WORKERS` (see `config.ts`) decides how many of them run: a second instance
 * on a copy of a live database must not broadcast transactions, consume the
 * service's callback queue, subscribe addresses (paid) or deliver
 * notifications to real merchants — `readonly` keeps only the pollers that read.
 */

import { config } from '../config.js';
import { startChainPoller, stopChainPoller } from './chain-poller.js';
import { startFeePoller, stopFeePoller } from './fee-poller.js';
import { startRatePoller, stopRatePoller } from './rate-poller.js';
import { startDeliveryWorker, stopDeliveryWorker } from '../notify/delivery.js';
import { startSendWorker, stopSendWorker } from './send-worker.js';
import { startPollWorker, stopPollWorker } from './poll-worker.js';
import { startLogCleanup, stopLogCleanup } from '../shared/wallet-log.js';
import { startLoginRateCleanup } from '../methods/auth.js';

let running = false;

/** Idempotent: setup calls it on a process that booted in setup mode. */
export function startWorkers(): void {
  if (running) return;
  running = true;
  const mode = config.workers;
  // Local hygiene, in every mode: the login failure counter, 2FA challenges and sessions past their
  // time. It touches only this instance's own database.
  startLoginRateCleanup();
  if (mode === 'none') return;

  startChainPoller({ maturity: mode === 'all' });
  startFeePoller();
  startRatePoller();
  startLogCleanup();
  if (mode !== 'all') return;

  startDeliveryWorker();
  startSendWorker();
  startPollWorker();
}

export function stopWorkers(): void {
  if (!running) return;
  running = false;
  stopChainPoller();
  stopFeePoller();
  stopRatePoller();
  stopLogCleanup();
  stopDeliveryWorker();
  stopSendWorker();
  stopPollWorker();
}
