# Installing on a server

This guide puts the cabinet on one Linux server behind HTTPS. The cabinet has two parts: the
backend (`cabinet-backend`), which keeps the wallets, and the web interface (`cabinet-frontend`). Every
command block can be pasted as is. The only thing you type yourself is your domain. It takes about
15 minutes.

```
                ┌─► interface  127.0.0.1:3000 ──► backend 127.0.0.1:3001
 internet ──► Caddy :443 ─┤
  (HTTPS)       └─► backend    127.0.0.1:3001    /api/* merchant API, /hook/* service callbacks
```

Neither service is reachable from the internet directly: [Caddy](https://caddyserver.com) is the
only way in, and it obtains and renews the HTTPS certificate itself.

Two servers: see [deploy.md](deploy.md).

## What you need

- **A server** with Ubuntu 24.04 or Debian 12, 2 GB of RAM (1 GB is enough with swap, see step 1),
  and a user with `sudo`.
- **A domain** (for example `pay.example.com`) whose DNS A record points to the server's IP.
- **Ports 80 and 443** open to the internet. Caddy needs port 80 to obtain the certificate.
- **An account and an API key at [cryptocurrencyapi.net](https://cryptocurrencyapi.net).** This
  service watches the blockchains and reports deposits. The setup wizard checks the key.

## 1. Install Node.js, git and Caddy

```bash
sudo apt update
sudo apt install -y git curl build-essential python3 caddy
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v          # must print v22 or newer
```

`build-essential` and `python3` let npm compile the two native modules (SQLite and password
hashing) if no ready build exists for your processor.

On Ubuntu 22.04 `caddy` is not in the system repositories. Remove it from the second line, install
it [from the Caddy site](https://caddyserver.com/docs/install#debian-ubuntu-raspbian), then
continue.

**A server with 1 GB of RAM:** building the interface takes about 1 GB, so add swap first:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## 2. Create a user for the cabinet

```bash
sudo useradd --system --create-home --home-dir /opt/cabinet --shell /bin/bash cabinet
```

The cabinet runs as this user, and all of it lives in `/opt/cabinet`.

## 3. Download and build

First open a shell as the user `cabinet` (it starts in `/opt/cabinet`):

```bash
sudo -iu cabinet
```

Then, in that shell:

```bash
git clone https://github.com/cryptocurrencyapi-net/cabinet-backend.git
git clone https://github.com/cryptocurrencyapi-net/cabinet-frontend.git

cd ~/cabinet-backend
cp .env.example .env
npm ci && npm run build

cd ~/cabinet-frontend
cp .env.example .env
sed -i 's/^TRUST_PROXY=.*/TRUST_PROXY=loopback/' .env
npm ci && npm run build

exit                        # back to your own user
```

Keep the folder names `cabinet-backend` and `cabinet-frontend`: the service files look for them.

With these `.env` files both services listen on `127.0.0.1` only. Both believe the client address
that Caddy and the interface report from this machine (`TRUST_PROXY=loopback`). The setup wizard
later adds the database and `ENCRYPTION_KEY` to the backend's `.env`.

## 4. Start the services

```bash
sudo cp /opt/cabinet/cabinet-backend/deploy/cabinet-backend.service \
        /opt/cabinet/cabinet-backend/deploy/cabinet-frontend.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cabinet-backend cabinet-frontend
systemctl status cabinet-backend cabinet-frontend --no-pager
```

Both must show `active (running)`. They start with the server and restart after a crash.

## 5. Turn on HTTPS

```bash
DOMAIN=pay.example.com      # ← your domain
sudo cp /opt/cabinet/cabinet-backend/deploy/Caddyfile /etc/caddy/Caddyfile
sudo sed -i "s/cabinet.example.com/$DOMAIN/" /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

If the `ufw` firewall is on, open the two ports with `sudo ufw allow 80,443/tcp`. Ports 3000 and
3001 stay closed.

## 6. Run the setup wizard

Get the setup token. The backend created it on its first start:

```bash
sudo cat /opt/cabinet/cabinet-backend/data/setup-token
```

Open `https://pay.example.com` (your domain) and the wizard starts:

1. **Token**: paste it.
2. **Database**: keep SQLite, the default. Choose MySQL only if you already run one.
3. **Owner**: your e-mail and a password of at least 8 characters. Two-factor authentication can be
   turned on here or later under **Account**.
4. **Service**: the API key from cryptocurrencyapi.net. The wizard shows how many credits the
   account has.
5. **Callbacks**: keep the address the wizard filled in (`https://pay.example.com`). The wizard
   checks that the service can reach it. With **Skip — use polling**, the backend fetches the
   deposit notifications from the service instead, and they arrive a little later.
6. **Notifications** (optional): your shop's webhook, e-mail. Can be set up later under
   **Channels**.
7. **Install**: you are signed in and see the dashboard.

The merchant API (compatible with cryptocurrencyapi.net) is now at `https://pay.example.com/api/`,
see [merchant-api.md](merchant-api.md).

## 7. Make a backup now

The wallet keys in the database are encrypted with `ENCRYPTION_KEY` from
`/opt/cabinet/cabinet-backend/.env`. **A database without its key is useless, and the money on the
wallets is lost.** Always back up the two together:

```bash
sudo systemctl stop cabinet-backend
sudo tar -czf /root/cabinet-backup-$(date +%F).tar.gz -C /opt/cabinet/cabinet-backend .env data
sudo systemctl start cabinet-backend
```

Copy the archive off the server, for example with `scp`, and keep it somewhere safe: it holds the
keys of your wallets. Repeat the backup regularly, and always after creating a wallet. Also export
the recovery file (secret phrase) of each wallet from the interface. It is an independent last
resort.

**To restore**, unpack the archive over the backend's folder while the backend is stopped:

```bash
sudo systemctl stop cabinet-backend
sudo tar -xzf /root/cabinet-backup-YYYY-MM-DD.tar.gz -C /opt/cabinet/cabinet-backend
sudo chown -R cabinet: /opt/cabinet/cabinet-backend/.env /opt/cabinet/cabinet-backend/data
sudo systemctl start cabinet-backend
```

## Updating

Make a backup first (step 7). Then open a shell as `cabinet` with `sudo -iu cabinet` and run in it:

```bash
cd ~/cabinet-backend  && git pull && npm ci && npm run build
cd ~/cabinet-frontend && git pull && npm ci && npm run build
exit
sudo systemctl restart cabinet-backend cabinet-frontend
```

The backend migrates the database itself on start. Before migrating SQLite, it copies the file to
`data/cabinet.db.before-<migration>-<time>`.

## When something is wrong

| Symptom | What to do |
|---|---|
| A service is not `active (running)` | `journalctl -u cabinet-backend -n 50 --no-pager` (or `cabinet-frontend`) shows why. `status=203/EXEC` means Node.js is not at `/usr/bin/node`: install it as in step 1. |
| The site does not open, or there is a certificate error | Check that the domain points to this server (`getent hosts pay.example.com`) and that ports 80 and 443 are open. Caddy's log: `journalctl -u caddy -n 50 --no-pager`. |
| "The cabinet does not answer" | The interface runs but the backend does not: see the first row. |
| `npm ci` fails with `gyp` errors | The compiler is missing: `sudo apt install -y build-essential python3`, then `npm ci` again. |
| `npm run build` is killed, or the server freezes | Out of memory: add swap (step 1). |
| You lost the setup token | `sudo cat /opt/cabinet/cabinet-backend/data/setup-token` |
| You forgot the password, or lost the 2FA device | `sudo -iu cabinet`, then `cd ~/cabinet-backend && npm run reset-password` (or `npm run reset-2fa`). There is no reset by e-mail. |
