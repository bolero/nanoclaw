#!/usr/bin/env bash
# One run of scripts/bills-verify.ts: Bills reminders marked done -> look for the payment confirmation mail. Local model only.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data/bills
exec flock -n data/bills/.verify.lock pnpm exec tsx scripts/bills-verify.ts "$@"
