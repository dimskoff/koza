// SPDX-License-Identifier: MPL-2.0
// Uses only the standalone app + temporary local backend started by test-local.js.
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { launchBrowser, name: engine } = require("./test-playwright");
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
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 320, height: 680 }, reducedMotion: "reduce",
      ignoreHTTPSErrors: process.env.E2E_TLS_LOCAL === "1" });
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
    await button("Advanced options").click();
    await page.locator("#kz-slug").waitFor(); // Wait for React before typing into the server-rendered field.
    await field("Destination URL to shorten").fill(destination);
    await button("Clear input").waitFor();
    await page.locator("#kz-slug").fill(slug);
    await button("Protect with a password").click();
    await field("Link password").waitFor();
    assert.equal(await page.getByRole("checkbox", { name: /remember.*protected/i }).count(), 0);
    await button("Shorten link").click();
    await page.locator("#kz-password-error").waitFor().catch(async (error) => {
      throw new Error("Missing password feedback: " + JSON.stringify({ errors, alerts: await page.getByRole("alert").allTextContents(), posts }), { cause: error });
    });
    assert.equal(posts, 0, "Empty password must not submit a request");
    await fits();

    await field("Link password").fill(password);
    const [response] = await Promise.all([
      page.waitForResponse((result) => isCreate(result.request())),
      field("Link password").press("Enter"),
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
    const saved = await page.evaluate(() => ({
      raw: JSON.stringify(globalThis.localStorage),
      history: JSON.parse(globalThis.localStorage.getItem("koza_links_v2") || "[]"),
    }));
    assert.ok(!saved.raw.includes(destination) && !saved.raw.includes(password), "Protected destination or password reached local storage");
    const entry = saved.history.find((row) => row.slug === slug);
    assert.ok(entry?.locked && entry.url === "", "Keep only metadata for a protected link");
    await page.locator("fieldset").getByRole("button", { name: destination, exact: true }).waitFor();
    await fits();
    await qr.press("Enter");
    const modal = page.getByRole("dialog", { name: "QR code for the short link" });
    await modal.getByRole("img", { name: "QR code for " + link.short_url }).locator("svg").waitFor();
    const close = modal.getByRole("button", { name: "Close QR" });
    const copy = modal.getByRole("button", { name: "Copy link" });
    const focused = (locator) => locator.evaluate((el) => el === el.ownerDocument.activeElement);
    await close.focus();
    await page.keyboard.press("Shift+Tab");
    assert.ok(await focused(copy), "Shift+Tab must stay in the dialog");
    await page.keyboard.press("Tab");
    assert.ok(await focused(close), "Tab must stay in the dialog");
    await page.keyboard.press("Control+Enter");
    assert.equal(posts, 1, "Dialog keys cannot submit the background form");
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    assert.ok(await focused(qr), "QR must return focus");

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
    console.log("PASS: standalone links at 320px (" + engine + "): protection, private history, QR keyboard focus, unlock, HTTP 404");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
