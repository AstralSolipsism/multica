package handler

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/middleware"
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

func TestProjectDeciderAndMemberIsEngineeringDecider(t *testing.T) {
	wsID := testPGUUID("01960000-0000-7000-8000-000000000010")
	otherWS := testPGUUID("01960000-0000-7000-8000-000000000011")
	ownerID := testPGUUID("01960000-0000-7000-8000-000000000020")
	adminID := testPGUUID("01960000-0000-7000-8000-000000000021")
	leadID := testPGUUID("01960000-0000-7000-8000-000000000022")
	creatorID := testPGUUID("01960000-0000-7000-8000-000000000023")
	agentOwnerID := testPGUUID("01960000-0000-7000-8000-000000000024")
	agentID := testPGUUID("01960000-0000-7000-8000-000000000030")

	members := map[pgtype.UUID]db.Member{
		ownerID:   {UserID: ownerID, Role: "owner"},
		adminID:   {UserID: adminID, Role: "admin"},
		leadID:    {UserID: leadID, Role: "member"},
		creatorID: {UserID: creatorID, Role: "member"},
	}
	agents := map[pgtype.UUID]db.Agent{
		agentID: {ID: agentID, WorkspaceID: wsID, OwnerID: agentOwnerID},
	}
	lookupMember := func(id pgtype.UUID) (db.Member, bool, error) { m, ok := members[id]; return m, ok, nil }
	lookupAgent := func(id pgtype.UUID) (db.Agent, bool, error) { a, ok := agents[id]; return a, ok, nil }

	cases := []struct {
		name      string
		proj      db.Project
		wantID    pgtype.UUID
		wantOwner bool
		wantAdmin bool
		wantLead  bool
	}{
		{
			name: "active member lead beats creator and non-decider admin",
			proj: db.Project{
				WorkspaceID: wsID,
				LeadType:    pgtype.Text{String: "member", Valid: true},
				LeadID:      leadID,
				CreatorType: pgtype.Text{String: "member", Valid: true},
				CreatorID:   creatorID,
			},
			wantID: leadID, wantOwner: true, wantAdmin: false, wantLead: true,
		},
		{
			name: "removed lead falls back to human creator",
			proj: db.Project{
				WorkspaceID: wsID,
				LeadType:    pgtype.Text{String: "member", Valid: true},
				LeadID:      testPGUUID("01960000-0000-7000-8000-000000000099"),
				CreatorType: pgtype.Text{String: "member", Valid: true},
				CreatorID:   creatorID,
			},
			wantID: creatorID, wantOwner: true, wantAdmin: false, wantLead: false,
		},
		{
			name: "guest lead falls back to agent creator owner in same workspace",
			proj: db.Project{
				WorkspaceID: wsID,
				LeadType:    pgtype.Text{String: "member", Valid: true},
				LeadID:      testPGUUID("01960000-0000-7000-8000-000000000098"),
				CreatorType: pgtype.Text{String: "agent", Valid: true},
				CreatorID:   agentID,
			},
			wantID: agentOwnerID, wantOwner: true, wantAdmin: false, wantLead: false,
		},
		{
			name: "cross-workspace agent creator returns zero decider",
			proj: db.Project{
				WorkspaceID: otherWS,
				CreatorType: pgtype.Text{String: "agent", Valid: true},
				CreatorID:   agentID,
			},
			wantID: pgtype.UUID{}, wantOwner: true, wantAdmin: false, wantLead: false,
		},
	}

	members[testPGUUID("01960000-0000-7000-8000-000000000098")] = db.Member{UserID: testPGUUID("01960000-0000-7000-8000-000000000098"), Role: "guest"}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotID, err := projectDeciderIDWith(tc.proj, lookupMember, lookupAgent)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if gotID != tc.wantID {
				t.Fatalf("deciderID = %v, want %v", gotID, tc.wantID)
			}
			if got := memberIsEngineeringDecider(members[ownerID], gotID); got != tc.wantOwner {
				t.Fatalf("owner canManage = %v, want %v", got, tc.wantOwner)
			}
			if got := memberIsEngineeringDecider(members[adminID], gotID); got != tc.wantAdmin {
				t.Fatalf("admin canManage = %v, want %v", got, tc.wantAdmin)
			}
			if got := memberIsEngineeringDecider(members[leadID], gotID); got != tc.wantLead {
				t.Fatalf("lead canManage = %v, want %v", got, tc.wantLead)
			}
		})
	}
}

