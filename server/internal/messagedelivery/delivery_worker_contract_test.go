package messagedelivery

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/messagedelivery/lifecycle"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestMemberBindingIsCheckedBetweenShards(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "member-shards", nil)
	fx.bindMember(t, testUID, "ou_contract_shards")
	fx.memberTargetRoute(t, "member", testUID, nil)
	run := fx.run(t, "completed", testutil.Cols{"result": testutil.Raw(`'{"output":"` + strings.Repeat("report ", 3000) + `"}'::jsonb`)})
	sender := &fakeSender{fn: func(req SendRequest) (SendResult, error) {
		if req.ShardTotal < 2 {
			t.Fatal("fixture did not create multiple shards")
		}
		testFx.Exec(t, `DELETE FROM channel_user_binding WHERE installation_id=$1`, fx.install)
		return SendResult{ExternalMessageID: "om_first_only"}, nil
	}}
	s := newTestService(sender, nil)
	if _, err := s.EnqueueRunDeliveries(ctx, uuidOf(t, run)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ProcessNext(ctx); err != nil {
		t.Fatal(err)
	}
	if sender.count() != 1 {
		t.Fatalf("sent %d shards after unbinding", sender.count())
	}
	d, receipts, err := s.GetDelivery(ctx, uuidOf(t, testWSID), uuidOf(t, fx.autopilot), uuidOf(t, firstDeliveryForRun(t, run)))
	if err != nil {
		t.Fatal(err)
	}
	accepted := 0
	for _, r := range receipts {
		if r.ExternalMessageID.Valid {
			accepted++
		}
	}
	if d.Status != DeliveryStatusFailed || d.ErrorCode.String != ErrorCodeMemberUnbound || accepted != 1 {
		t.Fatalf("lost accepted receipt or sent past unbinding: %s %s accepted=%d", d.Status, d.ErrorCode.String, accepted)
	}
}

func TestTestSendReturnsLiveStateAfterLostLease(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "diagnostic-lost-lease", nil)
	route := loadRoute(t, fx.groupRoute(t, "oc_diagnostic_lease"))
	sender := &fakeSender{}
	s := newTestService(sender, nil)
	verified := 0
	s.Verifier = verifierHook{onGroup: func() error {
		verified++
		if verified == 2 {
			testFx.Exec(t, `UPDATE labrastro_message_delivery SET lease_expires_at=now()-interval '1 second' WHERE route_id=$1`, route.ID)
			return s.requeueExpiredClaims(ctx)
		}
		return nil
	}}
	d, err := s.TestSend(ctx, route, loadMember(t))
	if err != nil || !d.ID.Valid || d.Status != DeliveryStatusUncertain || sender.count() != 0 || verified != 2 {
		t.Fatalf("diagnostic did not return recovered state: id=%v status=%s sends=%d verifications=%d err=%v", d.ID.Valid, d.Status, sender.count(), verified, err)
	}
}

func TestTestSendRecoveryUsesPersistedActor(t *testing.T) {
	for _, reason := range []string{"actor_left", "historical_actor_unknown"} {
		t.Run(reason, func(t *testing.T) {
			ctx := context.Background()
			fx := newMDFixture(t, "diagnostic-actor", nil)
			route := loadRoute(t, fx.groupRoute(t, "oc_diagnostic_actor"))
			actorID := testFx.User(t, "diagnostic actor", "diagnostic-"+fx.autopilot+"@example.invalid")
			testFx.Member(t, testWSID, actorID, "admin")
			q := db.New(testPool)
			actor, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{WorkspaceID: route.WorkspaceID, UserID: uuidOf(t, actorID)})
			if err != nil {
				t.Fatal(err)
			}
			sender := &fakeSender{fn: func(SendRequest) (SendResult, error) {
				return SendResult{}, &SendError{Class: ClassPermanent, Err: errors.New("synthetic diagnostic rejection")}
			}}
			s := newTestService(sender, nil)
			d, err := s.TestSend(ctx, route, actor)
			if err != nil || d.Status != DeliveryStatusFailed || d.RequestedBy != actor.UserID || strings.Contains(string(d.SourceRef), actorID) {
				t.Fatalf("diagnostic actor was not persisted separately: status=%s actor=%v err=%v", d.Status, d.RequestedBy, err)
			}
			if reason == "actor_left" {
				testFx.Exec(t, `DELETE FROM member WHERE workspace_id=$1 AND user_id=$2`, testWSID, actorID)
			} else {
				testFx.Exec(t, `UPDATE labrastro_message_delivery SET requested_by=NULL WHERE id=$1`, d.ID)
			}
			if _, err := s.RetryDelivery(ctx, route.WorkspaceID, route.AutopilotID, d.ID); err != nil {
				t.Fatal(err)
			}
			if worked, err := s.ProcessNext(ctx); !worked || err != nil {
				t.Fatalf("retry: worked=%v err=%v", worked, err)
			}
			d, _, err = s.GetDelivery(ctx, route.WorkspaceID, route.AutopilotID, d.ID)
			if err != nil || d.Status != DeliveryStatusCancelled || d.ErrorCode.String != ErrorCodeAuthorizationLost || sender.count() != 1 {
				t.Fatalf("route author's authority replaced diagnostic actor: status=%s code=%s sends=%d err=%v", d.Status, d.ErrorCode.String, sender.count(), err)
			}
		})
	}
}

