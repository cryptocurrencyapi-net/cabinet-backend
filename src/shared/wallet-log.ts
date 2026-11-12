import { getDb } from '../db/connection.js';
import { changed } from '../events/bus.js';

type Source = 'addr' | 'tx' | 'other';

const CLEANUP_INTERVAL = 3600_000; // 1 hour
const MAX_AGE = 3 * 24 * 3600_000; // 3 days

let cleanupTimer: ReturnType<typeof setInterval> | null = null;

export function stopLogCleanup() {
  if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; }
}

export function startLogCleanup() {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(async () => {
    try {
      const db = getDb();
      await db('history').where('created_at', '<', Date.now() - MAX_AGE).delete();
    } catch {}
  }, CLEANUP_INTERVAL);
}

/** Log an event to wallet history and notify UI.
 *  If isError=true, result is prefixed with "!" so UI can render it red.
 *
 *  Never rejects. Callers do not await it, and a line that could not be written (a value of the
 *  wrong type from a callback body, a busy or lost database) must not become an unhandled rejection. */
export async function logEvent(
  userId: number,
  walletId: number,
  source: Source,
  ref: string,
  text: string,
  result?: string,
  isError = false,
): Promise<void> {
  try {
    let stored = result ? String(result) : null;
    if (isError && stored && !stored.startsWith('!')) stored = '!' + stored;
    await getDb()('history').insert({
      user_id: userId,
      wallet_id: walletId,
      source,
      ref: String(ref ?? '').slice(0, 255),
      text: String(text ?? '').slice(0, 1024),
      result: stored ? stored.slice(0, 1024) : null,
      created_at: Date.now(),
    });
    changed(walletId, walletId ? 'history' : 'logs');
  } catch (err: any) {
    console.error(`history: "${String(text).slice(0, 200)}" was not written: ${err?.message || err}`);
  }
}
