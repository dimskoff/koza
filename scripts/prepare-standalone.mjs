// SPDX-License-Identifier: MPL-2.0
// Next's standalone server does not include public assets or client chunks.
import { cp, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const fromRoot = (path) => fileURLToPath(new URL(path, root));
await access(fromRoot(".next/standalone/server.js"));
for (const directory of ["public", ".next/static"]) {
  await cp(fromRoot(directory), fromRoot(".next/standalone/" + directory), { recursive: true });
}
