package messagedelivery

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"encoding/json"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestUnknownSourceIsDurablySuppressed(t *testing.T) {
	for _, mode := range []string{SourceKindRunOnly, SourceKindCreateIssue} {
		t.Run(mode, func(t *testing.T) {
			fx := newMDFixture(t, "unknown", testutil.Cols{"execution_mode": mode})
			fx.groupRoute(t, "oc_unknown")
			run := fx.run(t, "failed", testutil.Cols{"result": nil, "failure_reason": "synthetic private error"})
			sender := &fakeSender{}
			s := newTestService(sender, nil)
			if n, err := s.EnqueueRunDeliveries(context.Background(), uuidOf(t, run)); err != nil || n != 1 {
				t.Fatalf("enqueue %d: %v", n, err)
			}
			d, _, err := s.GetDelivery(context.Background(), uuidOf(t, testWSID), uuidOf(t, fx.autopilot), uuidOf(t, firstDeliveryForRun(t, run)))
			if err != nil {
				t.Fatal(err)
			}
			if d.SourceKind != SourceKindUnknown || d.Status != DeliveryStatusSuppressed || d.ErrorCode.String != "source_unresolved" || d.ShardTotal != 0 {
				t.Fatalf("unknown source decision: %+v", d)
			}
			if strings.Contains(string(d.ContentSnapshot), "synthetic") || strings.Contains(string(d.ContentSnapshot), "report") {
				t.Fatal("unknown source exposed content")
			}
			if n, err := s.EnqueueRunDeliveries(context.Background(), uuidOf(t, run)); err != nil || n != 0 {
				t.Fatalf("duplicate decision: %d %v", n, err)
			}
			if worked, err := s.ProcessNext(context.Background()); worked || err != nil || sender.count() != 0 {
				t.Fatalf("suppressed source sent: %v %v", worked, err)
			}
		})
	}
}

func TestExecutionModeComesFromOriginalRun(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "review-mode-version", nil)
	fx.bindMember(t, testUID, "ou_review_mode")
	fx.memberTargetRoute(t, "mode", testUID, nil)
	task := testFx.Insert(t, "agent_task_queue", testutil.Cols{
		"agent_id":     testAgent,
		"status":       "completed",
		"completed_at": testutil.Raw("now()"),
		"priority":     0,
	})
	run := fx.run(t, "completed", testutil.Cols{
		"task_id":      task,
		"issue_id":     nil,
		"completed_at": testutil.Raw("now()"),
	})
	testFx.Exec(t, `UPDATE autopilot SET execution_mode = 'create_issue' WHERE id = $1`, fx.autopilot)
	svc := newTestService(nil, nil)
	if _, err := svc.EnqueueRunDeliveries(ctx, uuidOf(t, run)); err != nil {
		t.Fatal(err)
	}
	d, _, err := svc.GetDelivery(ctx, uuidOf(t, testWSID), uuidOf(t, fx.autopilot), uuidOf(t, firstDeliveryForRun(t, run)))
	if err != nil {
		t.Fatal(err)
	}
	if d.SourceKind != SourceKindRunOnly || !strings.Contains(string(d.ContentSnapshot), "the report") {
		t.Fatalf("original run_only result lost after configuration edit: source=%s content=%s", d.SourceKind, d.ContentSnapshot)
	}
}

