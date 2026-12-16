// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { startBox } = require("./box-fixture");

const files = [{ name: "notes.txt", size: 8 }];

async function forwarded(call) {
  const { transfer_stats } = await (await call("stats")).json();
  return { active: transfer_stats.active_streams, bytes: transfer_stats.since_start.http_bytes };
}

for (const [label, last] of [
  ["a locally shortened file", "ef"],
  ["a locally extended file", "efghi"],
  ["a receiver closing the download", null],
]) {
  test("HTTP acknowledgment waits for successful forwarding after " + label, {
    timeout: 15_000,
  }, async (t) => {
    const { call, post } = await startBox(t);
    const { room, sender_token } = await (await post("box/rooms", { files })).json();
    const path = "box/stream/" + room.code + "/0";
    const headers = { "x-koza-token": sender_token };
    const download = call(path);
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const sender = call(path, { method: "POST", headers, duplex: "half", body: readable })
      .then(async (response) => ({ status: response.status, body: await response.json() }))
      .catch((error) => ({ error }));
    t.after(() => writer.abort().catch(() => undefined));
    await writer.write(Buffer.from("abcd"));
    const response = await download;
    const reader = response.body.getReader();
    const received = await reader.read();
    assert.equal(Buffer.from(received.value).toString(), "abcd");
    assert.deepEqual(await forwarded(call), { active: 1, bytes: 0 });

    if (last === null) {
      // The receiver closes normally; no fake transport payload or failure
      // stub is needed to exercise a peer disconnect halfway through a file.
      await reader.cancel();
    } else {
      await writer.write(Buffer.from(last));
      await writer.close();
      await assert.rejects(async () => {
        while (!(await reader.read()).done) { /* drain incomplete body */ }
      });
    }
    const result = await sender;
    if (last === null && result.error) assert.match(result.error.message, /fetch failed|closed|terminated/i);
    else {
      assert.equal(result.status, last === null ? 502 : 422);
      assert.equal("ok" in result.body, false);
    }
    assert.deepEqual(await forwarded(call), { active: 0, bytes: 0 });

    // A real retry with the full file should reuse the released slot and
    // grant one forwarding result, not a receipt from the remote disk.
    const [replayOutput, replayInput] = await Promise.all([
      call(path), call(path, { method: "POST", headers, body: Buffer.from("abcdefgh") }),
    ]);
    assert.equal(replayOutput.status, 200);
    assert.equal(await replayOutput.text(), "abcdefgh");
    assert.deepEqual(await replayInput.json(), { ok: true, bytes: 8, result: "forwarded" });
    assert.deepEqual(await forwarded(call), { active: 0, bytes: 8 });
  });
}