func TestListWorkspaceWikiChecks(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-4] Delivery\nOriginal")
	a := bindWikiAgent(t, f)
	dbfx.Exec(t, "UPDATE agent SET visibility='workspace',permission_mode='public_to' WHERE id=$1", a.agent)
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{"agent_id": a.agent, "target_type": "workspace", "target_id": testWorkspaceID})
	adminUser := createTestUserAndMember(t, "admin")

	router := chi.NewRouter()
	testHandler.RegisterLabrastroWikiCheckSummaryRoutes(router)
	engRouter := chi.NewRouter()
	engRouter.Patch("/api/projects/{id}/engineering", testHandler.LabrastroPatchEngineering)

	readChecks := func(userID string) []wikiCheckSummaryItem {
		t.Helper()
		req := newRequestAs(userID, http.MethodGet, "/api/engineering/wiki-checks", nil)
		var resp struct {
			Items []wikiCheckSummaryItem `json:"items"`
		}
		testutil.Call(t, router.ServeHTTP, req).Want(200).JSON(&resp)
		return resp.Items
	}

	// Initially bound: last_checked_at may exist, but no automatic investigation yet.
	items := readChecks(testUserID)
	if len(items) != 1 || items[0].ProjectID != a.project {
		t.Fatalf("expected 1 bound project, got %+v", items)
	}
	if !items[0].CanManage {
		t.Fatalf("expected project decider can_manage=true, got %+v", items[0])
	}
	if items[0].LatestCheck != nil {
		t.Fatalf("expected nil latest_check before any automatic run, got %+v", items[0].LatestCheck)
	}
	if readOnly := readChecks(a.memberUser); len(readOnly) != 1 || readOnly[0].CanManage {
		t.Fatalf("expected read-only member to see item with can_manage=false, got %+v", readOnly)
	}
	if adminItems := readChecks(adminUser); len(adminItems) != 1 || adminItems[0].CanManage {
		t.Fatalf("expected non-decider admin to see can_manage=false, got %+v", adminItems)
	}

	// Assign member as project lead -> member becomes decider and gets can_manage=true.
	dbfx.Exec(t, "UPDATE project SET lead_type='member', lead_id=$1 WHERE id=$2", a.memberUser, a.project)
	if leadItems := readChecks(a.memberUser); len(leadItems) != 1 || !leadItems[0].CanManage {
		t.Fatalf("expected member lead to see can_manage=true, got %+v", leadItems)
	}
	dbfx.Exec(t, "UPDATE project SET lead_type=NULL, lead_id=NULL WHERE id=$1", a.project)

	// Archived project-creator agent: wiki-checks and PATCH /engineering must agree on decider.
	archivedCreator := dbfx.Agent(t, "archived wiki creator", testRuntimeID, testutil.Cols{"owner_id": a.memberUser})
	dbfx.Exec(t, "UPDATE agent SET archived_at=now() WHERE id=$1", archivedCreator)
	dbfx.Exec(t, "UPDATE project SET lead_type=NULL, lead_id=NULL, creator_type='agent', creator_id=$1 WHERE id=$2", archivedCreator, a.project)
	if ownerItems := readChecks(a.memberUser); len(ownerItems) != 1 || !ownerItems[0].CanManage {
		t.Fatalf("expected owner of archived creator agent to see can_manage=true, got %+v", ownerItems)
	}
	if adminItems := readChecks(adminUser); len(adminItems) != 1 || adminItems[0].CanManage {
		t.Fatalf("expected non-decider admin to see can_manage=false for archived creator project, got %+v", adminItems)
	}
	testutil.Call(t, engRouter.ServeHTTP, newRequestAs(a.memberUser, http.MethodPatch, "/api/projects/"+a.project+"/engineering", map[string]any{})).Want(200)
	testutil.Call(t, engRouter.ServeHTTP, newRequestAs(adminUser, http.MethodPatch, "/api/projects/"+a.project+"/engineering", map[string]any{})).Want(403)
	dbfx.Exec(t, "UPDATE project SET creator_type='member', creator_id=$1 WHERE id=$2", testUserID, a.project)

	// Trigger a personal Q&A turn (check=false) — must never appear in workspace wiki checks.
	private := a.ask("member")
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed', completed_at=now() WHERE id=$1", private)
	if items = readChecks(a.memberUser); items[0].LatestCheck != nil {
		t.Fatalf("personal Q&A leaked into wiki checks: %+v", items[0].LatestCheck)
	}

	// Trigger a real automatic check, mark it failed with a partial answer -> conclusion stays hidden.
	a.fullWrite("session", "rules", 1, "## [BR-4] Delivery\nUpdated [[unknown]]")
	checkInput := a.scan()
	if checkInput == "" {
		t.Fatal("expected automatic scan task")
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='failed', completed_at=now(), error='private diagnostic' WHERE id=$1", checkInput)
	dbfx.Insert(t, "chat_message", testutil.Cols{"chat_session_id": a.session, "task_id": checkInput, "role": "assistant", "content": "Partial failed draft"})
	items = readChecks(a.memberUser)
	if items[0].LatestCheck == nil || items[0].LatestCheck.Status != "failed" || items[0].LatestCheck.Conclusion != "" {
		t.Fatalf("expected failed check with empty conclusion, got %+v", items[0].LatestCheck)
	}

	// Copy the real scan row into a completed retry attempt (preserving valid runtime/accountable/binding_epoch).
	var retryTask string
	dbfx.QueryRow(t, `INSERT INTO agent_task_queue (
		agent_id, runtime_id, chat_session_id, chat_input_task_id,
		originator_user_id, accountable_user_id, context, status, attempt, completed_at
	)
	SELECT agent_id, runtime_id, chat_session_id, chat_input_task_id,
	       originator_user_id, accountable_user_id, context, 'completed', 2, now()
	FROM agent_task_queue WHERE id=$1 RETURNING id`, checkInput).Scan(&retryTask)
	dbfx.Insert(t, "chat_message", testutil.Cols{"chat_session_id": a.session, "task_id": retryTask, "role": "assistant", "content": "Retry completed cleanly"})

	items = readChecks(a.memberUser)
	if items[0].LatestCheck == nil || items[0].LatestCheck.TaskID != retryTask || items[0].LatestCheck.Status != "completed" || items[0].LatestCheck.Conclusion != "Retry completed cleanly" {
		t.Fatalf("expected latest retry attempt, got %+v", items[0].LatestCheck)
	}

	// Make project private — non-member must no longer see it until added as a member.
	dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", a.project)
	addProjectMemberRow(t, a.project, testUserID)
	if items = readChecks(a.memberUser); len(items) != 0 {
		t.Fatalf("private project leaked to non-member: %+v", items)
	}
	addProjectMemberRow(t, a.project, a.memberUser)
	if items = readChecks(a.memberUser); len(items) != 1 {
		t.Fatalf("expected private project member to see wiki check, got %+v", items)
	}
	removeProjectMemberRow(t, a.project, a.memberUser)
	if items = readChecks(a.memberUser); len(items) != 0 {
		t.Fatalf("removed private project member still saw wiki check: %+v", items)
	}
	dbfx.Exec(t, "UPDATE project SET visibility='workspace' WHERE id=$1", a.project)

	// Rebind epoch increments — old epoch check must not appear.
	dbfx.Exec(t, "UPDATE project_wiki_agent_config SET binding_epoch=binding_epoch+1, failures=3 WHERE project_id=$1", a.project)
	items = readChecks(a.memberUser)
	if len(items) != 1 || items[0].LatestCheck != nil || !items[0].NeedsAttention {
		t.Fatalf("expected empty latest_check and needs_attention after epoch bump, got %+v", items)
	}

	// Authenticated task-token request through real middleware must be rejected with 403 by RequireHumanActor.
	a.start()
	taskReq := newRequest(http.MethodGet, "/api/engineering/wiki-checks", nil)
	taskReq.Header.Set("Authorization", "Bearer "+a.token)
	authedRouter := middleware.Auth(testHandler.Queries, nil, nil)(
		middleware.RequireWorkspaceMember(testHandler.Queries)(router),
	)
	testutil.Call(t, authedRouter.ServeHTTP, taskReq).Want(403)
}