func TestDecisionCannotRecreateDeletedWorkspaceData(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "review-delete-race", nil)
	ws := testFx.Insert(t, "workspace", testutil.Cols{"name": "review delete race", "slug": "review-delete-" + fx.autopilot, "description": "", "issue_prefix": "RV"})
	testFx.Exec(t, `UPDATE autopilot SET workspace_id = $1 WHERE id = $2`, ws, fx.autopilot)
	testFx.Exec(t, `UPDATE channel_installation SET workspace_id = $1 WHERE id = $2`, fx.install, ws)
	routeID := fx.groupRoute(t, "oc_review_delete_race")
	testFx.Exec(t, `UPDATE labrastro_message_route SET workspace_id = $1 WHERE id = $2`, ws, routeID)
	run := fx.run(t, "completed", nil)
	svc := newTestService(nil, nil)
	ap := loadAutopilot(t, fx.autopilot)
	route, err := svc.Queries.GetLabrastroMessageRoute(ctx, db.GetLabrastroMessageRouteParams{ID: uuidOf(t, routeID), WorkspaceID: uuidOf(t, ws)})
	if err != nil {
		t.Fatal(err)
	}
	// The compensator has read its snapshot. Workspace teardown now commits.
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	for _, table := range []string{"labrastro_message_receipt", "labrastro_message_delivery", "labrastro_message_route", "channel_installation", "autopilot"} {
		if _, err := tx.Exec(ctx, "DELETE FROM "+table+" WHERE workspace_id = $1", ws); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM workspace WHERE id = $1`, ws); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	n, err := svc.decideDelivery(ctx, ap, route, db.AutopilotRun{
		ID: uuidOf(t, run), Status: "completed", Result: []byte(`{"output":"synthetic private report"}`),
	})
	if err == nil && n != 0 {
		t.Fatalf("stale snapshot recreated %d delivery containing output after workspace deletion committed", n)
	}
	if n := countDeliveries(t, `workspace_id = $1`, ws); n != 0 {
		t.Fatalf("%d deliveries landed in a deleted workspace", n)
	}
}

func TestStaleIssueScanReachesPastNonterminalPage(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "review-fair-scan", testutil.Cols{"execution_mode": "create_issue"})
	for i := 0; i < scanPageLimit; i++ {
		issue := testFx.Issue(t, fmt.Sprintf("review open %d", i), testutil.Cols{
			"status": "in_progress", "origin_type": "autopilot", "updated_at": testutil.Raw("now() - interval '1 day'"),
		})
		fx.run(t, "issue_created", testutil.Cols{"completed_at": nil, "issue_id": issue})
	}
	terminal := testFx.Issue(t, "review missed terminal", testutil.Cols{"status": "done", "origin_type": "autopilot"})
	fx.run(t, "issue_created", testutil.Cols{"completed_at": nil, "issue_id": terminal})
	syncer := &fakeSyncer{}
	svc := newTestService(nil, syncer)
	if err := svc.ScanOnce(ctx); err != nil {
		t.Fatal(err)
	}
	for _, issue := range syncer.issues {
		if uuidEqual(issue.ID, terminal) {
			return
		}
	}
	t.Fatalf("terminal issue never reached syncer in a single paginated pass (%d calls); the full page starved it", len(syncer.issues))
}

func TestFirstTerminalStatusIsFrozen(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "review-first-terminal", testutil.Cols{"execution_mode": "create_issue"})
	fx.groupRoute(t, "oc_review_first_terminal")
	issue := testFx.Issue(t, "review first terminal", testutil.Cols{"status": "in_review", "origin_type": "autopilot"})
	// What the fixed terminal-sync boundary persists at first terminal.
	run := fx.run(t, "completed", testutil.Cols{
		"issue_id": issue,
		"result":   testutil.Raw(`'{"first_terminal_status":"in_review"}'::jsonb`),
	})
	testFx.Exec(t, `UPDATE issue SET status = 'in_progress' WHERE id = $1`, issue)
	svc := newTestService(nil, nil)
	if _, err := svc.EnqueueRunDeliveries(ctx, uuidOf(t, run)); err != nil {
		t.Fatal(err)
	}
	d, _, err := svc.GetDelivery(ctx, uuidOf(t, testWSID), uuidOf(t, fx.autopilot), uuidOf(t, firstDeliveryForRun(t, run)))
	if err != nil {
		t.Fatal(err)
	}
	var content contentSnapshot
	if err := json.Unmarshal(d.ContentSnapshot, &content); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(content.Text, "in_review") {
		t.Fatalf("first-terminal delivery lost the frozen status: %q", content.Text)
	}
	if strings.Contains(content.Text, "in_progress") {
		t.Fatalf("first-terminal delivery used the current status: %q", content.Text)
	}

	// Degradation: a run whose boundary predates the frozen signal must
	// NOT present the current status as the first terminal one. The issue
	// provably changed AFTER the run completed (updated_at is later), so
	// the current status is unreliable and the card degrades.
	legacyIssue := testFx.Issue(t, "review legacy terminal", testutil.Cols{
		"status": "in_review", "origin_type": "autopilot",
		"updated_at": testutil.Raw("now() - interval '30 minutes'"),
	})
	legacyRun := fx.run(t, "completed", testutil.Cols{
		"issue_id":     legacyIssue,
		"result":       nil,
		"completed_at": testutil.Raw("now() - interval '1 hour'"),
	})
	testFx.Exec(t, `UPDATE labrastro_message_route SET effective_from = now() - interval '2 hours'
		WHERE autopilot_id = $1`, fx.autopilot)
	testFx.Exec(t, `UPDATE issue SET status = 'in_progress' WHERE id = $1`, legacyIssue)
	if _, err := svc.EnqueueRunDeliveries(ctx, uuidOf(t, legacyRun)); err != nil {
		t.Fatal(err)
	}
	d, _, err = svc.GetDelivery(ctx, uuidOf(t, testWSID), uuidOf(t, fx.autopilot), uuidOf(t, firstDeliveryForRun(t, legacyRun)))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(d.ContentSnapshot, &content); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(content.Text, "in_progress") {
		t.Fatalf("degraded delivery presented the current status as first-terminal: %q", content.Text)
	}
}

func TestFailedTaskRawReasonStaysOutOfStatusCard(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "rereview-error-boundary", nil)
	route := fx.groupRoute(t, "oc_rereview_error_boundary")
	testFx.Exec(t, `UPDATE labrastro_message_route SET conditions = 'failure' WHERE id = $1`, route)
	issue := testFx.Issue(t, "rereview synthetic failure", testutil.Cols{"status": "in_progress", "origin_type": "autopilot"})
	run := fx.run(t, "issue_created", testutil.Cols{"issue_id": issue, "result": nil, "completed_at": nil})
	const rawReason = "issue execution failed in /workspaces/synthetic-private-path"
	taskID := testFx.Insert(t, "agent_task_queue", testutil.Cols{
		"agent_id": testAgent, "issue_id": issue, "status": "failed", "error": rawReason, "completed_at": testutil.Raw("now()"), "priority": 0,
	})
	testFx.Exec(t, `UPDATE autopilot_run SET task_id=$1 WHERE id=$2`, taskID, run)
	q := db.New(testPool)
	task, err := q.GetAgentTask(ctx, uuidOf(t, taskID))
	if err != nil {
		t.Fatal(err)
	}
	apSvc := service.NewAutopilotService(q, testPool, events.New(), nil)
	apSvc.SyncRunFromLinkedIssueTask(ctx, task)
	sender := &fakeSender{}
	svc := newTestService(sender, nil)
	if err := svc.ScanOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ProcessNext(ctx); err != nil {
		t.Fatal(err)
	}
	for _, req := range sender.requests() {
		if strings.Contains(string(req.Message.Body), "synthetic-private-path") {
			t.Fatalf("raw task failure entered external status card for run %s: %q", run, req.Message.Body)
		}
	}
	if sender.count() != 1 {
		t.Fatalf("expected one synthetic send; got %d", sender.count())
	}
}

func TestScannerRecoversLinkedIssueTaskFailure(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	resetScanCursor(t, scannerLinkedFailure)
	fx := newMDFixture(t, "rereview-linked-task", nil)
	issue := testFx.Issue(t, "rereview linked task", testutil.Cols{"status": "in_progress", "origin_type": "autopilot"})
	run := fx.run(t, "issue_created", testutil.Cols{"issue_id": issue, "result": nil, "completed_at": nil})
	taskID := testFx.Insert(t, "agent_task_queue", testutil.Cols{
		"agent_id": testAgent, "issue_id": issue, "status": "failed", "error": "synthetic terminal task failure", "completed_at": testutil.Raw("now()"), "priority": 0,
	})
	testFx.Exec(t, `UPDATE autopilot_run SET task_id=$1 WHERE id=$2`, taskID, run)
	q := db.New(testPool)
	apSvc := service.NewAutopilotService(q, testPool, events.New(), nil)
	svc := newTestService(nil, apSvc)
	if err := svc.ScanOnce(ctx); err != nil {
		t.Fatal(err)
	}
	afterScan, err := q.GetAutopilotRun(ctx, uuidOf(t, run))
	if err != nil {
		t.Fatal(err)
	}
	// Verify the existing state machine accepts this persisted terminal task.
	task, err := q.GetAgentTask(ctx, uuidOf(t, taskID))
	if err != nil {
		t.Fatal(err)
	}
	apSvc.SyncRunFromLinkedIssueTask(ctx, task)
	afterDirect, err := q.GetAutopilotRun(ctx, uuidOf(t, run))
	if err != nil {
		t.Fatal(err)
	}
	if afterDirect.Status != "failed" {
		t.Fatalf("setup: existing sync did not finalize task: %s", afterDirect.Status)
	}
	if afterScan.Status != "failed" {
		t.Fatalf("event loss left run %s after scan; existing linked-task sync finalizes it as %s", afterScan.Status, afterDirect.Status)
	}
}

func TestRunDecisionRejectsStaleRouteCandidate(t *testing.T) {
	for _, operation := range []string{"disable", "edit", "delete", "reenable"} {
		t.Run(operation, func(t *testing.T) {
			ctx := context.Background()
			fx := newMDFixture(t, "run-stale-"+operation, nil)
			fx.bindMember(t, testUID, "ou_run_stale")
			route := loadRoute(t, fx.memberTargetRoute(t, "stale", testUID, nil))
			runID := fx.run(t, "completed", nil)
			s := newTestService(nil, nil)
			rows, err := s.Queries.ListLabrastroMessageDeliveryCandidateRoutes(ctx, db.ListLabrastroMessageDeliveryCandidateRoutesParams{RunID: uuidOf(t, runID), Limit: 10})
			if err != nil || len(rows) != 1 {
				t.Fatalf("candidate: count=%d err=%v", len(rows), err)
			}
			c := rows[0]
			c.AutopilotRun.TaskID = c.SourceTaskID
			switch operation {
			case "delete":
				err = s.DeleteRoute(ctx, route, loadMember(t))
			case "edit":
				edit := routeInput(route)
				edit.Conditions = ConditionFailure
				_, err = s.UpdateRoute(ctx, route, loadMember(t), route.Revision, edit)
			default:
				var disabled db.LabrastroMessageRoute
				disabled, err = s.SetRouteEnabled(ctx, route, loadMember(t), false, route.Revision)
				if err == nil && operation == "reenable" {
					_, err = s.SetRouteEnabled(ctx, disabled, loadMember(t), true, disabled.Revision)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			if n, err := s.decideDelivery(ctx, c.Autopilot, c.LabrastroMessageRoute, c.AutopilotRun); err != nil || n != 0 {
				t.Fatalf("stale decision: count=%d err=%v", n, err)
			}
			if n := countDeliveries(t, `run_id=$1`, runID); n != 0 {
				t.Fatalf("stale decision inserted %d rows", n)
			}
			if err := s.decideMissing(ctx); err != nil {
				t.Fatal(err)
			}
			if operation == "edit" {
				if status, _, code, _ := deliveryStatus(t, firstDeliveryForRun(t, runID)); status != DeliveryStatusSuppressed || code != ErrorCodeConditionMismatch {
					t.Fatalf("fresh candidate did not use edited condition: %s %s", status, code)
				}
			} else if n := countDeliveries(t, `run_id=$1`, runID); n != 0 {
				t.Fatalf("stopped route backfilled %d decisions", n)
			}
		})
	}
}

func TestRunTargetEditRetainsUndecidedRun(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "run-edit-window", nil)
	route := loadRoute(t, fx.groupRoute(t, "oc_run_before_edit"))
	run := fx.run(t, "completed", nil)
	fx.approveGroup(t, "oc_run_after_edit")
	s := newTestService(nil, nil)
	in := routeInput(route)
	in.TargetChatID = "oc_run_after_edit"
	updated, err := s.UpdateRoute(ctx, route, loadMember(t), route.Revision, in)
	if err != nil {
		t.Fatal(err)
	}
	if !updated.Enabled || updated.EffectiveFrom != route.EffectiveFrom {
		t.Fatalf("target edit changed eligibility window: before=%v after=%v enabled=%v", route.EffectiveFrom, updated.EffectiveFrom, updated.Enabled)
	}
	if err := s.decideMissing(ctx); err != nil {
		t.Fatal(err)
	}
	if n := countDeliveries(t, `run_id=$1`, run); n != 1 {
		t.Fatalf("run completed before edit has %d decisions, want 1", n)
	}
	d, _, err := s.GetDelivery(ctx, route.WorkspaceID, route.AutopilotID, uuidOf(t, firstDeliveryForRun(t, run)))
	if err != nil {
		t.Fatal(err)
	}
	if d.Status != DeliveryStatusQueued || d.TargetKey != TargetKey(TargetGroup, "", in.TargetChatID, "") || d.RouteRevision.Int32 != updated.Revision {
		t.Fatalf("decision did not use the edited target/revision: %+v", d)
	}
}

func TestEnqueueRunDeliveriesOnlyDecidesRequestedRun(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "run-selection", nil)
	fx.bindMember(t, testUID, "ou_run_selection")
	fx.memberTargetRoute(t, "selection", testUID, nil)
	requested := fx.run(t, "completed", nil)
	other := fx.run(t, "completed", nil)
	s := newTestService(nil, nil)
	if n, err := s.EnqueueRunDeliveries(ctx, uuidOf(t, requested)); err != nil || n != 1 {
		t.Fatalf("enqueue requested run: count=%d err=%v", n, err)
	}
	if n := countDeliveries(t, `run_id=$1`, requested); n != 1 {
		t.Fatalf("requested run has %d decisions, want 1", n)
	}
	if n := countDeliveries(t, `run_id=$1`, other); n != 0 {
		t.Fatalf("enqueue decided %d deliveries for another run", n)
	}
	if err := s.decideMissing(ctx); err != nil {
		t.Fatal(err)
	}
	if n := countDeliveries(t, `run_id=$1`, other); n != 1 {
		t.Fatalf("production scan did not decide the other eligible run: %d", n)
	}
}
