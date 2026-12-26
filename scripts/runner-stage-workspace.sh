#!/usr/bin/env bash
set -euo pipefail

# The patch is applied from RUNNER_TEMP; this legacy workspace path must never enter a commit.
rm -rf .runner-input
git add -A
if git diff --cached --name-only | grep -Eq '^\.runner-input(/|$)'; then
  echo "::error::runner_input_must_not_be_committed"
  exit 1
fi
