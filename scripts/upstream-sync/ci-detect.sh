#!/usr/bin/env bash
# The CI step that decides whether a change is an upstream sync. Prints one
# `run=true|false` line, meant for $GITHUB_OUTPUT.
#
# A detection that fails is the step's failure: a base that does not resolve
# must never read as an ordinary change and skip the review silently.
set -euo pipefail

status=0
run="$(node "$(dirname "$0")/gate.mjs" detect \
  --base "${BASE:?BASE is required}" \
  --head "${HEAD:-HEAD}" \
  --branch "${BRANCH:-}" \
  --event "${EVENT_NAME:-}")" || status=$?
if [ "$status" -ne 0 ]; then
  echo "::error title=Upstream sync detection failed::gate.mjs detect exited $status; the review did not skip this change, it could not run" >&2
  exit 1
fi
case "$run" in
  true|false) ;;
  *)
    echo "::error title=Upstream sync detection failed::gate.mjs detect printed '$run' instead of true or false" >&2
    exit 1
    ;;
esac
echo "run=$run"
