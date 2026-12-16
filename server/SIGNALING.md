# Box transfer contract

Use one API process per installation. The room registry survives a restart;
live peers, unlock grants and in-flight transfers do not. See [storage and
recovery](STORAGE.md) before upgrading. Deploy the browser and API together:
older clients that send a room password on each data lane must be refreshed.

## Join a room

1. Create a room with `POST /api/v1/box/rooms`. Keep the returned
   `sender_token` private. The sender connects to `/signal` and sends a JSON
   `join` with `role: "sender"`, `code` and `token`. This opens the lobby.
   The `joined` response lists waiting receivers. Reconnecting the lobby
   leaves existing pairs alone.
2. Fetch `GET /api/v1/box/rooms/{code}`. A locked offer shows the file count
   and total size but omits names, individual entries and the session label.
   Post `{ "password": "…" }` to the same path with `/unlock` appended.
   The response contains the manifest and a single-use `receiver_token`.
   Use it within `receiver_token_ttl_ms`; it cannot outlive the room.
   Use `expires_at - server_time` for the remaining lifetime, not the
   device's wall clock.
3. The receiver opens its own primary socket and sends `join` with `code`,
   `role: "receiver"` and, for a locked offer, `receiverToken`. The server
   returns a unique `peer` and a private `laneToken`. The lobby receives
   `receiver-joined` with just the peer ID. The sender opens a **separate**
   primary connection for that peer, adding `peer` to its lobby join fields.
   The room supports up to eight receivers.
4. Send an offer from the sender and an answer from the receiver. Both may
   send ICE candidates. For WebSocket relay each side opens a data socket
   with `type: "join-lane"`, `code`, `role`, `peer`, and `lane` (1–8).
   The sender includes `token`; the receiver includes `laneToken`, never the
   password. Wait for `lane-joined` and a positive receiver lane count in
   `lane-ready` before sending data. The browser starts with one lane per
   side. A direct-only room disallows both WebSocket and HTTP relay.

The browser adds an independent, randomly generated `cancel_key` to an
idempotent room creation request. If the page leaves before it knows the
room code, it posts that key in JSON to
`/api/v1/box/rooms/cancel-request` using a keepalive request. The API only
uses the key for that creation, retains a short cancellation window, and
accepts either arrival order. Clients should not put this key in a URL.
Once the browser knows the room code, the normal authenticated DELETE is
used instead. A failed keepalive does not extend the room lifetime.

A socket has eight seconds to join. A primary receiver heartbeat
(`{ "type": "ping", "ts": 123 }`) renews its two-minute lane authorization.
An unjoined health probe gets a single `pong` and closes. On rejection, handle
the `error` reason and dispose the socket. Room closure ends both primary and
data connections. Never put tokens or passwords in URLs.

## File transfer v2

The primary signaling socket accepts JSON control messages up to 64 KiB.
Transfer messages have `type: "xfer"`. Send files in manifest order:

* `start`: `version: 2`, zero-based index `i`, original `name`, `size`,
  `chunkSize: 65524`, `chunks: ceil(size / 65524)` and optional MIME and
  route metadata. A zero-byte file has no data frames.
* Binary frames carry three little-endian uint32 values (magic `0x4b4f5a41`,
  file index, zero-based sequence number) and exactly the corresponding
  payload. The last part can be shorter. Control and data may arrive
  out of order. Receivers validate the manifest, lengths and digest before
  reporting success. `ack` reports cumulative bytes; `resend` requests
  missing sequence numbers for one file.
* `end`: sender sends `i`, `chunks` and `digest` (`sha256-v1:` followed by
  64 lowercase hex characters). Receiver returns `done` with `i`, matching
  `digest` and cumulative `bytes` only after verification. The server checks
  the control sequence; it cannot verify bytes carried by WebRTC.
