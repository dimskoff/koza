// SPDX-License-Identifier: MPL-2.0
// Starts no remote requests. Run npm run build && npm run test:browser to provision the fixture.
const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { launchBrowser, name: engine } = require("./test-playwright");
const { testOrigin, wsOpen } = require("./test-support");
const verifyRoute = require("./verify-route");

async function main() {
  if (!process.env.E2E_BASE || !process.env.KOZA_HTTP) {
    throw new Error("Specify loopback E2E_BASE and KOZA_HTTP, or run npm run test:browser");
  }
  const base = testOrigin(process.env.E2E_BASE);
  const api = testOrigin(process.env.KOZA_HTTP);
  const site = testOrigin(process.env.E2E_WEB_ORIGIN || base);
  const mode = process.env.E2E_MODE || "relay";
  const framing = process.env.E2E_FRAMING;
  const framingFixture = framing ? require("./rtc-framing-fixture") : undefined;
  assert.ok(["relay", "direct"].includes(mode), "E2E_MODE must be relay or direct");
  const payload = randomBytes(6 * 1024 * 1024);
  const digest = createHash("sha256").update(payload).digest("hex");
  const filename = "koza-test.bin";
  const password = randomBytes(12).toString("hex");
  const external = new Set();
  const errors = [];
  let sent = 0;
  let received = 0;
  let code;
  let token;

  async function stats() {
    const res = await fetch(api + "/api/v1/stats", { redirect: "error", signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    const data = await res.json();
    return { sockets: data.ws_clients, payload: data.transfer_stats.since_start.ws_payload_bytes };
  }

  const before = await stats();
  const browser = await launchBrowser();
  try {
    async function createPage(role) {
      const context = await browser.newContext({ acceptDownloads: true, reducedMotion: "reduce",
        ignoreHTTPSErrors: process.env.E2E_TLS_LOCAL === "1" });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (!["http:", "https:"].includes(url.protocol) || [api, base, site].includes(url.origin)) return route.continue();
        external.add(url.origin);
        return route.abort();
      });
      if (mode === "relay" && !framing) {
        await context.addInitScript(() => { globalThis.RTCPeerConnection = undefined; });
      }
      if (framingFixture) await framingFixture.configureFraming(context, role, framing);
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      page.on("pageerror", (e) => errors.push(role + ": " + e.message));
      page.on("dialog", (dialog) => dialog.accept());
      page.on("websocket", (socket) => {
        if (process.env.E2E_TLS_LOCAL === "1" && socket.url() !== base.replace(/^https:/, "wss:") + "/signal") {
          errors.push(role + ": expected signaling over the Caddy TLS endpoint");
        }
        socket.on(role === "sender" ? "framesent" : "framereceived", ({ payload: frame }) => {
          if (!Buffer.isBuffer(frame)) return;
          if (frame.length < 12 || frame.readUInt32LE(0) !== 0x4b4f5a41) {
            errors.push(role + ": unexpected binary frame");
            return;
          }
          if (role === "sender") sent += frame.length - 12;
          else received += frame.length - 12;
        });
      });
      return page;
    }

    const sender = await createPage("sender");
    const receiver = await createPage("receiver");
    await sender.goto(base + "/", { waitUntil: "domcontentloaded" });
    const [policy] = await Promise.all([
      sender.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/v1" && response.request().method() === "GET"),
      sender.getByTestId("box-files").setInputFiles({ name: filename, mimeType: "application/octet-stream", buffer: payload }),
    ]);
    assert.equal(policy.status(), 200);
    const { room_ttl_ms: ttl } = await policy.json();
    assert.ok(Number.isSafeInteger(ttl) && ttl > 0);
    await sender.getByTestId("box-lifetime").filter({ hasText: "after opening" }).waitFor();
    if (mode === "direct" && !(await sender.evaluate(() => typeof globalThis.RTCPeerConnection === "function"))) {
      // The Windows WebKit test port does not implement WebRTC. Verify it
      // cannot create or receive a direct-only line, rather than faking ICE.
      assert.equal(engine, "webkit", "This browser should implement WebRTC");
      const direct = sender.getByTestId("box-direct-only");
      await sender.getByText("This browser does not support WebRTC.", { exact: false }).waitFor();
      assert.equal(await direct.isDisabled(), true);
      const created = await fetch(api + "/api/v1/box/rooms", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: [{ name: filename, size: payload.length }], transport: "direct-only" }),
      });
      assert.equal(created.status, 201);
      const { room, sender_token: senderToken } = await created.json();
      code = room.code;
      token = senderToken;
      const lobby = await wsOpen();
      try {
        lobby.send({ type: "join", role: "sender", code, token });
        await lobby.recv((frame) => frame.type === "joined");
        await receiver.goto(base + "/r/" + code);
        await receiver.getByRole("alert").filter({ hasText: "This room requires a direct WebRTC connection." }).waitFor();
        assert.equal(await receiver.getByTestId("box-receive").count(), 0);
        const after = await stats();
        assert.equal(after.payload, before.payload);
        assert.equal(after.sockets, before.sockets + 1);
        assert.deepEqual(errors, []);
        assert.deepEqual([...external], []);
        console.log("Browser PASS:", engine, "no WebRTC; UI explains direct-only refusal, no receiver or relay traffic");
      } finally {
        lobby.close();
      }
      return;
    }
    await sender.getByTestId("box-password-toggle").click();
    await sender.getByTestId("box-password").fill(password);
    if (mode === "direct") await sender.getByTestId("box-direct-only").check();
    const [created] = await Promise.all([
      sender.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/v1/box/rooms" && response.request().method() === "POST"),
      sender.getByTestId("box-create").click(),
    ]);
    assert.equal(created.status(), 201);
    const result = await created.json();
    token = result.sender_token;
    code = result.room.code;
    assert.equal(result.room.password, true);
    assert.equal(Date.parse(result.room.expires_at) - Date.parse(result.room.created_at), ttl);
    assert.equal(await sender.locator("#transfer time").getAttribute("datetime"), result.room.expires_at);
    assert.equal(result.room.transport, mode === "direct" ? "direct-only" : "auto");
    assert.match(code, /^[A-Z0-9]{6}$/);
    const invite = sender.getByTestId("box-code");
    await invite.waitFor();
    assert.ok((await invite.getAttribute("data-code") || await invite.textContent()).includes(code));
    const roomUrl = api + "/api/v1/box/rooms/" + code;
    const locked = await (await fetch(roomUrl, { redirect: "error", signal: AbortSignal.timeout(5000) })).json();
    assert.deepEqual(locked.room.files, []);

    await receiver.goto(base + "/r/" + code, { waitUntil: "domcontentloaded" });
    await receiver.getByTestId("box-password").fill(password);
    assert.equal(await receiver.locator("main time").getAttribute("datetime"), result.room.expires_at);
    await receiver.getByTestId("box-unlock").click();
    await receiver.getByText(filename, { exact: true }).first().waitFor();
    let bytes = 0;
    let relayed = 0;
    let downloads = 0;
    receiver.on("download", () => downloads++);
    assert.equal(await receiver.getByLabel("How to receive", { exact: true }).count(), 0);
    assert.equal(await receiver.getByTestId("box-save").count(), 0, "The incoming file is not verified yet");
    const directStopped = framing === "direct-stop";
    if (directStopped) {
      await receiver.getByTestId("box-receive").click();
      await receiver.getByRole("heading", { name: "Transfer interrupted." }).waitFor();
      const reason = receiver.getByRole("alert").filter({ hasText: /direct path is unavailable|disconnected before/ });
      await reason.waitFor();
      assert.equal(await receiver.getByTestId("box-verified").count(), 0);
      assert.equal(await sender.evaluate(() => globalThis.__kozaFraming.dropped), 1, "The active data channel must be interrupted");
      assert.equal(await sender.evaluate(() => globalThis.__kozaFraming.fragments), 242);
      assert.equal(sent + received + (await stats()).payload - before.payload, 0, "Direct-only rooms must not relay after a real channel outage");
    } else {
      await receiver.getByTestId("box-receive").click();
      await receiver.getByTestId("box-verified").first().waitFor({ timeout: 60_000 });
      assert.equal(downloads, 0, "Receiving a single file must not start a browser download");
      const [download] = await Promise.all([
        receiver.waitForEvent("download"),
        receiver.getByRole("button", { name: "Save " + filename, exact: true }).click(),
      ]);
      assert.equal(download.suggestedFilename(), filename);
      const hash = createHash("sha256");
      for await (const chunk of await download.createReadStream()) {
        hash.update(chunk);
        bytes += chunk.length;
      }
      assert.equal(bytes, payload.length);
      assert.equal(hash.digest("hex"), digest);
      const badge = receiver.getByTestId("transport-badge").first();
      await badge.waitFor();
      const traffic = await badge.evaluate(({ dataset: d }) => ({
        transport: d.transport, direct: Number(d.direct), turn: Number(d.turn),
        ws: Number(d.ws), unknown: Number(d.unknown),
      }));
      relayed = (await stats()).payload - before.payload;
      const route = { mode, traffic, bytes, sent, received, relayed };
      if (framingFixture) await framingFixture.verifyFraming(sender, receiver, framing, route);
      else verifyRoute(route);
    }
    const [closed] = await Promise.all([
      sender.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/v1/box/rooms/" + code && response.request().method() === "DELETE"),
      sender.getByTestId("box-close").click(),
    ]);
    assert.equal(closed.status(), 200);
    token = undefined;
    const missing = await fetch(roomUrl, { redirect: "error", signal: AbortSignal.timeout(5000) });
    assert.equal(missing.status, 404);
    await missing.body?.cancel();
    const deadline = Date.now() + 5000;
    while ((await stats()).sockets > before.sockets && Date.now() < deadline) await delay(50);
    assert.equal((await stats()).sockets, before.sockets);
    assert.deepEqual(errors, []);
    assert.deepEqual([...external], [], "Offline profile tried to contact an external service");
    assert.equal(downloads, directStopped ? 0 : 1, "Only the explicit Save action may download a file");
    if (directStopped) console.log("Browser PASS:", engine, "direct channel interrupted after 242 fragments, no download and zero relay bytes");
    else console.log("Browser PASS:", engine, mode, bytes, "bytes, SHA-256 verified before explicit Save, relay payload:", relayed, "bytes, room and sockets closed");
  } finally {
    await browser.close();
    if (token && code) {
      const res = await fetch(api + "/api/v1/box/rooms/" + code, {
        method: "DELETE", redirect: "error", headers: { "x-koza-token": token }, signal: AbortSignal.timeout(5000),
      });
      await res.body?.cancel();
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
