/**
 *   Pending → Sending → Sent → Mempool → Confirming → Verifying → Confirmed
 *                        ↘ Unknown ↗                ↘ Error
 *   Pending / Error → Cancelled
 */
export const SendStatus = Object.freeze({
  Pending: 0,
  Sending: 1,
  Sent: 2,
  Unknown: 3,
  Mempool: 4,
  Confirming: 5,
  Verifying: 6,
  Confirmed: 7,
  Error: 8,
  Cancelled: 9,
} as const);

export type SendStatusValue = (typeof SendStatus)[keyof typeof SendStatus];

export const SEND_IN_FLIGHT: readonly number[] = Object.freeze([
  SendStatus.Sending, SendStatus.Sent, SendStatus.Unknown, SendStatus.Mempool,
]);

export const SEND_BROADCAST: readonly number[] = Object.freeze([
  SendStatus.Sent, SendStatus.Unknown, SendStatus.Mempool,
]);

export function sendNotYetInBlock(status: number): boolean {
  return status < SendStatus.Confirming;
}

export function sendAwaitsBlock(status: number): boolean {
  return status < SendStatus.Confirming || status === SendStatus.Error || status === SendStatus.Cancelled;
}

export function sendAmountShown(send: { amount: string; effective_amount?: string | null }): string {
  return send.amount === '*' && send.effective_amount ? send.effective_amount : send.amount;
}

export function sendIsPending(status: number): boolean {
  return status < SendStatus.Confirmed;
}

/**
 *   Recorded → FirstSent → Maturing → Final
 *                 ↘ Unknown / Dropped
 */
export const DepositStatus = Object.freeze({
  Recorded: 0,
  FirstSent: 1,
  Final: 2,
  Unknown: 3,
  Dropped: 4,
  Maturing: 9,
} as const);

export type DepositStatusValue = (typeof DepositStatus)[keyof typeof DepositStatus];

export const DEPOSIT_PENDING: readonly number[] = Object.freeze([
  DepositStatus.FirstSent, DepositStatus.Maturing,
]);

export const WebhookStatus = Object.freeze({
  Pending: 'pending',
  Sending: 'sending',
  Done: 'done',
  Failed: 'failed',
} as const);

export const WEBHOOK_ACTIVE: readonly string[] = Object.freeze([
  WebhookStatus.Pending, WebhookStatus.Sending,
]);
