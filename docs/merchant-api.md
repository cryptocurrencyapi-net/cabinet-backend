# Merchant API (cryptocurrencyapi.net format)

`/api/{net}/.{method}` — compatible with the cryptocurrencyapi.net API, so integrations written for
that service work against this cabinet. It is one of the adapters over the cabinet's methods
(`src/adapters/ccapi/index.ts`); turn it off with `ADAPTERS=v1`. For a modern REST API use `/v1`
with the same API keys ([cabinet-api.md](cabinet-api.md)).

## Calling

```
GET|POST https://cabinet.example.com/api/{net}/.{method}?param=value
```

- `{net}` — blockchain name, code or native symbol: `tron` / `trx`, `ethereum` / `eth`,
  `polygon` / `pol` / `matic`, `bsc` / `bnb`, `ton`, `solana` / `sol`, `ripple` / `xrp`, `bitcoin` / `btc`, `litecoin` / `ltc`,
  `dogecoin` / `doge`, `bitcoincash` / `bch`, `dash`. The leading dot of the method is required.
- Key: header `CCAPI-Key: cab_…` or parameter `key`. Keys are created in the cabinet; `view` keys
  call reading methods, `full` keys everything. A key may be limited to IP addresses. Prefer the
  header, and send secrets (`privateKey`) in a POST body: the cabinet's own log drops the query
  string, but a proxy or an access log in front of it keeps the whole URL.
- Parameters from the query string and the body (form or JSON); the body wins.
- Answer, always HTTP 200: `{"result": …}`, or `{"error": "<code>", "value": …}`. `balances` returns
  its object without the `result` wrapper.
- `GET /api/echo` returns the parameters and your IP — for checking the connection.

Generic errors: `key_required`, `key_not_found`, `allowed_ip_required` (value: your IP),
`permission_denied`, `method_not_found`, `network_not_supported`, `wallet_not_found`.

## Methods

