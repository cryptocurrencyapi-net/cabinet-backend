# cabinet-client

The JavaScript client of this backend: requests with auth and error parsing, and the live event
stream with reconnects. No dependencies, ES module, browsers and Node.js 22+.

The backend serves it itself — the file always matches the backend's protocol:

```
GET /v1/sdk/cabinet-client.js
GET /v1/sdk/cabinet-client.d.ts
```

## Getting it

**Without a build step** — import from the backend (CORS is open for these two files):

```html
<script type="module">
  import { createClient } from 'https://cabinet.example.com/v1/sdk/cabinet-client.js';
</script>
```

**With a bundler** — keep a copy in your project (both files) and refresh it when you update the
backend:

```bash
curl -o src/sdk/cabinet-client.js   http://127.0.0.1:3001/v1/sdk/cabinet-client.js
curl -o src/sdk/cabinet-client.d.ts http://127.0.0.1:3001/v1/sdk/cabinet-client.d.ts
```

A version mismatch is detected at run time (`version_mismatch`, below).

## Creating a client

```js
// Through your own server (BFF) on the same origin: it keeps the token in a cookie.
const cab = createClient({ baseUrl: '' });

// Straight to the backend (the backend lists your origin in CORS_ORIGINS):
const cab = createClient({ baseUrl: 'https://cabinet.example.com', token: () => sessionStorage.getItem('token') });

// Node.js:
import WebSocket from 'ws';
const cab = createClient({ baseUrl: 'http://127.0.0.1:3001', WebSocket });
```

Options: `baseUrl`, `token` (string or getter), `fetch`, `WebSocket`, `onUnauthorized(err)` (every 401).

## Requests

```js
const page = await cab.request('GET', '/v1/wallets/{wallet_id}/sends', {
  params: { wallet_id: 2 },                 // fills {name} or :name in the path
  query: { status: 3, per_page: 50 },       // empty values are skipped
});
await cab.request('POST', '/v1/wallets/{wallet_id}/sends', { params: { wallet_id: 2 }, body: { to, amount: '10' } });
const file = await cab.request('POST', '/v1/wallets/2/recovery', { body: { password }, raw: true }); // Response
```

Every request carries `X-Cabinet-Client` (a BFF can require it against CSRF). Errors throw
`CabinetError { status, code, message, details }` — `details` holds the extra fields of the error
(`available_in_ms`, `retry_after_ms`, `details`, `value`).

## Signing in

```js
const r = await cab.auth.login(email, password);
if (r.totp_required) await cab.auth.loginTotp(r.challenge, code);
// the client keeps the token in memory; store it yourself if you need it after a reload:
sessionStorage.setItem('token', cab.auth.getToken());
await cab.auth.logout();
```

Through a BFF the token never reaches the page: the BFF takes it out of the login response.

## Events

```js
const events = cab.events.connect();            // wss://<baseUrl>/v1/events
events.on('chain.status', (e) => setHead(e.blockchain, e.head));
events.on('wallet.counters', (e) => setBadges(e));
events.on('address.balance', (e) => patchBalance(e));
events.on('stale', (s) => {
  // one rule for every list: it went stale — fetch it again
  if (s.all) refetchEverything();
  else refetch(s.wallet_id, s.resource);
});
events.on('state', (s) => showConnection(s));  // connecting | open | reconnecting | closed
events.on('version_mismatch', () => askToReload());
events.on('unauthorized', () => goToLogin());
events.close();
```

The stream authenticates with the token (first message) or, through a BFF, with the cookie of the
upgrade request; reconnects with a growing delay (1 → 30 s, jitter); treats 60 s of silence as a dead
connection; and emits `stale {all: true}` after every reconnect, because missed events are not
replayed. `on('*', fn)` receives every event.

With TanStack Query the whole integration is a few lines:

```js
events.on('stale', (s) => queryClient.invalidateQueries(s.all ? undefined : { queryKey: ['wallet', s.wallet_id, s.resource] }));
```
