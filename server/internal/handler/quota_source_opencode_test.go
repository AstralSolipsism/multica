package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/quotasource"
)

func TestCredentialHintUsesSecretTail(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{name: "long key", raw: "sk-1234567890abcdef", want: "cdef"},
		{name: "short key never hinted", raw: "short", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := credentialHint(tc.raw); got != tc.want {
				t.Fatalf("credentialHint(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

// A legacy envelope's JSON tail must never become the displayed mask: the
// hint comes from the real secret inside.
func TestOpenCodeEnvelopeHintDoesNotMaskEnvelopeJSON(t *testing.T) {
	envelope := `{"v":1,"mode":"go","secret":"zen-key-abcdef"}`
	secret := quotasource.ParseOpenCodeCredential(envelope).Secret
	if secret != "zen-key-abcdef" {
		t.Fatalf("secret = %q", secret)
	}
	if got := credentialHint(secret); got != "cdef" {
		t.Fatalf("hint from unsealed secret = %q, want cdef", got)
	}
}
