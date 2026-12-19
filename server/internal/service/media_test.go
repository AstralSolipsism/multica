package service

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestMediaRouting(t *testing.T) {
	user := pgtype.UUID{Bytes: uuid.New(), Valid: true}
	now := time.Now()
	runtime := func(provider string, used float64) db.AgentRuntime {
		quota, _ := json.Marshal(protocol.RuntimePlanQuota{Status: "ok", Windows: []protocol.RuntimePlanQuotaWindow{{Name: "primary", UsedPercent: &used}}})
		capability := "image-generate"
		metadata, _ := json.Marshal(map[string]any{"capabilities": []string{protocol.MediaCapabilityTag(protocol.MediaProvider(provider), capability)}})
		return db.AgentRuntime{ID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, OwnerID: user, Provider: provider, Status: "online", Metadata: metadata, PlanQuota: quota}
	}
	req := protocol.MediaRequest{Provider: "auto", Capability: "image-generate"}
	if SelectMediaRuntime(nil, nil, user, req, now) != nil {
		t.Fatal("empty candidates")
	}
	one := runtime("codex", 0)
	if got := SelectMediaRuntime([]db.AgentRuntime{one}, nil, user, req, now); got == nil || got.ID != one.ID {
		t.Fatal("one available runtime")
	}
	many := make([]db.AgentRuntime, 10)
	for i := range many {
		many[i] = runtime("codex", float64(99-i))
	}
	if got := SelectMediaRuntime(many, nil, user, req, now); got == nil || got.ID != many[9].ID {
		t.Fatal("ten runtime ranking")
	}
	exhausted := runtime("codex", 100)
	limits := MediaRateLimits{
		one.ID:       []byte(`{"observed_at":"2026-01-01T00:00:00Z","status":"rejected"}`),
		exhausted.ID: []byte(`{"observed_at":"2026-01-01T00:00:00Z","windows":[{"kind":"weekly","used_percent":10}]}`),
	}
	if got := SelectMediaRuntime([]db.AgentRuntime{one, exhausted}, limits, user, req, now); got == nil || got.ID != exhausted.ID {
		t.Fatal("official rejection and weekly balance must supersede legacy quota")
	}
	if score, usable := mediaQuotaScore(mediaQuota(exhausted, limits[exhausted.ID]), "codex", now); score != 90 || !usable {
		t.Errorf("Codex weekly score = %v, usable = %v, want 90, true", score, usable)
	}
	limits[one.ID] = []byte(`{"observed_at":"2026-01-01T00:00:00Z","windows":[{"kind":"session","used_percent":5},{"kind":"weekly","used_percent":100}]}`)
	if SelectMediaRuntime([]db.AgentRuntime{one}, limits, user, req, now) != nil {
		t.Error("Codex weekly exhaustion must block routing even with session capacity")
	}
	job := db.MediaJob{CallerID: user, CreatedAt: pgtype.Timestamptz{Time: now, Valid: true}}
	idle := []db.AgentRuntime{one, many[0], exhausted}
	if SelectMediaClaim(idle, nil, many[0].ID, job, req, now.Add(9*time.Second)) != nil {
		t.Fatal("lower rank claimed during grace period")
	}
	takeover := now.Add(10 * time.Second)
	if got := SelectMediaClaim(idle, nil, many[0].ID, job, req, takeover); got == nil || got.ID != many[0].ID {
		t.Fatal("eligible poller did not take over")
	}
	if SelectMediaClaim(idle, nil, exhausted.ID, job, req, takeover) != nil {
		t.Fatal("exhausted poller took over")
	}
	agy := runtime("antigravity", 50)
	if got := SelectMediaRuntime([]db.AgentRuntime{exhausted, agy}, nil, user, req, now); got == nil || got.ID != agy.ID {
		t.Fatal("auto must cross providers")
	}
	req.Provider = "codex"
	if SelectMediaRuntime([]db.AgentRuntime{exhausted, agy}, nil, user, req, now) != nil {
		t.Fatal("explicit provider must not cross providers")
	}
	req.Provider = "auto"
	for _, mode := range []string{"unowned", "private", "offline", "cooldown", "wrong capability", "worst window"} {
		t.Run(mode, func(t *testing.T) {
			bad := one
			switch mode {
			case "unowned":
				bad.OwnerID = pgtype.UUID{}
			case "private":
				bad.OwnerID = pgtype.UUID{Bytes: uuid.New(), Valid: true}
				bad.Visibility = "private"
			case "offline":
				bad.Status = "offline"
			case "cooldown":
				bad.Metadata = []byte(fmt.Sprintf(`{"capabilities":["media-image-codex-v1"],"media_cooldowns":{"media-image-codex-v1":%d}}`, now.Add(time.Minute).Unix()))
			case "wrong capability":
				bad.Metadata = []byte(`{"capabilities":["media-video-flow-v1"]}`)
			case "worst window":
				bad.PlanQuota = []byte(`{"windows":[{"name":"primary","used_percent":0},{"name":"weekly","used_percent":100}]}`)
			}
			if SelectMediaRuntime([]db.AgentRuntime{bad}, nil, user, req, now) != nil {
				t.Fatal("ineligible candidate selected")
			}
		})
	}
	agy.PlanQuota = []byte(`{"windows":[{"name":"gemini","group":"gemini","used_percent":0},{"name":"claude","group":"claude_gpt","used_percent":100}]}`)
	if SelectMediaRuntime([]db.AgentRuntime{agy}, nil, user, req, now) == nil {
		t.Fatal("unrelated agy pool blocked image")
	}
	if until := MediaCooldown(agy, nil, "media-image-agy-v1", 90, now); !until.Equal(now.Add(90 * time.Second)) {
		t.Fatal("Retry-After not honored")
	}
	reset := now.Add(2 * time.Hour).Unix()
	agy.PlanQuota = []byte(fmt.Sprintf(`{"windows":[{"group":"gemini","resets_at":%d}]}`, reset))
	if MediaCooldown(agy, nil, "media-image-agy-v1", 0, now).Unix() != reset {
		t.Fatal("quota reset not used")
	}
	if MediaCooldown(one, nil, "media-image-codex-v1", 0, now).Sub(now) != time.Minute {
		t.Fatal("fallback cooldown")
	}
}