| Method | Key | Parameters | Result |
|---|---|---|---|
| `give` | full | `label`, `uniqID` (idempotency, defaults to `label`), `isFixed`, `isPrimary`, `privateKey` (import), `from` (fee source address), `to` (forward address), `statusURL` (IPN URL for this address, `-` — none), `token` (checked only), `period` / `waitPeriod` (minutes to watch a temporary address; the larger of the two, never shorter than the cabinet's setting, at most a year; a deposit starts the term again), `forceGenerate` (a new address even if `uniqID` is taken; the key moves to it, the old address keeps working), `address` (return this address of the wallet) | `{address, publicKey, privateKey}`; `privateKey` is `***` unless the owner enabled disclosure |
| `send`, `forward` | full | `to` (or `address`), `amount` (`*` — all), `from` (default — primary), `token`, `label`, `uniqID`, `after` (send id to wait for), `time` (Unix seconds, not before), `statusURL`; XRP — `tag` (the recipient's destination tag, a number); TON — `tag` (the text comment, up to 100 characters). `forward` without `to` goes where the automatic forward from that address would: its forward address, the wallet's, the primary | send id (string) |
| `status` | view | `id`, or `uniqID`, or `label` (the newest send with it) | `{id, from, to, token, amount, fee, label, state, result, txid}`, plus `tag` when the send has one; `state` — status code (`0` Pending … `7` Confirmed, `8` Error, `9` Cancelled) |
| `balance` | view | `from` (or `address`; empty — primary; `*` — sum of all fixed addresses, and on a Bitcoin-family wallet in payout mode `temporary` of the temporary ones holding coins too), `token` | amount string, read from the network |
| `balances` | view | `from` (or `address`) | `{TRX: "1.5", USDT: "20"}` from the cabinet's cache, no network request |
| `primary` | full | `address` — a fixed, enabled address | `true` |
| `tokens` | view | — | `{USDT: "<contract>", …}` |
| `manualConfirm` | full | `txid` or `address`, `token`, `amount` | `true` if a deposit was recorded |
| `satPerByte` | view | — | Bitcoin family: the current `normal` fee rate as a number, `{"result": 1.9}` (sat/vB on BTC) |

`give` with the same `uniqID` (or `label`) returns the same address and updates its overrides, so it
is safe to repeat.

**XRP: destination tags instead of temporary addresses.** `give` issues a destination tag on the
primary address: `{address, tag}`. Parameters: `label`, `uniqID`, `statusURL`, and `tag` to choose the
number yourself (1…4294967295, unique in the wallet; without it — a random one up to 999999). The same
`uniqID` returns the same tag. With `isFixed`, `isPrimary` or `privateKey` `give` creates a fixed
address instead, as on other networks; `privateKey` is a seed `s…` or `sEd…`. `from` and `to` are
refused (`no_forwarding`); a taken tag — `tag_taken`; not a number or `0` — `tag_wrong`. The customer
pays to `address` with `tag`; a payment without a tag, or with a tag not issued here, is still recorded
on that address and notified without the cabinet's label. Deposits are not forwarded — the money is
already on the wallet's address. X-addresses are not supported. The network keeps 1 XRP of every
address's balance as a reserve, and the first payment to a new address must be at least 1 XRP. `forward` is the same as `send`: when a temporary address lacks gas for a token,
the cabinet brings it from the fee source first and sweeps the rest back afterwards.

Method errors: `give` — `token_not_found`, `invalid_private_key`, `address_already_exists`,
`invalid_forward_address`, `invalid_fee_address`, `fee_address_not_in_wallet`, `no_forwarding`,
`tag_taken`, `tag_wrong`, `invalid_period`, `address_not_supported` (`publicKey`, or an `address` that
is not in the wallet: addresses whose key the cabinet does not hold are not supported); `send` — `to_required`, `to_invalid`, `amount_required`, `invalid_amount`,
`tag_wrong`, `tag_not_supported`, `address_invalid`,
`token_not_found`, `invalid_time`, `invalid_after`, `after_not_found`, `dublicated_uniqid` (sic, as
in the source API); `status` — `id_or_uniqid_required`, `invalid_id`, `send_not_found`; `balance`,
`balances`, `primary` — `address_invalid`, `token_not_found`; `manualConfirm` —
`address_or_txid_required`, `txid_required` (TON, Solana, XRP: an address's transactions cannot be
listed there), `address_invalid`, `token_not_found`, `invalid_amount`, `lookup_failed`.

**Bitcoin, Litecoin, Dogecoin, Bitcoin Cash, Dash.** Addresses: `bc1q…` and `ltc1q…` (native SegWit), `D…`,
`bitcoincash:q…` (CashAddr; the prefix may be left out, a legacy `1…` address is refused), `X…`. Recipients
can be P2PKH, P2SH or P2WPKH addresses; Taproot (`bc1p…`) and P2WSH are refused (`to_invalid`) — the service
cannot pay them. `give` with `privateKey` takes a WIF key (compressed) or hex, optionally prefixed
`p2wpkh:` / `p2pkh:` as Electrum exports it. No tokens. A wallet works in one of two payout modes (wallet
settings): `forward` — deposits on temporary addresses are forwarded to the primary, as on other
networks; `temporary` — nothing is forwarded, and `send` without `from` spends the temporary addresses
first, then the fixed ones, with the change to the primary address. The fee rate level of sends and
forwards is a wallet setting too. `satPerByte` on other networks — `network_not_supported`.

**Parameters of the source API accepted without effect.** `send`: `fee`, `price`, `limit`, `multi`,
`group`, `firstInGroup`, `lastInGroup` — the cabinet sets the fee itself, and every send of a group is
its own transaction. `give`: `reusable`, `qr`. The money still arrives, so an integration passing them
keeps working.

## IPN

Payment notifications are sent by the **Merchant webhook** channel in the `ccapi` format: fields,
`sign`, `X-Webhook-Signature` and retries are described in [notifications.md](notifications.md).
The address's `statusURL` from `give` (or the send's) overrides the channel URL; without an enabled
channel nothing is sent, so the installer always creates one. XRP deposits and sends with a destination
tag carry it as `tag` (a string), TON sends with a comment — the comment; otherwise the field is absent.

## Moving from cryptocurrencyapi.net

Change the base URL and the key: keys cannot be carried over. A handler that checks `sign` with the old
key keeps working if that key is entered as the channel's **Callback secret**. Then, in the cabinet:
create a wallet per network, add the tokens (`token_not_found` otherwise), and make the API key `full`.
Allow the cabinet's IP where your handler has a whitelist. Addresses issued by the old service stay
there: keep it running until they are drained, or import each one with `.give` and
`privateKey=…&isFixed=1` in a POST body.
