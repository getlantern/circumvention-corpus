#!/usr/bin/env bash
# Install the connector token for the remotely managed corpus-crawl tunnel
# on the mini. Run on an administrator workstation; the token is read
# from stdin so it never lands in argv, shell history or a local file:
#
#   pbpaste | bash deploy/install-tunnel-token.sh TUNNEL_UUID
#
# The token can only run a connector for this one tunnel. It is not an
# account credential: it cannot edit DNS, tunnels or anything else.
set -euo pipefail

host=${MINI_HOST:-afisk@mini}
tunnel_id=${1:?usage: bash install-tunnel-token.sh TUNNEL_UUID < token}
if ! [[ $tunnel_id =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]]; then
    echo "Expected a tunnel UUID" >&2
    exit 1
fi

token=$(tr -d '[:space:]')
if ! [[ $token =~ ^[A-Za-z0-9+/_-]+=*$ ]]; then
    echo "Token is not base64" >&2
    exit 1
fi
# A connector token is base64 JSON {"a": account tag, "t": tunnel UUID,
# "s": tunnel secret}. Reject anything else, including an API token.
if ! printf '%s' "$token" | base64 -d 2>/dev/null | jq -e --arg id "$tunnel_id" '
    has("a") and has("s") and has("t") and .t == $id and
    (.a | type == "string" and test("\\A[0-9a-fA-F]{32}\\z")) and
    (.s | type == "string" and length >= 32)
' >/dev/null 2>&1; then
    echo "Not a connector token for tunnel $tunnel_id" >&2
    exit 1
fi

# The remote side refuses to proceed while an account credential is
# present, writes to a private temp file, and replaces the old token
# only after the whole token arrived.
printf '%s\n' "$token" | ssh -a -x -o ClearAllForwardings=yes "$host" '
    set -eu
    umask 077
    if [ -e ~/.cloudflared/cert.pem ]; then
        echo "refusing: ~/.cloudflared/cert.pem exists on this host; revoke and remove it first" >&2
        exit 1
    fi
    install -d -m 700 ~/.cloudflared
    tmp=$(mktemp ~/.cloudflared/.corpus-crawl-token.XXXXXXXX)
    trap "rm -f \"$tmp\"" EXIT
    cat > "$tmp"
    [ -s "$tmp" ]
    chmod 600 "$tmp"
    mv -f "$tmp" ~/.cloudflared/corpus-crawl.token
    trap - EXIT
'
