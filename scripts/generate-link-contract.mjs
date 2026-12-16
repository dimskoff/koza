// SPDX-License-Identifier: MPL-2.0
// node scripts/generate-link-contract.mjs [--check]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const read = (file) => JSON.parse(readFileSync(new URL("../" + file, import.meta.url), "utf8"));
const contract = read("server/contract.json");
const fields = Object.entries(contract.fields);
const union = (values) => [...new Set(values)].map((s) => JSON.stringify(s)).join(" | ");
const codes = (values) => values.map((s) => "`" + s + "`").join(", ");
const label = (field) => {
  if (field.values) return codes(field.values);
  if ("min" in field) return `${field.min}–${field.max}, whole numbers`;
  if (field.kind === "param") return `Key up to ${field.maxKeyLength} characters. Text, including leading zeroes; no value for \`exists\`.`;
  if (field.kind === "cidrs") return `1–${field.maxItems} IPv4/IPv6 addresses or networks`;
  return field.kind;
};

function output(file, lines) {
  const path = fileURLToPath(new URL("../" + file, import.meta.url));
  const content = lines.join("\n") + "\n";
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== content) {
      throw new Error(file + " is stale; run node scripts/generate-link-contract.mjs");
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

output("src/components/koza/link-contract.generated.ts", [
  "// SPDX-License-Identifier: MPL-2.0",
  "// Generated from server/contract.json by scripts/generate-link-contract.mjs. Do not edit.",
  "export type FieldId = " + union(Object.keys(contract.fields)) + ";",
  "export type ActionId = " + union(contract.actions) + ";",
  "export type OperatorId = " + union(fields.flatMap(([, f]) => f.ops)) + ";",
  "export type ValueKind = " + union(fields.map(([, f]) => f.kind)) + ";",
  "export type EnumValue = " + union(fields.flatMap(([, f]) => f.values || [])) + ";",
  "export type LinkCondition =",
  ...fields.map(([id, field], i) => {
    if (field.kind === "param") {
      const valued = field.ops.filter((op) => op !== "exists");
      return `  | { field: "${id}"; op: ${union(valued)}; key: string; value: string }\n  | { field: "${id}"; op: "exists"; key: string }`;
    }
    const base = `field: "${id}"; op: ${union(field.ops)}`;
    const value = field.values ? union(field.values) : "min" in field ? "string | number" : "string";
    const arg = field.kind === "none" ? "" : `; value: ${value}`;
    return `  | { ${base}${arg} }${i === fields.length - 1 ? ";" : ""}`;
  }),
]);

output("docs/link-contract.md", [
  "# Short link input contract",
  "",
  "<!-- Generated from server/contract.json. Run node scripts/generate-link-contract.mjs after edits. -->",
  "",
  "Use `POST /api/v1/shorten`. The API validates the same input again before applying instance-specific destination and availability checks.",
  "",
  `- Destination: at most ${contract.maxUrlLength} input characters before URL encoding. A plain domain defaults to HTTPS.`,
  "- Bare app schemes: " + codes(contract.bareSchemes) + ". Other app schemes need `://`.",
  "- Disallowed schemes: " + codes(contract.blockedSchemes) + ". Embedded credentials are not allowed.",
  "- Optional slug: `" + contract.slugPattern + "` after trimming and lowercasing.",
  "- Reserved names: " + codes(contract.reservedSlugs) + ".",
  `- A password needs at least ${contract.minPasswordLength} characters. Choose either a link password or password rules.`,
  `- Up to ${contract.maxRules} rules with up to ${contract.maxConditions} conditions each. All conditions must match. The first matching rule wins. Use an empty \`when\` array only for a final catch-all rule.`,
  `- Text conditions: up to ${contract.maxValue} characters. Messages: up to ${contract.maxText} characters.`,
  "- Actions: " + codes(contract.actions) + ".",
  "",
  "| Field | Operators | Value |",
  "| --- | --- | --- |",
  ...fields.map(([id, field]) => `| \`${id}\` | ${codes(field.ops)} | ${label(field)} |`),
  "",
  "## Example",
  "",
  "```json",
  JSON.stringify(read("scripts/fixtures/link-examples.json")[0].input, null, 2),
  "```",
]);
