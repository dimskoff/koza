# Single API owner and planned restart

Run one live API process against a local data directory. An exclusive SQLite
lock fences a second process using that same directory; it cannot protect two
machines with independent disks. Do not mount the WAL directory over NFS or
round-robin `/signal`, `/api/v1/box/stream/` or the link API across replicas.
See [storage and recovery](STORAGE.md) for cloning and backups.

On SIGTERM or SIGINT the API:

1. Fails readiness and returns 503 with `Retry-After` on new API requests
   and signaling upgrades. Liveness remains available. A waiting receiver,
   an unpaired HTTP endpoint or a lobby receives an explicit drain response.
2. Allows already paired WebSocket and HTTP endpoints to finish for up to
   `KOZA_DRAIN_MS` (default 5,000; range 0–30,000). A lost lane cannot be
   replaced after drain starts. Idle pairs, interrupted peers and sessions
   that exceed that deadline are closed. The API does not move live connections
   to a new process or guarantee that a direct peer channel remains open.
3. Closes listeners and peers, checkpoints relay counters and then releases
   the writer lock. Compose gives the API up to 35 seconds before SIGKILL.

For a planned replacement, stop the old API, wait for it to exit, start the
new one against the same local volume, and wait for `/readyz` to return 200
before routing traffic to it. Never "restart" by flipping readiness on a
failed second process: restart that process after the old owner has exited.
Clients still have valid room metadata until its TTL, but must start new
connections and unlock again. A forced kill may lose the latest best-effort
counters and interrupts active transfers, but does not roll back acknowledged
link or room mutations.

Run `node --test server/test/signaling.test.js` for the local rehearsal. It
starts a real loopback API process and tests HTTP and WebSocket transfers across
the drain window, readiness, a competing process during drain, and a fresh
process opening the same volume. It also checks the bounded-close path. This
is a same-host ownership test, not a distributed failover test.

## What scaling requires

Use an externally replicated transactional registry for links and room owner
leases. A room lease needs an atomic owner-and-generation claim and expiry.
The router must use that authority to send both sides' signaling and streams to
the room owner, rather than sticky sessions by browser. Pass the generation
through admission and transfers; fail closed on an expired lease or stale
generation. Keep a draining owner's old pairs on that owner until they finish,
or make the next generation require a new verified handshake. A new owner
cannot inherit an existing TCP or WebSocket connection. Test independent nodes
and data stores with two clients on different networks, a scheduled drain,
owner death, partitions and delayed stale requests before enabling replicas.
