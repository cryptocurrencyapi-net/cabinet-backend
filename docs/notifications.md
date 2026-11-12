# Notifications

How the cabinet tells the outside world what happened — the merchant's server (IPN / webhook), the
owner's mailbox, a messenger.

```
domain event  →  channel (which events, which wallets)  →  format (what it looks like)  →  transport (how it travels)
deposit.final    "Merchant webhook"                        ccapi                            webhook (HTTP POST)
                 "E-mail to me"                            text                             email (SMTP)
```

## Events

| Event | When |
|---|---|
| `deposit.confirmed` | A deposit got its first confirmation |
| `deposit.final` | A deposit is final (enough confirmations, verified) |
| `send.pending` | A send was broadcast |
| `send.confirmed` | A send got its first confirmation |
| `send.final` | A send is final |
| `forward.final` | A forward from a temporary address is final |
| `fee_topup.final` | Gas brought to a temporary address (to forward a token) is final |
| `fee_return.final` | The unused gas was returned |
| `error` | A send failed |
| `test` | The "test" button of a channel |
| `security.login`, `security.recovery_exported`, `security.totp_disabled`, `security.api_key_created` | For the owner |

Forwards and fee moves are the cabinet's own transfers between its addresses. Their broadcast and
first confirmation are published as `send.pending` / `send.confirmed` with `service: true`; formats
decide whether that is worth a message (ccapi and text: no — one event at the final confirmation).

### Event fields

What a format receives:

| Field | |
|---|---|
| `event` | name, above |
| `at` | ms; for deposits — the block time |
| `wallet_id`, `blockchain`, `native_symbol` | `wallet_id` 0 for security events |
| `txid`, `from`, `to` | |
| `amount` | human units; the requested amount for sends (`*` — whole balance) |
| `fee` | may be `null` or absent when the network did not report it |
| `asset` | `{symbol, contract}` for tokens, `null` for the native coin |
| `label` | the address's label (deposits) or the send's |
| `tag` | XRP destination tag as a string (the deposit's or the send's recipient), `null` when none; the `ccapi` body has `tag` only when there is one |
| `pos` | transfer index inside the transaction |
| `send_id` | send events |
| `error` | `error` event |
| `message` | human text of security events |
| `service` | the cabinet's own transfer |
| `callback_url` | per-address / per-send webhook override (`-` — this address opted out) |

## Channels

Configured in the settings (`/v1/channels`): name, transport, format, settings (URL, secrets, SMTP…),
events, wallets (all, or a list), on/off. As many as you like. The wallet list filters wallet events
only: account events (`security.login`, `security.totp_disabled`, `security.api_key_created` —
`wallet_id` 0) go to every channel that selected them.

Each delivery is queued. `GET /v1/wallets/{id}/notifications` lists a wallet's deliveries;
`GET /v1/deliveries` lists all of them, including account events (`wallet_id=0` — those only). Every
attempt is kept with what was sent and the answer. Order is strict per channel (the next message
waits for the previous one), channels do not wait for each other. Retries: webhook — 3 attempts,
5 s apart (5 s for the response headers, 5 s for the body); e-mail — 5 attempts, 1 min apart. A
failed delivery can be resent (`.../notifications/{id}/resend`, `/v1/deliveries/{id}/resend`); it is
rendered again by the channel's current format.

An instance with `WORKERS=readonly` or `none` (a copy of a live database) queues nothing — otherwise
the queue would reach the real recipients the day the copy runs with `WORKERS=all` — and refuses
channel tests and resends with `read_only_instance`.

For webhook channels, an address (or a send) with its own `callback_url` gets its notifications
there instead of the channel URL; `-` turns them off for that address. This is how the merchant API's
`statusURL` works.

## Built-in formats

**`ccapi`** — the cryptocurrencyapi.net IPN; the sample handler from that service's documentation
accepts it:

```json
{"cryptocurrencyapi.net":3,"chain":"tron","currency":"TRX","type":"in","pos":0,"txid":"…","from":"…","to":"…","amount":"25.5","fee":"0",
 "token":"USDT","tokenContract":"TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t","label":"order-42","confirmation":1,"date":1762243200,
 "sign":"…"}
```

Sends also carry `id` (the send id `send` returned, a string) and `label`. `type`: `in`, `out`,
`forward`, `outFee`, `inFee`, `error`, `test`; a new channel takes everything except `error`, which that
service does not have. `confirmation`: 0 — a send was broadcast, 1 — first, 2 — final. `sign` = sha1 of
the other fields' values in key order joined by `:` plus md5 of the **callback secret**; the callback
secret is a channel setting, empty — the newest API key with `full` access. When the channel has a
signature secret, `X-Webhook-Signature:
sha256=<HMAC of the body>` is added. Only HTTP 200 counts as delivered.

**`json`** — the event itself as JSON, `X-Cabinet-Event` header, the same optional
`X-Webhook-Signature`; any 2xx counts.

**`text`** — subject and text for a person (e-mail, messengers).

The whole ccapi contract is one file: `src/notify/formats/ccapi.ts`.
