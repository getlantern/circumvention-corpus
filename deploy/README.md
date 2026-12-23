# Deploying the corpus-crawl bot

These artifacts deploy `cmd/corpus-crawl` on the Mac mini at `afisk@mini`. They handle two paths:

- **launchd cron** — runs `corpus-crawl run` every Monday at 10:00 local time
- **launchd serve + Cloudflare Tunnel** — keeps `corpus-crawl serve` listening on `127.0.0.1:8788`, exposed at `https://crawl.lantern.io/crawl` for on-demand triggers

The crawler runs on the mini (not GitHub Actions) so:
- the source IP is residential (arXiv / USENIX / NDSS routinely throttle datacenter IPs)
- `wick` is available for browser-grade HTML scraping of conference pages
- `claude -p` reuses your local Claude subscription instead of needing an API-key secret in CI
- local Claude has access to your MCP servers (including corpus-mcp itself), so future versions can do real corpus dedup via MCP rather than fragile title comparison

## One-time setup on the mini

SSH in and do these interactively (they require browser-based auth flows that can't be scripted):

```bash
ssh afisk@mini

# 1. Install dependencies (the laptop has already done this — skip if green)
brew install go gh cloudflared yq
npm install -g @anthropic-ai/claude-code

# 2. Authenticate Claude Code (browser opens for OAuth)
claude
# At the prompt: type /login, complete the browser flow, then exit with /exit
echo "test" | claude -p   # should produce a response

# 3. Authenticate gh CLI
gh auth login -h github.com -w
# choose: HTTPS, yes (auth git ops), Login with a web browser
gh auth status            # should show ✓

# 4. Clone the corpus repo
mkdir -p ~/code
cd ~/code
git clone https://github.com/getlantern/circumvention-corpus
cd circumvention-corpus

# 5. Build the binary in-tree
go build ./cmd/corpus-crawl
./corpus-crawl run --dry-run --max 3 --window-days 7    # smoke test

# 6. Install the launchd cron agent
# On the mini (default checkout at ~/code/circumvention-corpus) the plist's
# hard-coded path is correct, so a plain cp works:
mkdir -p ~/Library/LaunchAgents
cp deploy/io.lantern.corpus-crawl.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/io.lantern.corpus-crawl.plist

# On any OTHER machine (laptop, fresh box, redundant secondary host)
# where the checkout lives at e.g. ~/go/src/github.com/getlantern/circumvention-corpus,
# use the install-launchd.sh helper instead — it sed-substitutes the
# hard-coded /Users/afisk/code/circumvention-corpus path before installing:
#   bash deploy/install-launchd.sh
# Do NOT install the cron job on two machines pointing at the same git
# remote — they'll race to open auto-ingest PRs.

# 7. Verify it's loaded
launchctl list | grep corpus-crawl

# 8. (Optional) trigger one run immediately to confirm end-to-end
launchctl start io.lantern.corpus-crawl
sleep 30
tail -50 /tmp/corpus-crawl.out.log /tmp/corpus-crawl.err.log
```

After the first run produces a PR, review and merge it. Future runs will fire automatically every Monday.

## Optional: Cloudflare Tunnel (on-demand triggers)

The mini needs only the credentials JSON for the locally managed `corpus-crawl` tunnel. This credential can connect a replica of that tunnel. Keep Cloudflare account credentials, including `cert.pem`, off the mini.

### Provision on a trusted administrator workstation

**New tunnel.** Give the provisioning token only **Cloudflare One Connector: cloudflared Write** on the owning account, with a short expiration. On the workstation, supply it to the Cloudflare CLI as `CLOUDFLARE_API_TOKEN` and select the account with `CLOUDFLARE_ACCOUNT_ID`. Follow the `cf tunnels create` and credentials-file steps in the [locally managed tunnel guide](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/create-local-tunnel/), using the name `corpus-crawl` and `--config-source local`. Create `<UUID>.json` with `umask 077` in a private directory outside the checkout. The zone administrator then creates one proxied CNAME in the dashboard, `crawl.lantern.io` pointing to `<UUID>.cfargotunnel.com`. Neither the provisioning token nor the mini needs DNS write access.

**Existing tunnel.** Keep the UUID, ingress rules and DNS record. Use the existing tunnel credentials JSON if it is current. After a secret rotation, use the same credentials-file format with the current tunnel secret. If the mini previously ran `cloudflared tunnel login`, identify and revoke the matching Cloudflare Tunnel API Token in the issuing user's profile, then remove its `cert.pem` from the mini. Revocation invalidates copies of that management credential. [Cloudflare tunnel permissions](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/tunnel-permissions/)

Skip the transfer when the mini already has the current JSON. Otherwise, set `TUNNEL_ID` to the expected tunnel UUID and run the helper below from the private credentials directory on the workstation. It uses `jq` to validate the JSON and installs it over SSH after the transfer succeeds.

```bash
bash /path/to/circumvention-corpus/deploy/install-tunnel-credentials.sh "$TUNNEL_ID"
```

### Run the connector on the mini

For an existing deployment, preserve the active ingress config, the serve agent and its application bearer. Set `ACTIVE_CONFIG` to the config path used by the running supervisor. Verify that it references the tunnel UUID and its current JSON, then run `cloudflared tunnel --config "$ACTIVE_CONFIG" ingress validate`. Keep the existing supervisor only if it explicitly runs `cloudflared tunnel --config <active-config> run` (or its equivalent). The stock Homebrew service invokes bare `cloudflared`. If it manages this connector, stop it with `brew services stop cloudflared` and install only the connector LaunchAgent from the block below. If the active config lives elsewhere, set its path in the LaunchAgent before installing it. After restarting, check local and public `/healthz` and run the authenticated dry-run below with the existing application bearer.

For a **first install**, run the following as the logged-in `afisk` user on the mini:

```bash
cd ~/code/circumvention-corpus
TUNNEL_ID='<your-tunnel-uuid>'
umask 077
sed "s/REPLACE_WITH_TUNNEL_UUID/$TUNNEL_ID/g" deploy/cloudflared-config.yml > ~/.cloudflared/config.yml.new &&
    cloudflared tunnel --config ~/.cloudflared/config.yml.new ingress validate &&
    mv ~/.cloudflared/config.yml.new ~/.cloudflared/config.yml

# Install the origin service with a separate application bearer.
export GOBIN="$HOME/go/bin"
go install ./cmd/corpus-crawl && codesign --sign - --force "$GOBIN/corpus-crawl"
mkdir -p ~/.config/lantern
(set -C; openssl rand -hex 24 > ~/.config/lantern/corpus-crawl-token)
bash deploy/install-launchd.sh serve
TOKEN=$(cat ~/.config/lantern/corpus-crawl-token)
curl -fsS http://127.0.0.1:8788/healthz

# Install the connector LaunchAgent on the Apple Silicon mini.
mkdir -p ~/Library/Logs ~/Library/LaunchAgents
cp deploy/io.lantern.corpus-cloudflared.plist ~/Library/LaunchAgents/
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.lantern.corpus-cloudflared.plist

# Test the tunnel
curl https://crawl.lantern.io/healthz                      # should return "ok"
curl -X POST \
     -H "Authorization: Bearer $TOKEN" \
     "https://crawl.lantern.io/crawl?max=3&dry_run=1"

# Test the crawl host's own /ask endpoint (corpus.lantern.io/ask no longer uses it)
curl -X POST \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"question":"What does the literature say about active probing?"}' \
     https://crawl.lantern.io/ask
# Returns { question, answer, bundle, elapsed_ms } once Claude finishes.
# First call after a quota reset can take 30-60s; subsequent calls 5-15s.
```

## Wiring up corpus.lantern.io/ask

The GitHub Pages deployment has a separate credential. Use an account-owned Cloudflare API token with **Cloudflare Pages: Edit** on the account that owns `circumvention-corpus`. Store it in the repository's Actions secret `CLOUDFLARE_API_TOKEN`; set `CLOUDFLARE_ACCOUNT_ID` to that account. The project name in the workflow selects the deployment target; the token can deploy to other Pages projects in that account. When replacing a broader token, verify a deployment with the replacement before revoking the old token.

The web ask form lives at `corpus.lantern.io/ask/` and POSTs to `/api/ask`, a Cloudflare Pages Function in `functions/api/ask.ts`. The function retrieves the matching findings itself and asks Claude for one answer, with no tools. It doesn't use the mini, the tunnel, or `corpus-crawl serve`.

It returns 503 until both of these are set on the `circumvention-corpus` Pages project, for Production only:

1. **`ANTHROPIC_API_KEY`**, as an encrypted secret. Use a key from its own Console workspace with a monthly spend limit, used for nothing else. The limits below are approximate, and one answer can bill more than one attempt when a failed request is retried or the API falls back to another model, so the spend limit is the hard ceiling. The model, Claude Opus 5.6, needs an organization with 30-day data retention.
2. **`ASK_RATELIMIT`**, a KV namespace binding. Create a namespace named `circumvention-corpus-ask-ratelimit` under Workers & Pages → KV and bind it.

Each client gets 6 answers an hour (IPv6 clients are counted per /64), and the site gives 200 a day in total. Set the `ASK_DAILY_LIMIT` variable to change the daily number; `0`, or anything that isn't a whole number, turns Ask off (503). If KV can't be read or written, the request is refused.

Optionally, add the `enable_request_signal` compatibility flag to the project (it's on by default for compatibility dates from 2026-11-17). It cancels the model call when an API caller disconnects before the answer is ready. The Ask page's streamed requests are cancelled either way.

Redeploy after changing any of these. Then remove the old `CORPUS_CRAWL_TOKEN` secret and `CRAWL_TUNNEL_URL` variable from the project: nothing in the site reads them now.

To check it:

```bash
curl -sS --fail-with-body -X POST https://corpus.lantern.io/api/ask \
  -H 'Content-Type: application/json' \
  -d '{"question": "How does the GFW detect fully encrypted traffic?"}' | jq -er 'if (.bundle.findings | length) > 0 and (.answer // "") != "" then .answer else error(.error // "no findings or no answer") end'
```

It prints an answer, or fails with the reason.

## Updating the bot

The cron-mode launchd agent self-updates: `deploy/run-crawl.sh` does
`git pull --ff-only` + `go build` before exec'ing the binary on every
firing. Code changes pushed to `main` land in the next Monday's run
automatically. If pull or build fails, the wrapper falls back to the
last-known-good binary so a broken commit doesn't take the bot down.

To force an immediate update + run (rather than waiting for the next
scheduled firing):

```bash
ssh afisk@mini 'launchctl start io.lantern.corpus-crawl'
```

The serve-mode agent does NOT self-update on its own (it's a long-
running process). Restart it to pick up new code:

```bash
ssh afisk@mini 'launchctl kickstart -k gui/$(id -u)/io.lantern.corpus-crawl-serve'
```

If you change either plist file (e.g., to tweak the schedule or the
launch arguments), the new plist itself has to be redeployed manually:

```bash
ssh afisk@mini
cd ~/code/circumvention-corpus && git pull
cp deploy/io.lantern.corpus-crawl.plist ~/Library/LaunchAgents/
launchctl unload ~/Library/LaunchAgents/io.lantern.corpus-crawl.plist
launchctl load   ~/Library/LaunchAgents/io.lantern.corpus-crawl.plist
```

## Logs

- Cron mode: `/tmp/corpus-crawl.{out,err}.log`
- Serve mode: `/tmp/corpus-crawl-serve.{out,err}.log`
- Connector LaunchAgent: `~/Library/Logs/corpus-cloudflared.log`

## Uninstall

```bash
launchctl unload ~/Library/LaunchAgents/io.lantern.corpus-crawl.plist
launchctl unload ~/Library/LaunchAgents/io.lantern.corpus-crawl-serve.plist
rm ~/Library/LaunchAgents/io.lantern.corpus-crawl*.plist
```

Stop the supervisor that runs this connector. For the dedicated LaunchAgent, run `launchctl bootout "gui/$(id -u)/io.lantern.corpus-cloudflared"`, then remove its plist from `~/Library/LaunchAgents/`. For a retained Homebrew service, run `brew services stop cloudflared`. If using another supervisor, stop and disable its named-tunnel job.

For permanent decommissioning, remove the `crawl.lantern.io` CNAME in the dashboard and delete the matching tunnel from the administrator workstation. Then remove its credentials JSON from the mini.
