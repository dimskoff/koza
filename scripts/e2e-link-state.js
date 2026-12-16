// SPDX-License-Identifier: MPL-2.0
// Two independent browser profiles, the local shortener and synthetic history.
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { launchBrowser, name: engine } = require("./test-playwright");
const { testOrigin } = require("./test-support");

async function main() {
  const site = testOrigin(process.env.E2E_WEB_ORIGIN);
  const api = testOrigin(process.env.KOZA_HTTP);
  const box = testOrigin(process.env.E2E_BASE);
  const slug = "claim-" + randomBytes(5).toString("hex");
  const secret = randomBytes(8).toString("hex");
  const target = "happ://add/secret-demo";
  const browser = await launchBrowser();
  const external = new Set();
  const errors = [];
  const profile = async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 620 }, reducedMotion: "reduce",
      ignoreHTTPSErrors: process.env.E2E_TLS_LOCAL === "1",
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (!["http:", "https:"].includes(url.protocol) || [site, api, box].includes(url.origin)) return route.continue();
      external.add(url.origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText: async (value) => { globalThis.copiedUrl = value; } },
    }));
    const button = (name) => page.getByRole("button", { name, exact: true });
    const destination = page.getByLabel("Destination URL to shorten");
    const password = page.getByLabel("Link password", { exact: true });
    const custom = page.locator("#kz-slug");
    const submit = button("Shorten link");
    const submissions = [];
    const creating = (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/v1/shorten";
    page.on("request", (req) => { if (creating(req)) submissions.push(req.postDataJSON()); });
    async function create(status) {
      const [response] = await Promise.all([
        page.waitForResponse((response) => creating(response.request())), submit.click(),
      ]);
      assert.equal(response.status(), status);
      return (await response.json()).link;
    }
    await page.goto(site + "/");
    await button("Advanced options").click();
    await custom.waitFor();
    return { page, button, password, destination, custom, submit, create, submissions };
  };

  try {
    const a = await profile();
    await a.destination.fill("happ://add/open-demo");
    await a.custom.fill(slug);
    await a.button("Protect with a password").click();
    await a.password.fill("     ");
    await a.submit.click();
    await a.page.locator("#kz-password-error").waitFor();
    assert.equal(a.submissions.length, 0, "Whitespace-only protection must not create an open link");
    await a.button("Remove password").click();
    const open = await a.create(201);
    await a.page.getByRole("region", { name: "Your links, local to this browser" }).getByText(/0 clicks/).waitFor();
    assert.equal(open.password, false);
    assert.equal(a.submissions[0].requirePassword, false);
    assert.equal(a.submissions[0].password, undefined);
    const savedOpen = await a.page.evaluate((slug) => JSON.parse(globalThis.localStorage.getItem("koza_links_v2"))
      .find((row) => row.slug === slug), open.slug);
    assert.equal(savedOpen?.url, open.url, "Public history still keeps the destination");

    const b = await profile();
    await b.destination.fill(target);
    await b.custom.fill(slug);
    await b.page.getByText("Format accepted. Availability checked on creation.").waitFor();
    await b.button("Protect with a password").click();
    await b.password.fill("  " + secret + "  ");
    await b.button("Show").click();
    assert.equal(await b.password.getAttribute("type"), "text");
    await b.create(409);
    await b.page.getByText("This name is in use", { exact: true }).waitFor();
    assert.equal(await b.destination.inputValue(), target);
    assert.equal(await b.custom.inputValue(), slug);
    assert.equal((await b.password.inputValue()).trim(), secret);
    assert.equal(await b.page.evaluate(() => globalThis.localStorage.getItem("koza_links_v2")), null);
    await b.custom.fill(slug + "-new");
    const locked = await b.create(201);
    await b.page.getByRole("region", { name: "Your links, local to this browser" }).getByText(/0 clicks/).waitFor();
    assert.equal(locked.password, true);
    assert.equal(b.submissions[1].password, secret);
    await b.button("New link").click();
    await b.destination.waitFor();
    await b.button("Advanced options").click();
    await b.button("Protect with a password").click();
    assert.equal(await b.password.inputValue(), "");
    assert.equal(await b.password.getAttribute("type"), "password");
    await b.destination.fill("example.com/temporary");
    await b.password.fill(secret);
    await b.button("Show").click();
    await b.button("Clear input").click();
    await b.password.waitFor({ state: "hidden" });
    assert.equal(await b.destination.inputValue(), "");
    await b.button("Advanced options").click();
    await b.button("Protect with a password").click();
    assert.equal(await b.password.inputValue(), "");
    assert.equal(await b.password.getAttribute("type"), "password");

    await b.page.goto(locked.short_url);
    await b.password.fill("intentional-mismatch");
    await b.button("Unlock").click();
    await b.page.getByRole("alert").filter({ hasText: /Wrong password/ }).waitFor();
    await b.password.fill("  " + secret + "  ");
    await b.button("Unlock").click();
    assert.equal(await b.page.getByRole("link", { name: "Open app" }).getAttribute("href"), target);

    // One stale generation, 48 missing links and one matching locked entry.
    const rows = Array.from({ length: 50 }, (_, i) => ({
      slug: i === 0 ? open.slug : i === 49 ? locked.slug : slug + "-gone-" + i,
      url: i === 49 ? "" : "https://old.example.net/",
      locked: i === 49, rules: false, clicks: 0,
      createdAt: i === 49 ? Date.parse(locked.created_at) : 1_700_000_000_000 + i,
    }));
    await a.page.evaluate((rows) => globalThis.localStorage.setItem("koza_links_v2", JSON.stringify(rows)), rows);
    const [refresh] = await Promise.all([
      a.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/links/status" &&
        response.request().postDataJSON().slugs.length === 50), a.page.reload(),
    ]);
    assert.equal(refresh.status(), 200);
    assert.equal((await refresh.json()).links.length, 2);
    const history = a.page.getByRole("region", { name: "Your links, local to this browser" });
    await history.getByText("Address reused by another link").waitFor();
    assert.equal(await history.getByText("No longer available").count(), 48);
    assert.equal(await history.getByRole("button", { name: "Open destination" }).count(), 1);
    assert.equal(await history.getByText(/old\.example\.net/).count(), 0);
    await history.getByText(/Private destination/).waitFor();
    for (const [width, height] of [[1280, 620], [640, 310], [320, 420]]) {
      await a.page.setViewportSize({ width, height });
      const [list, footer] = await Promise.all([history.boundingBox(), a.page.locator("footer").boundingBox()]);
      assert.ok(list && footer && list.y + list.height <= footer.y + 1, "History must not overlap footer");
      const last = history.getByRole("button", { name: "Remove from this list" }).last();
      const footerLinks = a.page.locator("footer a[href]");
      assert.ok(await last.evaluate((el) => {
        const firstLink = el.ownerDocument.querySelector("footer a[href]");
        return firstLink && firstLink.tabIndex >= 0 &&
          Boolean(el.compareDocumentPosition(firstLink) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING);
      }), "Footer links follow history in the keyboard order");
      // Playwright's WebKit port skips links by default when tabbing. Check
      // actual link reachability there, and native Tab traversal elsewhere.
      if (engine === "webkit") await footerLinks.first().focus();
      else {
        await last.focus();
        await a.page.keyboard.press("Tab");
      }
      assert.ok(await footerLinks.first().evaluate((el) => el === el.ownerDocument.activeElement),
        "The first footer link must be reachable after history");
    }
    assert.deepEqual(errors, []);
    assert.deepEqual([...external], []);
    console.log("PASS:", engine, "explicit password removal, slug conflict/retry, clear/reset, unlock and 50-row history");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
