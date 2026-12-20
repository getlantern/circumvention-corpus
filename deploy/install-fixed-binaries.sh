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

# Replace both or neither. Both new binaries are first copied next to the
# installed ones and both current ones hard-linked, so a failure in that
# preparation changes nothing. Each swap is a rename, and rolling back renames
# the linked originals back: an executable that already ran is never rewritten
# in place, which would invalidate its signature. An interrupt mid-swap rolls
# back too.
mkdir -p "$gobin"
swap=$(mktemp -d "$gobin/.corpus-install.XXXXXX")
trap 'rm -rf "$stage" "$swap"' EXIT
cp "$stage/corpus-crawl" "$stage/corpus-findings" "$swap/"
swapped=""
rollback() {
    local b failed=0
    trap '' INT TERM HUP
    for b in $swapped; do
        if [ "$swap/old-$b" -ef "$gobin/$b" ]; then
            continue # never replaced
        elif [ -e "$swap/old-$b" ]; then
            mv -f "$swap/old-$b" "$gobin/$b" || failed=1
        else
            rm -f "$gobin/$b" || failed=1
        fi
    done
    if [ "$failed" = 0 ]; then
        echo "install stopped; previous binaries restored" >&2
    else
        # Keep the backups: they may be the only copy of the previous binaries.
        trap 'rm -rf "$stage"' EXIT
        echo "install stopped and rollback was incomplete; check $gobin, previous binaries are in $swap" >&2
    fi
}
trap 'rollback; exit 1' INT TERM HUP
# Link every current binary before swapping any, so a failure here changes
# nothing.
for b in corpus-crawl corpus-findings; do
    if [ -e "$gobin/$b" ]; then
        ln -f "$gobin/$b" "$swap/old-$b"
    fi
done
for b in corpus-crawl corpus-findings; do
    swapped="$swapped $b"
    if ! mv -f "$swap/$b" "$gobin/$b"; then
        rollback
        exit 1
    fi
done
trap - INT TERM HUP
# A stale copy in the repository root would be found before $GOBIN.
if ! [ "$gobin" -ef . ]; then
    rm -f ./corpus-findings
fi
echo "installed corpus-crawl and corpus-findings at $want"
