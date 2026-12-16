// SPDX-License-Identifier: MPL-2.0
const assert = require("node:assert/strict");
const { launchBrowser, name: engine } = require("./test-playwright");
const { testOrigin } = require("./test-support");

async function main() {
  const site = testOrigin(process.env.E2E_WEB_ORIGIN);
  const api = testOrigin(process.env.KOZA_HTTP);
  const box = testOrigin(process.env.E2E_BASE);
  const browser = await launchBrowser();
  const external = new Set();
  const errors = [];
  try {
    async function openFixture() {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 }, reducedMotion: "reduce",
        ignoreHTTPSErrors: process.env.E2E_TLS_LOCAL === "1",
      });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (["http:", "https:"].includes(url.protocol) && ![site, api, box].includes(url.origin)) {
          external.add(url.origin);
          return route.abort();
        }
        return route.continue();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      page.on("pageerror", (e) => errors.push(e.message));
      return page;
    }
    const corrupt = await openFixture();
    await corrupt.addInitScript(() => globalThis.localStorage.setItem("koza_links_v2", "{truncated"));
    await corrupt.goto(site + "/");
    await corrupt.getByRole("status").filter({ hasText: "Some saved links could not be read" }).waitFor();
    assert.equal(await corrupt.evaluate(() => globalThis.localStorage.getItem("koza_links_v2")), "{truncated");
    await corrupt.context().close();

    const page = await openFixture();
    await page.addInitScript(() => {
      const set = globalThis.Storage.prototype.setItem;
      globalThis.Storage.prototype.setItem = function (key, value) {
        if (this === globalThis.localStorage && key === "koza_links_v2") {
          throw new DOMException("Test profile forbids writes", "QuotaExceededError");
        }
        return set.call(this, key, value);
      };
      Object.defineProperty(globalThis.navigator, "clipboard", {
        value: { writeText: async () => { throw new DOMException("Test profile denies clipboard", "NotAllowedError"); } },
      });
      const Worker = globalThis.Worker;
      globalThis.Worker = new Proxy(Worker, {
        construct(target, [url, options]) {
          if (globalThis.kozaFailNextWorker) {
            globalThis.kozaFailNextWorker = false;
            globalThis.kozaQrWorkerUnavailable = true;
            // A real 404 on a loopback worker asset. Not all Playwright engines
            // can intercept a worker's initial request with context.route.
            url = new URL("/_next/static/koza-qr-fixture-not-found.js", globalThis.location.href);
          }
          return Reflect.construct(target, [url, options]);
        },
      });
    });
    await page.goto(site + "/");
    await page.getByLabel("Destination URL to shorten").fill("https://example.net/resilience-fixture");
    const [response] = await Promise.all([
      page.waitForResponse((result) => result.request().method() === "POST" && new URL(result.url()).pathname === "/api/v1/shorten"),
      page.getByRole("button", { name: "Shorten link", exact: true }).click(),
    ]);
    assert.equal(response.status(), 201);
    const { link } = await response.json();
    const history = page.getByRole("region", { name: "Your links, local to this browser" });
    await history.getByText("Storage unavailable. Changes to your history are temporary in this tab.").waitFor();
    assert.equal(await page.evaluate(() => globalThis.localStorage.getItem("koza_links_v2")), null);
    const qr = page.locator("fieldset").getByRole("button", { name: "Show QR code" });
    await qr.waitFor();
    await page.evaluate(() => { globalThis.kozaFailNextWorker = true; });
    await qr.press("Enter");
    const dialog = page.getByRole("dialog", { name: "QR code for the short link" });
    await dialog.getByRole("alert").filter({ hasText: "QR unavailable" }).waitFor();
    assert.ok(await page.evaluate(() => globalThis.kozaQrWorkerUnavailable), "Test must request an unavailable worker");
    assert.equal(await dialog.getByText(link.short_url, { exact: true }).textContent(), link.short_url);
    const copy = dialog.getByRole("button", { name: "Copy link" });
    await copy.press("Enter");
    const manual = page.getByRole("dialog", { name: "Copy manually" });
    await manual.waitFor();
    assert.equal(await manual.getByRole("textbox", { name: "Text to copy" }).inputValue(), link.short_url);
    await page.keyboard.press("Escape");
    await manual.waitFor({ state: "hidden" });
    await dialog.getByRole("button", { name: "Close QR" }).waitFor();
    assert.ok(await copy.evaluate((el) => el === el.ownerDocument.activeElement));
    await dialog.getByRole("button", { name: "Retry QR" }).click();
    await dialog.getByRole("img", { name: "QR code for " + link.short_url }).locator("svg").waitFor();
    assert.deepEqual([...external], []);
    assert.deepEqual(errors, []);
    console.log("Browser PASS:", engine, "corrupt and read-only history, clipboard permission fallback, unavailable QR and retry");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
