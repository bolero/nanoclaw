#!/usr/bin/env bash
# One run of scripts/patch-watch.ts: daily OS update report for the homelab (no model, changes nothing on hosts).
set -euo pipefail
cd "$(dirname "$0")/.."
exec pnpm exec tsx scripts/patch-watch.ts "$@"