func TestDepartedRouteAuthorCannotContinueDelivery(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "review-departed-author", nil)
	writer := testFx.User(t, "review writer", fmt.Sprintf("review-writer-%s@example.invalid", fx.autopilot))
	memberID := testFx.Member(t, testWSID, writer, "member")
	testFx.InsertNoID(t, "autopilot_collaborator", testutil.Cols{
		"autopilot_id": fx.autopilot, "user_type": "member", "user_id": writer, "granted_by": testUID,
	}, "autopilot_id = $1 AND user_id = $2", fx.autopilot, writer)
	sender := &fakeSender{}
	svc := newTestService(sender, nil)
	ap := loadAutopilot(t, fx.autopilot)
	allowed, err := svc.Queries.IsAutopilotCollaborator(ctx, db.IsAutopilotCollaboratorParams{AutopilotID: ap.ID, UserID: uuidOf(t, writer)})
	if err != nil || !allowed {
		t.Fatalf("initial writer authorization: %v %v", allowed, err)
	}
	fx.approveGroup(t, "oc_review_departed_author")
	if _, err := svc.CreateRoute(ctx, ap, db.Member{UserID: uuidOf(t, writer), Role: "member"}, RouteInput{
		InstallationID: fx.install, TargetType: TargetGroup, TargetChatID: "oc_review_departed_author",
		Conditions: ConditionSuccess, ContentMode: ContentWithOutput,
	}); err != nil {
		t.Fatal(err)
	}
	run := fx.run(t, "completed", nil)
	if n, err := svc.EnqueueRunDeliveries(ctx, uuidOf(t, run)); err != nil || n != 1 {
		t.Fatalf("initial authorized decision: %d %v", n, err)
	}
	// Revoke after enqueue so this exercises the send-time gate, not the
	// decision-time suppression that now rejects an already departed author.
	testFx.Exec(t, `DELETE FROM autopilot_collaborator WHERE autopilot_id = $1 AND user_id = $2`, fx.autopilot, writer)
	testFx.Exec(t, `DELETE FROM member WHERE id = $1`, memberID)
	if _, err := svc.ProcessNext(ctx); err != nil {
		t.Fatal(err)
	}
	if sender.count() != 0 {
		t.Fatalf("route authored by removed member still made %d external sends", sender.count())
	}
	status, _, errorCode, _ := deliveryStatus(t, firstDeliveryForRun(t, run))
	if status != DeliveryStatusCancelled || errorCode != ErrorCodeAuthorizationLost {
		t.Fatalf("status=%s code=%s, want cancelled/route_authorization_lost", status, errorCode)
	}
}

