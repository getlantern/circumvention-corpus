// Package claudecli builds locked-down `claude -p` invocations.
//
// Every caller in this repo feeds `claude -p` text it does not control:
// a visitor's /ask question, arXiv abstracts, net4people issue bodies,
// paper PDFs. Any of it can carry a prompt injection, so the model must
// never get a tool that runs code, reads local files, or reaches an
// arbitrary URL, and the process must not inherit secrets from the
// environment.
package claudecli

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

// DeniedTools is passed to --disallowedTools as a second layer behind
// --tools "". It covers every built-in that can execute code, touch the
// filesystem, fetch a URL, or spawn another agent.
var DeniedTools = []string{
	"Bash",
	"BashOutput",
	"KillShell",
	"Read",
	"Write",
	"Edit",
	"MultiEdit",
	"NotebookEdit",
	"Glob",
	"Grep",
	"LS",
	"WebFetch",
	"WebSearch",
	"Task",
	"Agent",
	"Skill",
	"SlashCommand",
	"mcp__wick",
}

// CorpusMCPEndpoint is the public, read-only corpus MCP server.
const CorpusMCPEndpoint = "https://corpus.lantern.io/mcp"

// CorpusMCPTools are the read-only corpus lookups callers may allow.
var CorpusMCPTools = []string{
	"mcp__circumvention-corpus__search_papers",
	"mcp__circumvention-corpus__get_paper",
	"mcp__circumvention-corpus__list_taxonomy",
	"mcp__circumvention-corpus__find_related",
}

// Options selects what a single invocation may do beyond answering.
type Options struct {
	Model        string
	OutputFormat string
	MaxTurns     int
	SystemPrompt string
	// CorpusMCP exposes only the read-only corpus MCP tools. User-level
	// MCP servers from ~/.claude.json are never loaded.
	CorpusMCP bool
}

// Args returns the flag list for `claude -p`. The prompt itself goes on
// stdin so it never appears in argv.
func Args(o Options) []string {
	maxTurns := o.MaxTurns
	if maxTurns <= 0 {
		maxTurns = 1
	}
	args := []string{
		"-p",
		"--tools", "",
		"--disallowedTools", strings.Join(DeniedTools, ","),
		"--permission-mode", "dontAsk",
		"--setting-sources", "",
		"--strict-mcp-config",
		"--disable-slash-commands",
		"--no-session-persistence",
		"--max-turns", strconv.Itoa(maxTurns),
	}
	if o.CorpusMCP {
		cfg, _ := json.Marshal(map[string]any{
			"mcpServers": map[string]any{
				"circumvention-corpus": map[string]string{
					"type": "http",
					"url":  CorpusMCPEndpoint,
				},
			},
		})
		args = append(args,
			"--mcp-config", string(cfg),
			"--allowedTools", strings.Join(CorpusMCPTools, ","),
		)
	}
	if o.Model != "" {
		args = append(args, "--model", o.Model)
	}
	if o.OutputFormat != "" {
		args = append(args, "--output-format", o.OutputFormat)
	}
	if o.SystemPrompt != "" {
		args = append(args, "--system-prompt", o.SystemPrompt)
	}
	return args
}

// envAllowlist names the only variables passed to the subprocess. None
// of them carry credentials; claude reads its login from the keychain.
var envAllowlist = []string{"HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TERM"}

const safePath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

// Env returns a minimal environment built from the allowlist, so tokens
// such as CORPUS_CRAWL_TOKEN, GH_TOKEN or VAULT_TOKEN never reach claude.
func Env() []string {
	return envFrom(os.Getenv)
}

func envFrom(getenv func(string) string) []string {
	env := []string{"PATH=" + safePath}
	for _, k := range envAllowlist {
		if v := getenv(k); v != "" {
			env = append(env, k+"="+v)
		}
	}
	return env
}

// TempDir creates an empty working directory so claude loads no
// project CLAUDE.md, settings, or files from the corpus checkout.
func TempDir() (string, func(), error) {
	dir, err := os.MkdirTemp("", "claude-ask-")
	if err != nil {
		return "", func() {}, err
	}
	return dir, func() { _ = os.RemoveAll(dir) }, nil
}

// Locate returns the claude binary from well-known install paths.
func Locate(lookPath func(string) (string, error)) string {
	home, _ := os.UserHomeDir()
	for _, p := range []string{
		"/opt/homebrew/bin/claude",
		"/usr/local/bin/claude",
		filepath.Join(home, ".claude", "local", "claude"),
	} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	if lookPath != nil {
		if p, err := lookPath("claude"); err == nil {
			return p
		}
	}
	return ""
}

// Command builds a locked-down claude subprocess: flags from Args, the
// prompt on stdin, a minimal environment, and an empty working
// directory. Call cleanup after the command finishes.
func Command(ctx context.Context, bin string, o Options, prompt string) (*exec.Cmd, func(), error) {
	dir, cleanup, err := TempDir()
	if err != nil {
		return nil, cleanup, err
	}
	cmd := exec.CommandContext(ctx, bin, Args(o)...)
	cmd.Dir = dir
	cmd.Env = Env()
	cmd.Stdin = strings.NewReader(prompt)
	return cmd, cleanup, nil
}
