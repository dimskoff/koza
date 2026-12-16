#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
"use strict";

const { createApp } = require("./app");

async function boot() {
  const app = createApp();
  const fail = (error) => {
    console.error("[koza]", error);
    process.exitCode = 1;
  };
  const stop = () => {
    app.close().then((clean) => {
      if (!clean) process.exitCode = 1;
    }, fail);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await app.listen();
}

if (require.main === module) {
  boot().catch((error) => {
    console.error("[koza] startup failed:", error);
    process.exitCode = 1;
  });
}

module.exports = { createApp };
