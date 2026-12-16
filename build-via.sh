#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
declare VIA_DIR="${VIA_DIR:-via-app}"

[ -d "$VIA_DIR" ] || git clone https://github.com/the-via/app "$VIA_DIR"
cd "$VIA_DIR"
bun i
bun run refresh-kbs
"$SCRIPT_DIR/scripts/patch-via.sh" .
bun run build

rm -rf ../public
cp -R dist ../public
cd ..
rm -rf "$VIA_DIR"
