#!/usr/bin/env bash
# Build corpus-crawl and corpus-findings from origin/main, check that both
# carry that revision, and only then replace the installed binaries. Nothing in
# $GOBIN changes unless every step succeeds.
#
# Run from the repository root on the mini:  bash deploy/install-fixed-binaries.sh
set -euo pipefail

gobin="${GOBIN:-$HOME/go/bin}"

status=$(git status --porcelain)
if [ -n "$status" ]; then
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
    meta=$(go version -m "$stage/$b")
    got=$(awk '$1 == "build" && sub(/^vcs\.revision=/, "", $2) {print $2}' <<<"$meta")
    modified=$(awk '$1 == "build" && sub(/^vcs\.modified=/, "", $2) {print $2}' <<<"$meta")
    if [ "$got" != "$want" ] || [ "$modified" != "false" ]; then
        echo "$b was built at '${got:-unknown}' (modified=${modified:-unknown}), want $want unmodified" >&2
        exit 1
    fi
done

# Replace both or neither: keep the current pair aside, and put it back if
# either move fails.
mkdir -p "$gobin"
backup="$stage/previous"
mkdir -p "$backup"
for b in corpus-crawl corpus-findings; do
    if [ -e "$gobin/$b" ]; then cp -p "$gobin/$b" "$backup/$b"; fi
done
restore() {
    for b in corpus-crawl corpus-findings; do
        if [ -e "$backup/$b" ]; then cp -p "$backup/$b" "$gobin/$b"; else rm -f "$gobin/$b"; fi
    done
    echo "install failed; previous binaries restored" >&2
}
if ! { mv -f "$stage/corpus-crawl" "$gobin/corpus-crawl" && mv -f "$stage/corpus-findings" "$gobin/corpus-findings"; }; then
    restore
    exit 1
fi
# A stale copy in the repository root would be found before $GOBIN.
rm -f ./corpus-findings
echo "installed corpus-crawl and corpus-findings at $want"
