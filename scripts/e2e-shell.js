// SPDX-License-Identifier: MPL-2.0
// Exercise both hostnames, not a component fixture or a hard-coded public URL.
const assert = require("node:assert/strict");
const { launchBrowser, name: engine } = require("./test-playwright");
const { testOrigin } = require("./test-support");

async function main() {
  const links = testOrigin(process.env.E2E_WEB_ORIGIN);
  const box = testOrigin(process.env.E2E_BASE);
  const allowed = [links, box, testOrigin(process.env.KOZA_HTTP)];
  const unexpected = [];
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: process.env.E2E_TLS_LOCAL === "1" });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (!["http:", "https:"].includes(url.protocol) || allowed.includes(url.origin)) return route.continue();
      unexpected.push(url.origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (e) => unexpected.push(e.message));
    const product = (name) => page.getByRole("navigation", { name: "Products" }).getByRole("link", { name, exact: true });

    async function check(productName, headline, action) {
      const title = page.getByRole("heading", { name: headline, level: 1, exact: true });
      await title.waitFor();
      await page.locator(".kz-veil").waitFor({ state: "detached" });
      await page.evaluate(() => globalThis.document.fonts.ready.then(() => true));
      assert.equal(await product(productName).getAttribute("aria-current"), "true");
      assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1);
      assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), "Horizontal overflow");
      const heading = await title.boundingBox();
      const bounds = await action.boundingBox();
      assert.ok(heading.y < page.viewportSize().height / 3, "Heading is too far down the page");
      assert.ok(bounds.y >= heading.y + heading.height && bounds.y + bounds.height <= page.viewportSize().height,
        "Primary action should be below the headline and visible without scrolling");
    }

    for (const width of [800, 320]) {
      await page.setViewportSize({ width, height: 700 });
      await page.emulateMedia({ reducedMotion: width === 320 ? "reduce" : "no-preference" });
      await page.goto(links);
      await check("Links", "Short links, zero strings.", page.getByRole("button", { name: "Shorten link", exact: true }));
      await product("Box").click();
      await page.waitForURL((url) => url.origin === box);
      await check("Box", "Files that travel straight.", page.getByRole("button", { name: /Choose files/i }));
      await product("Links").click();
      await page.waitForURL((url) => url.origin === links);
      await page.getByLabel("Destination URL to shorten").waitFor();
    }
    assert.deepEqual(unexpected, []);
    console.log("PASS: product switch, original headings and visible primary actions at 320/800px (" + engine + ")");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
