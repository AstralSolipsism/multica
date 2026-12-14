package messagedelivery

import (
	"context"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// A one-hour scan interval makes this depend on the event waking decisions,
// not merely sends. This package runs serially because workers claim globally.
func TestRunDoneEventDecidesAndSends(t *testing.T) {
	fx := newMDFixture(t, "run-done-wakeup", nil)
	fx.bindMember(t, testUID, "ou_wakeup")
	fx.memberTargetRoute(t, "member", testUID, nil)
	run := fx.run(t, "completed", nil)
	sent := make(chan SendRequest, 2)
	svc := newTestService(contextDeliverySender(func(_ context.Context, req SendRequest) (SendResult, error) {
		sent <- req
		return SendResult{ExternalMessageID: "om_run_done"}, nil
	}), nil)
	svc.ScanEvery = time.Hour
	bus := events.New()
	svc.SubscribeEvents(bus)
	ctx, cancel := context.WithCancel(context.Background())
	go svc.Run(ctx)
	t.Cleanup(func() {
		cancel()
		if !svc.WaitWithTimeout(ShutdownTimeout) {
			t.Error("worker did not stop")
		}
	})
	for i := 0; i < 2; i++ {
		bus.Publish(events.Event{Type: protocol.EventAutopilotRunDone, WorkspaceID: testWSID, Payload: map[string]any{"run_id": run}})
	}
	select {
	case req := <-sent:
		if req.InstallationID != fx.install {
			t.Fatalf("unexpected delivery: %+v", req)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("run_done did not decide and send before compensation tick")
	}
	cancel()
	if !svc.WaitWithTimeout(3 * time.Second) {
		t.Fatal("delivery did not drain")
	}
	if status, _, _, _ := deliveryStatus(t, firstDeliveryForRun(t, run)); status != DeliveryStatusSent {
		t.Fatalf("delivery status=%s", status)
	}
	if n := countDeliveries(t, "run_id=$1", run); n != 1 {
		t.Fatalf("repeated event created %d decisions", n)
	}
}

func (s *Service) decideSourcesErr(ctx context.Context) []error {
	return s.decideSelected(ctx, decideAll&^decideRuns)
}

func (s *Service) decideSourcesOnce(ctx context.Context) {
	for _, err := range s.decideSelected(ctx, decideAll) {
		s.logger().Error("source decide scan", "error", err)
	}
}

func TestSourceWakeupsAndCompensation(t *testing.T) {
	fx := newMDFixture(t, "source-isolation", nil)
	fx.bindMember(t, testUID, "ou_isolation")
	fx.memberTargetRoute(t, "member", testUID, nil)
	run := fx.run(t, "completed", nil)
	s := newTestService(nil, nil)
	bus := events.New()
	s.SubscribeEvents(bus)
	for _, event := range []string{protocol.EventInboxNew, protocol.EventCommentCreated, protocol.EventInboxNew} {
		bus.Publish(events.Event{Type: event, WorkspaceID: testWSID})
	}
	mask := s.dirtySources.Swap(0)
	if mask != decideInbox|decideComments {
		t.Fatalf("dirty sources = %b", mask)
	}
	if errs := s.decideSelected(t.Context(), mask); len(errs) > 0 {
		t.Fatal(errs)
	}
	if countDeliveries(t, "run_id=$1", run) != 0 {
		t.Fatal("unrelated event decided run")
	}
	bus.Publish(events.Event{Type: protocol.EventActivityCreated, WorkspaceID: testWSID})
	if s.dirtySources.Load() != decideActivity {
		t.Fatal("activity wakeup was not isolated")
	}
	if s.scanEvery() != 30*time.Second {
		t.Fatal("unexpected compensation interval")
	}
	if err := s.ScanOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	if countDeliveries(t, "run_id=$1", run) != 1 {
		t.Fatal("compensation missed run without event")
	}
}