func TestExternalTargetsRequireVerification(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "review-verify", nil)
	ap := loadAutopilot(t, fx.autopilot)
	member := loadMember(t)

	// No verifier wired: group/topic saves fail closed.
	noVerify := newTestService(nil, nil)
	noVerify.Verifier = nil
	in := RouteInput{InstallationID: fx.install, TargetType: TargetGroup, TargetChatID: "oc_anywhere",
		Conditions: ConditionSuccess, ContentMode: ContentSummary}
	if _, err := noVerify.CreateRoute(ctx, ap, member, in); !errors.Is(err, ErrTargetUnverifiable) {
		t.Fatalf("unverifiable deployment saved a group route: %v", err)
	}

	// Bot cannot see the chat: refused with the unreachable error.
	blocked := newTestService(nil, nil)
	blocked.Verifier = &fakeVerifier{groupErr: fmt.Errorf("%w: bot not in chat", ErrTargetUnreachable)}
	if _, err := blocked.CreateRoute(ctx, ap, member, in); !errors.Is(err, ErrTargetUnreachable) {
		t.Fatalf("unreachable chat saved: %v", err)
	}

	// Topic anchor in a different chat: refused as a mismatch.
	mismatched := newTestService(nil, nil)
	mismatched.Verifier = &fakeVerifier{topicChat: "oc_real_chat"}
	topicIn := RouteInput{InstallationID: fx.install, TargetType: TargetTopic,
		TargetChatID: "oc_declared", TargetMessageID: "om_1",
		Conditions: ConditionSuccess, ContentMode: ContentSummary}
	if _, err := mismatched.CreateRoute(ctx, ap, member, topicIn); !errors.Is(err, ErrTargetAnchorMismatch) {
		t.Fatalf("mismatched anchor saved: %v", err)
	}

	// A save whose declaration MATCHES the resolved anchor stores the
	// verified chat and the verified identity key — and requires the
	// workspace approval for that verified target.
	fx.approveTopic(t, "oc_real_chat", "om_1")
	honest := newTestService(nil, nil)
	honest.Verifier = &fakeVerifier{topicChat: "oc_real_chat"}
	honestIn := topicIn
	honestIn.TargetChatID = "oc_real_chat"
	if _, err := honest.CreateRoute(ctx, ap, member, honestIn); err != nil {
		t.Fatal(err)
	}
	var routeRow struct {
		TargetChatID string `db:"target_chat_id"`
		TargetKey    string `db:"target_key"`
	}
	if err := testPool.QueryRow(ctx,
		`SELECT target_chat_id, target_key FROM labrastro_message_route WHERE autopilot_id = $1 AND target_type = 'topic'`,
		fx.autopilot).Scan(&routeRow.TargetChatID, &routeRow.TargetKey); err != nil {
		t.Fatal(err)
	}
	if routeRow.TargetChatID != "oc_real_chat" {
		t.Fatalf("route stored declared chat %q, want the VERIFIED %q", routeRow.TargetChatID, "oc_real_chat")
	}
	if routeRow.TargetKey != TargetKey(TargetTopic, "", "oc_real_chat", "om_1") {
		t.Fatalf("topic target key = %q, want the verified-chat identity", routeRow.TargetKey)
	}
}

func TestSendTimeVerificationRefusesMovedAnchor(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	fx := newMDFixture(t, "review-send-verify", nil)
	// Raw fixture insert stands in for a route saved while the anchor was
	// valid; the verifier now reports the anchor living elsewhere.
	testFx.Insert(t, "labrastro_message_route", testutil.Cols{
		"id":                testutil.Raw("gen_random_uuid()"),
		"workspace_id":      testWSID,
		"autopilot_id":      fx.autopilot,
		"installation_id":   fx.install,
		"channel_type":      "feishu",
		"target_type":       "topic",
		"target_chat_id":    "oc_original",
		"target_message_id": "om_moved",
		"target_key":        TargetKey(TargetTopic, "", "oc_original", "om_moved"),
		"conditions":        ConditionSuccess,
		"content_mode":      ContentSummary,
		"enabled":           true,
		"created_by":        testUID,
		"updated_by":        testUID,
	})
	run := fx.run(t, "completed", nil)

	sender := &fakeSender{}
	svc := newTestService(sender, nil)
	// The send-time verifier resolves the anchor to a DIFFERENT chat.
	svc.Verifier = &fakeVerifier{topicChat: "oc_elsewhere"}
	if _, err := svc.EnqueueRunDeliveries(ctx, uuidOf(t, run)); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ProcessNext(ctx); err != nil {
		t.Fatal(err)
	}
	if sender.count() != 0 {
		t.Fatalf("sent %d messages to a moved anchor; want 0", sender.count())
	}
	status, _, errorCode, _ := deliveryStatus(t, firstDeliveryForRun(t, run))
	if status != DeliveryStatusFailed || errorCode != ErrorCodeTopicAnchorMismatch {
		t.Fatalf("status=%s code=%s, want failed/route_topic_anchor_mismatch", status, errorCode)
	}
}

type verifierHook struct{ onGroup func() error }

func (v verifierHook) VerifyGroupTarget(context.Context, VerifyTargetRequest) error {
	return v.onGroup()
}

func (v verifierHook) VerifyTopicTarget(_ context.Context, r VerifyTargetRequest) (string, error) {
	return r.ChatID, nil
}

