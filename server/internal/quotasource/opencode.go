package quotasource

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// ---------------------------------------------------------------------------
// OpenCode account driver.
// ---------------------------------------------------------------------------

// Stored opencode credential shapes. Rows written while the kind also had a
// pay-as-you-go console mode (OL-1369) carry a sealed envelope naming their
// mode; older rows store the bare Zen API key. Both are read. New rows store
// the bare key: the Go usage API is the only query mode left (OL-1922).
const (
	// OpenCodeModeGo reads the Go subscription's usage windows.
	OpenCodeModeGo = "go"
	// OpenCodeModePayAsYouGo is the retired console-Cookie mode. Nothing
	// collects or writes it anymore; a stored envelope naming it marks a row
	// this build can no longer observe.
	OpenCodeModePayAsYouGo = "payg"
)

// OpenCodeCredential is the sealed payload of a legacy opencode quota source.
type OpenCodeCredential struct {
	Version int    `json:"v"`
	Mode    string `json:"mode,omitempty"`
	Secret  string `json:"secret"`
}

// ParseOpenCodeCredential decodes a stored credential: an envelope names its
// mode (anything but the retired pay-as-you-go mode reads as Go), and
// anything else is a legacy bare Zen API key in Go mode.
func ParseOpenCodeCredential(raw string) OpenCodeCredential {
	var cred OpenCodeCredential
	if err := json.Unmarshal([]byte(raw), &cred); err == nil && cred.Version == 1 && cred.Secret != "" {
		if cred.Mode != OpenCodeModePayAsYouGo {
			cred.Mode = OpenCodeModeGo
		}
		return cred
	}
	return OpenCodeCredential{Version: 1, Mode: OpenCodeModeGo, Secret: raw}
}

// OpenCodeDriver collects an OpenCode account's Go subscription usage with
// its Zen API key: GET {base}/zen/go/v1/usage answers rolling / weekly /
// monthly windows in the official console shape (status / percent /
// resetsAt — see anomalyco/opencode packages/console/.../zen/go/v1/usage.ts).
type OpenCodeDriver struct{}

func (OpenCodeDriver) Kind() string           { return "opencode" }
func (OpenCodeDriver) DefaultBaseURL() string { return "https://opencode.ai" }
func (OpenCodeDriver) AllowedHosts() []string {
	return []string{"opencode.ai", "www.opencode.ai"}
}

// The official usage window status for an exhausted window.
const openCodeStatusRateLimited = "rate-limited"

// openCodeUsageWindow is the official usage window shape: used percent,
// reset deadline, and the provider's own rate-limit verdict. Every numeric
// field is a pointer so a real 0 stays distinct from "not reported".
type openCodeUsageWindow struct {
	Status   string   `json:"status"`   // ok | rate-limited
	Percent  *float64 `json:"percent"`  // used percent (0-100)
	ResetsAt string   `json:"resetsAt"` // ISO 8601
}

type openCodeUsageResponse struct {
	Usage struct {
		Rolling *openCodeUsageWindow `json:"rolling"`
		Weekly  *openCodeUsageWindow `json:"weekly"`
		Monthly *openCodeUsageWindow `json:"monthly"`
	} `json:"usage"`
}

func (d OpenCodeDriver) Fetch(ctx context.Context, client *http.Client, baseURL, credential string, now time.Time) (*protocol.QuotaSourceSnapshot, error) {
	return fetchGoUsage(ctx, client, baseURL, ParseOpenCodeCredential(credential).Secret, now)
}

// fetchGoUsage reads the Go subscription's usage windows. A 4xx (401, a 403
// EntitlementError or a 404 from a key without a Go subscription) means this
// key cannot read the usage API, which the owner can only fix by replacing
// it: it reports as an invalid credential rather than sending the key to
// any other endpoint.
func fetchGoUsage(ctx context.Context, client *http.Client, baseURL, credential string, now time.Time) (*protocol.QuotaSourceSnapshot, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/zen/go/v1/usage", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+credential)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusTooManyRequests:
		return nil, &ProbeError{Code: "rate_limited", Status: resp.StatusCode}
	case resp.StatusCode >= 500:
		return nil, &ProbeError{Code: "provider_error", Status: resp.StatusCode}
	default:
		return nil, &ProbeError{Code: "invalid_credential", Status: resp.StatusCode}
	}
	var raw openCodeUsageResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&raw); err != nil {
		return nil, &ProbeError{Code: "unexpected_response", Err: err}
	}
	snap := openCodeUsageSnapshot(&raw, now)
	if snap == nil {
		return nil, &ProbeError{Code: "unexpected_response", Err: errors.New("response carried no usage windows")}
	}
	return snap, nil
}

// openCodeUsageSnapshot normalizes the official usage payload; nil when it
// carries no recognizable window.
func openCodeUsageSnapshot(raw *openCodeUsageResponse, now time.Time) *protocol.QuotaSourceSnapshot {
	snap := &protocol.QuotaSourceSnapshot{}
	snap.Provider = "opencode"
	snap.Status = protocol.PlanQuotaStatusOK
	snap.ObservedAt = now.Unix()
	snap.Source = protocol.PlanQuotaSourceSubscription
	limited := false
	appendWindow := func(name string, minutes int64, w *openCodeUsageWindow) {
		if w == nil {
			return
		}
		window := protocol.RuntimePlanQuotaWindow{Name: name, Group: "opencode"}
		m := minutes
		window.WindowMinutes = &m
		window.UsedPercent = w.Percent
		if w.Status == openCodeStatusRateLimited || (w.Percent != nil && *w.Percent >= 100) {
			limited = true
		}
		if w.ResetsAt != "" {
			if ts, err := time.Parse(time.RFC3339, strings.TrimSpace(w.ResetsAt)); err == nil {
				sec := ts.Unix()
				window.ResetsAt = &sec
			}
		}
		snap.Windows = append(snap.Windows, window)
	}
	appendWindow("opencode_5h", 300, raw.Usage.Rolling)
	appendWindow("opencode_7d", 10080, raw.Usage.Weekly)
	appendWindow("opencode_30d", 43200, raw.Usage.Monthly)
	if len(snap.Windows) == 0 {
		return nil
	}
	if limited {
		snap.Status = protocol.PlanQuotaStatusLimited
	}
	return snap
}
