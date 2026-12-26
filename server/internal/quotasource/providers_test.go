package quotasource

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// ---------------------------------------------------------------------------
// DeepSeek driver.
// ---------------------------------------------------------------------------

func TestDeepSeekDriverFetchParsesStringAmounts(t *testing.T) {
	var gotAuth string
	snap, err := fetchWith(t, DeepSeekDriver{}, func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"is_available":true,"balance_infos":[` +
			`{"currency":"CNY","total_balance":"48.50","granted_balance":"0.00","topped_up_balance":"48.50"},` +
			`{"currency":"USD","total_balance":12.75}]}`))
	}, "sk-ds-key-123456")
	if err != nil {
		t.Fatalf("fetch: %v", err)
	}
	if gotAuth != "Bearer sk-ds-key-123456" {
		t.Fatalf("auth = %q (Bearer expected)", gotAuth)
	}
	if snap.Provider != "deepseek" || snap.Status != protocol.PlanQuotaStatusOK {
		t.Fatalf("provider/status = %s/%s", snap.Provider, snap.Status)
	}
	if snap.Available == nil || !*snap.Available {
		t.Fatalf("available = %v, want true", snap.Available)
	}
	if len(snap.Balances) != 2 {
		t.Fatalf("balances = %+v", snap.Balances)
	}
	cny := snap.Balances[0]
	if cny.Currency != "CNY" || cny.TotalBalance == nil || *cny.TotalBalance != 48.5 {
		t.Fatalf("CNY balance = %+v", cny)
	}
	if cny.ToppedUpBalance == nil || *cny.ToppedUpBalance != 48.5 || cny.GrantedBalance == nil || *cny.GrantedBalance != 0 {
		t.Fatalf("CNY breakdown = %+v", cny)
	}
	usd := snap.Balances[1]
	if usd.TotalBalance == nil || *usd.TotalBalance != 12.75 {
		t.Fatalf("USD numeric balance = %+v", usd)
	}
	if len(snap.Windows) != 0 {
		t.Fatalf("deepseek snapshot must not fabricate windows: %+v", snap.Windows)
	}
}

func TestDeepSeekDriverUnavailableFlagLimits(t *testing.T) {
	snap, err := fetchWith(t, DeepSeekDriver{}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"is_available":false,"balance_infos":[{"currency":"CNY","total_balance":"10.00"}]}`))
	}, "k")
	if err != nil {
		t.Fatalf("fetch: %v", err)
	}
	if snap.Status != protocol.PlanQuotaStatusLimited {
		t.Fatalf("status = %s, want limited", snap.Status)
	}
}

func TestDeepSeekDriverDrainedBalanceLimits(t *testing.T) {
	// Negative and zero primary balances both mean "cannot spend".
	for _, total := range []string{"-2.50", "0.00"} {
		snap, err := fetchWith(t, DeepSeekDriver{}, func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"` + total + `"}` + `]}`))
		}, "k")
		if err != nil {
			t.Fatalf("fetch(%s): %v", total, err)
		}
		if snap.Status != protocol.PlanQuotaStatusLimited || snap.Available == nil || *snap.Available {
			t.Fatalf("drained balance %s must be limited/unavailable: %+v", total, snap)
		}
	}
}

func TestDeepSeekDriverNoBalancesIsUnexpected(t *testing.T) {
	_, err := fetchWith(t, DeepSeekDriver{}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"is_available":true,"balance_infos":[]}`))
	}, "k")
	if err == nil || ClassifyError(err) != "unexpected_response" {
		t.Fatalf("expected unexpected_response, got %v", err)
	}
}

func TestDeepSeekDriverInvalidCredential(t *testing.T) {
	_, err := fetchWith(t, DeepSeekDriver{}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}, "bad")
	if err == nil || ClassifyError(err) != "invalid_credential" {
		t.Fatalf("expected invalid_credential, got %v", err)
	}
}

// ---------------------------------------------------------------------------
// OpenCode driver.
// ---------------------------------------------------------------------------

// The official console usage payload (anomalyco/opencode zen/go/v1/usage.ts):
// status / percent / resetsAt per window.
const openCodeUsageBody = `{"usage":{` +
	`"rolling":{"status":"ok","percent":30,"resetsAt":"2026-11-15T12:00:00Z"},` +
	`"weekly":{"status":"ok","percent":20,"resetsAt":"2026-11-22T12:00:00Z"},` +
	`"monthly":{"status":"rate-limited","percent":100,"resetsAt":"2026-11-30T12:00:00Z"}` +
	`}}`

