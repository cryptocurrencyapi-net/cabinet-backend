# Deploying

The backend and the frontend are two services on their own ports. They can share a server or run
on two.

```
 merchant API clients ─┐
 service callbacks ────┴──► backend  :3001   /api/*, /hook/*   (and /v1 for the frontend)
 browser ─────────────────► frontend :3000 ──► backend /v1, /v1/events   (BACKEND_URL)
```

- **Backend.** Merchant integrations call `/api/*` on it directly, and the watching service delivers
  its callbacks to `/hook/*`. When the
  backend should be reachable from outside, set `HOST=0.0.0.0`.
- **Frontend.** It serves the interface and forwards `/v1` and `/v1/events` to `BACKEND_URL`. The
  browser never talks to the backend.
- **Where the backend is.** The backend has to know its own public address so it can subscribe
  addresses to callbacks. Set it in **Settings → Callbacks** (`callback_base_url`, also asked by the
  setup wizard), for example `https://pay.example.com:3001`. The service then calls
  `{callback_base_url}/hook/{secret}`. **Empty means polling:** the backend fetches the same
  notifications from the service's queue. Nothing has to reach it from outside, but deposits arrive
  a little later.
- **The client address.** The frontend reports the browser's address in `X-Forwarded-For`. The
  backend believes it only from the hosts listed in `TRUST_PROXY`: `loopback` when both run on one
  server, the frontend server's IP when they run on two. Session IP binding and the IP lists of API
  keys depend on it. Never use `TRUST_PROXY=1` on a backend whose port is open: anyone could then
  claim any address.

| | Backend `.env` | Frontend `.env` |
|---|---|---|
| One server behind Caddy ([install.md](install.md), recommended) | `HOST=127.0.0.1` `PORT=3001` `TRUST_PROXY=loopback` | `HOST=127.0.0.1` `PORT=3000` `TRUST_PROXY=loopback` `BACKEND_URL=http://127.0.0.1:3001` |
| One server | `HOST=0.0.0.0` `PORT=3001` `TRUST_PROXY=loopback` | `HOST=0.0.0.0` `PORT=3000` `BACKEND_URL=http://127.0.0.1:3001` |
| Two servers | `HOST=0.0.0.0` `PORT=3001` `TRUST_PROXY=<frontend server IP>` | `HOST=0.0.0.0` `PORT=3000` `BACKEND_URL=http://<backend server>:3001` |

Only you use the interface. If nobody calls the merchant API from outside and polling is enough,
keep the backend on `127.0.0.1`.

**TLS.** A callback URL contains the hook secret, and the merchant API carries keys, so in
production put HTTPS in front of the ports that face the internet. Any reverse proxy works.
`deploy/Caddyfile` is a ready example: Caddy obtains the certificate and serves both services on one
domain. Behind a proxy on the same machine, set `TRUST_PROXY=loopback` on the service it forwards to.
If the backend and the frontend are on different servers, `BACKEND_URL` can point to an HTTPS
address as well.

## Install

Step by step, from a fresh server to a working cabinet behind HTTPS: **[install.md](install.md)**.
In short:

```bash
# backend
cd cabinet-backend && cp .env.example .env && npm ci && npm run build
node dist/index.js            # first start: setup mode, the token is in data/setup-token
# frontend
cd cabinet-frontend && cp .env.example .env && npm ci && npm run build
NODE_ENV=production node dist-server/index.js
```

Both read `.env` from the folder they are started in. Ready systemd units are in `deploy/`
(`cabinet-backend.service`, `cabinet-frontend.service`). Under any other supervisor, run the
backend with `CABINET_NO_PIDFILE=1`: a supervisor already guarantees one instance.

## Backups

Back up **the database and `ENCRYPTION_KEY` together**. The key decrypts the wallet seeds and signs
the queued sends: a database without its key is useless, and the key alone holds nothing. With
SQLite, copy `data/cabinet.db` while the backend is stopped, or use `sqlite3 .backup`. The recovery
file (secret phrase) of each wallet, exported from the interface, is an independent last resort.

Before a migration the backend copies the SQLite file next to itself
(`cabinet.db.before-<migration>-<time>`).

## A second instance on a copy

To try an update on a copy of the live database, use `WORKERS=readonly` (it reads only chain status,
fees and rates) or `WORKERS=none`. Such an instance:

- never broadcasts;
- never takes callbacks from the service's queue (that would steal them from the live instance);
- never subscribes addresses (subscriptions are paid);
- neither queues nor delivers notifications, so nothing piles up that would reach real recipients
  if the copy is ever started with `WORKERS=all`.

Push, channel tests and resends answer `read_only_instance`.
