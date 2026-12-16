# Verify the TURN profile

The bundled relay accepts TURN over UDP and TCP on 3478, with UDP relay ports
49160–49200. TCP here describes the browser's connection to TURN; the media
relay itself still uses UDP. Plain TURN does not enable a TLS listener.
The deployments pin the same upstream coturn image and digest. Use the same
random secret in the API and coturn, never in URLs or browser build settings.
The API returns distinct time-limited usernames; coturn's per-user and total
quotas are allocation ceilings, not a capacity claim per room or per person.

## Local smoke test

With the API and project dependencies installed, run
`node scripts/test-turn.js` on a machine with a Linux Docker engine. The script
starts the real API on an ephemeral loopback port, gets two real signed
credentials, then uses the pinned coturn image in a disposable network
namespace with no external interfaces or published ports. It checks
authenticated allocations, relay port bounds, and that both UDP and TCP
client transports deliver 12/12 messages. It leaves the production policy for
local/private destination addresses in place and never uses existing secrets
or databases. It requires the image to be local or downloadable from Docker Hub.

## Staging acceptance

A passing smoke test does not measure internet reachability or capacity.
Before enabling the profile, use a dedicated relay and two browser clients on
separate test networks. Verify the advertised public address and one-to-one
UDP relay port translation if the relay is behind NAT. Verify both UDP and
TCP client ingress on 3478 and externally reachable relay UDP ports. Force
relay on the two clients, then use WebRTC stats to confirm a nominated
candidate pair with `candidateType: "relay"`; compare SHA-256 after a full
Box transfer. Record allocation success, port use and throughput at the
expected load. Verify direct-only sessions fail instead of relaying. Test
TURN-over-TLS separately if configured. The API's `configured` status only
confirms credential issuance, even when the smoke test passed elsewhere.
