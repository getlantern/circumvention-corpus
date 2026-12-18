#!/usr/bin/env bash
# Run on the administrator workstation from the private credentials directory.
set -euo pipefail

tunnel_id=${1:?usage: bash install-tunnel-credentials.sh TUNNEL_UUID}
if ! [[ $tunnel_id =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]]; then
    echo "Expected a tunnel UUID" >&2
    exit 1
fi

src="$tunnel_id.json"
umask 077
snapshot=$(mktemp ./.corpus-crawl.XXXXXXXX)
staging=''
cleanup() {
    rm -f "$snapshot"
    if [[ -n $staging ]]; then ssh afisk@mini "rm -f '$staging'"; fi
}
trap cleanup EXIT

# Write the validated object as UTF-8 JSON. Transfer exactly these bytes.
jq -ces --arg id "$tunnel_id" '
    select(length == 1) | .[0] | select(
        .TunnelID == $id and
        (.AccountTag | type == "string" and test("\\A[0-9a-fA-F]{32}\\z")) and
        (.TunnelSecret | type == "string" and
            test("\\A([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)?\\z") and
            (length / 4 * 3 - (match("=*$").length)) >= 32))
' "$src" > "$snapshot"

staging=$(ssh afisk@mini 'install -d -m 700 ~/.cloudflared && mktemp ~/.cloudflared/.corpus-crawl.XXXXXXXX')
scp "$snapshot" "afisk@mini:$staging"
ssh afisk@mini "chmod 600 '$staging' && mv -f '$staging' ~/.cloudflared/$tunnel_id.json"
staging=''
