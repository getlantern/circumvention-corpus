# Deploying the corpus-crawl bot

These artifacts deploy `cmd/corpus-crawl` on the Mac mini at `afisk@mini`. They handle two paths:

- **launchd cron** — runs `corpus-crawl run` every Monday at 10:00 local time
- **launchd serve + Cloudflare Tunnel** — keeps `corpus-crawl serve` listening on `127.0.0.1:8788`, exposed at `https://crawl.lantern.io/crawl` for on-demand triggers

The crawler runs on the mini (not GitHub Actions) so:
- the source IP is residential (arXiv / USENIX / NDSS routinely throttle datacenter IPs)
- `wick` is available for browser-grade HTML scraping of conference pages
- `claude -p` reuses your local Claude subscription instead of needing an API-key secret in CI
- the classifiers' `claude -p` calls get the hosted corpus MCP (`corpus.lantern.io/mcp`, read-only lookups) and nothing else; MCP servers registered with `claude mcp add` are ignored (see "What `/ask` and `/crawl` are allowed to do" below)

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

`crawl.lantern.io` reaches `corpus-crawl serve` through a **remotely managed** Cloudflare Tunnel. The mini holds exactly one Cloudflare credential: the tunnel's connector token. That token can only run a connector for this tunnel. It cannot edit DNS, create tunnels, or touch anything else in the account.

**Never run `cloudflared tunnel login` on the mini, and never put a `cert.pem` there.** The origin certificate that `tunnel login` writes contains an account-level API token. On a shared or exposed host it is a DNS-takeover credential. Locally managed tunnels (`config.yml` + credentials JSON) are not used either: everything except the token lives in the dashboard.

### 1. Retire the locally managed setup (migration only)

1. In the Cloudflare dashboard, revoke the API token that `cloudflared tunnel login` created (My Profile → API Tokens; it is named after the tunnel login). Deleting `cert.pem` alone does not invalidate copies of it.
2. On the mini, stop the old connector and remove its files:
   ```bash
   brew services stop cloudflared 2>/dev/null || true
   launchctl bootout "gui/$(id -u)/io.lantern.corpus-cloudflared" 2>/dev/null || true
   rm -f ~/.cloudflared/cert.pem
   ```
   Then remove the corpus tunnel's own files, and only those. Put its UUID (from the dashboard, or the `tunnel:` line in `config.yml`) in place of the placeholder. The snippet runs under bash whatever your shell is, and removes nothing unless it is given a well-formed UUID:
   ```bash
   bash -c '
   old=$1
   if [[ ! "$old" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
       echo "not a tunnel UUID; nothing removed" >&2; exit 1
   fi
   rm -f ~/.cloudflared/"$old".json
   if grep -Eq "^tunnel:[[:space:]]*$old[[:space:]]*$" ~/.cloudflared/config.yml 2>/dev/null; then
       rm -f ~/.cloudflared/config.yml
   fi
   ' _ "<old-tunnel-uuid>"
   ```
   Leave any other tunnel's credentials JSON and config alone.
3. Delete the old locally managed tunnel in the dashboard. That also disconnects any replica still running with its credentials.

### 2. Provision (dashboard, from an administrator's browser)

1. Zero Trust → Networks → Tunnels → **Create a tunnel** → Cloudflared, name `corpus-crawl`.
2. **Public hostname:** `crawl.lantern.io` → `HTTP` → `127.0.0.1:8788`. No other public hostnames, and no catch-all. If DNS still has a `crawl.lantern.io` CNAME pointing at the old tunnel's `<old-uuid>.cfargotunnel.com`, the dashboard refuses to add the hostname: edit that record to `<new-uuid>.cfargotunnel.com` (proxied), or delete it and add the hostname again.
3. Copy the connector token from the install command the dashboard shows (the long base64 string after `--token`). Don't paste it into chat, tickets or a shell command line.

**Rotation.** **Refresh token** stops new connections that use the old token, but connectors that are already up stay connected. If a token may have leaked, delete the tunnel and create a new one (steps 1.3 and 2), which drops every connector. Either way, reinstall the token as below and restart the connector.

### 3. Install the token on the mini

From the administrator workstation, with the token on the clipboard:

```bash
pbpaste | bash deploy/install-tunnel-token.sh <TUNNEL_UUID>
pbcopy < /dev/null
```

The script reads the token from stdin. It checks that the token is a connector token for that tunnel UUID, with a 32-byte secret, and not an API token. It refuses to continue while `~/.cloudflared/cert.pem` exists on the mini. Then it writes `~/.cloudflared/corpus-crawl.token` (mode 600) over SSH, without agent forwarding. cloudflared reads the file only at startup, so restart the connector afterwards (step 4).

### 4. Install the fixed binaries and run the connector on the mini

Both `corpus-crawl` and `corpus-findings` shell out to `claude -p`. Restarting the serve agent does not rebuild either one, so build both from `main` after the fix is merged (the scheduled updater in `run-crawl.sh` always returns to `main` and reinstalls from it, so a revision that is not on `main` would be rolled back) and check that the installed binaries match it before any traffic is allowed in.

Everything up to starting the connector runs as one bash script that stops at
the first failure. `deploy/install-fixed-binaries.sh` builds both binaries from
`origin/main` into a temporary directory, checks their embedded revision, and
only then replaces the installed ones, so a failed step never rotates the
bearer or starts a service on an old binary:

