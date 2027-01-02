#!/usr/bin/env bash
# Run from the repo root. The two manifests live only for this comparison.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sha=$(jq -er '.baseline.sha' scripts/upstream-sync/ledger.json)
if ! git cat-file -e "$sha^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 origin "$sha"
fi
git archive "$sha" server | tar -x -C "$work"
cp server/cmd/multica/cmd_labrastro_compat_test.go "$work/server/cmd/multica/"

probe() (
  cd "$1"
  LABRASTRO_CLI_CONTRACT="$work/$2" go test -race -count=1 -run TestCLIContract ./cmd/multica
)
probe "$work/server" upstream
probe server current
LC_ALL=C comm -23 "$work/upstream" "$work/current" > "$work/missing"
if test -s "$work/missing"; then
  echo "Removed or changed upstream CLI entries ($sha):" >&2
  cat "$work/missing" >&2
  exit 1
fi