func TestMediaRetiredSourcesCannotRoute(t *testing.T) {
	user := pgtype.UUID{Bytes: uuid.New(), Valid: true}
	rt := db.AgentRuntime{ID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, OwnerID: user, Provider: "antigravity", Status: "online", Metadata: []byte(`{"capabilities":["media-video-flow-v1","media-image-whisk-v1"]}`)}
	for _, provider := range []string{"auto", "flow", "whisk", "agy"} {
		for _, capability := range []string{"image-generate", "image-edit", "video-generate", "image-remix"} {
			if SelectMediaRuntime([]db.AgentRuntime{rt}, nil, user, protocol.MediaRequest{Provider: provider, Capability: capability}, time.Now()) != nil {
				t.Fatalf("retired capability routed: %s/%s", provider, capability)
			}
		}
	}
}

func TestMediaQuotaUsesOnlySourceWindows(t *testing.T) {
	now := time.Unix(1800000000, 0)
	for _, tc := range []struct {
		name, source, quota string
		score               float64
		usable              bool
		cooldown            time.Duration
	}{
		{"codex all groups", "codex", `{"windows":[{"group":"other","used_percent":75,"resets_at":1800007200}]}`, 25, true, 2 * time.Hour},
		{"codex full", "codex", `{"windows":[{"used_percent":100,"resets_at":1800007200}]}`, 0, false, 2 * time.Hour},
		{"codex account limited", "codex", `{"status":"limited"}`, 0, false, time.Minute},
		{"agy ignores exhausted claude and aggregate status", "agy", `{"status":"limited","windows":[{"group":"claude_gpt","used_percent":100,"resets_at":1800003600},{"group":"gemini","used_percent":25,"resets_at":1800007200}]}`, 75, true, 2 * time.Hour},
		{"agy gemini full", "agy", `{"windows":[{"group":"gemini","used_percent":100,"resets_at":1800007200}]}`, 0, false, 2 * time.Hour},
		{"agy ignores ungrouped window", "agy", `{"windows":[{"used_percent":100,"resets_at":1800007200}]}`, -1, true, time.Minute},
		{"agy no applicable window", "agy", `{"status":"limited","windows":[{"group":"claude_gpt","used_percent":100,"resets_at":1800003600}]}`, -1, true, time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var quota protocol.RuntimePlanQuota
			if err := json.Unmarshal([]byte(tc.quota), &quota); err != nil {
				t.Fatal(err)
			}
			if score, usable := mediaQuotaScore(quota, tc.source, now); score != tc.score || usable != tc.usable {
				t.Errorf("score=%v usable=%v; want %v, %v", score, usable, tc.score, tc.usable)
			}
			rt := db.AgentRuntime{PlanQuota: []byte(tc.quota)}
			if until := MediaCooldown(rt, nil, protocol.MediaCapabilityTag(tc.source, "image-generate"), 0, now); !until.Equal(now.Add(tc.cooldown)) {
				t.Errorf("cooldown=%v; want %v", until.Sub(now), tc.cooldown)
			}
		})
	}
}

