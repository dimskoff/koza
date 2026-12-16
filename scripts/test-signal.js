// SPDX-License-Identifier: MPL-2.0
// The sender lobby is not a peer. It opens one sender line per receiver.
const assert = require("node:assert/strict");
const { run, post, wsOpen } = require("./test-support");

run(async () => {
  const password = "local-demo";
  const created = await post("/api/v1/box/rooms", { password, files: [{ name: "demo.bin", size: 1024 }] });
  assert.equal(created.status, 201);
  const { room: { code }, sender_token: token } = await created.json();
  assert.match(code, /^[A-Z0-9]{6}$/);
  assert.ok(token);

  const lobby = await wsOpen();
  lobby.send({ type: "join", code, role: "sender", token });
  const welcome = await lobby.recv((m) => m.type === "joined");
  assert.equal(welcome.role, "lobby");
  assert.deepEqual(welcome.receivers, []);

  const receiver = await wsOpen();
  receiver.send({ type: "join", code, role: "receiver", password });
  const join = await receiver.recv((m) => m.type === "joined");
  const { peer } = await lobby.recv((m) => m.type === "receiver-joined");
  assert.equal(join.role, "receiver");
  assert.equal(join.peers, 1);
  assert.equal(join.peer, peer);
  assert.ok(peer);

  const sender = await wsOpen();
  sender.send({ type: "join", code, role: "sender", token, peer });
  const ready = await sender.recv((m) => m.type === "joined");
  assert.equal(ready.role, "sender");
  assert.equal(ready.peers, 2);
  await sender.recv((m) => m.type === "peer-ready");
  await receiver.recv((m) => m.type === "peer-joined");

  sender.send({ type: "offer", sdp: "demo-offer" });
  const offer = await receiver.recv((m) => m.type === "offer");
  assert.equal(offer.sdp, "demo-offer");
  assert.equal(offer.from, "sender");
  receiver.send({ type: "answer", sdp: "demo-answer" });
  const answer = await sender.recv((m) => m.type === "answer");
  assert.equal(answer.sdp, "demo-answer");
  assert.equal(answer.from, "receiver");
  receiver.send({ type: "ice", candidate: { candidate: "candidate:1 1 UDP 1 127.0.0.1 5000 typ host", sdpMid: "0" } });
  assert.equal((await sender.recv((m) => m.type === "ice")).candidate.sdpMid, "0");

  receiver.close();
  await sender.recv((m) => m.type === "peer-left");
  assert.equal((await lobby.recv((m) => m.type === "receiver-left")).peer, peer);
  const replacement = await wsOpen();
  replacement.send({ type: "join", code, role: "sender", token });
  const resumed = await replacement.recv((m) => m.type === "joined");
  assert.equal(resumed.role, "lobby");
  assert.deepEqual(resumed.receivers, []);
  console.log("Signal PASS: locked room, lobby, peer lifecycle, SDP, ICE and lobby reconnect");
});
