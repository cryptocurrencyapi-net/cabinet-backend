/** Promise-based delay */
export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 24-hour cutoff timestamp (ms) */
export function cutoff24h(): number {
  return Date.now() - 24 * 3600_000;
}
