package claudecli

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestArgsDenyAllBuiltinTools(t *testing.T) {
	for _, o := range []Options{{}, {CorpusMCP: true, Model: "m", OutputFormat: "json", MaxTurns: 5}} {
		args := Args(o)
		i := slices.Index(args, "--tools")
		if i < 0 || args[i+1] != "" {
			t.Fatalf(`want --tools "": %q`, args)
		}
		j := slices.Index(args, "--disallowedTools")
		if j < 0 || !slices.Contains(strings.Split(args[j+1], ","), "Bash") {
			t.Fatalf("want Bash disallowed: %q", args)
		}
		if slices.Contains(args, "bypassPermissions") || slices.Contains(args, "--dangerously-skip-permissions") {
			t.Fatalf("permissions bypassed: %q", args)
		}
		if !slices.Contains(args, "--strict-mcp-config") {
			t.Fatalf("user MCP servers not excluded: %q", args)
		}
		if k := slices.Index(args, "--allowedTools"); k >= 0 {
			for _, tool := range strings.Split(args[k+1], ",") {
				if !slices.Contains(CorpusMCPTools, tool) {
					t.Fatalf("unexpected allowed tool %q", tool)
				}
			}
		}
	}
}

func TestEnvDropsSecrets(t *testing.T) {
	src := map[string]string{
		"HOME":               "/Users/x",
		"CORPUS_CRAWL_TOKEN": "t",
		"GH_TOKEN":           "t",
		"VAULT_TOKEN":        "t",
		"ANTHROPIC_API_KEY":  "t",
		"PATH":               "/evil",
	}
	env := envFrom(func(k string) string { return src[k] })
	for _, kv := range env {
		if strings.HasSuffix(kv, "=t") || kv == "PATH=/evil" {
			t.Fatalf("leaked %s", kv)
		}
	}
	if !slices.Contains(env, "HOME=/Users/x") {
		t.Fatalf("HOME missing: %q", env)
	}
}

func flagValue(t *testing.T, args []string, flag string) string {
	t.Helper()
	i := slices.Index(args, flag)
	if i < 0 || i+1 >= len(args) {
		t.Fatalf("missing %s: %q", flag, args)
	}
	return args[i+1]
}

func TestArgsExactIsolationFlags(t *testing.T) {
	for _, o := range []Options{{SystemPrompt: "sys"}, {CorpusMCP: true}} {
		args := Args(o)
		if args[0] != "-p" {
			t.Fatalf("args[0] = %q", args[0])
		}
		for flag, want := range map[string]string{
			"--tools":           "",
			"--permission-mode": "dontAsk",
			"--setting-sources": "",
		} {
			if got := flagValue(t, args, flag); got != want {
				t.Errorf("%s = %q, want %q", flag, got, want)
			}
		}
		for _, f := range []string{"--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"} {
			if !slices.Contains(args, f) {
				t.Errorf("missing %s", f)
			}
		}
		if o.SystemPrompt != "" && flagValue(t, args, "--system-prompt") != o.SystemPrompt {
			t.Errorf("system prompt not passed")
		}
	}
}

func TestArgsMCPManifest(t *testing.T) {
	if slices.Contains(Args(Options{}), "--mcp-config") || slices.Contains(Args(Options{}), "--allowedTools") {
		t.Fatal("no-MCP mode loads MCP config or allows tools")
	}
	args := Args(Options{CorpusMCP: true})
	var cfg struct {
		MCPServers map[string]struct {
			Type string `json:"type"`
			URL  string `json:"url"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal([]byte(flagValue(t, args, "--mcp-config")), &cfg); err != nil {
		t.Fatal(err)
	}
	srv, ok := cfg.MCPServers["circumvention-corpus"]
	if len(cfg.MCPServers) != 1 || !ok || srv.Type != "http" || srv.URL != CorpusMCPEndpoint {
		t.Fatalf("unexpected MCP manifest: %+v", cfg)
	}
	if got := flagValue(t, args, "--allowedTools"); got != strings.Join(CorpusMCPTools, ",") {
		t.Fatalf("allowedTools = %q", got)
	}
}
