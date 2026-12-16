<div align="center">

# koza

**Privacy-first URL shortener and browser-to-browser file transfer.**
No accounts or ads. Self-hostable with Docker Compose. The API counts link visits and relay traffic.

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](./LICENSE)

[**koza.click**](https://koza.click) · [**box.koza.click**](https://box.koza.click) · [Status](https://koza.click/status) · [API](https://koza.click/docs)

</div>

---

## What it does

### 🔗 Short links — `koza.click`
- No accounts, no tracking cookies. Your own links are listed only in your browser (`localStorage`).
- Custom slugs (`koza.click/source-demo`), QR codes, visit and click counters.
- Optional password per link — salted `scrypt`, unlocked server-side.
- **Link rules** — "IF … THEN …", first match wins: route, password-protect, warn
  (notice + Continue) or block by country, VPN/proxy, datacenter IP, IP / subnet, IP
  burst, visit count, URL parameter, device, OS, language, referrer, date or a random
  share (A/B). One-click presets: iPhone → App Store, block bots / VPN, expiry, limits.
- Abuse guards: private/LAN addresses, URLs with embedded credentials and links back to the
  service itself are refused; optional domain blocklist and Google Safe Browsing check.

### 📦 File transfer — `box.koza.click`
- Pick files once, share the room code or link, and keep the sender tab open. The
  receiver reviews the offer and explicitly starts the transfer. With a room password,
  names are hidden until unlock; file count and total size remain visible.
- **Automatic** can carry data directly over WebRTC, via TURN, or over the API's
  WebSocket relay. The badge reports observed payload paths, including mixed
  paths. A WebSocket relay can read file contents. A TURN relay carries encrypted
  WebRTC packets. The API does not save transferred file contents to disk.
- **Direct only** requires a verified direct path. No file data is sent through a
  relay if no such connection is available. Signaling and room metadata still use the API.
- Each file is checked against the manifest and a SHA-256 digest. The session label
  is not a content hash. A requested browser download is not proof of a disk write.
  Supported browsers can write a single file directly to a chosen destination;
  other modes may need memory for the entire transfer.
- The default lifetime is one hour from creation, including active transfers. The
  configured lifetime is in `GET /api/v1`; each room reports `server_time` and
  `expires_at`. An interrupted transfer may require a new session.

> **Trust model:** Link targets, rules, counters, optional password hashes, room
> metadata and sender tokens are stored by the API. Operators control the web client
> and reverse proxy. Consult [the policy](./src/components/koza/PolicyContent.tsx)
> and configure optional lookups before deployment.

---

## Architecture

```
browser ──HTTPS──► reverse proxy (Traefik / Caddy)
                     ├── /signal, /api/v1/box/stream/*  ──► api  :8787  (server/server.js)
                     └── everything else                ──► web  :3000  (Next.js)
                                                               └─ /api/v1/* proxied to api

api: redirects · link + room registry (SQLite WAL) · WebRTC signaling · relay
web: UI, short-link resolution and API proxy
coturn (optional): TURN relay for WebRTC behind symmetric NAT
```

- **`server/server.js`** boots one API owner per installation. Do not load-balance
  multiple API processes: sockets, pending visits and stream pairs are local. A
  second owner of the same store fails readiness. See [storage and recovery](./server/STORAGE.md)
  and the [Box transfer contract](./server/SIGNALING.md). Upgrade the web and API together.
- **`src/`** — Next.js 16 / React 19 UI. Domains are read from env **at runtime**, so one
  image serves any domain.

---

## Self-hosting

### Docker Compose

```bash
git clone https://github.com/dimskoff/koza.git && cd koza
cp .env.example .env
docker compose up -d --build  # local override: loopback ports only
```

Local origins are `http://localhost:3000` and `http://box.localhost:3000`.
For Caddy, point both domain names at the server, set `KOZA_HOST` and
`KOZA_BOX_HOST` in `.env`, and set `KOZA_TRUST_PROXY=1` for one trusted hop.
Use the base file explicitly so the local HTTP ports are not published:

```bash
docker compose -f docker-compose.yml --profile proxy up -d --build
```

For optional TURN, configure a distinct random `KOZA_TURN_SECRET` (for example
`openssl rand -hex 24`), set the external IP mapping if required and add
`--profile turn` before `up`. Allow TCP/UDP 3478 and UDP 49160–49200.
The configured quota is a ceiling, not a measured concurrent transfer capacity.

### Dokploy (Traefik)

1. **Add Service → Compose**, source: this repo, compose path `infra/dokploy-compose.yml`.
2. Environment:
   ```env
   KOZA_HOST=koza.example.com
   KOZA_BOX_HOST=box.koza.example.com
   KOZA_ADMIN_KEY=<openssl rand -hex 24>
   KOZA_TURN_SECRET=<openssl rand -hex 24>
   ```
3. Deploy. Traefik issues certificates and routes `/signal` + relay streams to the api.

### Without Docker

```bash
# Node 22.13+ with node:sqlite, Bun 1.3.14
bun install --frozen-lockfile --ignore-scripts
npm ci --prefix server --ignore-scripts
npm run dev:api        # terminal 1: API on :8787
npm run dev            # terminal 2: web on :3000
```

Set environment variables for both processes; the native API does not load
`.env` itself. For the production web server use `npm run build` then
`npm start`: the build copies static chunks and public assets into the standalone
directory. The API must run separately.

### Configuration

All variables are documented in [`.env.example`](./.env.example). The important ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `KOZA_HOST` | `localhost:3000` | Main (short link) host. Everything else is derived from it. |
| `KOZA_BOX_HOST` | `box.<KOZA_HOST>` | File transfer host. |
| `KOZA_ADMIN_KEY` | *(empty)* | Enables admin endpoints. **Empty = admin endpoints disabled.** |
| `KOZA_TRUST_PROXY` | `0`; Dokploy: `1` | Trusted hops appending `X-Forwarded-For`. Keep at zero for direct access. |
| `KOZA_CORS_ORIGINS` | base + box URL | Comma-separated replacement allowlist for browser requests. |
| `KOZA_BLOCKED_DOMAINS` | — | Comma list of domains that can't be shortened. `/data/blocklist.txt` is also read. |
| `KOZA_SAFE_BROWSING_KEY` | — | Google Safe Browsing v4 key for destination checks. |
| `KOZA_PROXYCHECK_KEY` | — | Optional proxycheck.io key for country / VPN rules (more free lookups). |
| `KOZA_GEO_LOOKUP` | `0` | Opt in with `1` to send public visitor IPs to proxycheck.io and, on failure, ipwho.is. Unknown results match neither positive nor negative conditions. |
| `KOZA_TURN_SECRET` | — | coturn `use-auth-secret`; enables TURN credentials. |
| `KOZA_ROOM_TTL_MS` | `3600000` | Room lifetime. |

### Backups and upgrades

Stop the API and copy the **entire** local data directory, including hidden files
and WAL sidecars. Do not tar a live volume or copy only `koza.sqlite`. Verify
the backup in a separate directory before upgrading. The first run imports a
valid legacy `koza.json` once without rewriting it; SQLite becomes authoritative.
Missing or corrupt initialized data fails readiness rather than resetting it.
See [the recovery guide](./server/STORAGE.md) before restoring. Use `/livez`
for liveness and `/readyz` or `/healthz` for readiness on the API port.

---

## API

Interactive docs: [`/docs`](https://koza.click/docs). Machine-readable index: `GET /api/v1`.

```bash
API=http://127.0.0.1:8787/api/v1
# Create once on a fresh instance. Slugs must be 3–32 characters.
curl -fsS "$API/shorten" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/main","slug":"rule-demo","rules":[{"when":[{"field":"param","op":"is","key":"src","value":"guide"}],"then":{"action":"redirect","url":"https://example.com/guide"}}]}'

curl -fsS "$API/links/rule-demo/resolve" -H 'content-type: application/json' \
  -d '{"query":"src=guide"}'

# open a file-transfer room
curl -fsS "$API/box/rooms" \
  -H 'content-type: application/json' \
  -d '{"files": [{"name": "archive.zip", "size": 10485760}]}'
```

| Endpoint | Auth |
| --- | --- |
| `POST /shorten` (`rules` optional), `GET /links/{slug}`, `POST /links/{slug}/resolve` | public, rate limited |
| `POST /box/rooms`, `GET /box/rooms/{code}` | public, rate limited |
| `DELETE /box/rooms/{code}` | `x-koza-token` (sender) or admin |
| `GET /links`, `GET /box/rooms`, `DELETE /links/{slug}` | admin (`x-koza-key`) |

Use JSON bodies for link/room passwords and challenge continuations, HTTP
headers for admin and sender authorization, and authenticated WebSocket join
messages for live sessions. Never put secrets in query strings. See
[resolution and retries](./server/STORAGE.md) and [the transfer protocol](./server/SIGNALING.md).

### CLI

```bash
node cli/koza.mjs shorten https://news.ycombinator.com hnews
node cli/koza.mjs open hnews
bash cli/koza.sh stats
```

The CLI defaults to the loopback API. Set `KOZA_URL` to an HTTPS origin for
a remote instance. Use environment variables for `KOZA_PASSWORD`,
`KOZA_SENDER_TOKEN` and `KOZA_ADMIN_KEY`. Errors return a nonzero exit code.

---

## Development

```bash
npm run check           # lint, strict TypeScript, server, transport and deployment tests
npm test                # isolated API: signaling, complete relay suite, docs and CLI
npm run build
node node_modules/playwright/cli.js install chromium
npm run test:browser    # standalone browser tests, local ICE only, no external assets
npm run test:framing    # include Chromium SCTP boundary, smaller limits and failover
npm run test:disk       # include real browser-private files, abort, quota and retry
```

No manually started server or existing database is required for these checks.
Use `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to select an installed Chromium-compatible
binary instead of downloading one. The browser checks cover protected link creation,
QR keyboard focus, private history, unlocking and missing links at 320px. The
transfer checks compare SHA-256 digests,
client route counters and actual relay bytes, then check room and socket cleanup.

Set `KOZA_TEST_BROWSER=firefox` or `KOZA_TEST_BROWSER=webkit` and install the matching
Playwright engine to run the browser checks in a different engine. Playwright
WebKit on Windows does not provide WebRTC: it tests relay and refusal of
direct-only rooms, not Safari's WebRTC implementation.

With an official Caddy binary, set `KOZA_TEST_CADDY` to its path and run
`npm run test:tls`. It uses the repository's Caddy routing, temporary local
certificates, and fresh loopback services. It checks signed HTTPS, HTTP
cut-through, WSS, short-link routing and browser transfers without installing
a system trust certificate or contacting public servers.

For the optional storage workload (1k, 10k and 50k synthetic links with and
without a concurrent relay), see [storage benchmarks](./server/STORAGE.md#reproduce-the-local-storage-workload).

Project layout:

```
server/server.js        API executable and OS signal handling
server/app.js           createApp: isolated services, API routing and shutdown
server/storage.js       SQLite owner, counters and verified JSON import
src/app/                Next.js routes (api/v1/[[...path]] is a thin proxy)
src/components/koza/    shortener UI
src/components/box/     file transfer UI + WebRTC engine (webrtc.ts)
server/public-origins.js  origin parsing shared by the API and Next.js
src/lib/site.ts         runtime web config shared by server and client
infra/                  Caddyfile, Dokploy compose, coturn config
```

## License

[MPL-2.0](./LICENSE). If you run a modified version, keep its source available
(`KOZA_REPO_URL` controls the footer link).
