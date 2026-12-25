#!/usr/bin/env bash
# Safe deploy wrapper for NanoClaw:
# pulls fast-forward, installs frozen deps, builds, updates the upgrade
# tripwire marker, restarts the host unit, and verifies local health.
#
# Usage:
#   bash homelab/deploy.sh            # pull + build + upgrade-state + restart
#   bash homelab/deploy.sh --no-pull  # build + upgrade-state + restart (local commit)

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

NO_PULL=false
for arg in "$@"; do
  case "$arg" in
    --no-pull) NO_PULL=true ;;
    -h|--help)
      echo "Usage: bash homelab/deploy.sh [--no-pull]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

PREV_SHA="$(git rev-parse --short HEAD)"
echo "[deploy] Current commit (rollback SHA): ${PREV_SHA}"

if [[ "$NO_PULL" == "false" ]]; then
  echo "[deploy] Pulling fast-forward..."
  git pull --ff-only
fi

NEW_SHA="$(git rev-parse --short HEAD)"
echo "[deploy] Target commit: ${NEW_SHA}"

echo "[deploy] Installing dependencies (frozen lockfile)..."
CI=true pnpm install --frozen-lockfile

echo "[deploy] Building host..."
pnpm run build

echo "[deploy] Recording upgrade-state marker..."
pnpm exec tsx scripts/upgrade-state.ts set

echo "[deploy] Restarting NanoClaw host..."
bash setup/lib/restart.sh

# Optional local health check when APP_CHANNEL_PORT is configured
PORT=""
if [[ -f .env ]]; then
  PORT="$(grep -E '^APP_CHANNEL_PORT=' .env | tail -n 1 | cut -d= -f2- | tr -d '"' | tr -d "'" || true)"
fi
if [[ -n "$PORT" ]] && command -v curl >/dev/null 2>&1; then
  echo "[deploy] Checking http://127.0.0.1:${PORT}/v1/health ..."
  HEALTH_OK=false
  for _ in 1 2 3 4 5; do
    if curl -fsS "http://127.0.0.1:${PORT}/v1/health" >/dev/null 2>&1; then
      echo "[deploy] Health check OK."
      HEALTH_OK=true
      break
    fi
    sleep 1
  done
  if [[ "$HEALTH_OK" != "true" ]]; then
    echo "[deploy] ERROR: Health check failed on port ${PORT}. Rollback with: git reset --hard ${PREV_SHA} && bash homelab/deploy.sh --no-pull" >&2
    exit 1
  fi
fi

echo "[deploy] Done (${PREV_SHA} -> ${NEW_SHA})."
