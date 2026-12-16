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
