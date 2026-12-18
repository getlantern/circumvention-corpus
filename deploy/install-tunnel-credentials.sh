#!/usr/bin/env bash
# Run on the administrator workstation from the private credentials directory.
set -euo pipefail

tunnel_id=${1:?usage: bash install-tunnel-credentials.sh TUNNEL_UUID}
if ! [[ $tunnel_id =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]]; then
    echo "Expected a tunnel UUID" >&2
    exit 1
fi

src="$tunnel_id.json"
jq -es --arg id "$tunnel_id" '
    length == 1 and (.[0] |
        .TunnelID == $id and
        (.AccountTag | type == "string" and test("^[0-9a-fA-F]{32}$")) and
        (.TunnelSecret | type == "string" and length >= 44 and
            test("^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)?$")))
' "$src" >/dev/null

staging=$(ssh afisk@mini 'install -d -m 700 ~/.cloudflared && mktemp ~/.cloudflared/.corpus-crawl.XXXXXXXX')
cleanup() {
    ssh afisk@mini "rm -f '$staging'"
}
trap cleanup EXIT
scp "$src" "afisk@mini:$staging"
ssh afisk@mini "chmod 600 '$staging' && mv -f '$staging' ~/.cloudflared/$tunnel_id.json"
trap - EXIT
