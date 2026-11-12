# Cabinet API (`/v1`)

The API every frontend uses. The full reference of endpoints and fields is the OpenAPI document —
[openapi.json](openapi.json), or live at `GET /v1/openapi.json` (Swagger UI at `/v1/docs` with
`API_DOCS=1`). This page explains what the reference does not: how to sign in, how errors, lists
and units work, and which calls make up the usual screens.

Each endpoint calls exactly one **method** (named in its description, e.g. `wallets.get`); the same
methods back the merchant API.

## Conventions

- JSON in, JSON out, UTF-8. Field names are `snake_case`.
- Times are Unix **milliseconds** (`created_at: 1762243200000`).
- Amounts are **decimal strings in human units** (`"12.5"` USDT, not `12500000`). Exceptions are
  marked in the reference (`gas_price` is in wei).
- No display formatting: no thousands separators, no "5 min ago", no CSS. Facts only (`stale`,
  `underpriced`, `pushable`) — how to show them is the frontend's choice.
- One owner. API keys exist for machines (merchant integrations), not for other people.

## Authentication

```http
POST /v1/auth/login
{"email": "owner@example.com", "password": "..."}

200 {"totp_required": false, "token": "4f1c…", "expires_at": 1762848000000}
```

Send the token as `Authorization: Bearer 4f1c…`. Sessions live 7 days. With **2FA** on, login
returns a one-time challenge instead, valid 5 minutes:

```http
200 {"totp_required": true, "challenge": "9a7e…", "challenge_expires_at": 1762243500000}

POST /v1/auth/login/2fa
{"challenge": "9a7e…", "code": "123456"}

200 {"token": "4f1c…", "expires_at": 1762848000000}
```

Five wrong codes burn the challenge (`invalid_challenge` — start over). Failed attempts (password or
code) are limited at two levels, and both answer `429 rate_limited` with `retry_after_ms`:

- ten in 15 minutes from one IPv4 address or one IPv6 `/64` (one IPv6 host usually owns a whole /64);
- after 30 failures in 15 minutes from all addresses together, a network you have not signed in from
  gets one attempt per 1 s, then 2 s, 4 s … up to 60 s. Networks with an open session or a successful
  sign-in in the last 90 days are not slowed down, and nothing is ever locked completely.
`POST /v1/auth/logout` ends the session.

`GET /v1/account/sessions` lists the open sessions (address, User-Agent, created, expires; `current`
marks the caller). Their `id` is a hash, not the token. `DELETE /v1/account/sessions/{id}` ends one,
`POST /v1/account/sessions/revoke-others` — all but the current one. An ended session's requests get
`401` and its `/v1/events` socket closes with `4001` at once.

Account options affect sessions: `session_bind_ip` — a session works only from the IP it was created
from (behind a proxy set `TRUST_PROXY`, or every session will look foreign); `single_session` —
signing in ends other sessions. A `401` anywhere means: sign in again.

**API keys** (`POST /v1/api-keys`) work in `/v1` too, sent as `CCAPI-Key: cab_…`: `view` keys for
reading, `full` keys also create addresses and sends. Owner-only operations (account, keys,
settings, channels, recovery export, wallet creation) refuse keys with `403 forbidden`.

## Errors

```json
{"error": {"code": "too_early", "message": "Too early — the network is still confirming naturally", "available_in_ms": 41000}}
```

`code` is stable — branch on it; `message` is English text you may show as is. Extra fields depend on
the code. The HTTP status follows the kind of error:

| Status | Codes (examples) |
|---|---|
| 400 | `validation_error` (with `details: [{field, message}]`), `invalid_json`, domain errors: `invalid_credentials`, `invalid_totp`, `to_invalid`, `invalid_amount`, `invalid_password`, … |
| 401 | no valid session or key: `unauthorized`, `key_required`, `key_not_found`, `setup_token_invalid` |
| 403 | `forbidden` (API key on an owner method), `permission_denied` (view key on a full method), `allowed_ip_required` |
| 404 | `wallet_not_found`, `address_not_found`, `send_not_found`, `route_not_found`, … — also for things that exist but are not yours |
| 409 | `conflict`-type: `wallet_exists`, `already_started`, `push_conflict`, `duplicate_unique_id`, `token_exists` |
| 425 | `too_early` (`available_in_ms`) |
| 429 | `rate_limited` (`retry_after_ms`) |
| 502 | `upstream_error` — the watching service or the network did not answer |
| 503 | `not_installed` (setup pending), `service_busy` (`retry_after_ms`) |

Each endpoint lists its own codes in the reference.

## Lists

`GET` lists take `page` (from 1) and `per_page` (default 20, up to 100) and answer

```json
{"rows": [ ... ], "total": 57, "page": 1, "total_pages": 3}
```

