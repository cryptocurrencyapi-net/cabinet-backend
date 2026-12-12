# Live events (`/v1/events`)

A WebSocket that tells an open interface what changed. One-way: the server sends, the client only
authenticates. [cabinet-client](sdk.md) implements everything below; read on if you connect yourself.

## Connecting

```
GET /v1/events   (WebSocket upgrade)
```

Authenticate in one of two ways:

- `Authorization: Bearer <session token>` on the upgrade request — for a server-side proxy (BFF);
- the first message `{"type": "auth", "token": "<session token>"}` within 5 seconds — for a browser,
  which cannot set headers on a WebSocket.

Close codes: `4001` — invalid or expired token, or the session has ended while the socket was open
(logout or revoked — at once; expired — within a minute): sign in again. `4008` — no auth message in
time.

On success the server sends:

```json
{"type": "hello", "api_version": "1.0.0", "server_time": 1762243200000}
```

Compare the major version with yours; on mismatch ask the user to reload. Then the server sends
`{"type": "ping", "server_time": ...}` every 25 seconds — an application message, because a protocol
ping frame is invisible to browser JavaScript. **No message for 60 s means the connection is dead**:
close it and reconnect.

There is a single user, so one connection carries the events of **all wallets**; each event names
its `wallet_id` or `blockchain`, filter on your side.

## After a reconnect

Events missed while disconnected are **not** replayed. After every reconnect, re-fetch what you
show (the client library emits `stale {all: true}` for this). Reconnect with a growing delay —
1 s, 2 s, … up to 30 s, with some jitter.

## Events

| `type` | Fields | Meaning |
|---|---|---|
| `chain.status` | `blockchain, head, safe, processed, lag` | The watching service's progress (every 5 s per chain). `lag` = `safe − processed`. |
| `chain.fee` | `blockchain, fee_rate` | Gas / energy price in `meta.blockchains[].fee_info.unit` (every minute). |
| `rate` | `symbol, price, stale` | Coin price in `meta.rates_currency`; `stale` — the service stopped updating prices. |
| `wallet.counters` | `wallet_id` + any of `deposits, sends, notifications, addresses_paid, addresses_total` | Tab counters; only the fields that changed are present. |
| `address.balance` | `wallet_id, address_id, contract, balance` | A balance was read from the network. `contract: null` — native coin. |
| `resource.changed` | `wallet_id` (absent for `logs`, `channels`, `api_keys`, `sessions`, `wallets`, and for `notifications` of account events), `resource` | A list changed — fetch it again. |
| `notification.updated` | `wallet_id` (0 — an account event), `id, status, attempts, response_code, response_body` | A delivery attempt finished; patch the row in place. |

`resource` is one of `wallets`, `addresses`, `tokens`, `hits`, `sends`, `notifications`,
`history`, `logs`, `channels`, `api_keys`, `sessions` — the same names as the list endpoints.

`resource.changed` is throttled: at most one per (wallet, resource) every 3 seconds, except status
transitions a user is waiting for, which go out at once. A block with fifty deposits therefore makes
your table reload once or twice, not fifty times.

## Example

```js
const ws = new WebSocket('wss://cabinet.example.com/v1/events');
ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token }));
ws.onmessage = (m) => {
  const e = JSON.parse(m.data);
  if (e.type === 'resource.changed' && e.resource === 'sends' && e.wallet_id === openWalletId) reloadSends();
  if (e.type === 'chain.status') showHead(e.blockchain, e.head, e.lag);
};
```
