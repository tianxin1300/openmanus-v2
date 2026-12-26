#!/usr/bin/env bash
set -euo pipefail

PATCH_FILE="${PATCH_FILE:?PATCH_FILE is required}"
PATCH_BLOB_SHA="${PATCH_BLOB_SHA:?PATCH_BLOB_SHA is required}"
PATCH_EXPECTED_SIZE="${PATCH_EXPECTED_SIZE:?PATCH_EXPECTED_SIZE is required}"

if ! [[ "$PATCH_BLOB_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::invalid_patch_blob_sha"
  exit 1
fi
if ! [[ "$PATCH_EXPECTED_SIZE" =~ ^[0-9]+$ ]]; then
  echo "::error::patch_blob_size_invalid"
  exit 1
fi
ACTUAL_SIZE="$(wc -c < "$PATCH_FILE" | tr -d ' ')"
if [ "$ACTUAL_SIZE" != "$PATCH_EXPECTED_SIZE" ] || [ "$ACTUAL_SIZE" -lt 1 ] || [ "$ACTUAL_SIZE" -gt 20971520 ]; then
  echo "::error::patch_blob_size_out_of_range"
  exit 1
fi
ACTUAL_BLOB_SHA="$(git hash-object "$PATCH_FILE")"
if [ "$ACTUAL_BLOB_SHA" != "$PATCH_BLOB_SHA" ]; then
  echo "::error::patch_blob_sha_mismatch"
  exit 1
fi
chmod 0444 "$PATCH_FILE"