Filters are query parameters named in the reference (`status`, `txid`, `kind`, `search`, …).

## Live updates

Lists do not push themselves; `/v1/events` (WebSocket) tells you **when** to fetch again
(`resource.changed`) and carries small values directly (chain head, balances, counters). See
[events.md](events.md); [cabinet-client](sdk.md) wraps it.

## Wallets in a nutshell

One wallet per blockchain, holding an HD seed. Its addresses are **fixed** (keep funds; the
**primary** one is the default sender and forward target) or **temporary** (issued per payment;
deposits on them are forwarded to the primary address, bringing gas from a fee source when needed).
Statuses of sends and deposits: names and codes in `GET /v1/meta` → `statuses`.

Send lifecycle: `Pending → Sending → Sent → Mempool → Confirming → Verifying → Confirmed`, side
exits `Unknown`, `Error` (`retry`, `cancel`), `Cancelled`.

`Unknown` means nobody knows what became of the transaction. With a hash on the send, the network did not
show it in time: `recheck` asks again. Without a hash, the signatures were sent and the service did not
answer, or the cabinet was restarted in the middle of sending: the transaction may be in the network.
Check in an explorer whether the recipient received it, then `retry` or `cancel` — a retry builds a new
transaction, and the cabinet has no hash to check the old one by.

## Scenarios

```bash
B=https://cabinet.example.com; H="Authorization: Bearer $TOKEN"; J='content-type: application/json'
```

**Reference data once per session** — blockchains, status codes, event names, limits:

```bash
curl -s $B/v1/meta -H "$H"
```

**Dashboard:** `GET /v1/wallets` (primary address and counters per wallet) and, per blockchain,
`GET /v1/chains/{blockchain}/status`.

**Create a wallet** — the secret phrase is in this response only; show it once:

```bash
curl -s -X POST $B/v1/wallets -H "$H" -H "$J" -d '{"blockchain":"tron"}'
# {"wallet": {...}, "mnemonic": "word word ..."}
```

**Wallet page:**

| Part | Call |
|---|---|
| header: settings, fixed addresses, counters | `GET /v1/wallets/{id}` |
| chain status, fee, rate | `GET /v1/chains/{bc}/status`, `GET /v1/rates/{symbol}` |
| charts (24 h) | `GET /v1/chains/{bc}/lag-stats`, `/fee-stats`, `GET /v1/rates/{symbol}/stats` |
| Addresses tab | `GET /v1/wallets/{id}/addresses?search=&page=` |
| Hits tab | `GET /v1/wallets/{id}/hits?kind=&txid=` |
| Sends tab | `GET /v1/wallets/{id}/sends?status=&txid=` |
| Notifications tab | `GET /v1/wallets/{id}/notifications?status=` |
| History tab | `GET /v1/wallets/{id}/history?source=&search=` |
| live | `/v1/events`: refetch the tab named in `resource.changed`, patch `wallet.counters`, `address.balance` |

**Issue a deposit address** (repeat-safe: the same `label`/`unique_id` returns the same address):

```bash
curl -s -X POST $B/v1/wallets/2/addresses -H "$H" -H "$J" -d '{"label":"order-42"}'
```

**Send** (`"*"` sends the whole balance; `token` is a contract or symbol id):

```bash
curl -s -X POST $B/v1/wallets/2/sends -H "$H" -H "$J" \
  -d '{"to":"TXYZ...","amount":"25","token":"USDT","unique_id":"payout-42"}'
```

**A stuck send:** the row says why — `blocked_by` (push that one first), `underpriced`, `held`.
`POST /v1/wallets/{id}/sends/{send_id}/push` raises the fee (EVM, after `meta.push_threshold_ms`);
`/verify` asks the network now (after `verify_threshold_ms`, else `425`); `/cancel` works on queued
or failed sends only.

**A deposit the watcher missed:**

```bash
curl -s -X POST $B/v1/wallets/2/deposits/manual -H "$H" -H "$J" -d '{"txid":"f0e1..."}'
```

**Export the recovery file** (password, plus the 2FA code when on; answered as a `text/plain` file):

```bash
curl -s -X POST $B/v1/wallets/2/recovery -H "$H" -H "$J" -d '{"password":"...","totp_code":"123456"}' -o recovery.txt
```

## Setup endpoints

While the cabinet is not installed every endpoint answers `503 not_installed`, except
`GET /v1/health` (`setup_required: true`) and `/v1/setup/*`, which need the header
`X-Setup-Token: <token printed by the backend>`: `GET /v1/setup`, `POST /v1/setup/check-database`,
`/check-core`, `/check-callback`, `/install`. A wizard walks them in that order; see the
reference for the bodies.
