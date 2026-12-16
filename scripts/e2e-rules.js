// SPDX-License-Identifier: MPL-2.0
// Standalone web fixture and disposable API only. No public page is visited.
const assert = require("node:assert/strict");
const { launchBrowser, name: engine } = require("./test-playwright");
const { testOrigin } = require("./test-support");
const samples = require("./fixtures/link-examples.json").slice(0, 4)
  .map(({ input }) => input.rules[0].when[0]);

async function main() {
  const site = testOrigin(process.env.E2E_WEB_ORIGIN);
  const api = testOrigin(process.env.KOZA_HTTP);
  const box = testOrigin(process.env.E2E_BASE);
  const targets = samples.map((_, i) => "happ://add/branch-" + (i + 1));
  const destination = "happ://add/default";
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width: 320, height: 680 }, reducedMotion: "reduce",
      ignoreHTTPSErrors: process.env.E2E_TLS_LOCAL === "1",
    });
    const external = new Set();
    const errors = [];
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
      value: { writeText: async () => {} },
    }));
    const submits = (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/v1/shorten";
    const payloads = [];
    page.on("request", (req) => { if (submits(req)) payloads.push(req.postDataJSON()); });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const trigger = page.getByRole("button", { name: /^Rules/ });
    const dialog = page.getByRole("dialog", { name: "Link rules" });
    const apply = button("Apply rules");
    const close = button("Discard changes and close");
    const card = (i) => dialog.getByRole("group", { name: "Rule " + (i + 1), exact: true });
    const field = (i, label) => card(i).getByLabel(label, { exact: true });
    const focused = (locator) => locator.evaluate((el) => el === el.ownerDocument.activeElement);
    const open = async () => {
      await trigger.press("Enter");
      await dialog.waitFor();
    };
    const closed = async () => {
      await dialog.waitFor({ state: "hidden" });
      assert.ok(await focused(trigger), "Rules dialog should return focus to the trigger");
    };

    await page.goto(site + "/");
    await button("Advanced options").click();
    await page.locator("#kz-slug").waitFor();
    await page.getByLabel("Destination URL to shorten").fill(destination);
    await button("Clear input").waitFor();
    await open();
    await close.focus();
    await page.keyboard.press("Shift+Tab");
    assert.ok(await focused(apply), "Shift+Tab stays inside rules");
    await page.keyboard.press("Tab");
    assert.ok(await focused(close), "Tab wraps to the first interactive control");

    for (const [i, sample] of samples.entries()) {
      if (i === 0) await dialog.getByRole("button", { name: /build your own rule/ }).click();
      else await button("Add a rule").click();
      await field(i, "Condition").selectOption("param");
      assert.equal(await field(i, "Parameter name").inputValue(), sample.key);
      assert.equal(await field(i, "Value").getAttribute("type"), "text");
      assert.ok(await apply.isDisabled(), "Incomplete rule cannot be committed");
      await field(i, "Operator").selectOption(sample.op);
      if (sample.op === "exists") {
        assert.equal(await field(i, "Value").count(), 0);
      } else {
        await field(i, "Value").fill(sample.value);
        assert.equal(await field(i, "Value").inputValue(), sample.value);
      }
      assert.ok(await apply.isDisabled(), "Missing redirect target cannot be committed");
      await field(i, "Redirect to").fill(targets[i]);
      await dialog.getByText("Preview sample visitors", { exact: true }).waitFor();
    }
    await dialog.getByText("Preview sample visitors", { exact: true }).click();
    const preview = dialog.locator("details ul");
    for (const [i, { value }] of samples.entries()) {
      await dialog.getByLabel("URL parameters").fill("?src=" + (value ?? ""));
      await preview.getByText("Redirect to " + targets[i], { exact: false }).first().waitFor();
      assert.equal(await preview.locator("li").count(), 3);
      assert.ok((await preview.locator("li").allTextContents()).every((line) => line.includes(targets[i])));
    }
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "320px rules dialog overflows");
    await apply.click();
    await closed();

    await open();
    await field(1, "Value").fill(samples[0].value);
    await card(1).getByRole("status").filter({ hasText: /matches first/ }).waitFor();
    assert.ok(await apply.isDisabled(), "Shadowed rule cannot be committed");
    await page.keyboard.press("Control+Enter");
    await page.keyboard.press("Escape");
    await closed();
    await open();
    assert.equal(await field(1, "Value").inputValue(), samples[1].value);
    await field(0, "Value").fill("");
    assert.ok(await apply.isDisabled());
    await field(0, "Value").fill(samples[0].value);
    await field(0, "Action").selectOption("notice");
    await page.setViewportSize({ width: 320, height: 420 });
    await field(0, "Notice text").fill("Длинное сообщение ".repeat(24));
    assert.ok(await field(0, "Notice text").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await apply.evaluate((el) => el.getBoundingClientRect().bottom <= el.ownerDocument.defaultView.innerHeight));
    await page.setViewportSize({ width: 320, height: 680 });
    await button("Cancel").click();
    await closed();
    assert.equal(payloads.length, 0, "Only the final explicit submit may create a link");

    const [result] = await Promise.all([
      page.waitForResponse((response) => submits(response.request())),
      button("Shorten link").click(),
    ]);
    assert.equal(result.status(), 201);
    assert.equal(payloads.length, 1);
    assert.deepEqual(payloads[0].rules.map((r) => r.when[0]), samples);
    const { link } = await result.json();
    assert.equal(link.rules, 4);
    // Let the history POST and its response settle before leaving the page.
    // Aborting a pending intercepted request during navigation can surface
    // as a spurious WebKit access-control error rather than an AbortError.
    await page.getByRole("region", { name: "Your links, local to this browser" }).getByText(/0 clicks/).waitFor();
    for (const [query, expected] of [["src=tg", targets[0]], ["src=привет", targets[1]],
      ["src=001", targets[2]], ["src=1", targets[3]], ["src", targets[3]], ["src=", targets[3]],
      ["src=001&src=tg", targets[2]], ["unrelated=1", destination]]) {
      const probe = await fetch(api + "/api/v1/links/" + link.slug + "/resolve", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query }), signal: AbortSignal.timeout(10_000),
      });
      assert.equal(probe.status, 200);
      assert.equal((await probe.json()).decision.url, expected, "API: " + query);
      const response = await page.goto(link.short_url + "?" + query);
      assert.equal(response.status(), 200);
      const app = page.getByRole("link", { name: "Open app" });
      assert.equal(await app.getAttribute("href"), expected, query);
    }
    assert.deepEqual([...external], []);
    assert.deepEqual(errors, []);
    console.log("PASS: " + engine + " 320px rule editor: keyboard, cancel, shadow, text, 001, Unicode, exists, eight live page/API decisions");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
