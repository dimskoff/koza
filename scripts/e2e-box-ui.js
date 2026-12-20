// SPDX-License-Identifier: MPL-2.0
// Isolated browser checks for selection, immutable manifests and closure.
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { launchBrowser, name } = require("./test-playwright");
const { testOrigin } = require("./test-support");

const roomsPath = "/api/v1/box/rooms";
const contract = require("../server/contract.json");
const limit = contract.maxFilesPerRoom;
const specimen = (name, buffer = Buffer.from("fixture " + name)) => ({
  name, mimeType: "application/octet-stream", buffer,
});
const batch = (prefix, count) => Array.from({ length: count }, (_, i) => specimen(prefix + (i + 1) + ".bin"));

function roomExchange(method, path = roomsPath) {
  return (message) => new URL(message.url()).pathname === path && message.request().method() === method;
}

async function drop(page, files) {
  await page.getByRole("button", { name: "Drop files here or press Enter to browse" }).evaluate((target, items) => {
    const dataTransfer = new globalThis.DataTransfer();
    for (const { name, bytes, type } of items) {
      dataTransfer.items.add(new File([Uint8Array.from(bytes)], name, { type }));
    }
    target.dispatchEvent(new globalThis.DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  }, files.map(({ name, buffer, mimeType: type }) => ({ name, bytes: Array.from(buffer), type })));
}

async function names(list) {
  return list.getByRole("listitem").evaluateAll((items) => items.map((item) => item.querySelector("p")?.textContent));
}

function zipFiles(archive) {
  // Koza writes uncompressed ZIP records. Read names and bytes independently from
  // the downloaded file: don't reuse any app-side archive or manifest logic.
  const entries = [];
  let at = 0;
  while (archive.readUInt32LE(at) === 0x04034b50) {
    assert.equal(archive.readUInt16LE(at + 8), 0);
    const size = archive.readUInt32LE(at + 18);
    assert.equal(archive.readUInt32LE(at + 22), size);
    const nameLength = archive.readUInt16LE(at + 26);
    const data = at + 30 + nameLength + archive.readUInt16LE(at + 28);
    entries.push({
      name: archive.toString("utf8", at + 30, at + 30 + nameLength),
      buffer: archive.subarray(data, data + size),
    });
    at = data + size;
  }
  assert.equal(archive.readUInt32LE(at), 0x02014b50);
  return entries;
}

async function main() {
  if (!process.env.E2E_BASE || !process.env.KOZA_HTTP) {
    throw new Error("Specify an isolated loopback E2E_BASE and KOZA_HTTP");
  }
  const base = testOrigin(process.env.E2E_BASE);
  const api = testOrigin(process.env.KOZA_HTTP);
  const site = testOrigin(process.env.E2E_WEB_ORIGIN || base);
  const response = (path, request) => fetch(api + path, {
    ...request, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  const sockets = async () => {
    const result = await response("/api/v1/stats");
    assert.equal(result.status, 200);
    return (await result.json()).ws_clients;
  };
  const initialSockets = await sockets();
  const browser = await launchBrowser();
  const errors = [];
  const external = new Set();
  const allowedSocketHosts = new Set([api, base, site].map((url) => new URL(url).host));
  const created = new Map();
  const releasePost = Promise.withResolvers();
  const releaseDeparturePost = Promise.withResolvers();
  let deliverSlow;
  try {
    async function newPage(role) {
      const context = await browser.newContext({
        acceptDownloads: true, reducedMotion: "reduce", viewport: { width: 375, height: 740 },
      });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (!["http:", "https:"].includes(url.protocol) || [api, base, site].includes(url.origin)) return route.continue();
        external.add(url.origin);
        return route.abort();
      });
      await context.routeWebSocket("**/*", (wire) => {
        const url = new URL(wire.url());
        if (allowedSocketHosts.has(url.host)) {
          wire.connectToServer();
        } else {
          external.add(url.origin);
          return wire.close();
        }
      });
      // Both receivers use the local WS relay so the test can delay only one
      // receiver's normal file payloads while forwarding all control traffic.
      await context.addInitScript(() => { globalThis.RTCPeerConnection = undefined; });
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      page.on("pageerror", (e) => errors.push(role + ": " + e.message));
      return page;
    }
    const sender = await newPage("sender");
    const start = sender.getByTestId("box-create");
    const chooser = sender.getByTestId("box-files");
    const staged = sender.getByRole("list", { name: "Staged files" });
    const check = async (total, omitted = []) => {
      if (total) await staged.waitFor();
      else await staged.waitFor({ state: "hidden" });
      assert.equal(await staged.getByRole("listitem").count(), total);
      if (omitted.length) {
        const warning = sender.getByRole("alert").filter({ hasText: "Not added:" });
        await warning.waitFor();
        for (const file of omitted) assert.ok((await warning.textContent()).includes(file.name));
      }
    };
    await sender.goto(base);
    await chooser.waitFor({ state: "attached" });
    const codeField = sender.locator("#kz-room-code");
    for (const pasted of [" abc 234 ", base + "/r/ABC234?from=chat"]) {
      await codeField.fill("");
      await codeField.focus();
      await sender.keyboard.insertText(pasted); // Like a paste, subject to maxLength.
      assert.equal(await codeField.inputValue(), "ABC234");
      assert.ok(await sender.getByRole("button", { name: "Join" }).isEnabled());
    }
    await codeField.fill("");
    // A script cannot drop a real directory, so only its entry is simulated.
    await sender.evaluate(() => {
      const prototype = globalThis.DataTransferItem.prototype;
      const original = prototype.webkitGetAsEntry;
      prototype.webkitGetAsEntry = function entry() {
        return this.getAsFile()?.name === "folder" ? { isDirectory: true } : original.call(this);
      };
    });
    await drop(sender, [specimen("folder"), specimen("kept.txt")]);
    await sender.getByText(/Folders can’t be sent/).waitFor();
    await check(1);
    assert.deepEqual(await names(staged), ["kept.txt"]);
    for (const source of ["chooser", "drop"]) {
      const add = (files) => source === "chooser" ? chooser.setInputFiles(files) : drop(sender, files);
      for (const count of [0, 1, limit, limit + 1]) {
        await sender.goto(base);
        await chooser.waitFor({ state: "attached" });
        const files = batch(source, count);
        await add(files);
        await check(Math.min(limit, count), files.slice(limit));
        if (!count) assert.equal(await start.count(), 0, "Opening without files must not be offered");
      }
      await sender.goto(base);
      await chooser.waitFor({ state: "attached" });
      await add(batch("initial", limit - 1));
      await check(limit - 1);
      const extras = batch("extra", 3);
      await add(extras);
      await check(limit, extras.slice(1));
    }

    await sender.goto(base);
    const originals = [
      specimen("first.bin", Buffer.alloc(96 * 1024, 17)),
      specimen("second.bin", Buffer.from("independently verified archive payload")),
    ];
    await chooser.setInputFiles(originals);
    await sender.getByTestId("box-lifetime").filter({ hasText: "after opening" }).waitFor();
    assert.deepEqual(await names(staged), originals.map((file) => file.name));

    const sawPost = Promise.withResolvers();
    const heldResponse = Promise.withResolvers();
    let posts = 0;
    await sender.route((url) => url.pathname === roomsPath, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posts++;
      const body = route.request().postDataJSON();
      sawPost.resolve(body);
      const result = await route.fetch();
      if (result.status() === 201) {
        const { room, sender_token: token } = await result.json();
        created.set(room.code, token);
      }
      heldResponse.resolve();
      await releasePost.promise;
      await route.fulfill({ response: result });
    });
    const posted = sender.waitForResponse(roomExchange("POST"));
    await start.dblclick();
    const declared = await sawPost.promise;
    await heldResponse.promise;
    assert.ok(await start.isDisabled(), "The pending creation button must be disabled");
    assert.ok(await sender.getByRole("button", { name: "Remove first.bin" }).isDisabled());
    await drop(sender, [specimen("late-edit.bin")]);
    assert.deepEqual(await names(staged), originals.map((file) => file.name), "A late drop must not alter staging");
    assert.deepEqual(declared.files.map(({ name, size }) => ({ name, size })),
      originals.map(({ name, buffer }) => ({ name, size: buffer.length })));
    releasePost.resolve();
    const opening = await posted;
    assert.equal(opening.status(), 201);
    const { room } = await opening.json();
    const path = roomsPath + "/" + room.code;
    assert.equal(posts, 1, "Double click must create one room");
    assert.equal(created.size, 1, "Exactly one server result");
    assert.deepEqual(room.files, declared.files);
    await sender.getByTestId("box-code").waitFor();
    await sender.getByText("Looking for peers").waitFor();

    const slow = await newPage("slow receiver");
    const waiting = [];
    let paused = true;
    const heldPayload = Promise.withResolvers();
    deliverSlow = () => {
      paused = false;
      for (const [wire, message] of waiting.splice(0)) wire.send(message);
    };
    await slow.routeWebSocket((url) => url.pathname === "/signal" && url.host === new URL(api).host, (wire) => {
      const server = wire.connectToServer();
      server.onMessage((message) => {
        if (typeof message === "string" || !paused) {
          wire.send(message);
        } else {
          waiting.push([wire, message]);
          heldPayload.resolve();
        }
      });
    });

    const fast = await newPage("fast receiver");
    let downloads = 0;
    for (const receiver of [slow, fast]) {
      receiver.on("download", () => downloads++);
      await receiver.goto(base + "/r/" + room.code);
      const offer = receiver.getByRole("list", { name: "Incoming files" });
      await offer.waitFor();
      assert.deepEqual(await names(offer), originals.map((file) => file.name));
      assert.equal(await receiver.getByLabel("How to receive", { exact: true }).count(), 0);
      assert.equal(await receiver.getByTestId("box-save-disk").count(), 0, "A single-file picker cannot receive a batch");
      await receiver.getByTestId("box-receive").click();
      if (receiver === slow) await Promise.race([
        heldPayload.promise, delay(8_000, undefined, { ref: false }).then(() => assert.fail("Slow receiver never reached the relay")),
      ]);
    }
    await fast.getByTestId("box-verified").waitFor();
    await sender.getByText(/1 verified · 1 active/).waitFor();
    assert.equal(await slow.getByTestId("box-verified").count(), 0);
    assert.equal(await slow.getByTestId("box-save").count(), 0);
    assert.equal(await sender.getByRole("button", { name: "New transfer" }).count(), 0,
      "A second receiver must not be stopped after the first succeeds");
    let navWarning = "";
    sender.once("dialog", async (dialog) => {
      navWarning = dialog.message();
      await dialog.dismiss();
    });
    await sender.getByRole("link", { name: "status", exact: true }).click();
    assert.match(navWarning, /Sharing will stop/);
    await sender.getByText(/1 verified · 1 active/).waitFor();

    deliverSlow();
    await slow.getByTestId("box-verified").waitFor();
    await sender.getByText(/2 verified/).waitFor();
    await sender.getByRole("button", { name: "New transfer" }).waitFor();
    assert.equal(downloads, 0, "Receiving multiple files must not start a browser download");
    for (const file of originals) {
      const [individual] = await Promise.all([
        fast.waitForEvent("download"),
        fast.getByRole("button", { name: "Save " + file.name, exact: true }).click(),
      ]);
      assert.equal(individual.suggestedFilename(), file.name);
      assert.deepEqual(await readFile(await individual.path()), file.buffer);
    }
    const [download] = await Promise.all([
      fast.waitForEvent("download"), fast.getByTestId("box-zip").click(),
    ]);
    assert.equal(download.suggestedFilename(), "koza-" + room.code + ".zip");
    assert.deepEqual(zipFiles(await readFile(await download.path())),
      originals.map(({ name, buffer }) => ({ name, buffer })));
    assert.equal(downloads, originals.length + 1, "Only explicit Save and ZIP clicks may start downloads");

    let deletes = 0;
    await sender.route((url) => url.pathname === path, async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      deletes++;
      if (deletes === 1) return route.fulfill({ status: 503, json: { error: "fixture-unavailable" } });
      if (deletes === 2) return route.abort("internetdisconnected");
      return route.continue();
    });
    const unconfirmed = sender.getByText("Closure not confirmed", { exact: true });
    const retry = sender.getByTestId("box-retry-close");
    await sender.getByTestId("box-close").click();
    await unconfirmed.waitFor();
    assert.equal(await sender.getByText("Line closed", { exact: true }).count(), 0);
    assert.equal((await response(path)).status, 200);
    await retry.click();
    await sender.getByText(/Could not reach the service/).waitFor();
    await unconfirmed.waitFor();
    assert.equal(await sender.getByText("Line closed", { exact: true }).count(), 0);
    assert.equal((await response(path)).status, 200);
    const [closed] = await Promise.all([sender.waitForResponse(roomExchange("DELETE", path)), retry.click()]);
    assert.equal(closed.status(), 200);
    await sender.getByText("Line closed", { exact: true }).waitFor();
    assert.equal((await response(path)).status, 404);
    assert.equal(deletes, 3);
    created.delete(room.code);

    // Let the API commit real data but hold the response before the browser
    // can learn the room code. Only an actual departure should cancel it.
    const departing = await newPage("departing sender");
    const serverCommitted = Promise.withResolvers();
    await departing.route((url) => url.pathname === roomsPath, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const result = await route.fetch();
      assert.equal(result.status(), 201);
      const { room: abandoned, sender_token: token } = await result.json();
      created.set(abandoned.code, token);
      serverCommitted.resolve(abandoned.code);
      await releaseDeparturePost.promise;
      // The navigation ends the originating page; there is no consumer now.
      await route.fulfill({ response: result }).catch(() => {});
    });
    await departing.goto(base);
    await departing.getByTestId("box-files").setInputFiles(specimen("departing.bin"));
    await departing.getByTestId("box-lifetime").filter({ hasText: "after opening" }).waitFor();
    await departing.getByTestId("box-create").click();
    const abandoned = await Promise.race([
      serverCommitted.promise, delay(8_000, undefined, { ref: false }).then(() => assert.fail("Room was not created")),
    ]);
    const abandonedPath = roomsPath + "/" + abandoned;
    await departing.evaluate(() => {
      globalThis.dispatchEvent(new Event("blur"));
      globalThis.document.dispatchEvent(new Event("visibilitychange"));
    });
    const statusLink = departing.getByRole("link", { name: "status", exact: true });
    departing.once("dialog", (dialog) => dialog.dismiss());
    await statusLink.click();
    assert.ok(await departing.getByTestId("box-create").isDisabled());
    assert.equal((await response(abandonedPath)).status, 200, "Focus loss and refused navigation must not cancel");
    departing.once("dialog", (dialog) => dialog.accept());
    await Promise.all([departing.waitForURL(/\/status$/), statusLink.click()]);
    releaseDeparturePost.resolve();
    let remaining;
    for (let i = 0; i < 50; i++) {
      remaining = await response(abandonedPath);
      await remaining.body?.cancel();
      if (remaining.status === 404) break;
      await delay(50);
    }
    assert.equal(remaining.status, 404, "Confirmed departure must cancel even an unread room creation");
    created.delete(abandoned);
    await departing.goBack();
    await departing.getByTestId("box-files").waitFor({ state: "attached" });
    assert.equal(await departing.getByTestId("box-code").count(), 0, "Back must not revive the abandoned room");

    for (let i = 0; i < 50 && (await sockets()) !== initialSockets; i++) await delay(50);
    assert.equal(await sockets(), initialSockets);
    assert.deepEqual([...external], [], "Offline profile tried to contact an external service");
    assert.deepEqual(errors, []);
    console.log("Box UI PASS:", name, "input/drop limits; one manifest; two receivers; verified files and ZIP saved manually; navigation guard; closure retries; pending exit");
  } finally {
    releasePost.resolve();
    releaseDeparturePost.resolve();
    deliverSlow?.();
    await browser.close();
    for (const [code, token] of created) {
      const result = await response(roomsPath + "/" + code, { method: "DELETE", headers: { "x-koza-token": token } });
      await result.body?.cancel();
      assert.ok([200, 404, 410].includes(result.status), "Could not remove the disposable room");
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