```bash
cd ~/code/circumvention-corpus
bash -euo pipefail <<'DEPLOY'
# The installer itself arrives with the fix, so bring main up to date first.
git fetch origin
git checkout main
git merge --ff-only origin/main
bash deploy/install-fixed-binaries.sh

# New application bearer. The old one may have been exposed; replace it
# here and in the Pages secret (see "Wiring up corpus.lantern.io/ask").
mkdir -p ~/.config/lantern
# Written to a new file and renamed, so an older copy's looser mode doesn't
# carry over.
(umask 077; openssl rand -hex 24 > ~/.config/lantern/corpus-crawl-token.new)
mv -f ~/.config/lantern/corpus-crawl-token.new ~/.config/lantern/corpus-crawl-token
TOKEN_FILE="$HOME/.config/lantern/corpus-crawl-token" bash deploy/install-launchd.sh serve
launchctl kickstart -k "gui/$(id -u)/io.lantern.corpus-crawl-serve"
sleep 2
curl -fsS http://127.0.0.1:8788/healthz

# Connector: `cloudflared tunnel run --token-file`, nothing else.
mkdir -p ~/Library/Logs ~/Library/LaunchAgents
cp deploy/io.lantern.corpus-cloudflared.plist ~/Library/LaunchAgents/
launchctl bootout "gui/$(id -u)/io.lantern.corpus-cloudflared" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.lantern.corpus-cloudflared.plist
echo "deployed"
DEPLOY
```

Then check it from outside:

```bash
# Test
TOKEN=$(cat ~/.config/lantern/corpus-crawl-token)
curl https://crawl.lantern.io/healthz                       # "ok"
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://crawl.lantern.io/ask   # 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer <old bearer>" \
     https://crawl.lantern.io/ask                            # 401
curl -X POST -H "Authorization: Bearer $TOKEN" \
     "https://crawl.lantern.io/crawl?max=3&dry_run=1"
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"question":"What does the literature say about active probing?"}' \
     https://crawl.lantern.io/ask
```

`--token-file` is the same credential as `--token`, but it keeps the token out of `ps` output. In the dashboard, the tunnel should show exactly one connector, from the mini.

### What `/ask` and `/crawl` are allowed to do

Both endpoints require the bearer token, compared in constant time, on every path including the SSE stream. The `claude -p` subprocesses behind them run with:

- `--tools ""` and `--disallowedTools Bash,Read,Write,Edit,WebFetch,…`: no shell, file or web tools.
- `--strict-mcp-config`: no MCP servers from `~/.claude.json`. `/ask` gets none at all. The crawl and findings classifiers get only the read-only corpus MCP tools (`search_papers`, `get_paper`, `list_taxonomy`, `find_related`).
- `--permission-mode dontAsk` and `--setting-sources ""`: nothing outside the allow list is approved, and no user, project or local settings (or the hooks and plugins they enable) load. Managed settings (`/Library/Application Support/ClaudeCode/managed-settings.json`) still apply; the mini has none, and must not get any with hooks.
- A minimal environment (`HOME`, `USER`, `PATH`, locale) and an empty temporary working directory. The bearer token, Vault and GitHub tokens are not visible to the model.

The `/ask` question is capped at 500 characters, stripped of control characters, and fenced in the prompt as untrusted data. `internal/claudecli` holds these flags. Its tests and `cmd/corpus-crawl/serve_test.go` fail if a shell tool or `bypassPermissions` comes back.

## Wiring up corpus.lantern.io/ask

The GitHub Pages deployment has a separate credential. Use an account-owned Cloudflare API token with **Cloudflare Pages: Edit** on the account that owns `circumvention-corpus`. Store it in the repository's Actions secret `CLOUDFLARE_API_TOKEN`; set `CLOUDFLARE_ACCOUNT_ID` to that account. The project name in the workflow selects the deployment target; the token can deploy to other Pages projects in that account. When replacing a broader token, verify a deployment with the replacement before revoking the old token.

The web ask form lives at `corpus.lantern.io/ask/` and POSTs to
`/api/ask` (a Cloudflare Pages Function in `functions/api/ask.ts`).
That function holds the same Bearer token as a Pages env secret and
forwards to `crawl.lantern.io/ask`.

In the Cloudflare dashboard for the `circumvention-corpus` Pages
project:

1. Settings → Environment variables → Production → add
   `CORPUS_CRAWL_TOKEN` = the same token you generated on the mini.
   (Mark it as encrypted.)
2. Workers & Pages → KV → create a namespace
   `circumvention-corpus-ask-ratelimit`, then bind it to the Pages
   project as `ASK_RATELIMIT`. Required: without it the function
   returns 503. Each IP gets 6 requests/hour.
3. Redeploy with the binding and token but without `ASK_PUBLIC_ENABLED`
   (Pages reads variables and bindings only at deploy time): run the
   deploy workflow (Actions → deploy → Run workflow). Check that
   `POST /api/ask` returns 503.
4. Only after the mini runs a `corpus-crawl` built with the locked-down
   `claude -p` invocation described above, add `ASK_PUBLIC_ENABLED` =
   `1` and run the deploy workflow again. Then check that `/api/ask`
   answers. This function holds the bearer token, so turning it on
   makes `/ask` reachable by anyone (rate limited).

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

Stop the connector with `launchctl bootout "gui/$(id -u)/io.lantern.corpus-cloudflared"`, then remove its plist from `~/Library/LaunchAgents/` and delete `~/.cloudflared/corpus-crawl.token`.

For permanent decommissioning, delete the `corpus-crawl` tunnel and its public hostname in the dashboard. That invalidates the token.