func revokeRunTestInstallation(t *testing.T, s *Service, route db.LabrastroMessageRoute) db.LabrastroMessageRoute {
	t.Helper()
	ctx := context.Background()
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `UPDATE channel_installation SET status='revoked' WHERE id=$1 AND workspace_id=$2`, route.InstallationID, route.WorkspaceID); err != nil {
		t.Fatal(err)
	}
	if err := lifecycle.StopInstallation(ctx, s.Queries.WithTx(tx), route.WorkspaceID, route.InstallationID); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	disabled := loadRoute(t, util.UUIDToString(route.ID))
	if disabled.Enabled || !disabled.LastDisabledAt.Valid || disabled.Revision != route.Revision+1 {
		t.Fatalf("installation revocation did not disable and fence run route: %+v", disabled)
	}
	return disabled
}

func TestRunInstallationDisableFencesReenabledClaim(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "run-installation-fence", nil)
	fx.bindMember(t, testUID, "ou_run_installation_fence")
	route := loadRoute(t, fx.memberTargetRoute(t, "installation-fence", testUID, nil))
	run := fx.run(t, "completed", nil)
	sender := &fakeSender{}
	s := newTestService(sender, nil)
	if err := s.decideMissing(ctx); err != nil {
		t.Fatal(err)
	}
	claimed, err := s.Queries.ClaimLabrastroMessageDeliveryByID(ctx, uuidOf(t, firstDeliveryForRun(t, run)))
	if err != nil {
		t.Fatal(err)
	}
	disabled := revokeRunTestInstallation(t, s, route)
	// Reinstall and explicitly enable the route before the old claim resumes.
	testFx.Exec(t, `UPDATE channel_installation SET status='active' WHERE id=$1`, route.InstallationID)
	if _, err := s.SetRouteEnabled(ctx, disabled, loadMember(t), true, disabled.Revision); err != nil {
		t.Fatal(err)
	}
	s.processClaimed(ctx, claimed)
	status, _, code, detail := deliveryStatus(t, util.UUIDToString(claimed.ID))
	if status != DeliveryStatusCancelled || code != ErrorCodeRouteDisabled || detail != "delivery predates the last route disable" || sender.count() != 0 {
		t.Fatalf("installation recovery revived old claim: status=%s code=%s detail=%q sends=%d", status, code, detail, sender.count())
	}
}

func TestRunManualRetryAfterReenableIsCancelled(t *testing.T) {
	for _, outcome := range []struct {
		status string
		class  ErrorClass
	}{
		{DeliveryStatusFailed, ClassPermanent},
		{DeliveryStatusUncertain, ClassAmbiguous},
	} {
		for _, stop := range []string{"disable", "edit", "installation"} {
			t.Run(outcome.status+"/"+stop, func(t *testing.T) {
				ctx := context.Background()
				fx := newMDFixture(t, "run-retry-fence", nil)
				fx.bindMember(t, testUID, "ou_run_retry_fence")
				route := loadRoute(t, fx.memberTargetRoute(t, "retry-fence", testUID, nil))
				run := fx.run(t, "completed", nil)
				sender := &fakeSender{fn: func(SendRequest) (SendResult, error) {
					return SendResult{}, &SendError{Class: outcome.class, Err: errors.New("synthetic send failure")}
				}}
				s := newTestService(sender, nil)
				if err := s.decideMissing(ctx); err != nil {
					t.Fatal(err)
				}
				deliveryID := uuidOf(t, firstDeliveryForRun(t, run))
				claimed, err := s.Queries.ClaimLabrastroMessageDeliveryByID(ctx, deliveryID)
				if err != nil {
					t.Fatal(err)
				}
				s.processClaimed(ctx, claimed)
				if status, _, _, _ := deliveryStatus(t, util.UUIDToString(deliveryID)); status != outcome.status || sender.count() != 1 {
					t.Fatalf("initial send: status=%s sends=%d", status, sender.count())
				}
				var disabled db.LabrastroMessageRoute
				switch stop {
				case "disable":
					disabled, err = s.SetRouteEnabled(ctx, route, loadMember(t), false, route.Revision)
				case "edit":
					in := routeInput(route)
					enabled := false
					in.Enabled = &enabled
					disabled, err = s.UpdateRoute(ctx, route, loadMember(t), route.Revision, in)
				case "installation":
					disabled = revokeRunTestInstallation(t, s, route)
					testFx.Exec(t, `UPDATE channel_installation SET status='active' WHERE id=$1`, route.InstallationID)
				}
				if err != nil {
					t.Fatal(err)
				}
				if _, err := s.SetRouteEnabled(ctx, disabled, loadMember(t), true, disabled.Revision); err != nil {
					t.Fatal(err)
				}
				queued, err := s.RetryDelivery(ctx, route.WorkspaceID, route.AutopilotID, deliveryID)
				if err != nil || queued.Status != DeliveryStatusQueued || queued.CreatedAt != claimed.CreatedAt {
					t.Fatalf("manual retry must retain original decision time: status=%s created=%v err=%v", queued.Status, queued.CreatedAt, err)
				}
				claimed, err = s.Queries.ClaimLabrastroMessageDeliveryByID(ctx, deliveryID)
				if err != nil {
					t.Fatal(err)
				}
				s.processClaimed(ctx, claimed)
				status, _, code, detail := deliveryStatus(t, util.UUIDToString(deliveryID))
				if status != DeliveryStatusCancelled || code != ErrorCodeRouteDisabled || detail != "delivery predates the last route disable" || sender.count() != 1 {
					t.Fatalf("manual retry crossed disable fence: status=%s code=%s detail=%q sends=%d", status, code, detail, sender.count())
				}
			})
		}
	}
}

