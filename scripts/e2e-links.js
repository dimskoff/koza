// SPDX-License-Identifier: MPL-2.0
// Uses only the standalone app + temporary local backend started by test-local.js.
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { chromium } = require("playwright");
const { testOrigin } = require("./test-support");

async function main() {
  const site = testOrigin(process.env.E2E_WEB_ORIGIN);
  const api = testOrigin(process.env.KOZA_HTTP);
  const box = testOrigin(process.env.E2E_BASE);
  const slug = "demo-" + randomBytes(4).toString("hex");
  const password = randomBytes(12).toString("hex");
  const destination = "happ://add/koza-demo";
  const external = new Set();
  const errors = [];
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  try {
    const context = await browser.newContext({ viewport: { width: 320, height: 680 }, reducedMotion: "reduce" });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (!["http:", "https:"].includes(url.protocol) || [site, api, box].includes(url.origin)) return route.continue();
      external.add(url.origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (e) => errors.push(e.message));
    const isCreate = (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/v1/shorten";
    let posts = 0;
    page.on("request", (req) => { if (isCreate(req)) posts++; });
    // The automatic copy must not replace the operator's clipboard during tests.
    await page.addInitScript(() => Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText: async (value) => { globalThis.copiedUrl = value; } },
    }));
    const button = (name) => page.getByRole("button", { name, exact: true });
    const field = (name) => page.getByLabel(name, { exact: true });
    const fits = async () => assert.ok(await page.evaluate(() =>
      globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), "320px horizontal overflow");
    await page.goto(site + "/");
    await field("Destination URL to shorten").fill(destination);
    await button("Advanced options").click();
    await page.locator("#kz-slug").fill(slug);
    await button("Protect with a password").click();
    await button("Shorten link").click();
    await page.locator("#kz-password-error").waitFor();
    assert.equal(posts, 0, "Empty password must not submit a request");
    await fits();

    await field("Link password").fill(password);
    const [response] = await Promise.all([
      page.waitForResponse((result) => isCreate(result.request())),
      button("Shorten link").click(),
    ]);
    assert.equal(response.status(), 201);
    const { link } = await response.json();
    assert.equal(link.slug, slug);
    assert.equal(link.password, true);
    assert.equal(link.short_url, site + "/" + slug);
    const qr = page.locator("fieldset").getByRole("button", { name: "Show QR code", exact: true });
    await qr.waitFor();
    assert.equal(posts, 1);
    assert.equal(await page.evaluate(() => globalThis.copiedUrl), link.short_url);
    const saved = await page.evaluate(() => JSON.stringify(globalThis.localStorage));
    assert.ok(!saved.includes(destination) && !saved.includes(password), "Protected destination saved without opt-in");
    await fits();
    await qr.click();
    const modal = page.getByRole("dialog", { name: "QR code for the short link" });
    await modal.getByRole("img", { name: "QR code for " + link.short_url }).locator("svg").waitFor();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    assert.ok(await qr.evaluate((el) => el === el.ownerDocument.activeElement), "QR must return focus");

    const locked = await page.goto(link.short_url);
    assert.equal(locked.status(), 200);
    assert.ok(!(await locked.text()).includes(destination), "Protected destination leaked into initial HTML");
    await field("Link password").fill(password);
    await button("Unlock").click();
    const app = page.getByRole("link", { name: "Open app" });
    await app.waitFor();
    assert.equal(await app.getAttribute("href"), destination);
    await fits();
    const missing = await page.goto(site + "/missing-" + slug);
    assert.equal(missing.status(), 404);
    assert.deepEqual([...external], []);
    assert.deepEqual(errors, []);
    console.log("PASS: standalone links at 320px: protection, private history, QR keyboard focus, unlock, HTTP 404");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
