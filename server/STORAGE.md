# Koza storage and recovery

The API requires Node 22.13+ with `node:sqlite`. Run **one API process** per
installation. WebSocket sessions and HTTP pipes live in that process; do not
put multiple API instances behind a load balancer. A second owner of the same
database fails readiness rather than accepting a divergent set of rooms.

## Deployment and one-time upgrade

* Mount a writable **local** volume at `KOZA_DATA_DIR` (default `server/data`,
  `/data` in the image). It must support SQLite locks, durable flushes and WAL.
  Do not use a network share. Restrict the directory to the API service account:
  it contains destinations, password hashes, room metadata and sender tokens.
  It never contains transferred file bytes.
* Stop old writers and take an offline copy of the **entire directory**, including
  hidden files. Verify a restore to a *different*, isolated directory before
  switching production. Never point the old JSON writer at a running instance.
* On first start, missing `koza.json` means an empty installation. An existing
  JSON snapshot is decoded strictly and its schema, links, passwords, room
  manifests and counters are validated. A single transaction imports the data
  and checks the round trip of each record before commit. The JSON file remains
  byte-for-byte unchanged, including on failure. Legacy clicks initialize exact
  visits because old releases had no separate usage counter.
* `koza.sqlite` is authoritative from then on. Do not copy just that file from
  a running process: `-wal` and `-shm` sidecars may be present. The
  `.koza-initialized` marker prevents silent re-import of stale JSON when a
  previously initialized SQLite file is missing. Keep it with the database.
  Check `/healthz` (readiness; also `/readyz`), `/livez` (process liveness)
  and `/api/v1/stats`. Before accepting traffic, compare counts and sample
  destinations in the isolated restore, including a protected link.

## Operation

SQLite uses WAL, `synchronous=FULL`, a unique slug index, indexed list pages,
and a separate room table. A business mutation is only acknowledged after the
database statement and its aggregate triggers have committed. Relay byte and
frame totals are operational telemetry: flushed at the end of a transfer and
on graceful shutdown, not per packet. Live sockets are not restored on boot.

Malformed, unreadable, unsupported, missing-after-initialization, or locked
storage disables readiness and new operations. The process remains available
for liveness and degraded status reporting. A failed runtime write is latched
until restart. Inspect the server log and fix the underlying condition, e.g.
an earlier owner, full volume, or incorrect permissions, before restarting.

If the initial import was interrupted, preserve the failed directory and
restore the original verified backup into a *new* directory before retrying.
To roll back to the old release, stop the new one and restore its pre-upgrade
backup offline. This does **not** export post-upgrade writes: retain the new
database and reconcile any additional changes before downgrading. Test rollback
before opening the new server to traffic.

## What counts as a visit

* A successful redirect decision issues one permission to continue; it cannot
  prove that the browser loaded the destination. It increments `visits` and
  `clicks` atomically. Use `visits gte N` followed by a block to admit exactly
  N redirects on a new link. The rate-limited legacy `/hit` adds an analytics
  click only. It cannot consume a visit or alter a visit limit.
* A notice increments `notices` when issued, not `visits` or `clicks`. A
  password prompt, an unsuccessful attempt and a block grant no visits.
  Active-link totals in `/api/v1/stats` exclude deleted links.
* Start `POST /api/v1/links/{slug}/resolve` with a fresh random `visitId`
  (e.g. a UUID), `query` without the leading question mark, and `referrer`.
  These fields are optional. Query strings over 8,192 UTF-8 bytes return 414,
  never a truncated decision. Empty parameters exist, and value comparisons
  use the first occurrence of a repeated key.
* Continue with the returned opaque `token` and either `password` or
  `confirm: true`, not a new opening. Even an already successful password
  retry must supply the password again. A notice response does not include
  a destination URL. Legacy links with both password stages can return a
  second, distinct challenge. A new creation cannot combine those stages.
* For five minutes, retrying an identical opening with the same `visitId`
  or a continuation with the same token does not count the decision twice.
  Changing the opening payload under the same id returns 409. The visitor's
  IP and user agent must stay consistent across the frontend and API.
  Random draws, rule inputs and the IP burst sample stay fixed; an exact
  usage limit is checked again before granting a redirect.
* This short-lived state is held in one API process, not in the database.
  A restart, expired token or replaced link requires a fresh opening (410
  for an obsolete token, 404 for a deleted link). A retry without an id, or
  after expiry or restart, is a new opening. When the live state limit is
  reached the service may return 503 instead of evicting valid decisions.

## Reproduce the local storage workload

Run `node --test server/bench/storage.cjs` from the repository root with the
API dependencies installed. This opt-in test creates temporary legacy
snapshots of 1,000, 10,000 and 50,000 synthetic links, imports each in an
isolated loopback API process and measures 45 consecutive resolve + health
pairs after warm-up. It repeats the same workload alongside a paced 11.75 MiB
HTTP relay, verifying the downloaded bytes by SHA-256. Output reports pair
median, p95 and maximum latency, plus API event-loop p95 and maximum delay
in milliseconds (1 ms sampling resolution). Startup and import time are not
part of the per-request timings. Compare runs on the same host and volume:
these timings are neither a throughput test nor a production guarantee.
