#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VIA_DIR="${VIA_DIR:-$SCRIPT_DIR/via-app}"
CLONED=false

cleanup() {
  if [ "$CLONED" = true ]; then
    rm -rf "$VIA_DIR"
  fi
}
trap cleanup EXIT

if [ ! -d "$VIA_DIR" ]; then
  git clone https://github.com/the-via/app "$VIA_DIR"
  CLONED=true
fi

(
  cd "$VIA_DIR"
  bun i
  bun run refresh-kbs
  "$SCRIPT_DIR/scripts/patch-via.sh" .
  bun run build
)

rm -rf "$SCRIPT_DIR/public"
cp -R "$VIA_DIR/dist" "$SCRIPT_DIR/public"
