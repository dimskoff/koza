// SPDX-License-Identifier: MPL-2.0
"use strict";

// No filenames, addresses, tokens or peer IDs in metrics. Storage separately
// checkpoints the lifetime totals; lane and per-room counters are per boot.
function createRelayMetrics(telemetry) {
  const roomBytes = new WeakMap();
  const current = {
    ws_attempts: 0,
    ws_payload_bytes: 0,
    ws_header_bytes: 0,
    ws_failed_frames: 0,
    receiver_reported_bytes: 0,
    http_bytes: 0,
    ws_lanes: [],
  };

  function forward(room, size) {
    roomBytes.set(room, (roomBytes.get(room) ?? 0) + size);
    telemetry.totalBytesRelayed += size;
  }

  function http(room, size) {
    forward(room, size);
    current.http_bytes += size;
  }

  function wsAttempt(room, index, size, header, buffered) {
    current.ws_attempts++;
    // Count only completed writes, not calls to send(). This says nothing
    // about the receiver's file system or which payloads were retransmits.
    return (error) => {
      if (error) {
        current.ws_failed_frames++;
        return;
      }
      forward(room, size);
      telemetry.totalFramesRelayed++;
      current.ws_payload_bytes += size - header;
      current.ws_header_bytes += header;
      const lane = current.ws_lanes[index] ??= { frames: 0, bytes: 0, peak_buffer: 0 };
      lane.frames++;
      lane.bytes += size;
      lane.peak_buffer = Math.max(lane.peak_buffer, buffered);
    };
  }

  function acknowledge(line, bytes) {
    const previous = line.reported ?? 0;
    if (bytes > previous) {
      current.receiver_reported_bytes += bytes - previous;
      line.reported = bytes;
    }
  }

  function snapshot() {
    return {
      total_rooms_created: telemetry.totalRoomsCreated,
      total_bytes_relayed: telemetry.totalBytesRelayed,
      total_frames_relayed: telemetry.totalFramesRelayed,
      active_streams: telemetry.activeStreams,
      since_start: current,
      since: new Date(telemetry.bootedAt).toISOString(),
    };
  }

  return { http, wsAttempt, acknowledge, snapshot, bytesFor: (room) => roomBytes.get(room) ?? 0 };
}

module.exports = { createRelayMetrics };
