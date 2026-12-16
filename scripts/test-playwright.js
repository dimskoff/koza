// SPDX-License-Identifier: MPL-2.0
const { chromium, firefox, webkit } = require("playwright");

const engines = { chromium, firefox, webkit };
const name = process.env.KOZA_TEST_BROWSER || "chromium";

async function launchBrowser() {
  if (!Object.hasOwn(engines, name)) throw new Error("KOZA_TEST_BROWSER must be chromium, firefox or webkit");
  const executablePath = name === "chromium" ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined : undefined;
  return engines[name].launch({ executablePath });
}

module.exports = { launchBrowser, name };
