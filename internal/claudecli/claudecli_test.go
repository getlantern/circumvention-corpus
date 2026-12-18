package claudecli

import (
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
