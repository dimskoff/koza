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
    const siteNav = page.getByRole("navigation", { name: "Products" });
    const product = (name) => siteNav.getByRole("link", { name, exact: true });

    async function check(expectedOrigin, headline, action) {
      const title = page.getByRole("heading", { name: headline, level: 1, exact: true });
      await title.waitFor();
      await page.locator(".kz-veil").waitFor({ state: "detached" });
      await page.evaluate(() => globalThis.document.fonts.ready.then(() => true));
      const home = siteNav.getByRole("link", { name: / home$/ });
      assert.equal(await home.getAttribute("aria-current"), "true");
      assert.equal(new URL(await home.getAttribute("href")).origin, expectedOrigin);
      assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1);
      assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), "Horizontal overflow");
      const heading = await title.boundingBox();
      const bounds = await action.boundingBox();
      const { width, height } = page.viewportSize();
      assert.ok(heading.y < height * 0.39, "Heading is too far down the page");
      const [nav, card, footer] = await Promise.all([
        siteNav.boundingBox(),
        page.locator("main .kz-container").first().boundingBox(),
        page.getByRole("navigation", { name: "About Koza" }).boundingBox(),
      ]);
      for (const column of [card, footer]) {
        assert.ok(Math.abs(nav.x - column.x) <= 1 && Math.abs(nav.width - column.width) <= 1,
          "The header, card, and footer should have the same edges");
      }
      if (width >= 640) assert.equal(card.width, 576, "Keep the original compact column");
      if (width === 1681 && expectedOrigin === links) {
        assert.ok(card.y > 394 && card.y < 438, "The desktop form should sit in its original vertical band");
      }
      assert.ok(bounds.y >= heading.y + heading.height && bounds.y + bounds.height <= page.viewportSize().height,
        "Primary action should be below the headline and visible without scrolling");
    }

    const shorten = page.getByRole("button", { name: "Shorten link", exact: true });
    const centerY = (box) => box.y + box.height / 2;

    for (const width of [1681, 800, 320]) {
      await page.setViewportSize({ width, height: width === 1681 ? 982 : 700 });
      await page.emulateMedia({ reducedMotion: width === 320 ? "reduce" : "no-preference" });
      await page.goto(links);
      await check(links, "Short links, zero strings.", shorten);
      const [input, submit, options, rules] = await Promise.all([
        page.getByLabel("Destination URL to shorten").boundingBox(),
        shorten.boundingBox(),
        page.getByRole("button", { name: "Advanced options", exact: true }).boundingBox(),
        page.getByRole("button", { name: "Rules", exact: true }).boundingBox(),
      ]);
      assert.ok(input && submit && options && rules, "All shortener controls must be visible");
      assert.ok(Math.abs(centerY(input) - centerY(submit)) < 2 && input.x + input.width <= submit.x,
        "Input and Shorten link must share the top row");
      assert.ok(Math.abs(centerY(options) - centerY(rules)) < 2 && options.x + options.width <= rules.x &&
        options.y >= input.y + input.height, "Advanced options and Rules must share the row below");
      assert.ok([submit, options, rules].every(({ height, width }) => height >= 44 && width >= 44),
        "Keep 44px targets even in the compact layout");
      assert.equal(await page.getByText("Enter ↵", { exact: true }).isVisible(), width >= 768);
      await product("Box").click();
      await page.waitForURL((url) => url.origin === box);
      await check(box, "Files that travel straight.", page.getByRole("button", { name: /Choose files/i }));
      await product("Links").click();
      await page.waitForURL((url) => url.origin === links);
      await page.getByLabel("Destination URL to shorten").waitFor();
    }
    assert.deepEqual(unexpected, []);
    console.log("PASS: compact shell alignment, original shortener placement and product switch at 320/800/1681px (" + engine + ")");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
