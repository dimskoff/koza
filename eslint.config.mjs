// SPDX-License-Identifier: MPL-2.0
import { defineConfig } from "eslint/config";
import js from "@eslint/js";
import globals from "globals";
import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

const client = ["src/**/*.{ts,tsx}", "next.config.ts"];
export default defineConfig([
  { ignores: [".next/**", "**/node_modules/**", "out/**", "build/**", "next-env.d.ts", "server/data/**"] },
  {
    files: client,
    extends: [nextCoreWebVitals, nextTypescript],
    rules: {
      "no-unreachable": "error",
      "no-debugger": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }],
      // Surface migration work without disabling these checks globally.
      "@typescript-eslint/no-explicit-any": "warn",
      "react-hooks/exhaustive-deps": "warn",
      "react-hooks/purity": "warn",
      // Product switches can cross origins and deliberately use a full navigation.
      "@next/next/no-html-link-for-pages": "warn",
    },
  },
  {
    files: ["server/**/*.{js,cjs,mjs}", "scripts/**/*.{js,mjs,cjs}", "cli/**/*.mjs", "*.mjs"],
    languageOptions: { globals: globals.node },
    rules: {
      ...js.configs.recommended.rules,
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }],
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["server/rules.js", "server/server.js"],
    // Input validation explicitly rejects control characters.
    rules: { "no-control-regex": "warn" },
  },
]);
