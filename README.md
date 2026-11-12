# Cabinet backend

Self-hosted crypto payment cabinet for **one merchant**: HD wallets on several blockchains, deposit
addresses, deposits caught by the [cryptocurrencyapi.net](https://cryptocurrencyapi.net) watching
service, sends (with automatic fee top-up and Tron energy rental), forwarding from temporary
addresses, and notifications about all of it.

This is the backend. The web interface is a separate project:
[`cabinet-frontend`](https://github.com/cryptocurrencyapi-net/cabinet-frontend).

## Requirements

Node.js 22+, SQLite (bundled) or MySQL 8, an account and API key at the watching service. In
production: HTTPS in front of the ports that face the internet (a Caddy example is in [`deploy/`](deploy)).

## Install

**On a server:** [docs/install.md](docs/install.md) takes you step by step from a fresh
Ubuntu/Debian server to a working cabinet behind HTTPS, with the backend and the interface as
systemd services (about 15 minutes). Two servers: [docs/deploy.md](docs/deploy.md).

**To try it on your computer** (Linux, macOS or WSL, Node.js 22+), clone both projects side by side:

```bash
git clone https://github.com/cryptocurrencyapi-net/cabinet-backend.git
git clone https://github.com/cryptocurrencyapi-net/cabinet-frontend.git
```

Start the backend and keep it running:

```bash
cd cabinet-backend && cp .env.example .env && npm ci
npm start                              # backend on :3001
```

In a second terminal, start the interface:

```bash
cd cabinet-frontend && cp .env.example .env && npm ci && npm run build
npm start                              # interface on http://127.0.0.1:3000
```

On the first start the backend is in setup mode and prints a **setup token** (also saved as
`data/setup-token`). Open the interface and enter it. The wizard asks for the database, the owner
account, the service key (checked on the spot), how events are delivered, and notifications. After
"Install" the cabinet runs, without a restart. Without a frontend, `npm run setup` asks the same in
the terminal.

From the server console: `npm run reset-password`, `npm run reset-2fa`. There is no reset by e-mail.

## Configuration (`.env`)

Written by setup; see [`.env.example`](.env.example) for every key. Runtime settings (service key,
callback URL, channels) live in the database and are changed through the API.

| Key | Default | |
|---|---|---|
| `PORT`, `HOST` | `3001`, `127.0.0.1` | Listen address. `0.0.0.0` when merchant API clients and service callbacks reach the backend directly; `127.0.0.1` for local use or behind a TLS proxy. |
| `DB_*` | SQLite `./data/cabinet.db` | |
| `ENCRYPTION_KEY` | — | Encrypts wallet seeds and signs send/notification rows. **Back it up with the database**: without it the wallets are lost. |
| `TRUST_PROXY` | off | Take the client IP from `X-Forwarded-For`. `loopback` when the frontend runs on the same server, otherwise its IP. Never `1` when the port is reachable from outside. |
| `CORS_ORIGINS` | empty (off) | Origins allowed to call `/v1` from a browser directly. |
| `WORKERS` | `all` | `readonly` / `none` — for a second instance on a copy of a live database (no sends, no paid subscriptions, no notifications). |
| `ADAPTERS` | `v1,ccapi` | Turn the ccapi merchant API off with `v1`. |
| `PLUGINS` | — | Comma-separated plugin files. |
| `ALLOW_PRIVATE_CALLBACKS` | off | `1` — notifications may go to internal addresses (development, a merchant on the local network). |
| `API_DOCS` | off | `1` — Swagger UI at `/v1/docs`. |

## Documentation

Running the cabinet:

- [docs/install.md](docs/install.md) — installing on a server, step by step: systemd, HTTPS with Caddy, backups, updates.
- [docs/deploy.md](docs/deploy.md) — the backend and the frontend on their own ports (one server or two), TLS, backups.

The backend's API:

- [docs/cabinet-api.md](docs/cabinet-api.md) — the `/v1` API: auth, errors, pagination, units, scenarios.
- [docs/openapi.json](docs/openapi.json) — every endpoint and field (also live at `/v1/openapi.json`).
- [docs/events.md](docs/events.md), [docs/sdk.md](docs/sdk.md) — live events and the client library.
- [docs/merchant-api.md](docs/merchant-api.md) — the cryptocurrencyapi.net-compatible merchant API.
- [docs/notifications.md](docs/notifications.md) — events, channels, callback (IPN) formats.

Security: [SECURITY.md](SECURITY.md).

## License

MIT, with a trademark notice: see [LICENSE](LICENSE).