* Sender sends `all-done`, receiver echoes `all-done`, then sender sends
  `complete`. Each includes the exact file `count` and total `bytes`.
  Repeated confirmations are safe. Receipt does not prove a user saved
  the file to disk.

The compatibility paths are deliberately separate: v1 `xfer` supports
65,536-byte payloads with the same header; legacy `ctrl` wraps a `frame` and
permits raw messages up to 256 KiB within the declared file size. The older
primary receiver join accepts a password once. Do not mix formats in a pair.

### Optional ordered DataChannel envelope (KZF1)

The WebSocket format and file sequence numbers do not change. On an ordered
reliable DataChannel the receiver advertises a JSON
`{ "type": "dc-framing", "v": 1, "limit": 16384 }`. Each side caps its
SCTP `maxMessageSize` at 65,536 bytes including all headers; zero, infinity
and absent values use that ceiling. The sender replies on the same channel
with its own `limit` and `size`, the smaller of the two limits. This selection
is immutable for the channel. The supported minimum is 128 bytes. Without a
valid offer within 850 ms, only ordinary v2 packets that fit are allowed:
a sender may fall back to WS if authorized, never in direct-only mode.
A peer that predates the extension ignores the optional JSON message.

If the complete v2 packet fits, send it unchanged. Otherwise divide that packet
(including its original 12-byte header) into consecutive pieces of `size - 12`
bytes, with a possibly shorter last piece. Each has three little-endian uint32
fields: magic `0x4b5a4631`, total v2 packet length, byte offset in that packet.
The receiver reassembles one packet at a time, never more than 65,536 bytes,
before normal length, sequence, digest and progress processing. All envelope
headers count toward backpressure but not payload counters. A failed
DataChannel discards any unfinished assembly; a retry uses the same logical
v2 sequence, including when it travels by WebSocket.

## HTTP relay and counters

The public HTTP path is `/api/v1/box/stream/{code}/{index}`. A single GET
receiver and POST/PUT sender own each slot. A second receiver gets 409
instead of replacing a waiting user. Pass `x-koza-token` for uploads and
`x-koza-password` for locked downloads. A successful upload means the
server forwarded the exact length and flushed the download response.
If the source changed length, the upload returns 422 when the sender is
still connected. If the receiver disconnects, there is no success response.
In both cases the slot is released for a subsequent complete attempt and
the failed upload does not add completed HTTP bytes.

In `/api/v1/stats`, `transfer_stats.total_bytes_relayed` counts completed
WebSocket binary writes including headers and retransmissions plus completed
HTTP payloads; `total_frames_relayed` counts WebSocket binary writes only.
These are best-effort lifetime totals checkpointed at pair closure, HTTP
completion and clean shutdown. Room `bytes_relayed` persists across peer
disconnects but resets on restart. The `since_start` breakdown separates
attempts, failures, headers, payloads, per-lane queue peaks, HTTP bytes
and receiver-reported progress. Progress counts the highest acknowledged
prefix per pair and can include direct traffic. None of these counters
measures saved files, TLS overhead or TURN traffic on a different server.

To check the administrative room list on loopback with 20, then 40 rooms
with independent connected pairs, run `node --test server/bench/room-list.cjs`.
It verifies complete cursor pages and online state and reports median and
p95 response times. Treat the observed timings as local diagnostics, not
an external or production throughput promise.

Run `node --test server/bench/lanes.cjs` to measure the single-lane baseline
and compare 1, 2, 4 and 6 lanes on isolated loopback instances. It reports
primary and lane setup, time to first payload (from join and from dispatch),
measured control RTT, SHA-verified goodput, duplicates, per-lane wire bytes
and peak queues. The three-room case uses eight peers per room on a single
source IP. The RTT sweep delays delivery at each endpoint (0/40/120 ms target
peer RTT); it does not simulate physical NAT, TCP loss, or a bandwidth cap.
It injects no retries and counts duplicate delivery, not TCP retransmits.
Do not infer a production lane count or device capacity from these timings.