func TestRunDisableAndReenableBetweenShardsStopsOldClaim(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "run-disable-shards", nil)
	fx.bindMember(t, testUID, "ou_run_disable_shards")
	route := loadRoute(t, fx.memberTargetRoute(t, "shards", testUID, nil))
	run := fx.run(t, "completed", testutil.Cols{"result": testutil.Raw(`'{"output":"` + strings.Repeat("report ", 3000) + `"}'::jsonb`)})
	sender := &fakeSender{}
	s := newTestService(sender, nil)
	if err := s.decideMissing(ctx); err != nil {
		t.Fatal(err)
	}
	sender.fn = func(req SendRequest) (SendResult, error) {
		if req.ShardTotal < 2 {
			t.Error("fixture needs multiple shards")
		}
		disabled, err := s.SetRouteEnabled(ctx, route, loadMember(t), false, route.Revision)
		if err != nil {
			return SendResult{}, err
		}
		if _, err := s.SetRouteEnabled(ctx, disabled, loadMember(t), true, disabled.Revision); err != nil {
			return SendResult{}, err
		}
		return SendResult{ExternalMessageID: "om_run_before_disable"}, nil
	}
	claimed, err := s.Queries.ClaimLabrastroMessageDeliveryByID(ctx, uuidOf(t, firstDeliveryForRun(t, run)))
	if err != nil {
		t.Fatal(err)
	}
	s.processClaimed(ctx, claimed)
	d, receipts, err := s.GetDelivery(ctx, claimed.WorkspaceID, claimed.AutopilotID, claimed.ID)
	if err != nil || sender.count() != 1 || d.Status != DeliveryStatusCancelled || d.ErrorCode.String != ErrorCodeRouteDisabled {
		t.Fatalf("old claim resumed: status=%s code=%s sends=%d err=%v", d.Status, d.ErrorCode.String, sender.count(), err)
	}
	if len(receipts) == 0 || receipts[0].ExternalMessageID.String != "om_run_before_disable" {
		t.Fatalf("accepted shard receipt lost: %+v", receipts)
	}
}

func TestWorkerRetryLimitBoundary(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "retry-limit", nil)
	fx.bindMember(t, testUID, "ou_retry_limit")
	fx.memberTargetRoute(t, "member", testUID, nil)
	run := fx.run(t, "completed", nil)
	sender := &fakeSender{fn: func(SendRequest) (SendResult, error) {
		return SendResult{}, &SendError{Class: ClassTransient, Err: errors.New("rate limited")}
	}}
	svc := newTestService(sender, nil)
	svc.MaxSendAttempts = 3
	if _, err := svc.EnqueueRunDeliveries(ctx, uuidOf(t, run)); err != nil {
		t.Fatal(err)
	}
	delivery := firstDeliveryForRun(t, run)
	for attempt := 1; attempt <= 3; attempt++ {
		testFx.Exec(t, `UPDATE labrastro_message_delivery SET next_attempt_at=now() WHERE id=$1`, delivery)
		if worked, err := svc.ProcessNext(ctx); err != nil || !worked {
			t.Fatalf("attempt %d: %v %v", attempt, worked, err)
		}
		wantStatus, wantCode := DeliveryStatusQueued, ErrorCodeSendTransient
		if attempt == 3 {
			wantStatus, wantCode = DeliveryStatusFailed, ErrorCodeAttemptsExhausted
		}
		status, attempts, code, _ := deliveryStatus(t, delivery)
		if status != wantStatus || code != wantCode || attempts != int32(attempt) {
			t.Fatalf("attempt %d: status=%s code=%s attempts=%d", attempt, status, code, attempts)
		}
	}
	if worked, err := svc.ProcessNext(ctx); worked || err != nil || sender.count() != 3 {
		t.Fatalf("retry after limit: %v %v sends=%d", worked, err, sender.count())
	}
}

