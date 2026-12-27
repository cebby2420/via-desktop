#!/usr/bin/env bash
set -euo pipefail

VIA_DIR="${1:-.}"
DEVICE_STORE="$VIA_DIR/src/utils/device-store.ts"
DEVICES_THUNKS="$VIA_DIR/src/store/devicesThunks.ts"

apply_patch() {
  local file="$1"
  local expr="$2"
  local description="$3"
  local tmp="${file}.tmp"

  if [ ! -f "$file" ]; then
    echo "Error: missing file $file" >&2
    exit 1
  fi

  if ! sed "$expr" "$file" > "$tmp"; then
    rm -f "$tmp"
    exit 1
  fi
  if cmp -s "$file" "$tmp"; then
    rm -f "$tmp"
    echo "Error: patch had no effect ($description) in $file" >&2
    exit 1
  fi
  mv "$tmp" "$file"
}

apply_patch "$DEVICE_STORE" \
  's|^\([[:space:]]*\)//\(.*fetch.*\)|\1\2|' \
  "uncomment fetch in device-store.ts"

apply_patch "$DEVICE_STORE" \
  's|^\([[:space:]]*\)\(const hash = document.getElementById.*\)|\1//\2|' \
  "comment out DOM hash lookup in device-store.ts"

# Fixes permanent loading issue - https://github.com/cebby2420/via-desktop/issues/13#issuecomment-3146391508
apply_patch "$DEVICES_THUNKS" \
  's/dispatch(loadStoredCustomDefinitions/await dispatch(loadStoredCustomDefinitions/' \
  "await loadStoredCustomDefinitions in devicesThunks.ts"

# Keep auto-reconnect working on USB replug without requiring a user click
apply_patch "$DEVICES_THUNKS" \
  's/dispatch(setForceAuthorize(true))/dispatch(setForceAuthorize(false))/' \
  "disable setForceAuthorize in devicesThunks.ts"
