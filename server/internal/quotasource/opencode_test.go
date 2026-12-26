package quotasource

import (
	"net/http"
	"strings"
	"testing"
)

// Stored opencode credentials read back in every legacy shape; only an
// envelope naming the retired pay-as-you-go mode does not read as Go mode.
func TestOpenCodeCredentialLegacyShapes(t *testing.T) {
	payg := ParseOpenCodeCredential(`{"v":1,"mode":"payg","workspace_id":"wrk_abc","secret":"cookie-value"}`)
	if payg.Mode != OpenCodeModePayAsYouGo || payg.Secret != "cookie-value" {
		t.Fatalf("pay-as-you-go envelope = %+v", payg)
	}
	goEnv := ParseOpenCodeCredential(`{"v":1,"mode":"go","secret":"zen-key"}`)
	if goEnv.Mode != OpenCodeModeGo || goEnv.Secret != "zen-key" {
		t.Fatalf("go envelope = %+v", goEnv)
	}
	// An envelope naming an unknown mode defaults to Go, as does the bare
	// legacy Zen key.
	unknown := ParseOpenCodeCredential(`{"v":1,"mode":"whatever","secret":"zen-key"}`)
	if unknown.Mode != OpenCodeModeGo {
		t.Fatalf("unknown envelope mode = %+v", unknown)
	}
	legacy := ParseOpenCodeCredential("sk-legacy-zen-key")
	if legacy.Mode != OpenCodeModeGo || legacy.Secret != "sk-legacy-zen-key" {
		t.Fatalf("legacy credential = %+v", legacy)
	}
}

// The driver sends only the secret from the stored credential — a legacy
// envelope never leaks its JSON into the Authorization header.
func TestOpenCodeDriverUsesEnvelopeSecret(t *testing.T) {
	var gotAuth string
	_, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusUnauthorized)
	}, `{"v":1,"mode":"go","secret":"sk-zen-key"}`)
	if err == nil || ClassifyError(err) != "invalid_credential" {
		t.Fatalf("err = %v, want invalid_credential", err)
	}
	if gotAuth != "Bearer sk-zen-key" {
		t.Fatalf("auth = %q", gotAuth)
	}
}

func TestDefaultName(t *testing.T) {
	cases := map[string]string{
		"glm":       "GLM",
		"zenmux":    "ZenMux",
		"deepseek":  "DeepSeek",
		"opencode":  "OpenCode",
		"retired":   "Subscription",
		"whatever!": "Subscription",
	}
	for kind, want := range cases {
		if got := DefaultName(kind); got != want {
			t.Errorf("DefaultName(%q) = %q, want %q", kind, got, want)
		}
	}
}

// A Go usage answer without any recognizable window is an unreadable
// response, not a silent empty snapshot.
func TestOpenCodeDriverEmptyUsageIsUnexpected(t *testing.T) {
	_, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"usage":{}}`))
	}, "oc-key-123456")
	if err == nil || ClassifyError(err) != "unexpected_response" {
		t.Fatalf("err = %v, want unexpected_response", err)
	}
	if !strings.Contains(err.Error(), "no usage windows") {
		t.Fatalf("err = %v, want the no-windows reason", err)
	}
}
