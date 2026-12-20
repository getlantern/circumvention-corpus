#!/usr/bin/env bash
# Build corpus-crawl and corpus-findings from origin/main, check that both
# carry that revision, and only then replace the installed binaries. Nothing in
# $GOBIN changes unless every step succeeds.
#
# Run from the repository root on the mini:  bash deploy/install-fixed-binaries.sh
set -euo pipefail

gobin="${GOBIN:-$HOME/go/bin}"

if [ -n "$(git status --porcelain)" ]; then
    echo "working tree not clean; commit or stash first" >&2
    exit 1
fi
git fetch origin
git checkout main
git merge --ff-only origin/main
want=$(git rev-parse origin/main)
have=$(git rev-parse HEAD)
if [ "$have" != "$want" ]; then
    # main is ahead of origin/main (an unpushed commit): don't install it.
    echo "local main is $have, origin/main is $want; refusing to build an unpushed revision" >&2
    exit 1
fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
GOBIN="$stage" go install ./cmd/corpus-crawl ./cmd/corpus-findings
for b in corpus-crawl corpus-findings; do
    codesign --sign - --force "$stage/$b"
    got=$(go version -m "$stage/$b" | awk '$1 == "build" && sub(/^vcs\.revision=/, "", $2) {print $2}')
    if [ "$got" != "$want" ]; then
        echo "$b was built at '${got:-unknown}', want $want" >&2
        exit 1
    fi
done

mkdir -p "$gobin"
for b in corpus-crawl corpus-findings; do
    mv -f "$stage/$b" "$gobin/$b"
done
# A stale copy in the repository root would be found before $GOBIN.
rm -f ./corpus-findings
echo "installed corpus-crawl and corpus-findings at $want"
