#!/usr/bin/env bash
set -euo pipefail

# Stage task-branch changes for the runner commit.
#
# This script runs with runner privileges after unprivileged sandbox
# commands have had write access to the workspace, so the workflow must
# execute the copy checked out from main outside the workspace, never the
# copy inside the task branch. The secret exclusion below is the single
# source of truth for what must never enter a runner commit; the workflow
# intentionally has no second inline reset list to drift from it.

# The patch is applied from RUNNER_TEMP; this legacy workspace path must never enter a commit.
rm -rf .runner-input
git add -A

# Unstage secret-bearing paths at any depth. Plain pathspecs such as
# ".env" or ".ssh" only match the repository root, so nested copies
# (sub/.env, sub/.aws/credentials, sub/id_rsa, ...) used to slip into
# runner commits. The glob magic makes "**/" match zero or more leading
# directories, covering root and nested paths alike; icase also catches
# case variants such as sub/UPPER.PEM on case-sensitive filesystems.
git reset -q -- \
  ':(glob,icase)**/.env' \
  ':(glob,icase)**/.env.*' \
  ':(glob,icase)**/.git-credentials' \
  ':(glob,icase)**/.npmrc' \
  ':(glob,icase)**/.ssh' \
  ':(glob,icase)**/.ssh/**' \
  ':(glob,icase)**/.aws' \
  ':(glob,icase)**/.aws/**' \
  ':(glob,icase)**/id_rsa' \
  ':(glob,icase)**/id_ed25519' \
  ':(glob,icase)**/secrets.json' \
  ':(glob,icase)**/*.pem' \
  ':(glob,icase)**/*.key' \
  ':(glob,icase)**/*.p12' \
  ':(glob,icase)**/*.pfx'

# Fail closed: if anything secret-bearing is still staged (pathspec
# behaviour change, exotic filename, future list drift), refuse to let
# the workflow commit instead of silently publishing it to the branch.
while IFS= read -r -d '' staged_path; do
  lower_path="$(printf '%s' "$staged_path" | tr '[:upper:]' '[:lower:]')"
  case "$lower_path" in
    .runner-input|.runner-input/*)
      echo "::error::runner_input_must_not_be_committed"
      exit 1
      ;;
    .env|.env.*|*/.env|*/.env.*|\
    .git-credentials|*/.git-credentials|\
    .npmrc|*/.npmrc|\
    .ssh|.ssh/*|*/.ssh|*/.ssh/*|\
    .aws|.aws/*|*/.aws|*/.aws/*|\
    id_rsa|*/id_rsa|\
    id_ed25519|*/id_ed25519|\
    secrets.json|*/secrets.json|\
    *.pem|*.key|*.p12|*.pfx)
      echo "::error::runner_secret_path_must_not_be_committed:$staged_path"
      exit 1
      ;;
  esac
done < <(git diff --cached --name-only -z)
