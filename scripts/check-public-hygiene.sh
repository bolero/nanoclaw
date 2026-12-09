#!/usr/bin/env bash
# Check staged (default) or tracked (--all) files for private/sensitive patterns before committing or pushing.
# Local owner-specific patterns live outside the repo in ~/.config/nanoclaw-public-denylist.txt (one extended regex per line).
set -euo pipefail

MODE="${1:---staged}"
DENYLIST_FILE="${NANOCLAW_DENYLIST_FILE:-$HOME/.config/nanoclaw-public-denylist.txt}"

if [ "$MODE" = "--all" ]; then
  FILES=$(git ls-files)
else
  FILES=$(git diff --cached --name-only --diff-filter=ACM)
fi

[ -z "$FILES" ] && exit 0

KEY_REGEX='BEGIN (OPENSSH|RSA|EC|DSA|PRIVATE) KEY'
DENY_PATTERNS=()
if [ -f "$DENYLIST_FILE" ]; then
  while IFS= read -r line; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [ -n "$line" ] && DENY_PATTERNS+=("$line")
  done < "$DENYLIST_FILE"
fi
DENY_REGEX=$(IFS='|'; echo "${DENY_PATTERNS[*]:-}")

FAILED=0
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in
    *.lock|pnpm-lock.yaml|CHANGELOG.md|scripts/check-public-hygiene.sh) continue ;;
  esac
  [ -f "$f" ] || continue
  if [ -n "$DENY_REGEX" ] && grep -n -iE "$DENY_REGEX" "$f" >/dev/null 2>&1; then
    echo "public-hygiene: blocked private match in $f" >&2
    grep -n -iE "$DENY_REGEX" "$f" | head -n 5 >&2
    FAILED=1
  fi
  case "$f" in
    *.test.ts|*.test.js|*.spec.ts) ;;
    *)
      if grep -n -E "$KEY_REGEX" "$f" >/dev/null 2>&1; then
        echo "public-hygiene: blocked private key header in $f" >&2
        grep -n -E "$KEY_REGEX" "$f" | head -n 3 >&2
        FAILED=1
      fi
      ;;
  esac
done <<< "$FILES"

if [ "$FAILED" -ne 0 ]; then
  echo "public-hygiene: remove private hostnames, IPs, names, or keys before committing/pushing." >&2
  exit 1
fi
