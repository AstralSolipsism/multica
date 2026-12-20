package auth

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"net/url"
	"testing"
	"time"
)

// withSignedURLKeyEnv configures the env-built signer with a throwaway key and
// no cookie domain, the shape of a deployment that signs URLs only.
func withSignedURLKeyEnv(t *testing.T) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})
	t.Setenv("CLOUDFRONT_KEY_PAIR_ID", "KTEST")
	t.Setenv("CLOUDFRONT_DOMAIN", "static.example.test")
	t.Setenv("CLOUDFRONT_PRIVATE_KEY_SECRET", "")
	t.Setenv("CLOUDFRONT_PRIVATE_KEY", base64.StdEncoding.EncodeToString(pemBytes))
	t.Setenv("COOKIE_DOMAIN", "")
	t.Setenv("ATTACHMENT_EDGE_STATE_FILE", "")
}

// COOKIE_DOMAIN is what scopes the session cookies as well as the signed ones,
// so a deployment may only drop it when it signs URLs and nothing else — the
// attachment edge. Everywhere else the upstream requirement stands.
func TestNewCloudFrontSignerFromEnv_CookieDomainOptionalOnlyForAttachmentEdge(t *testing.T) {
	withSignedURLKeyEnv(t)
	if signer := NewCloudFrontSignerFromEnv(); signer != nil {
		t.Fatal("signer built without COOKIE_DOMAIN while the attachment edge is off")
	}
	// Blank counts as off, the same way the attachment edge itself reads it.
	t.Setenv("ATTACHMENT_EDGE_STATE_FILE", "  ")
	if signer := NewCloudFrontSignerFromEnv(); signer != nil {
		t.Fatal("signer built without COOKIE_DOMAIN for a blank ATTACHMENT_EDGE_STATE_FILE")
	}

	t.Setenv("ATTACHMENT_EDGE_STATE_FILE", "/run/edge/state")
	signer := NewCloudFrontSignerFromEnv()
	if signer == nil {
		t.Fatal("attachment edge deployment failed to build a signer without COOKIE_DOMAIN")
	}
	if cookies := signer.SignedCookies(time.Now().Add(time.Hour)); cookies != nil {
		t.Fatalf("SignedCookies = %v, want nil without a cookie domain", cookies)
	}
	signed, err := url.Parse(signer.SignedURL("https://static.example.test/a.png", time.Now().Add(time.Hour)))
	if err != nil || signed.Query().Get("Key-Pair-Id") != "KTEST" || signed.Query().Get("Signature") == "" {
		t.Fatalf("SignedURL = %v, want a signed URL (err = %v)", signed, err)
	}

	// A cookie domain given anyway keeps issuing cookies: the guard keys on the
	// signer's own configuration, not on the edge switch.
	t.Setenv("COOKIE_DOMAIN", ".example.test")
	if cookies := NewCloudFrontSignerFromEnv().SignedCookies(time.Now().Add(time.Hour)); len(cookies) != 3 {
		t.Fatalf("SignedCookies returned %d cookies, want the three signed ones", len(cookies))
	}
}
