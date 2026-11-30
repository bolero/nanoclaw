#!/usr/bin/env bash
# One run of scripts/reminders-links.ts: read-later reminders (links) -> Karakeep. Local model only.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data/reminders-links
exec flock -n data/reminders-links/.run.lock pnpm exec tsx scripts/reminders-links.ts "$@"
