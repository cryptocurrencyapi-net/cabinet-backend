# Security

The cabinet holds the private keys of your wallets. Read this before running it with real money.

## Reporting a vulnerability

Email **cryptocurrencyapi.net@gmail.com**. Please do not open a public issue for anything that
could be used against a running installation.

## What you trust the service with

The cabinet does not build transactions itself. For every send it asks the service (the URL in
**Settings**, `https://api.cryptocurrencyapi.net` by default) to prepare the transaction, signs the
hashes the service returns with the keys of the wallet, and hands the signatures back for
broadcasting. It does not rebuild the transaction to compare the recipient, the amount and the fee
with the send. Deposits are learned from the service too.

The keys never leave your server, but the service decides what they sign. Whoever controls its
answers — the service itself, or anyone able to change the service URL or to stand between the
cabinet and the service — can move the funds of the wallets. So:

- the service URL is accepted only over `https://` (`http://` only for a service on the same
  machine), and only the owner can change it;
- keep on the cabinet's wallets what you are ready to entrust to the service, and move the rest on.

## What to protect

**`ENCRYPTION_KEY` and the database.** Wallet seeds are encrypted with `ENCRYPTION_KEY`, which is
in `.env` next to the database. The cabinet signs transactions without a human, so it must be able
to decrypt them on its own. This means that anyone who gets full access to the server gets the
funds. Backups hold the same secrets: encrypt them and keep them off the server.

**The callback URL.** The service delivers callbacks to `/hook/{secret}`. Serve it over HTTPS, so
that the secret cannot be read on the way. Also enter the signature key from your account at the
service in **Settings → Callbacks**. Without it the secret in the URL is the only protection.

## Running it

- Give the cabinet its own server or VM.
- Do not open ports 3000 and 3001 directly. Put HTTPS in front of them, as in
  [docs/install.md](docs/install.md).
- Give API keys `view` access unless a key really has to move funds.
- Keep `TRUST_PROXY` to the hosts that really stand in front of the backend, and never set it to
  `1` on a port that is open to the internet.

## Supported versions

Security fixes land on the latest version only.
