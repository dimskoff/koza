// SPDX-License-Identifier: MPL-2.0
// Isolated Chromium profile: substitute only the native chooser. OPFS uses real
// FileSystemWritableFileStream writes and a browser quota, not an OS disk limit.
// No native file picker opens, and no existing profile or destination is used.
const assert = require("node:assert/strict");
const { randomBytes, createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { testOrigin } = require("./test-support");

async function installDestination(context) {
  await context.addInitScript(() => {
    const trace = globalThis.__diskTest = { mode: "cancel", bytes: 0, closed: 0, aborted: 0, paused: false, failure: "" };
    globalThis.showSaveFilePicker = async ({ suggestedName }) => {
      const dir = await globalThis.navigator.storage.getDirectory();
      const handle = await dir.getFileHandle(suggestedName, { create: true });
      trace.name = suggestedName;
      if (!(await handle.getFile()).size) {
        const seed = await handle.createWritable();
        await seed.write("previous file");
        await seed.close();
      }
      return {
        getFile: () => handle.getFile(),
        async createWritable() {
          const stream = await handle.createWritable();
          let resume;
          return {
            async write(data) {
              try {
                await stream.write(data);
                trace.bytes += data.byteLength;
                if (trace.mode === "cancel" && !trace.paused) {
                  trace.paused = true;
                  await new Promise((resolve) => { resume = resolve; });
                }
              } catch (e) {
                trace.failure = e.name;
                throw e;
              }
            },
            async close() { await stream.close(); trace.closed++; },
            async abort() {
              try { await stream.abort(); }
              finally { trace.aborted++; resume?.(); }
            },
          };
        },
      };
    };
  });
}

async function main() {
  const box = testOrigin(process.env.E2E_BASE);
  const api = testOrigin(process.env.KOZA_HTTP);
  const site = testOrigin(process.env.E2E_WEB_ORIGIN || box);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const errors = [];
  let created;
  try {
    async function open(receiver) {
      const context = await browser.newContext({ reducedMotion: "reduce", acceptDownloads: false });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (!["http:", "https:"].includes(url.protocol) || [api, box, site].includes(url.origin)) return route.continue();
        errors.push("Unexpected external request to " + url.origin);
        return route.abort();
      });
      // Keep the output test independent of NAT and TURN availability.
      await context.addInitScript(() => { globalThis.RTCPeerConnection = undefined; });
      if (receiver) await installDestination(context);
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("download", () => errors.push("Unexpected browser download"));
      page.on("dialog", (d) => d.accept());
      return page;
    }
    const sender = await open(false);
    const receiver = await open(true);
    const cdp = await receiver.context().newCDPSession(receiver);
    const name = "test-destination.bin";
    const bytes = randomBytes(24 * 1024 * 1024 + 17); // exceed the 20 MiB in-flight window
    const sha = createHash("sha256").update(bytes).digest("hex");
    await sender.goto(box + "/", { waitUntil: "domcontentloaded" });
    await sender.getByTestId("box-files").setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
    await sender.getByTestId("box-lifetime").filter({ hasText: "after opening" }).waitFor();
    const [result] = await Promise.all([
      sender.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/v1/box/rooms" && response.request().method() === "POST"),
      sender.getByTestId("box-create").click(),
    ]);
    assert.equal(result.status(), 201);
    created = await result.json();
    await sender.getByTestId("box-code").waitFor();
    await receiver.goto(box + "/r/" + created.room.code, { waitUntil: "domcontentloaded" });

    async function receive(mode) {
      await receiver.getByTestId("box-storage").selectOption("disk");
      await receiver.evaluate((mode) => {
        Object.assign(globalThis.__diskTest, { mode, bytes: 0, paused: false, failure: "" });
      }, mode);
      await receiver.getByTestId("box-receive").click();
    }
    async function unchanged(aborts) {
      await receiver.waitForFunction((n) => globalThis.__diskTest.aborted === n, aborts);
      const state = await receiver.evaluate(async () => {
        const trace = globalThis.__diskTest;
        const dir = await globalThis.navigator.storage.getDirectory();
        const handle = await dir.getFileHandle(trace.name);
        return { ...trace, contents: await (await handle.getFile()).text() };
      });
      assert.equal(state.name, name);
      assert.equal(state.contents, "previous file");
      assert.equal(state.closed, 0);
      assert.ok(state.bytes > 0 && state.bytes < bytes.length);
      assert.equal(await receiver.getByTestId("box-verified").count(), 0);
      await receiver.getByRole("button", { name: "Check again" }).click();
      return state;
    }

    await receive("cancel");
    await receiver.waitForFunction(() => globalThis.__diskTest.paused);
    await receiver.getByTestId("box-cancel").click();
    await receiver.getByRole("heading", { name: /Transfer cancelled/ }).waitFor();
    await unchanged(1);

    await cdp.send("Storage.overrideQuotaForOrigin", { origin: box, quotaSize: 1024 * 1024 });
    assert.equal((await cdp.send("Storage.getUsageAndQuota", { origin: box })).quota, 1024 * 1024);
    await receive("full");
    await receiver.getByRole("alert").filter({ hasText: "Not enough storage" }).waitFor();
    const failed = await unchanged(2);
    assert.equal(failed.failure, "QuotaExceededError");

    await cdp.send("Storage.overrideQuotaForOrigin", { origin: box, quotaSize: 64 * 1024 * 1024 });
    const peaks = { sampledJsHeap: 0, sampledBacking: 0, sampledOrigin: 0, samples: 0 };
    async function sample() {
      const [heap, storage] = await Promise.all([
        cdp.send("Runtime.getHeapUsage"), cdp.send("Storage.getUsageAndQuota", { origin: box }),
      ]);
      peaks.sampledJsHeap = Math.max(peaks.sampledJsHeap, heap.usedSize);
      peaks.sampledBacking = Math.max(peaks.sampledBacking, heap.backingStorageSize);
      peaks.sampledOrigin = Math.max(peaks.sampledOrigin, storage.usage);
      peaks.samples++;
    }
    await receive("retry");
    const verified = receiver.getByTestId("box-verified");
    const deadline = Date.now() + 60_000;
    do {
      await sample();
      if (await verified.isVisible()) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    } while (Date.now() < deadline);
    await verified.waitFor({ timeout: 1000 });
    await receiver.getByText("Saved to the chosen destination.").waitFor();
    const saved = await receiver.evaluate(async () => {
      const trace = globalThis.__diskTest;
      const dir = await globalThis.navigator.storage.getDirectory();
      const file = await (await dir.getFileHandle(trace.name)).getFile();
      return { ...trace, size: file.size };
    });
    assert.equal(saved.closed, 1);
    assert.equal(saved.aborted, 2);
    assert.equal(saved.bytes, bytes.length);
    assert.equal(saved.size, bytes.length);
    await receiver.getByRole("button", { name: "Release files from this tab" }).click();
    await verified.waitFor({ state: "detached" });
    // Hash only after the memory samples so verification doesn't skew the peak.
    const actual = await receiver.evaluate(async () => {
      const dir = await globalThis.navigator.storage.getDirectory();
      const file = await (await dir.getFileHandle(globalThis.__diskTest.name)).getFile();
      const hash = await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      return [...new Uint8Array(hash)].map((n) => n.toString(16).padStart(2, "0")).join("");
    });
    assert.equal(actual, sha);
    assert.deepEqual(errors, []);
    console.log("Disk PASS: Chromium OPFS, cancel + 1 MiB quota preserved the original, retry verified",
      saved.size, "bytes after release;", JSON.stringify(peaks));
  } finally {
    await browser.close();
    if (created) {
      const response = await fetch(api + "/api/v1/box/rooms/" + created.room.code, {
        method: "DELETE", redirect: "error", headers: { "x-koza-token": created.sender_token },
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      assert.equal(response.status, 200);
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