func TestOpenCodeDriverUsageWindows(t *testing.T) {
	var gotPath, gotAuth string
	snap, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth = r.URL.Path, r.Header.Get("Authorization")
		_, _ = w.Write([]byte(openCodeUsageBody))
	}, "oc-key-123456")
	if err != nil {
		t.Fatalf("fetch: %v", err)
	}
	if gotPath != "/zen/go/v1/usage" || gotAuth != "Bearer oc-key-123456" {
		t.Fatalf("request = %s %q", gotPath, gotAuth)
	}
	if snap.Provider != "opencode" || snap.Status != protocol.PlanQuotaStatusLimited {
		t.Fatalf("provider/status = %s/%s (monthly is rate-limited)", snap.Provider, snap.Status)
	}
	if m, used, ok := window(snap, "opencode_5h"); !ok || m != 300 || used != 30 {
		t.Errorf("rolling window: minutes=%d used=%v ok=%v", m, used, ok)
	}
	if m, used, ok := window(snap, "opencode_7d"); !ok || m != 10080 || used != 20 {
		t.Errorf("weekly window: minutes=%d used=%v ok=%v", m, used, ok)
	}
	if _, _, ok := window(snap, "opencode_30d"); !ok {
		t.Error("monthly window missing")
	}
	if snap.Windows[0].ResetsAt == nil || *snap.Windows[0].ResetsAt != 1_794_744_000 {
		t.Errorf("rolling window reset = %v, want 2026-11-15T12:00:00Z", snap.Windows[0].ResetsAt)
	}
}

// A Go-subscription window reporting status "rate-limited" flips the snapshot
// to limited even below 100 percent.
func TestOpenCodeDriverUsageRateLimitedStatus(t *testing.T) {
	snap, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"usage":{"rolling":{"status":"rate-limited","percent":87,"resetsAt":"2026-11-15T13:00:00Z"}}}`))
	}, "k")
	if err != nil {
		t.Fatalf("fetch: %v", err)
	}
	if snap.Status != protocol.PlanQuotaStatusLimited {
		t.Fatalf("status = %s, want limited on rate-limited window", snap.Status)
	}
}

// The key is only ever sent to the usage endpoint: a 404 (no Go
// subscription on this key) is an invalid credential, never a probe of some
// other endpoint with the key attached.
func TestOpenCodeDriver404IsInvalidCredentialWithoutFallback(t *testing.T) {
	var requests []string
	_, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		requests = append(requests, r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}, "oc-key-123456")
	if err == nil || ClassifyError(err) != "invalid_credential" {
		t.Fatalf("err = %v, want invalid_credential", err)
	}
	if len(requests) != 1 || requests[0] != "GET /zen/go/v1/usage" {
		t.Fatalf("requests = %v, want only the usage call", requests)
	}
}

// The official "valid key, no Go subscription" answer (403 EntitlementError)
// is an invalid credential for this source, with no second endpoint called.
func TestOpenCodeDriverEntitlementIsInvalidCredentialWithoutFallback(t *testing.T) {
	var requests []string
	_, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		requests = append(requests, r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}`))
	}, "oc-key-123456")
	if err == nil || ClassifyError(err) != "invalid_credential" {
		t.Fatalf("err = %v, want invalid_credential", err)
	}
	if len(requests) != 1 || requests[0] != "GET /zen/go/v1/usage" {
		t.Fatalf("requests = %v, want only the usage call", requests)
	}
}

func TestOpenCodeDriverUsageInvalidCredential(t *testing.T) {
	_, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}, "bad")
	if err == nil || ClassifyError(err) != "invalid_credential" {
		t.Fatalf("expected invalid_credential, got %v", err)
	}
}

func TestOpenCodeDriverUsageRateLimited(t *testing.T) {
	_, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}, "k")
	if err == nil || ClassifyError(err) != "rate_limited" {
		t.Fatalf("expected rate_limited, got %v", err)
	}
}

func TestOpenCodeDriverUsageServerErrIsProviderError(t *testing.T) {
	_, err := fetchWith(t, OpenCodeDriver{}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}, "k")
	if err == nil || ClassifyError(err) != "provider_error" {
		t.Fatalf("expected provider_error, got %v", err)
	}
	if !strings.Contains(err.Error(), "http 500") {
		t.Fatalf("err = %v, want the status in the message", err)
	}
}

// ---------------------------------------------------------------------------
// Driver metadata + SSRF allowlists.
// ---------------------------------------------------------------------------

func TestNewDriverMetadata(t *testing.T) {
	if (DeepSeekDriver{}).DefaultBaseURL() != "https://api.deepseek.com" {
		t.Fatal("deepseek default base url")
	}
	if (OpenCodeDriver{}).DefaultBaseURL() != "https://opencode.ai" {
		t.Fatal("opencode default base url")
	}
}

func TestValidateBaseURLNewKindAllowlists(t *testing.T) {
	ok := []struct {
		driver Driver
		url    string
	}{
		{DeepSeekDriver{}, "https://api.deepseek.com"},
		{OpenCodeDriver{}, "https://opencode.ai"},
		{OpenCodeDriver{}, "https://www.opencode.ai"},
	}
	for _, tc := range ok {
		if _, err := ValidateBaseURL(context.Background(), tc.driver, tc.url, stubResolver{}); err != nil {
			t.Errorf("ValidateBaseURL(%s, %s): %v", tc.driver.Kind(), tc.url, err)
		}
	}
	bad := []struct {
		driver Driver
		url    string
	}{
		{DeepSeekDriver{}, "https://evil.example.com"},
		{OpenCodeDriver{}, "https://api.deepseek.com"},
	}
	for _, tc := range bad {
		if _, err := ValidateBaseURL(context.Background(), tc.driver, tc.url, stubResolver{}); err == nil {
			t.Errorf("ValidateBaseURL(%s, %s) must be rejected", tc.driver.Kind(), tc.url)
		}
	}
}