func TestWorkerDoesNotClaimDuringBackoff(t *testing.T) {
	ctx := context.Background()
	fx := newMDFixture(t, "backoff", nil)
	id := fx.terminalRunDelivery(t, DeliveryStatusQueued, testutil.Cols{"next_attempt_at": testutil.Raw("now()+interval '1 hour'")})
	svc := newTestService(&fakeSender{}, nil)
	if _, err := svc.Queries.ClaimDueLabrastroMessageDelivery(ctx); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("claimed deferred delivery: %v", err)
	}
	testFx.Exec(t, `UPDATE labrastro_message_delivery SET next_attempt_at=now()-interval '1 second' WHERE id=$1`, id)
	claim, err := svc.Queries.ClaimDueLabrastroMessageDelivery(ctx)
	if err != nil || !uuidEqual(claim.ID, id) {
		t.Fatalf("did not claim due delivery: %v %v", claim.ID, err)
	}
}

type contextDeliverySender func(context.Context, SendRequest) (SendResult, error)

func (f contextDeliverySender) Send(ctx context.Context, req SendRequest) (SendResult, error) {
	return f(ctx, req)
}

func TestWorkerShutdownFinishesInflightShard(t *testing.T) {
	for _, rejected := range []bool{false, true} {
		name := "accepted"
		if rejected {
			name = "rejected"
		}
		t.Run(name, func(t *testing.T) {
			fx := newMDFixture(t, "shutdown-"+name, nil)
			fx.bindMember(t, testUID, "ou_shutdown")
			fx.memberTargetRoute(t, "member", testUID, nil)
			run := fx.run(t, "completed", nil)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			started := make(chan context.Context, 1)
			release := make(chan struct{})
			svc := newTestService(contextDeliverySender(func(sendCtx context.Context, _ SendRequest) (SendResult, error) {
				started <- sendCtx
				select {
				case <-release:
				case <-sendCtx.Done():
					return SendResult{}, sendCtx.Err()
				}
				if rejected {
					return SendResult{}, &SendError{Class: ClassPermanent, Err: errors.New("provider refused")}
				}
				return SendResult{ExternalMessageID: "om_shutdown"}, nil
			}), nil)
			svc.ScanEvery = time.Hour
			if _, err := svc.EnqueueRunDeliveries(ctx, uuidOf(t, run)); err != nil {
				t.Fatal(err)
			}
			go svc.Run(ctx)
			t.Cleanup(func() { cancel(); svc.WaitWithTimeout(ShutdownTimeout) })
			var sendCtx context.Context
			select {
			case sendCtx = <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("worker never entered Send")
			}
			cancel()
			if sendCtx.Err() != nil {
				close(release)
				t.Fatal("shutdown cancelled an in-flight shard")
			}
			if deadline, ok := sendCtx.Deadline(); !ok || time.Until(deadline) > ShutdownTimeout {
				close(release)
				t.Fatal("in-flight send has no bounded deadline")
			}
			close(release)
			if !svc.WaitWithTimeout(3 * time.Second) {
				t.Fatal("worker did not drain")
			}
			want := DeliveryStatusSent
			if rejected {
				want = DeliveryStatusFailed
			}
			d, receipts, err := svc.GetDelivery(context.Background(), uuidOf(t, testWSID), uuidOf(t, fx.autopilot), uuidOf(t, firstDeliveryForRun(t, run)))
			if err != nil || d.Status != want {
				t.Fatalf("shutdown outcome: %s %v", d.Status, err)
			}
			if !rejected && (len(receipts) != 1 || receipts[0].ExternalMessageID.String != "om_shutdown") {
				t.Fatalf("receipt lost: %+v", receipts)
			}
		})
	}
}
