package handler

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestProjectWikiCheckSummaryConclusionGating(t *testing.T) {
	now := time.Date(2027, 1, 2, 8, 32, 0, 0, time.UTC)
	projectID := testPGUUID("01960000-0000-7000-8000-000000000001")
	agentID := testPGUUID("01960000-0000-7000-8000-000000000002")
	taskID := testPGUUID("01960000-0000-7000-8000-000000000003")
	inputID := testPGUUID("01960000-0000-7000-8000-000000000004")
	ctxJSON, _ := json.Marshal(map[string]any{"check": true, "sources": []string{"rules#BR-4@v3"}})

	base := db.ListWorkspaceWikiChecksRow{
		ProjectID:              projectID,
		ProjectTitle:           "Spring launch",
		WikiAgentID:            agentID,
		BindingEpoch:           2,
		CheckinEnabled:         false,
		CheckinIntervalSeconds: 14400,
		LastCheckedAt:          pgtype.Timestamptz{Time: now, Valid: true},
		Failures:               0,
		LatestCheckTaskID:      taskID,
		LatestCheckInputID:     inputID,
		LatestCheckCreatedAt:   pgtype.Timestamptz{Time: now.Add(-17 * time.Minute), Valid: true},
		LatestCheckContext:     ctxJSON,
	}

	t.Run("scan time without investigation never fabricates check", func(t *testing.T) {
		row := base
		row.LatestCheckTaskID = pgtype.UUID{}
		row.LatestCheckInputID = pgtype.UUID{}
		got := projectWikiCheckSummary(row, false)
		if got.LastCheckedAt == nil {
			t.Fatal("expected last_checked_at to be preserved")
		}
		if got.LatestCheck != nil {
			t.Fatalf("expected nil latest_check, got %+v", got.LatestCheck)
		}
		if got.CanManage {
			t.Fatal("expected can_manage=false")
		}
	})

	t.Run("failed attempt with partial answer hides conclusion", func(t *testing.T) {
		row := base
		row.LatestCheckStatus = "failed"
		row.LatestCheckAnswer = "Partial draft answer that must not be shown"
		row.Failures = 3
		got := projectWikiCheckSummary(row, true)
		if !got.NeedsAttention {
			t.Fatal("expected needs_attention=true when failures >= 3")
		}
		if got.LatestCheck == nil || got.LatestCheck.Conclusion != "" {
			t.Fatalf("expected empty conclusion for failed check, got %+v", got.LatestCheck)
		}
	})

	t.Run("running attempt with partial answer hides conclusion", func(t *testing.T) {
		row := base
		row.LatestCheckStatus = "running"
		row.LatestCheckAnswer = "Working..."
		got := projectWikiCheckSummary(row, false)
		if got.LatestCheck == nil || got.LatestCheck.Conclusion != "" {
			t.Fatalf("expected empty conclusion for running check, got %+v", got.LatestCheck)
		}
	})

	t.Run("completed attempt with blank answer keeps conclusion empty", func(t *testing.T) {
		row := base
		row.LatestCheckStatus = "completed"
		row.LatestCheckAnswer = "   \n\t  "
		got := projectWikiCheckSummary(row, false)
		if got.LatestCheck == nil || got.LatestCheck.Conclusion != "" {
			t.Fatalf("expected empty conclusion for blank answer, got %+v", got.LatestCheck)
		}
	})

	t.Run("completed attempt with non-empty answer trims and truncates by runes", func(t *testing.T) {
		row := base
		row.LatestCheckStatus = "completed"
		row.LatestCheckAnswer = "  " + strings.Repeat("核", 260) + "  "
		got := projectWikiCheckSummary(row, true)
		if got.LatestCheck == nil {
			t.Fatal("expected latest_check")
		}
		if !strings.HasSuffix(got.LatestCheck.Conclusion, "...") {
			t.Fatalf("expected truncated conclusion with ellipsis, got %q", got.LatestCheck.Conclusion)
		}
		if gotLen := utf8.RuneCountInString(got.LatestCheck.Conclusion); gotLen != wikiCheckConclusionMaxRunes+3 {
			t.Fatalf("expected %d runes, got %d", wikiCheckConclusionMaxRunes+3, gotLen)
		}
	})
}

