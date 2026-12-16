#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Keep the original entry point; Node handles JSON, URL encoding and HTTP status.
set -euo pipefail
exec node "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/koza.mjs" "$@"