func TestMediaMeasuredQuotaRanksAheadOfUnknown(t *testing.T) {
	user := pgtype.UUID{Bytes: uuid.New(), Valid: true}
	unknown := db.AgentRuntime{ID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, OwnerID: user, Provider: "antigravity", Status: "online", Metadata: []byte(`{"capabilities":["media-image-agy-v1"]}`), PlanQuota: []byte(`{"windows":[{"group":"claude_gpt","used_percent":0}]}`)}
	measured := db.AgentRuntime{ID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, OwnerID: user, Provider: "codex", Status: "online", Metadata: []byte(`{"capabilities":["media-image-codex-v1"]}`), PlanQuota: []byte(`{"windows":[{"used_percent":99}]}`)}
	for _, candidates := range [][]db.AgentRuntime{{unknown, measured}, {measured, unknown}} {
		selected := SelectMediaRuntime(candidates, nil, user, protocol.MediaRequest{Provider: "auto", Capability: "image-generate"}, time.Now())
		if selected == nil || selected.ID != measured.ID {
			t.Fatal("unknown capacity ranked ahead of measured remaining quota")
		}
	}
}

func TestMediaOfficialGeminiReset(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	rt := db.AgentRuntime{Provider: "antigravity", PlanQuota: []byte(`{"observed_at":1767225600,"windows":[{"group":"gemini","used_percent":100}]}`)}
	snapshot := []byte(`{"observed_at":"2026-01-01T00:00:00Z","windows":[
 {"label":"Claude / GPT","status":"rejected","resets_at":"2026-01-01T01:00:00Z"},
 {"label":"Gemini · 5h","used_percent":25,"resets_at":"2026-01-01T02:00:00Z"}]}`)
	if score, ok := mediaQuotaScore(mediaQuota(rt, snapshot), "agy", now); !ok || score != 75 {
		t.Fatal("only Gemini should score at equal observation time")
	}
	if until := MediaCooldown(rt, snapshot, "media-image-agy-v1", 0, now); !until.Equal(now.Add(2 * time.Hour)) {
		t.Fatal("expected Gemini reset")
	}
	rt.PlanQuota = []byte(`{"observed_at":1767225601,"windows":[{"group":"gemini","used_percent":100}]}`)
	if _, ok := mediaQuotaScore(mediaQuota(rt, snapshot), "agy", now); ok {
		t.Fatal("older official quota replaced newer heartbeat")
	}
}