func TestListWorkspaceWikiChecks(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-4] Delivery\nOriginal")
	a := bindWikiAgent(t, f)

	router := chi.NewRouter()
	testHandler.RegisterLabrastroWikiCheckSummaryRoutes(router)

	readChecks := func(actor string) []wikiCheckSummaryItem {
		t.Helper()
		req := newRequest(http.MethodGet, "/api/engineering/wiki-checks", nil)
		if actor == "member" {
			req.Header.Set("X-User-ID", a.memberUser)
		}
		var resp struct {
			Items []wikiCheckSummaryItem `json:"items"`
		}
		testutil.Call(t, router.ServeHTTP, req).Want(200).JSON(&resp)
		return resp.Items
	}

	// Initially bound: last_checked_at may exist, but no automatic investigation yet.
	items := readChecks("session")
	if len(items) != 1 || items[0].ProjectID != a.project {
		t.Fatalf("expected 1 bound project, got %+v", items)
	}
	if !items[0].CanManage {
		t.Fatalf("expected project decider can_manage=true, got %+v", items[0])
	}
	if items[0].LatestCheck != nil {
		t.Fatalf("expected nil latest_check before any automatic run, got %+v", items[0].LatestCheck)
	}
	if readOnly := readChecks("member"); len(readOnly) != 1 || readOnly[0].CanManage {
		t.Fatalf("expected read-only member to see item with can_manage=false, got %+v", readOnly)
	}

	// Insert a personal Q&A turn (check=false) — must never appear in workspace wiki checks.
	personalInput := uuid.NewString()
	dbfx.Exec(t, `INSERT INTO agent_task_queue (id, agent_id, chat_session_id, chat_input_task_id, originator_user_id, status, attempt, context)
		VALUES ($1, $2, $3, $4, $5, 'completed', 1, $6)`,
		personalInput, a.agent, a.session, personalInput, a.memberUser,
		`{"check":false,"wiki_project_id":"`+a.project+`","binding_epoch":"1","sources":["rules#BR-4@v1"]}`)
	if items = readChecks("member"); items[0].LatestCheck != nil {
		t.Fatalf("personal Q&A leaked into wiki checks: %+v", items[0].LatestCheck)
	}

	// Insert failed attempt + successful retry for the same input — latest attempt wins.
	checkInput := uuid.NewString()
	retryTask := uuid.NewString()
	dbfx.Exec(t, `INSERT INTO agent_task_queue (id, agent_id, chat_session_id, chat_input_task_id, originator_user_id, status, attempt, context, created_at)
		VALUES
		($1, $2, $3, $1, $4, 'failed', 1, $5, now() - interval '2 minutes'),
		($6, $2, $3, $1, $4, 'completed', 2, $5, now() - interval '1 minute')`,
		checkInput, a.agent, a.session, a.memberUser,
		`{"check":true,"wiki_project_id":"`+a.project+`","binding_epoch":"1","sources":["rules#BR-4@v1"]}`,
		retryTask)
	dbfx.Exec(t, `INSERT INTO chat_message (id, chat_session_id, task_id, role, message_kind, content)
		VALUES ($1, $2, $3, 'assistant', 'message', 'Retry completed cleanly')`,
		uuid.NewString(), a.session, retryTask)

	items = readChecks("member")
	if items[0].LatestCheck == nil || items[0].LatestCheck.TaskID != retryTask || items[0].LatestCheck.Conclusion != "Retry completed cleanly" {
		t.Fatalf("expected latest retry attempt, got %+v", items[0].LatestCheck)
	}

	// Make project private — non-member must no longer see it.
	dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", a.project)
	if items = readChecks("member"); len(items) != 0 {
		t.Fatalf("private project leaked to non-member: %+v", items)
	}
	dbfx.Exec(t, "UPDATE project SET visibility='workspace' WHERE id=$1", a.project)

	// Rebind epoch increments — old epoch check must not appear.
	dbfx.Exec(t, "UPDATE project_wiki_agent_config SET binding_epoch=binding_epoch+1, failures=3 WHERE project_id=$1", a.project)
	items = readChecks("member")
	if len(items) != 1 || items[0].LatestCheck != nil || !items[0].NeedsAttention {
		t.Fatalf("expected empty latest_check and needs_attention after epoch bump, got %+v", items)
	}
}
