// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { ESLint } from "eslint";

test("lint covers server, test harness and CLI, including new files", async () => {
  const lint = new ESLint();
  for (const filePath of ["server/lint-fixture.js", "scripts/lint-fixture.js", "cli/lint-fixture.mjs"]) {
    const [result] = await lint.lintText("const forgotten = neverDefined();", { filePath });
    const rules = result.messages.map((message) => message.ruleId);
    assert.ok(rules.includes("no-undef"), filePath);
    assert.ok(rules.includes("no-unused-vars"), filePath);
  }
});
